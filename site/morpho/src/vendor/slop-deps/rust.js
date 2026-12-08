// Rust source extraction: `use` paths and `extern crate` declarations.
// Local paths (crate::, self::, super::) never reference registry crates.

import path from 'path';
import { existsSync } from 'fs';

const USE_PATH = /(?:^|[;\s}])(?:pub(?:\([^)]*\))?\s+)?use\s+([a-zA-Z_][a-zA-Z0-9_]*)/g;
const EXTERN_CRATE = /(?:^|[;\s}])(?:#\[[^\]]*\]\s*)?(?:pub\s+)?extern\s+crate\s+([a-zA-Z_][a-zA-Z0-9_]*)/g;
const PATH_ATTR = /#\[\s*path\s*=\s*(?:"([^"]*)"|'([^']*)')\s*\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([a-zA-Z_][a-zA-Z0-9_]*)/g;
const LOCAL_ROOTS = new Set(['crate', 'self', 'super']);
// Toolchain-shipped crates — never registry dependencies
const STD_ROOTS = new Set(['std', 'core', 'alloc', 'proc_macro', 'test', 'bench']);

// Items that can be declared in the same file and `use`-imported locally
// (F-05b): `enum ZqxFlavor { A }` then `use ZqxFlavor as F;` is not a crate.
function buildItemDeclTest(root) {
  const safe = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b(?:enum|struct|union|trait|fn|type|const|static|mod)\\s+${safe}\\b`);
}

// Strip Rust comments and string literals while preserving newlines. English
// prose inside `//`/`//!`/`/* */` comments ("use them", "crates that ...") and
// inside string literals ("cannot use JSPI") is not code; a bare `use <word>`
// there must not become a registry probe (F-06 / F-06b). Lifetimes (`&'a`)
// are kept in code mode so an unmatched apostrophe cannot swallow a line.
function stripCommentsAndStrings(code) {
  let out = '';
  let i = 0;
  const n = code.length;
  const blankLineRuns = [];
  const blank = (from, to) => {
    for (let k = from; k < to; k++) {
      if (code[k] === '\n') out += '\n';
    }
  };
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      const upto = end === -1 ? n : end + 2;
      blank(i, upto);
      i = upto;
      continue;
    }
    if (ch === '"' || ch === 'r' && (next === '"' || next === '#')) {
      // raw strings: r"..." / r#"..."# — ordinary strings otherwise
      let start = i;
      let hashes = 0;
      if (ch === 'r') {
        i++;
        while (code[i] === '#') { hashes++; i++; }
        if (code[i] !== '"') { out += code.slice(start, i); continue; }
      } else {
        i++;
      }
      const terminator = '"' + '#'.repeat(hashes);
      const end = code.indexOf(terminator, i + 1);
      const upto = end === -1 ? n : end + terminator.length;
      blank(start, upto);
      i = upto;
      continue;
    }
    if (ch === "'") {
      const c1 = next;
      if (c1 === '\\') {
        // char literal with escape: '\n', '\'', '\u{1F600}'
        i += 2;
        while (i < n && code[i] !== "'" && code[i] !== '\n') i++;
        if (code[i] === "'") i++;
        out += ' ';
        continue;
      }
      if (c1 !== undefined && /[a-zA-Z_]/.test(c1) && code[i + 2] === "'") {
        // plain char literal: 'x'
        i += 3;
        out += ' ';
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
  let scopedUseItems = null;

  for (const regex of [USE_PATH, EXTERN_CRATE]) {
    regex.lastIndex = 0;
    let match;
    // Names brought into scope by braced use lists (`use core::task::{ready,
    // Context, Poll}`) are types/items, not crates. A later `use Poll::Ready;`
    // roots its path at such an in-scope item — probing 'poll' on crates.io
    // is a false positive (tokio real-world case).
    if (!scopedUseItems) {
      scopedUseItems = new Set();
      const BRACED_USE = /use\s+[a-zA-Z_][\w]*::(?:[a-zA-Z_][\w]*::)*\{([^}]*)\}/g;
      let bMatch;
      while ((bMatch = BRACED_USE.exec(cleanCode)) !== null) {
        for (const item of bMatch[1].split(',')) {
          const ident = item.trim().split(/[\s:]+/)[0];
          if (ident) scopedUseItems.add(ident);
        }
      }
    }
    while ((match = regex.exec(cleanCode)) !== null) {
      const root = match[1];
      if (!root || LOCAL_ROOTS.has(root) || STD_ROOTS.has(root.toLowerCase())) continue;
      // Same-file item (F-05b): declared in this very file, imported by name.
      if (buildItemDeclTest(root).test(cleanCode)) continue;
      // In-scope item from a braced use list (tokio `use Poll::Ready;` case).
      if (scopedUseItems && scopedUseItems.has(root)) continue;

      const key = root.toLowerCase();
      if (key) {
        const lineStart = sourceCode.lastIndexOf('\n', match.index) + 1;
        const lineEnd = sourceCode.indexOf('\n', match.index);
        packages.set(packages.size, {
          name: root,
          ecosystem: 'cargo',
          file: filePath,
          line: sourceCode.slice(0, match.index + 1).split('\n').length,
          raw: sourceCode.slice(lineStart, lineEnd === -1 ? sourceCode.length : lineEnd).trim()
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
    const lineStart = sourceCode.lastIndexOf('\n', mMatch.index) + 1;
    const lineEnd = sourceCode.indexOf('\n', mMatch.index);
    packages.set(packages.size, {
      name: mMatch[1].trim(),
      ecosystem: 'cargo',
      file: filePath,
      line: sourceCode.slice(0, mMatch.index + 1).split('\n').length,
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
export function isLocalRustModule(ref, targetDir, declaredMods) {
  if (!ref.file) return false;
  const base = path.dirname(path.resolve(targetDir, ref.file));
  const lower = ref.name.toLowerCase();
  if (declaredMods && declaredMods.has(lower)) return true;
  return (
    existsSync(path.join(base, `${ref.name}.rs`)) ||
    existsSync(path.join(base, ref.name, 'mod.rs')) ||
    existsSync(path.join(base, ref.name))
  );
}
