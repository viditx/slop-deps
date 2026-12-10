// Rust source extraction: `use` paths and `extern crate` declarations.
// Local paths (crate::, self::, super::) never reference registry crates.

import path from 'path';
import { existsSync } from 'fs';

// The leading separator covers every position a statement can start at: file
// start, after `;`, after `{` (an unspaced `fn f() {use x::Y;}` or a macro
// token tree), and after `}`.
const USE_PATH = /(?:^|[;{}\s])(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?use\s+([a-zA-Z_][a-zA-Z0-9_]*)/g;
const EXTERN_CRATE = /(?:^|[;{}\s])(?:#\[[^\]]*\]\s*)*(?:pub\s+)?extern\s+crate\s+([a-zA-Z_][a-zA-Z0-9_]*)/g;
const PATH_ATTR = /#\[\s*path\s*=\s*(?:"([^"]*)"|'([^']*)')\s*\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([a-zA-Z_][a-zA-Z0-9_]*)/g;
const LOCAL_ROOTS = new Set(['crate', 'self', 'super']);
// Toolchain-shipped crates — never registry dependencies
const STD_ROOTS = new Set(['std', 'core', 'alloc', 'proc_macro', 'test']);

// Items that can be declared in the same file and `use`-imported locally
// (F-05b): `enum ZqxFlavor { A }` then `use ZqxFlavor as F;` is not a crate.
function buildItemDeclTest(root) {
  const safe = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b(?:enum|struct|union|trait|fn|type|const|static|mod)\\s+${safe}\\b`);
}

// Strip Rust comments and string literals while preserving length AND newlines.
// Every character in the input maps to exactly one character in the output:
// - newlines stay newlines
// - masked spans (comments, string literals, char literals) become spaces
// - lifetimes ('a, 'static) are copied verbatim (already length-preserving)
// This invariant lets us use match indices from cleanCode to slice sourceCode directly.
function stripCommentsAndStrings(code) {
  let out = '';
  let i = 0;
  const n = code.length;
  const blank = (from, to) => {
    for (let k = from; k < to; k++) {
      out += code[k] === '\n' ? '\n' : ' ';
    }
  };
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      // Line comment: blank everything up to (but not including) the newline
      const start = i;
      while (i < n && code[i] !== '\n') i++;
      blank(start, i);
      // The newline will be handled by the main loop on the next iteration
      continue;
    }
    if (ch === '/' && next === '*') {
      // Rust block comments NEST: /* a /* b */ c */ ends at the last `*/`, and
      // stopping at the first one left `use fake::X;` readable as real code.
      let j = i + 2;
      let depth = 1;
      while (j < n && depth > 0) {
        if (code[j] === '/' && code[j + 1] === '*') { depth++; j += 2; continue; }
        if (code[j] === '*' && code[j + 1] === '/') { depth--; j += 2; continue; }
        j++;
      }
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '"' || (ch === 'r' && (next === '"' || next === '#'))) {
      // raw strings: r"..." / r#"..."# — ordinary strings otherwise
      let start = i;
      let hashes = 0;
      if (ch === 'r') {
        i++;
        while (i < n && code[i] === '#') { hashes++; i++; }
        if (i < n && code[i] !== '"') { out += code.slice(start, i); continue; }
        // Step past the opening quote. Without this, indexOf('"', i) matched
        // the opener itself for hashless r"..." and blanked only `r"`, leaving
        // the body readable (it manufactured a crate AND swallowed the real use
        // that the phantom string then appeared to cover).
        i++;
      } else {
        i++;
      }
      const terminator = '"' + '#'.repeat(hashes);
      // An ordinary string ends at the first UNESCAPED quote: indexOf() alone
      // stopped the span at the `\"` inside "he said \"use fake::X;\"", leaving
      // the tail readable and manufacturing a fake package. Raw strings have no
      // escapes, so the terminator is authoritative there.
      let end;
      if (ch === 'r') {
        end = code.indexOf(terminator, i);
      } else {
        end = -1;
        for (let k = i; k < n; k++) {
          if (code[k] === '\\') { k++; continue; }
          if (code[k] === '"') { end = k; break; }
        }
      }
      const upto = end === -1 ? n : end + terminator.length;
      blank(start, upto);
      i = upto;
      continue;
    }
    if (ch === "'") {
      const c1 = next;
      if (c1 === '\\') {
        // char literal with escape: '\n', '\'', '\u{1F600}'
        const start = i;
        i += 2;
        while (i < n && code[i] !== "'" && code[i] !== '\n') i++;
        if (i < n && code[i] === "'") i++;
        blank(start, i);
        continue;
      }
      if (c1 !== undefined && /[a-zA-Z_]/.test(c1) && i + 2 < n && code[i + 2] === "'") {
        // plain char literal: 'x'
        const start = i;
        i += 3;
        blank(start, i);
        continue;
      }
      if (c1 !== undefined && /[a-zA-Z_]/.test(c1)) {
        // lifetime ('a, 'static) — copy verbatim, stay in code mode
        out += ch;
        i++;
        while (i < n && /[a-zA-Z0-9_]/.test(code[i])) { out += code[i]; i++; }
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function extractRustUses(sourceCode, filePath = '') {
  const packages = new Map();
  const cleanCode = stripCommentsAndStrings(sourceCode);
  if (cleanCode.length !== sourceCode.length) {
    throw new Error('stripCommentsAndStrings: length mismatch (cleanCode.length !== sourceCode.length)');
  }
  let scopedUseItems = null;

  // Compute brace depth at each position in cleanCode for P1-4 scope filtering.
  // Only `use` statements at brace depth 0 (file-level) contribute to scopedUseItems.
  const braceDepth = new Uint16Array(cleanCode.length + 1);
  let depth = 0;
  for (let i = 0; i < cleanCode.length; i++) {
    braceDepth[i] = depth;
    const ch = cleanCode[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth = Math.max(0, depth - 1);
  }
  braceDepth[cleanCode.length] = depth;

  for (const regex of [USE_PATH, EXTERN_CRATE]) {
    regex.lastIndex = 0;
    let match;
    // Names brought into scope by braced use lists (`use core::task::{ready,
    // Context, Poll}`) are types/items, not crates. A later `use Poll::Ready;`
    // roots its path at such an in-scope item — probing 'poll' on crates.io
    // is a false positive (tokio real-world case).
    if (!scopedUseItems) {
      scopedUseItems = new Set();
      // Collect terminal identifiers brought into scope by `use` statements
      // ONLY at brace depth 0 (file-level), and ONLY if they are type-like
      // (CamelCase: /^[A-Z][A-Za-z0-9_]*$/, per Rust naming convention for
      // types/traits/enums/structs). This avoids polluting scope with snake_case
      // crate/module names (tokio, serde, internal) or imports inside mod/fn bodies.
      const ANY_USE = /(?:^|[;\s}])(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/g;
      let bMatch;
      while ((bMatch = ANY_USE.exec(cleanCode)) !== null) {
        // Skip if this use statement starts inside a brace body (mod { }, fn { }, etc.)
        // The match begins on the separator (`}`, `;`, whitespace), so measure
        // depth at the `use` keyword itself: `}use a::B;` right after a block
        // would otherwise read the pre-pop depth 1 and drop a file-level import.
        // Bound the search to the part BEFORE the captured path: scanning the
        // whole match let a `use`-containing segment (`house::Qux`) win
        // lastIndexOf and land the probe inside the braced list.
        const prefix = bMatch[0].slice(0, bMatch[0].length - bMatch[1].length);
        const useIdx = prefix.lastIndexOf('use');
        const useAt = bMatch.index + (useIdx === -1 ? 0 : useIdx);
        if (braceDepth[useAt] !== 0) continue;
        const body = bMatch[1];
        if (!body.includes('::')) continue;
        const inner = body.replace(/[{}]/g, ',');
        for (const rawPart of inner.split(',')) {
          const part = rawPart.trim();
          if (!part || part === '*' || part === 'self') continue;
          const asIdx = part.search(/\s+as\s+/);
          if (asIdx !== -1) {
            const alias = part.slice(asIdx).replace(/^\s+as\s+/, '').trim();
            // Only collect alias if it's type-like (CamelCase)
            if (/^[A-Z][A-Za-z0-9_]*$/.test(alias)) scopedUseItems.add(alias);
          } else {
            const lastSeg = part.split('::').pop().trim();
            // Only collect if type-like (CamelCase)
            if (/^[A-Z][A-Za-z0-9_]*$/.test(lastSeg)) scopedUseItems.add(lastSeg);
          }
        }
      }
    }
    while ((match = regex.exec(cleanCode)) !== null) {
      const root = match[1];
      if (!root || LOCAL_ROOTS.has(root) || STD_ROOTS.has(root.toLowerCase())) continue;
      // Same-file item (F-05b): declared in this very file, imported by name.
      if (buildItemDeclTest(root).test(cleanCode)) continue;
      // In-scope item from a prior `use` path (e.g. `use crate::config::AudioFormat;` -> `use AudioFormat::*;`).
      if (scopedUseItems && scopedUseItems.has(root)) continue;

      const key = root.toLowerCase();
      if (key) {
        // Compute offset of the captured identifier (group 1) within sourceCode.
        // match.index points at the separator before 'use'; we need the start of match[1].
        const nameOffset = match.index + match[0].indexOf(match[1]);
        const lineNum = sourceCode.slice(0, nameOffset + 1).split('\n').length;
        const lineStart = sourceCode.lastIndexOf('\n', nameOffset) + 1;
        // Anchor `raw` at the start of THIS statement: skip the separator that
        // `match[0]` may begin with (`;`, `{`, `}`, whitespace) plus any further
        // separators/whitespace, then keep everything from there. Searching for
        // the last literal 'use' was wrong twice: `use house::Qux;` matched the
        // "use" inside "house" (raw came back as `::Qux;`), and `extern crate
        // serde;` has no 'use' at all (-1 sliced into the previous statement).
        // Keeping the whole prefix also retains attributes and `pub(crate)`.
        const prefixLen = match[0].length - match[1].length;
        let p = 0;
        while (p < prefixLen && /[;{}\s]/.test(match[0][p])) p++;
        // Only a separator run is skipped; if it consumed the whole prefix (an
        // attribute-only or malformed match) fall back to the prefix start.
        const stmtStart = match.index + (p < prefixLen ? p : 0);
        // End at the statement's own terminating `;`, read from the MASKED source so
        // a semicolon inside a trailing comment or string cannot extend it. This is
        // grammar-based: earlier it stopped at the first masked character anywhere
        // after the identifier, so `use serde::Serialize; let t = "x";` came back as
        // `use serde::Serialize; let t =` and a multiline import lost its `use`.
        let rawEnd = sourceCode.length;
        const semi = cleanCode.indexOf(';', stmtStart);
        if (semi !== -1) {
          rawEnd = semi + 1;
        } else {
          const nl = sourceCode.indexOf('\n', stmtStart);
          rawEnd = nl === -1 ? sourceCode.length : nl;
        }
        packages.set(packages.size, {
          name: root,
          ecosystem: 'cargo',
          file: filePath,
          line: lineNum,
          raw: sourceCode.slice(stmtStart, rawEnd).trim() || sourceCode.slice(lineStart, rawEnd).trim()
        });
      }
    }
  }

  // #[path = "..."] module declarations (F-14): emitted as UNKNOWN/WARN with
  // the raw target so the caller (which knows targetDir) can resolve the file
  // on disk; an existing target means the ref is purely local and is dropped.
  // Runs against the RAW source: the path value lives inside a string literal,
  // which stripCommentsAndStrings removes from cleanCode.
  PATH_ATTR.lastIndex = 0;
  let pMatch;
  while ((pMatch = PATH_ATTR.exec(sourceCode)) !== null) {
    const modName = pMatch[3];
    const relTarget = pMatch[1] ?? pMatch[2] ?? '';
    const lineStart = sourceCode.lastIndexOf('\n', pMatch.index) + 1;
    const lineEnd = sourceCode.indexOf('\n', pMatch.index);
    packages.set(packages.size, {
      name: `mod ${modName} (path = "${relTarget}")`,
      ecosystem: 'cargo',
      file: filePath,
      line: sourceCode.slice(0, pMatch.index + 1).split('\n').length,
      raw: sourceCode.slice(lineStart, lineEnd === -1 ? sourceCode.length : lineEnd).trim(),
      status: 'UNKNOWN',
      risk: 'WARN',
      exists: null,
      pathTarget: relTarget,
      modName,
      message: `Unresolvable Rust #[path] module: target file '${relTarget}' was not found in the scanned tree`
    });
  }

  // Detect Rust macro-generated use or mod declarations
  const RUST_MACRO_USE = /(?:^|[;\s}])(?:pub\s+)?(?:use|mod)\s+([a-zA-Z_][a-zA-Z0-9_]*!\s*[\(\{\[])/g;
  let mMatch;
  while ((mMatch = RUST_MACRO_USE.exec(cleanCode)) !== null) {
    // mMatch.index points at the separator; compute offset of captured group (includes trailing !)
    const nameOffset = mMatch.index + mMatch[0].indexOf(mMatch[1]);
    const lineStart = sourceCode.lastIndexOf('\n', nameOffset) + 1;
    const lineEnd = sourceCode.indexOf('\n', nameOffset);
    packages.set(packages.size, {
      name: mMatch[1].trim(),
      ecosystem: 'cargo',
      file: filePath,
      line: sourceCode.slice(0, nameOffset + 1).split('\n').length,
      raw: sourceCode.slice(lineStart, lineEnd === -1 ? sourceCode.length : lineEnd).trim(),
      status: 'UNKNOWN',
      risk: 'WARN',
      exists: null,
      message: `Macro-generated module or import path: ${mMatch[1].trim()}`
    });
  }

  return Array.from(packages.values());
}

// Sibling-file module declarations (`mod zqxhelper;` -> zqxhelper.rs next to
// the declaring file). Exported so the scanner can resolve them against the
// real targetDir; the extractor alone does not know the project root.
export function collectRustModDeclarations(sourceCode) {
  const declared = new Set();
  const MOD_DECL = /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:#[^\n]*\r?\n[ \t]*)?mod\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;/gm;
  let m;
  while ((m = MOD_DECL.exec(sourceCode)) !== null) declared.add(m[1].toLowerCase());
  return declared;
}

// Resolve a cargo reference against the declaring file's directory.
// Returns true when the name resolves to a local Rust module on disk.
export function isLocalRustModule(ref, targetDir) {
  if (!ref.file) return false;
  const base = path.dirname(path.resolve(targetDir, ref.file));
  return (
    existsSync(path.join(base, `${ref.name}.rs`)) ||
    existsSync(path.join(base, ref.name, 'mod.rs')) ||
    existsSync(path.join(base, ref.name))
  );
}
