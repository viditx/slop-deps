function cleanPackageName(specifier) {
  if (!specifier) return null;
  let trimmed = specifier.trim();

  // Strip query parameters and hash fragments (e.g. 'three?raw', 'pkg?worker', 'file.wasm?init')
  const qIdx = trimmed.search(/[?#]/);
  if (qIdx !== -1) {
    trimmed = trimmed.slice(0, qIdx).trim();
  }

  if (!trimmed) return null;

  // Ignore relative and path aliases
  if (
    trimmed.startsWith('.') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    trimmed.startsWith('~~') || // Nuxt root alias
    trimmed.startsWith('#') ||
    trimmed.startsWith('@/') ||
    trimmed.startsWith('@@') || // Nuxt root alias
    trimmed.startsWith('$')     // SvelteKit $app, $lib, $env
  ) {
    return null;
  }

  // Handle Deno/Bun/Node 'npm:' specifier prefix: npm:pkg@^1.0.0 or npm:@org/pkg@^1.0.0
  if (trimmed.startsWith('npm:')) {
    trimmed = trimmed.slice(4).trim();
    if (trimmed.startsWith('@')) {
      const parts = trimmed.split('/');
      if (parts.length >= 2) {
        const pkgPart = parts[1].split('@')[0];
        return `${parts[0]}/${pkgPart}`;
      }
    } else {
      return trimmed.split('/')[0].split('@')[0];
    }
  }

  // URL / virtual-scheme imports (https:, http:, data:, bun:, jsr:, astro:, etc.) are not registry packages
  if (/^[a-zA-Z][\w+.-]*:/.test(trimmed) && !trimmed.startsWith('node:')) {
    return null;
  }

  // Handle scoped packages: @org/pkg/sub -> @org/pkg
  if (trimmed.startsWith('@')) {
    const parts = trimmed.split('/');
    if (parts.length >= 2 && parts[1].trim()) {
      return `${parts[0]}/${parts[1]}`;
    }
    return null;
  }

  // Handle regular packages: lodash/merge -> lodash
  return trimmed.split('/')[0];
}

function isLocalOrUrlDynamic(spec) {
  const s = spec.replace(/^[`'"]+|[`'"]+$/g, '').trim();
  return /^(?:\.\.?\/|\/|(?!npm:)[a-zA-Z][\w+.-]*:)/.test(s);
}

const PH_START = '\uE000';
const PH_END = '\uE001';

// A JSX closing tag (`</div>`, `</>`, `</Foo.Bar >`) is not a regex literal even
// though `<` is an operator, so `isRegexStart` alone would claim it and the
// regex branch would blank the rest of the line. The name must be followed by
// `>`, whitespace or EOF, which keeps minified `a</re/.test(x)` a regex.
function isJsxClosingTag(code, i) {
  if (code[i] !== '/' || code[i - 1] !== '<') return false;
  let j = i + 1;
  while (j < code.length && /[a-zA-Z0-9_$.:-]/.test(code[j])) j++;
  const next = code[j];
  return next === undefined || next === '>' || /\s/.test(next);
}

function isRegexStart(code, i) {
  let j = i - 1;
  while (j >= 0) {
    if (/\s/.test(code[j])) {
      j--;
      continue;
    }
    // Skip block comments /* ... */
    if (j >= 1 && code[j] === '/' && code[j - 1] === '*') {
      const start = code.lastIndexOf('/*', j - 2);
      if (start !== -1) {
        j = start - 1;
        continue;
      }
    }
    // Skip line comments // ...
    const lineStart = code.lastIndexOf('\n', j);
    const commentIdx = code.indexOf('//', lineStart + 1);
    if (commentIdx !== -1 && commentIdx <= j) {
      j = lineStart;
      continue;
    }
    break;
  }
  if (j < 0) return true;
  const prev = code[j];
  if (/[=,;:(\[{!&|?+\-*%^~<>]/.test(prev)) return true;
  let wordEnd = j;
  while (j >= 0 && /[a-zA-Z0-9_$]/.test(code[j])) j--;
  const word = code.slice(j + 1, wordEnd + 1);
  return /^(?:return|case|throw|yield|await|typeof|void|delete|instanceof|in|of)$/.test(word);
}

// Mask string literal contents so import patterns never see text inside
// strings ("const s = \"import x from 'y'\"") while keeping quoted specifiers
// recoverable via placeholders. Newlines inside strings are re-emitted after
// the placeholder so line numbers of following code stay accurate.
function maskStrings(code) {
  const strings = [];
  let out = '';
  let i = 0;
  let str = null;
  const templateStack = [];

  // JSX-aware lexing: inside element TEXT, quotes and comment markers are
  // literal content ("Don't", "https://x"), so the JS lexer must not start a
  // string or comment from them (a swallowed quote erases every import after
  // it on the line). Tag attribute values still mask normally.
  const jsx = { tags: [], mode: 'code', exprDepth: 0, exprReturn: 'code' };

  const jsxTryCloseTag = (pos) => {
    // at code[pos] === '<' with '</' following
    let j = pos + 2;
    if (code[j] === '>') return { name: '', end: j + 1 }; // fragment </> 
    while (j < code.length && /[a-zA-Z0-9_.:-]/.test(code[j])) j++;
    const name = code.slice(pos + 2, j);
    if (!name || !/^[a-zA-Z]/.test(name)) return null;
    while (j < code.length && /\s/.test(code[j])) j++;
    if (code[j] !== '>') return null;
    return { name: name.toLowerCase(), end: j + 1 };
  };

  while (i < code.length) {
    const ch = code[i];

    if (str) {
      if (ch === '\\') {
        strings[strings.length - 1] += ch + (code[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (str === '`' && ch === '$' && code[i + 1] === '{') {
        templateStack.push({ braceDepth: 1 });
        out += '\n'.repeat((strings[strings.length - 1].match(/\n/g) || []).length);
        out += '${';
        str = null;
        i += 2;
        continue;
      }
      if (ch === str) {
        out += '\n'.repeat((strings[strings.length - 1].match(/\n/g) || []).length) + ch;
        str = null;
        i++;
        continue;
      }
      strings[strings.length - 1] += ch;
      i++;
      continue;
    }

    if (templateStack.length > 0) {
      if (ch === '{') {
        templateStack[templateStack.length - 1].braceDepth++;
      } else if (ch === '}') {
        templateStack[templateStack.length - 1].braceDepth--;
        if (templateStack[templateStack.length - 1].braceDepth === 0) {
          templateStack.pop();
          out += '}';
          str = '`';
          strings.push('');
          out += PH_START + (strings.length - 1) + PH_END;
          i++;
          continue;
        }
      }
    }

    // ---- JSX state machine (runs only when not inside a JS string) ----
    if (jsx.mode === 'text') {
      if (ch === '<') {
        if (code.startsWith('</', i)) {
          const c = jsxTryCloseTag(i);
          if (c) {
            const top = jsx.tags[jsx.tags.length - 1];
            if (!c.name || top === c.name) {
              jsx.tags.pop();
              if (jsx.tags.length === 0) jsx.mode = 'code';
            }
            i = c.end;
            continue;
          }
          i++;
          continue;
        }
        let j = i + 1;
        let nameEnd = j;
        while (nameEnd < code.length && /[a-zA-Z0-9_.:-]/.test(code[nameEnd])) nameEnd++;
        const name = code.slice(j, nameEnd);
        if (name && /^[a-zA-Z]/.test(name)) {
          jsx.tags.push(name.toLowerCase());
          jsx.mode = 'tag';
          i = nameEnd;
          continue;
        }
        out += ch;
        i++;
        continue;
      }
      if (ch === '{') {
        jsx.exprDepth = 1;
        jsx.exprReturn = 'text';
        jsx.mode = 'expr';
        i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    if (jsx.mode === 'tag') {
      if (ch === '>') {
        if (code[i - 1] === '/') {
          jsx.tags.pop();
          if (jsx.tags.length === 0) jsx.mode = 'code';
        } else {
          jsx.mode = 'text';
        }
        i++;
        continue;
      }
      if (ch === '{') {
        jsx.exprDepth = 1;
        jsx.exprReturn = 'tag';
        jsx.mode = 'expr';
        i++;
        continue;
      }
      // attribute text / quoted values fall through to normal JS lexing
    }

    if (jsx.mode === 'expr') {
      if (ch === '{') {
        jsx.exprDepth++;
      } else if (ch === '}') {
        jsx.exprDepth--;
        if (jsx.exprDepth === 0) {
          jsx.mode = jsx.exprReturn;
          i++;
          continue;
        }
      }
      // otherwise fall through to normal JS lexing
    }

    if (jsx.mode === 'code' && ch === '<') {
      const prev = i > 0 ? code[i - 1] : ' ';
      if (!/[a-zA-Z0-9_$]/.test(prev)) {
        let nameEnd = i + 1;
        while (nameEnd < code.length && /[a-zA-Z0-9_.:-]/.test(code[nameEnd])) nameEnd++;
        const name = code.slice(i + 1, nameEnd);
        if (name && /^[a-zA-Z]/.test(name)) {
          // scan-then-commit: find the tag header's '>', reject generics like <T>(v: T) =>
          let k = nameEnd;
          let exprD = 0;
          let valid = false;
          let selfClose = false;
          while (k < code.length) {
            const t = code[k];
            if (t === '{') exprD++;
            else if (t === '}') { if (exprD > 0) exprD--; }
            else if (exprD === 0) {
              if (/[;?()[\]+*%]/.test(t)) break;
              if (t === '>') { selfClose = code[k - 1] === '/'; valid = true; break; }
            }
            k++;
          }
          if (valid) {
            if (selfClose) {
              i = k + 1;
              continue;
            }
            let after = k + 1;
            while (after < code.length && /\s/.test(code[after])) after++;
            if (code[after] !== '(' && code[after] !== ',') {
              jsx.tags.push(name.toLowerCase());
              jsx.mode = 'tag';
              i = nameEnd;
              continue;
            }
          }
        }
      }
      // not a tag: fall through to default handling below
    }

    if (ch === '/' && code[i + 1] === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? code.length : end + 2;
      const nlCount = (code.slice(i, stop).match(/\n/g) || []).length;
      out += nlCount > 0 ? '\n'.repeat(nlCount) : ' ';
      i = stop;
      continue;
    }

    // Handle regex literals so quotes inside regex character classes (e.g. /['"]/) never trigger string mode,
    // braces inside regexes (e.g. /[{]/ or /\{/) never corrupt block brace counter, and patterns inside regexes
    // never match dynamic import/require lexers
    if (ch === '/' && !isJsxClosingTag(code, i) && isRegexStart(code, i)) {
      // Scan-then-commit: a candidate that never closes on this line is a
      // division operator or a JSX closing tag, never a regex literal. Blanking
      // while scanning (the old behaviour) erased every import on the rest of
      // the line whenever the candidate stayed open.
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < code.length) {
        const rCh = code[j];
        if (rCh === '\\') {
          if (code[j + 1] === '\n') break;
          j += 2;
          continue;
        }
        if (rCh === '\n') break;
        if (rCh === '[') inClass = true;
        else if (rCh === ']' && inClass) inClass = false;
        else if (rCh === '/' && !inClass) { closed = true; break; }
        j++;
      }
      if (closed) {
        out += ' '.repeat(j - i + 1);
        i = j + 1;
        while (i < code.length && /[a-z]/i.test(code[i])) {
          out += code[i];
          i++;
        }
        continue;
      }
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      str = ch;
      strings.push('');
      out += ch + PH_START + (strings.length - 1) + PH_END;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return { masked: out, strings };
}

function resolveConcat(expr, strings) {
  const parts = [];
  const re = /['"`]([^'"`]+)['"`]/g;
  let m;
  while ((m = re.exec(expr)) !== null) {
    const raw = m[1].replace(new RegExp(PH_START + '(\\d+)' + PH_END, 'g'), (_, i) => strings[+i] ?? '');
    parts.push(raw);
  }
  return parts.join('');
}

function unmask(text, strings) {
  return text.replace(new RegExp(PH_START + '(\\d+)' + PH_END, 'g'), (_, i) => strings[+i] ?? '');
}

// Split masked source on top-level commas. Masking already removed string
// contents (commas/brackets inside literals are gone), so a plain depth +
// quote scan is exact here where it would not be on raw source.
function splitTopLevelCommas(maskedExpr) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let quote = null;
  for (let i = 0; i < maskedExpr.length; i++) {
    const ch = maskedExpr[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') { if (depth > 0) depth--; }
    else if (ch === ',' && depth === 0) {
      parts.push(maskedExpr.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(maskedExpr.slice(start));
  return parts;
}

function literalStringValue(expr) {
  const e = (expr || '').trim();
  if (e.length < 2) return null;
  const q = e[0];
  if ((q === "'" || q === '"' || q === '`') && e[e.length - 1] === q) {
    const inner = e.slice(1, -1);
    if (q === '`' && inner.includes('${')) return null;
    if (inner.replace(/\\./g, '').includes(q)) return null;
    return inner;
  }
  return null;
}

function isStaticLiteralConcat(expr) {
  if (!expr || !expr.includes('+')) return false;
  const parts = expr.split('+');
  return parts.length > 1 && parts.every((part) => literalStringValue(part.trim()) !== null);
}

// True reserved words can never be a bare specifier variable: `new URL(...)`,
// `typeof x`, `await import(...)` expressions start with an operator, not a
// name. Naming the operator as a "package" (`new` ×12 in one real repo) is
// pure noise. Contextual identifiers (`of`, `async`, `from`) stay allowed.
const JS_RESERVED = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally',
  'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null',
  'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var',
  'void', 'while', 'with', 'yield'
]);

function leadingIdentifierChain(expr) {
  const m = (expr || '').trim().match(/^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*/);
  if (!m) return null;
  const chain = m[0].replace(/\s+/g, '');
  if (JS_RESERVED.has(chain.split('.')[0])) return null;
  return chain;
}

// A DYNAMIC finding's name is read as a package name: never raw source text.
// Cut template interpolation, then keep only a bare specifier / dotted token.
function sanitizeDynamicName(candidate) {
  if (!candidate) return null;
  let s = String(candidate).trim();
  const tplIdx = s.indexOf('${');
  if (tplIdx !== -1) s = s.slice(0, tplIdx);
  s = s.replace(/^['"`]+|['"`]+$/g, '').trim();
  if (!s) return null;
  if (/[(){}[\]<>"'`\s,;+]/.test(s)) {
    const m = s.match(/[A-Za-z0-9@][A-Za-z0-9@._\/:-]*/);
    if (!m) return null;
    s = m[0];
  }
  if (!s || s === '.' || s === '..') return null;
  if (JS_RESERVED.has(s.split('.')[0])) return null;
  return s;
}

// Derive the display name for one unresolvable specifier expression (masked
// space, so commas inside literals cannot split an argument). Returns null
// when the expression is purely local or already pattern-resolved elsewhere.
function dynamicNameFromMasked(maskedExpr, strings) {
  const exprMasked = (maskedExpr || '').trim();
  if (!exprMasked) return null;
  const expr = unmask(exprMasked, strings).trim();
  if (!expr) return null;

  if (expr.includes('${')) {
    const prefix = sanitizeDynamicName(expr.split('${')[0].replace(/^`+/, ''));
    if (prefix) return prefix;
    const inner = expr.match(/\$\{([^}]*)\}/);
    if (inner) {
      const chain = leadingIdentifierChain(inner[1].trim());
      if (chain) return chain;
      return sanitizeDynamicName(inner[1].trim());
    }
    return null;
  }

  const lit = literalStringValue(expr);
  if (lit !== null) return lit;

  if (expr.includes('+')) {
    const firstPart = expr.split('+')[0].trim();
    const partLit = literalStringValue(firstPart);
    if (partLit !== null) return partLit;
    const partChain = leadingIdentifierChain(firstPart);
    if (partChain) return partChain;
    return sanitizeDynamicName(firstPart);
  }

  const callMatch = exprMasked.match(/^([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/);
  if (callMatch) {
    const callee = callMatch[1].replace(/\s+/g, '');
    // Nested require/import specifiers are already captured as clean
    // findings by the pattern pass; re-emitting them as DYNAMIC duplicates.
    if (callee === 'require' || callee.startsWith('require.') || callee === 'import' || callee.startsWith('import.')) {
      return null;
    }
    const openIdx = exprMasked.indexOf('(', callMatch[1].length);
    let depth = 0;
    let closeIdx = -1;
    let quote = null;
    for (let i = openIdx; i < exprMasked.length; i++) {
      const ch = exprMasked[i];
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') {
        depth--;
        if (depth === 0) { closeIdx = i; break; }
      }
    }
    if (closeIdx !== -1) {
      const innerMasked = exprMasked.slice(openIdx + 1, closeIdx).trim();
      if (innerMasked) {
        let sawLiteral = false;
        for (const piece of splitTopLevelCommas(innerMasked)) {
          const pieceUnmasked = unmask(piece, strings).trim();
          const pieceChain = leadingIdentifierChain(pieceUnmasked);
          if (pieceChain === 'require' || (pieceChain && pieceChain.startsWith('require.')) ||
              pieceChain === 'import' || (pieceChain && pieceChain.startsWith('import.'))) {
            continue;
          }
          const pieceLit = literalStringValue(pieceUnmasked);
          if (pieceLit !== null && pieceLit) {
            sawLiteral = true;
            if (!isLocalOrUrlDynamic(pieceLit)) return pieceLit;
            continue;
          }
          if (isStaticLiteralConcat(pieceUnmasked)) {
            sawLiteral = true;
            const joined = resolveConcat(pieceUnmasked, strings).trim();
            if (joined && !isLocalOrUrlDynamic(joined)) return joined;
          }
        }
        // Materialised purely from local path literals: no registry signal.
        if (sawLiteral) return null;
      }
    }
    // A member access on the call RESULT (`makeUrl(x).href`, `resolve(y)?.href`)
    // means the specifier is a property of the returned object — a URL/file
    // value, never the callee's name. Naming the callee as the package
    // (`pathToFileURL` ×31 in one real repo) manufactures a fake finding.
    if (/^\??\./.test(exprMasked.slice(closeIdx + 1).trim())) return null;
    return callee;
  }

  const chain = leadingIdentifierChain(expr);
  if (chain) return chain;
  return sanitizeDynamicName(expr);
}

const TS_PRIMITIVES = new Set([
  'void', 'string', 'number', 'boolean', 'any', 'never', 'unknown', 'symbol', 'bigint', 'object'
]);

// Single-pass evaluation of "is this regex match inside a JSX element or a
// nested block?" for every match in a file. The previous per-match scan was
// O(file × matches) — pathological on large/minified bundles (a red-team
// perf-DoS vector). This walks the file exactly once, snapshots the analyzer
// state at each match index, and returns verdict-identical results (proven
// by differential testing against the original per-match implementation).
function buildJsxContexts(code, matchIndices) {
  const pending = [...new Set(matchIndices)]
    .filter((ix) => Number.isInteger(ix) && ix >= 0 && ix <= code.length)
    .sort((a, b) => a - b);
  const snapshots = new Map();
  let pi = 0;

  let outerBraceDepth = 0;   // braces seen outside any tag scan (block depth)
  const openTags = [];       // completed, still-open JSX tag names
  const rawBraceStack = [];  // positions of currently-open braces, any mode
  let lastTagEnd = 0;

  const takeSnapshot = (idx) => {
    const lastOpen = openTags.length ? openTags[openTags.length - 1] : null;
    // Net open-brace count in [lastTagEnd, idx) — a positional stack gives the
    // same answer as the original's raw re-scan of that window.
    let exprAfterTag = 0;
    for (let k = rawBraceStack.length - 1; k >= 0 && rawBraceStack[k] >= lastTagEnd; k--) exprAfterTag++;
    snapshots.set(idx, { braceDepth: outerBraceDepth, lastOpen, exprAfterTag });
  };
  const flushUpTo = (pos) => {
    while (pi < pending.length && pending[pi] <= pos) takeSnapshot(pending[pi++]);
  };

  let i = 0;
  while (i < code.length) {
    flushUpTo(i);
    const ch = code[i];

    if (ch === '{') {
      outerBraceDepth++;
      rawBraceStack.push(i);
      i++;
      continue;
    }
    if (ch === '}') {
      if (outerBraceDepth > 0) outerBraceDepth--;
      if (rawBraceStack.length) rawBraceStack.pop();
      i++;
      continue;
    }

    if (ch === '<') {
      const prev = i > 0 ? code[i - 1] : ' ';
      const isClose = code[i + 1] === '/';
      // JSX text legitimately ends right before a close tag (`hi</p>`), so an
      // alphanumeric prev only disqualifies OPEN tags (the `a < b` comparison
      // case). A close tag after an identifier must still be processed or the
      // element never pops and every later import looks JSX-textual.
      if (!isClose && /[a-zA-Z0-9_$]/.test(prev)) { i++; continue; }

      const nameStart = isClose ? i + 2 : i + 1;
      let nameEnd = nameStart;
      while (nameEnd < code.length && /[a-zA-Z0-9_.:-]/.test(code[nameEnd])) nameEnd++;
      const tagName = code.slice(nameStart, nameEnd);
      if (!tagName || !/^[a-zA-Z]/.test(tagName) || TS_PRIMITIVES.has(tagName.toLowerCase())) { i++; continue; }

      // Tag names contain no braces: every index up to nameEnd - 1 saw the
      // same frozen state, so one flush covers them all.
      flushUpTo(nameEnd - 1);

      const rawBracesBeforeScan = rawBraceStack.slice();
      let j = nameEnd;
      let exprDepth = 0;
      let isSelfClose = false;
      let isInvalid = false;
      while (j < code.length) {
        flushUpTo(j);
        const tCh = code[j];
        if (tCh === '{') {
          exprDepth++;
          rawBraceStack.push(j);
        } else if (tCh === '}') {
          if (exprDepth > 0) exprDepth--;
          if (rawBraceStack.length) rawBraceStack.pop();
        } else if (exprDepth === 0) {
          // In JSX attributes, ;, ?, (, ), [, ], +, *, % outside { } indicate JS code (not a tag)
          if (/[;?\(\)\[\]+*%]/.test(tCh)) { isInvalid = true; break; }
          if (tCh === '>') {
            if (code[j - 1] === '/') isSelfClose = true;
            break;
          }
        }
        j++;
      }

      // Invalid or unterminated tags are re-scanned as plain code from
      // nameStart (exactly like the original). Brace mutations made during
      // this scan must be rolled back first — the re-scan re-counts them.
      if (isInvalid || j >= code.length) {
        rawBraceStack.length = 0;
        rawBraceStack.push(...rawBracesBeforeScan);
        i = isInvalid ? nameStart : j;
        continue;
      }

      // Generic arrow function or type parameter, e.g. <T>(v: T) => ...
      // (original skips the lastTagEnd/push bookkeeping for these)
      if (!isSelfClose && !isClose) {
        let afterGt = j + 1;
        while (afterGt < code.length && /\s/.test(code[afterGt])) afterGt++;
        if (code[afterGt] === '(' || code[afterGt] === ',') {
          rawBraceStack.length = 0;
          rawBraceStack.push(...rawBracesBeforeScan);
          i = nameStart;
          continue;
        }
      }

      // Snapshots at indices <= j must NOT see this tag as closed; from j+1
      // on, it is (mirrors the original's j < matchIndex bound).
      flushUpTo(j);
      lastTagEnd = j + 1;

      if (isSelfClose) { flushUpTo(j + 1); i = j + 1; continue; }
      if (isClose) {
        if (openTags.length > 0 && openTags[openTags.length - 1] === tagName) openTags.pop();
      } else {
        openTags.push(tagName);
      }
      flushUpTo(j + 1);
      i = j + 1;
      continue;
    }

    i++;
  }
  flushUpTo(code.length);
  return snapshots;
}

// Decision function, identical to the original's per-match logic, evaluated
// against a snapshot taken by buildJsxContexts.
function isInsideJsxOrBlockFromSnapshot(snap, isStatic) {
  if (isStatic && snap.braceDepth > 0) return true;
  if (snap.lastOpen && snap.lastOpen.toLowerCase() !== 'script') {
    // If inside an active embedded expression brace { ... } after the tag
    // opened, it is executable JS code!
    return snap.exprAfterTag > 0 ? false : true;
  }
  return false;
}

// Patterns run over the whole masked file, so multi-line statements match.
const PATTERNS = [
  // 0: import/export ... from 'pkg' (handles standard, type, namespace, and minified without space)
  /(?:^|[;\s}])(?:import|export)(?:\s+(?:type\s+)?(?:[\w$]+(?:\s*,\s*(?:\{[^{}]*\}|\*\s*as\s+[\w$]+))?|\*\s*(?:as\s+[\w$]+)?|\{[^{}]*\})|\s*(?:type\s*)?(?:\{[^{}]*\}|\*\s*(?:as\s+[\w$]+)?))\s*from\s*['"]([^'"]+)['"]/g,
  // 1: side-effect import: import 'pkg'
  /(?:^|[;\s])import\s*['"]([^'"]+)['"]/g,
  // 2: require('pkg') and require.resolve('pkg', ...) in any expression position
  /(?:^|[^\w.$])require(?:\.resolve)?\s*\(\s*['"`]([^'"`]+)['"`]\s*[,)]/g,
  // 3: dynamic import: import('pkg', ...) and import.meta.resolve('pkg', ...)
  /\bimport(?:\.meta\.resolve)?\s*\(\s*['"`]([^'"`]+)['"`]\s*[,)]/g,
  // 4: test framework module mocks: jest.mock('pkg'), vi.mock('pkg'), etc.
  /(?:^|[^\w.$])(?:jest|vi)\.(?:mock|requireActual|requireMock|importActual)\s*\(\s*['"`]([^'"`]+)['"`]\s*[,)]/g,
  // 5: static concatenated strings in dynamic import/require: import('a' + 'b')
  /(?:^|[^\w.$])(?:import(?:\.meta\.resolve)?|require(?:\.resolve)?)\s*\(\s*((?:['"`][^'"`]+['"`]\s*\+\s*)+['"`][^'"`]+['"`])\s*[,)]/g,
  // 6: createRequire(import.meta.url)('pkg') — CJS require from ESM (#42)
  /(?:^|[^\w.$])createRequire\s*\([^()]*\)\s*\(\s*['"`]([^'"`]+)['"`]\s*[,)]/g
];

function getLineNumber(newlineOffsets, target) {
  let low = 0;
  let high = newlineOffsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (newlineOffsets[mid] < target) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low + 1;
}

export function extractJsImports(sourceCode, filePath = '') {
  const packages = new Map();
  const { masked, strings } = maskStrings(sourceCode);

  const newlineOffsets = [];
  let pos = masked.indexOf('\n');
  while (pos !== -1) {
    newlineOffsets.push(pos);
    pos = masked.indexOf('\n', pos + 1);
  }

  // Collect every regex match first, then evaluate all JSX/block contexts in
  // ONE pass over the file (O(file) instead of O(file × matches)).
  const allMatches = [];
  for (let pIdx = 0; pIdx < PATTERNS.length; pIdx++) {
    const regex = PATTERNS[pIdx];
    const isStatic = pIdx < 2;
    const isConcat = pIdx === 5;
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(masked)) !== null) {
      // Whole-statement type imports (`import type ... from`, `export type`)
      // resolve through `@types/<name>`, not the runtime registry — flag them
      // so verification can probe the declarations package. A default binding
      // literally named `type` (`import type from 'pkg'`) is NOT type-only.
      const typeOnly = pIdx === 0
        && /(?:^|[^\w$])(?:import|export)\s+type(?=[\s*{])/.test(match[0])
        && !/(?:import|export)\s+type\s+from\b/.test(match[0]);
      allMatches.push({ index: match.index, spec: match[1], isStatic, isConcat, typeOnly });
    }
  }

  // Triple-slash reference directives live in comments, which masking erases
  // — scan the raw source for them (#42)
  const tsRefRe = /\/\/\/\s*<reference\s+types\s*=\s*["']([^"']+)["']/g;
  let tsRef;
  while ((tsRef = tsRefRe.exec(sourceCode)) !== null) {
    const spec = tsRef[1];
    const idx = tsRef.index;
    allMatches.push({
      index: idx,
      spec,
      isStatic: false,
      isConcat: false,
      typeOnly: true,
      lineOverride: sourceCode.slice(0, idx).split('\n').length
    });
  }
  const contexts = buildJsxContexts(masked, allMatches.map((m) => m.index));
  const seenDynamicParens = new Set();

  for (const m of allMatches) {
    const snap = contexts.get(m.index);
    if (snap && isInsideJsxOrBlockFromSnapshot(snap, m.isStatic)) {
      continue;
    }

    const rawSpec = m.isConcat
      ? resolveConcat(m.spec, strings).trim()
      : unmask(m.spec, strings).trim();
    // Dynamic template literals with interpolation
    if (rawSpec.includes('${')) {
      const pIdx = masked.indexOf('(', m.index);
      if (pIdx !== -1) seenDynamicParens.add(pIdx);
      if (isLocalOrUrlDynamic(rawSpec)) continue;
      // Name is the static prefix (or first interpolated identifier), never
      // the raw `${...}` source — that reads as a package name downstream.
      let tplName = sanitizeDynamicName(rawSpec.split('${')[0]);
      if (!tplName) {
        const inner = rawSpec.match(/\$\{([^}]*)\}/);
        if (inner) {
          tplName = sanitizeDynamicName(leadingIdentifierChain(inner[1].trim()) || inner[1].trim());
        }
      }
      if (!tplName || isLocalOrUrlDynamic(tplName)) continue;
      const key = `unknown:tpl:${m.index}`;
      if (!packages.has(key)) {
        packages.set(key, {
          name: tplName,
          ecosystem: 'npm',
          file: filePath,
          line: getLineNumber(newlineOffsets, m.index + 1),
          raw: rawSpec,
          status: 'DYNAMIC',
          risk: 'WARN',
          exists: null,
          dynamic: true,
          message: `Statically unresolvable template literal import '${rawSpec}'`
        });
      }
      continue;
    }

    const pkg = cleanPackageName(rawSpec);
    if (pkg) {
      // Keyed by Map size: every occurrence survives, so two imports of the same
      // package in one file both reach the scanner with their own line numbers.
      packages.set(packages.size, {
        name: pkg,
        ecosystem: 'npm',
        file: filePath,
        // +1: separator-consuming patterns (leading \n, ;, etc.) start the match
        // one char before the keyword, so include it when counting newlines
        line: m.lineOverride || getLineNumber(newlineOffsets, m.index + 1),
        raw: rawSpec,
        ...(m.typeOnly ? { typeOnly: true } : {})
      });
    }
  }

  // Detect unresolvable non-literal dynamic imports / require
  const callRegex = /(?:^|[^\w.$])(?:require(?:\.resolve)?|import(?:\.meta\.resolve)?)\s*\(/g;
  let dMatch;
  while ((dMatch = callRegex.exec(masked)) !== null) {
    const snap = contexts.get(dMatch.index);
    if (snap && isInsideJsxOrBlockFromSnapshot(snap, false)) continue;

    // Anchor on the paren that immediately follows the keyword (F-17): the
    // first '(' anywhere after the match start grabs a paren BEFORE the call
    // itself when `import(...)` is nested in another call, e.g.
    // console.log(import('./dep.js')) -> openParen lands on console.log's '('
    // and rawArg swallows the whole `import('./dep.js')` expression.
    const kwEnd = masked.slice(dMatch.index).match(/(?:require(?:\.resolve)?|import(?:\.meta\.resolve)?)\s*\(/);
    if (!kwEnd) continue;
    const openParenIdx = dMatch.index + kwEnd.index + kwEnd[0].length - 1;
    if (seenDynamicParens.has(openParenIdx)) continue;
    let depth = 1;
    let closeParenIdx = -1;
    for (let i = openParenIdx + 1; i < masked.length; i++) {
      if (masked[i] === '(') depth++;
      else if (masked[i] === ')') {
        depth--;
        if (depth === 0) { closeParenIdx = i; break; }
      }
    }
    if (closeParenIdx === -1) continue;

    const rawArgInMasked = masked.slice(openParenIdx + 1, closeParenIdx).trim();
    if (!rawArgInMasked) continue;

    const rawArg = unmask(rawArgInMasked, strings).trim();
    if (!rawArg) continue;

    // Only the FIRST argument decides resolvability: extra arguments are
    // options (`require.resolve('x', { paths: [...] })`, `import('x', opts)`)
    // and the pattern pass above already emitted the literal cleanly once.
    // Judging the whole argument list made every two-argument call emit a
    // second DYNAMIC finding whose name was the raw source text.
    const firstArgMasked = splitTopLevelCommas(rawArgInMasked)[0] || '';
    const firstArg = unmask(firstArgMasked, strings).trim();
    if (!firstArg) continue;
    if (literalStringValue(firstArg) !== null) continue;
    if (isStaticLiteralConcat(firstArg)) continue;
    if (isLocalOrUrlDynamic(firstArg)) continue;

    const dynName = sanitizeDynamicName(dynamicNameFromMasked(firstArgMasked, strings));
    if (!dynName || isLocalOrUrlDynamic(dynName)) continue;

    const key = `unknown:call:${dMatch.index}`;
    if (!packages.has(key)) {
      const callName = dMatch[0].trim();
      packages.set(key, {
        name: dynName,
        ecosystem: 'npm',
        file: filePath,
        line: getLineNumber(newlineOffsets, dMatch.index + 1),
        raw: `${callName}${rawArg})`,
        status: 'DYNAMIC',
        risk: 'WARN',
        exists: null,
        dynamic: true,
        message: `Statically unresolvable dynamic import expression: '${rawArg}'`
      });
    }
  }

  // Detect dynamic export * from <expression>
  const exportRegex = /(?:^|[;\s}])export\s+\*\s+(?:as\s+[a-zA-Z_$][\w$]*\s+)?from\s+([^'"`\s;\n][^;\n]*)/g;
  let expMatch;
  while ((expMatch = exportRegex.exec(masked)) !== null) {
    const rawArgMasked = expMatch[1].trim();
    const rawArg = unmask(rawArgMasked, strings).trim();
    if (!rawArg) continue;
    const isStringLiteral = (rawArg.startsWith("'") && rawArg.endsWith("'")) ||
                            (rawArg.startsWith('"') && rawArg.endsWith('"')) ||
                            (rawArg.startsWith('`') && rawArg.endsWith('`') && !rawArg.includes('${'));
    if (!isStringLiteral) {
      const dynName = sanitizeDynamicName(dynamicNameFromMasked(rawArgMasked, strings));
      if (!dynName || isLocalOrUrlDynamic(dynName)) continue;
      const key = `unknown:export:${expMatch.index}`;
      if (!packages.has(key)) {
        packages.set(key, {
          name: dynName,
          ecosystem: 'npm',
          file: filePath,
          line: getLineNumber(newlineOffsets, expMatch.index + 1),
          raw: `export * from ${rawArg}`,
          status: 'DYNAMIC',
          risk: 'WARN',
          exists: null,
          dynamic: true,
          message: `Statically unresolvable dynamic export expression: '${rawArg}'`
        });
      }
    }
  }

  return Array.from(packages.values());
}
