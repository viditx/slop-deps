import path from 'path';

export function extractPackageJson(content, filePath = 'package.json') {
  const packages = [];
  const cleanContent = (content || '').replace(/^\uFEFF/, '');
  try {
    const pkg = JSON.parse(cleanContent);
    const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
    for (const section of sections) {
      if (pkg[section] && typeof pkg[section] === 'object') {
        for (const [name, version] of Object.entries(pkg[section])) {
          if (typeof version === 'string') {
            const v = version.trim();
            // Skip non-registry dependencies: local paths, workspaces, direct git/urls
            if (
              v.startsWith('workspace:') ||
              v.startsWith('file:') ||
              v.startsWith('link:') ||
              v.startsWith('portal:') ||
              v.startsWith('git:') ||
              v.startsWith('git+') ||
              v.startsWith('git@') ||
              v.startsWith('github:') ||
              v.startsWith('patch:') ||
              v.startsWith('http:') ||
              v.startsWith('https:')
            ) {
              continue;
            }
            // Handle npm: aliases, e.g. "my-pkg": "npm:real-pkg@^1.0.0" or "btn": "npm:@scope/btn@^1.0.0"
            if (v.startsWith('npm:')) {
              let trimmed = v.slice(4).trim();
              let targetPkg = null;
              if (trimmed.startsWith('@')) {
                const parts = trimmed.split('/');
                if (parts.length >= 2) {
                  const pkgPart = parts[1].split('@')[0];
                  targetPkg = `${parts[0]}/${pkgPart}`;
                }
              } else {
                targetPkg = trimmed.split('/')[0].split('@')[0];
              }
              if (targetPkg) {
                packages.push({
                  name: targetPkg,
                  version: v,
                  ecosystem: 'npm',
                  file: filePath,
                  section
                });
                continue;
              }
            }
          }
          let cleanName = name.trim();
          if (cleanName.startsWith('@')) {
            const parts = cleanName.split('/');
            cleanName = parts.slice(0, 2).join('/');
          } else if (cleanName.includes('/')) {
            // GitHub shorthand dep ("org/repo") is not an npm registry name (#26)
            continue;
          } else {
            cleanName = cleanName.split('/')[0];
          }
          packages.push({
            name: cleanName,
            version: String(version),
            ecosystem: 'npm',
            file: filePath,
            section
          });
        }
      }
    }

    // bundledDependencies / bundleDependencies are plain string arrays of names
    for (const bundleKey of ['bundledDependencies', 'bundleDependencies']) {
      const arr = pkg[bundleKey];
      if (Array.isArray(arr)) {
        for (const raw of arr) {
          if (typeof raw !== 'string') continue;
          const cleanName = raw.trim();
          if (!cleanName) continue;
          packages.push({
            name: cleanName,
            version: '',
            ecosystem: 'npm',
            file: filePath,
            section: bundleKey
          });
        }
      }
    }
  } catch (err) {
    let errLine = 1;
    if (err.message.includes('Unexpected end of JSON input')) {
      errLine = cleanContent.trimEnd().split('\n').length;
    } else {
      const posMatch = err.message.match(/at position (\d+)/i);
      const lineMatch = err.message.match(/line (\d+)/i);
      if (posMatch) {
        const pos = parseInt(posMatch[1], 10);
        errLine = cleanContent.slice(0, pos).split('\n').length;
      } else if (lineMatch) {
        errLine = parseInt(lineMatch[1], 10);
      } else {
        const snippetMatch = err.message.match(/\.\.\."([^"]+)"/);
        if (snippetMatch) {
          const rawSnippet = snippetMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"');
          const idx = cleanContent.indexOf(rawSnippet.slice(0, 10));
          if (idx !== -1) {
            errLine = cleanContent.slice(0, idx).split('\n').length;
          }
        }
      }
    }
    return [{
      name: path.basename(filePath),
      ecosystem: 'npm',
      file: filePath,
      line: errLine,
      status: 'UNKNOWN',
      risk: 'WARN',
      exists: null,
      message: `Malformed JSON manifest in ${filePath}:${errLine}: ${err.message}`
    }];
  }
  return packages;
}

// A PEP 508 requirement line: a distribution name (optionally extras), an
// optional version specifier, optional environment marker, and an optional
// trailing comment. RST prose, directives and indented code fail this shape, so
// a documentation `.txt` is no longer mined for package names.
// - no whitespace before the name (requirements files start at column 0)
// - `name = value` is an assignment, never a requirement (` == ` is allowed)
// - a line may not end in `=` / `[` / `(` (code, not a spec)
// - the name may not end in `.` / `-` / `_`: PEP 508 normalises those away, so a
//   trailing dot means sentence punctuation ("PostgreSQL."), not a distribution
const REQUIREMENT_LINE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9,\s._-]*\])?\s*(?:(?:===|==|~=|!=|<=|>=|<|>)\s*[A-Za-z0-9.*+!_-]+(?:\s*,\s*(?:===|==|~=|!=|<=|>=|<|>)\s*[A-Za-z0-9.*+!_-]+)*)?\s*(?:;.*)?$/;
const REQUIREMENT_TOKENS = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9,\s._-]*\])?/;

export function extractRequirementsTxt(content, filePath = 'requirements.txt') {
  const packages = [];
  const cleanContent = (content || '').replace(/^\uFEFF/, '');
  const lines = cleanContent.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    // Requirements files put one requirement at column 0. Leading whitespace means
    // indented prose or a code block (Django's docs .txt files are RST documents),
    // so the RAW line shape is checked before trimming.
    const rawLine = lines[i];
    if (!/^\S/.test(rawLine)) continue;
    let line = rawLine.trim();
    // Strip inline comments
    const commentIdx = line.indexOf('#');
    if (commentIdx !== -1) line = line.slice(0, commentIdx).trim();

    if (!line) continue;

    // A requirements file is one PEP 508 requirement per line. Prose is not a
    // requirement: Django's docs/ref/**/constraints.txt is an RST document whose
    // sentences were parsed as packages ("creates", "postgresql", "for"), which
    // reported 100+ real names as hallucinations. Reject anything that cannot be
    // a requirement line before extracting a name.
    if (!REQUIREMENT_LINE.test(line)) continue;
    // An RST section underline (`--------`) follows the title it decorates; the
    // title itself is prose, so skip a bare word immediately above a run of
    // punctuation. Cheap structural check, no word list.
    const next = (lines[i + 1] || '').trim();
    if (/^[-=~^*#]{3,}$/.test(next) && /^[A-Za-z][A-Za-z0-9 _-]*$/.test(line)) continue;

    // Skip flags (-r, -f, -i, --extra-index-url, etc.)
    if (line.startsWith('-')) continue;

    // Skip direct URLs, VCS references, and local file paths
    if (
      line.startsWith('http://') ||
      line.startsWith('https://') ||
      line.startsWith('git+') ||
      line.startsWith('hg+') ||
      line.startsWith('svn+') ||
      line.startsWith('.') ||
      line.startsWith('/') ||
      line.includes('://')
    ) {
      continue;
    }

    // Handle PEP 508 direct URL references: "package @ https://..." or "package @ ./local"
    if (line.includes('@')) {
      const parts = line.split('@');
      const pkgName = parts[0].trim();
      // Anything scheme-like or path-like after @ is a direct/local reference, not a registry dep
      if (parts.length > 1 && /^\s*(?:[\w+.-]+:|[/~.])/.test(parts[1])) continue;
      line = pkgName;
    }

    // Match package name before any operator (==, >=, <=, ~=, !=, <, >, ;, [)
    const match = line.match(/^([a-zA-Z0-9_\-\.]+)/);
    if (match) {
      const name = match[1].toLowerCase();
      if (name === '.' || name === '..' || !/[a-zA-Z0-9]/.test(name)) continue;

      packages.push({
        name,
        raw: line,
        ecosystem: 'pypi',
        file: filePath,
        line: i + 1
      });
    }
  }
  return packages;
}

export function extractPyProjectToml(content, filePath = 'pyproject.toml') {
  const packages = [];
  const cleanContent = (content || '').replace(/^\uFEFF/, '');
  const lines = cleanContent.replace(/\r\n/g, '\n').split('\n');
  let currentSection = '';
  let inDependenciesArray = false;
  let depStartLine = 1;
  const seenKeys = new Map();

  function parseTomlArrayItems(text, lineNum) {
    // PEP 735 `{ include-group = "other" }` is a reference to another group in
    // this same file, not a requirement: the quoted value names a group, and
    // probing it as a package reported `docs-tests` as a hallucination.
    // Inline-table keys are never requirements either, so drop the table before
    // matching quoted requirement strings. Strip outermost-to-innermost so a
    // nested `{ include-group = "x" }` table cannot survive a single pass.
    let itemText = text;
    for (let prev = null; prev !== itemText;) {
      prev = itemText;
      itemText = itemText.replace(/\{[^{}]*\}/g, '');
    }
    const itemMatches = itemText.matchAll(/(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)')/g);
    for (const m of itemMatches) {
      const spec = (m[1] !== undefined ? m[1] : m[2]).trim();
      if (!spec || spec.startsWith('-') || spec.includes('://')) continue;

      // Strip PEP 508 environment markers (everything after semicolon)
      const semicolonIdx = spec.indexOf(';');
      const cleanSpec = semicolonIdx !== -1 ? spec.slice(0, semicolonIdx).trim() : spec;

      const nameMatch = cleanSpec.match(/^([a-zA-Z0-9_\-\.]+)/);
      if (nameMatch) {
        const name = nameMatch[1].toLowerCase();
        if (name && /[a-zA-Z0-9]/.test(name) && !['and', 'or', 'not', 'in'].includes(name)) {
          packages.push({
            name,
            raw: spec,
            ecosystem: 'pypi',
            file: filePath,
            line: lineNum
          });
        }
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    const commentIdx = line.indexOf('#');
    if (commentIdx !== -1) line = line.slice(0, commentIdx).trim();
    if (!line) continue;

    // Check section header: [section] or [[array_of_tables]]
    const sectionMatch = line.match(/^\[+([^\]]+)\]+/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim().toLowerCase();
      inDependenciesArray = false;
      if (!seenKeys.has(currentSection)) seenKeys.set(currentSection, new Set());
      continue;
    }

    const isProjectSection = currentSection === 'project';
    const isOptionalDepsSection = currentSection.startsWith('project.optional-dependencies') ||
                                  currentSection.startsWith('dependency-groups');
    const isBuildSystem = currentSection === 'build-system';
    const isFlitMetadata = currentSection === 'tool.flit.metadata';

    // PEP 621, PEP 518 [build-system], and Flit dependencies array
    // A group/extra KEY may be quoted TOML (`"my-group" = [...]`); without the
    // quoted alternative the whole group's requirements were silently dropped.
    if (
      (isProjectSection && /^(?:dependencies|optional-dependencies)\s*=\s*\[/i.test(line)) ||
      (isOptionalDepsSection && /^(?:"[^"]*"|'[^']*'|[a-zA-Z0-9_\-\.]+)\s*=\s*\[/i.test(line)) ||
      ((isBuildSystem || isFlitMetadata) && /^requires\s*=\s*\[/i.test(line))
    ) {
      inDependenciesArray = true;
      depStartLine = i + 1;
      if (line.endsWith(']')) {
        const inner = line.slice(line.indexOf('[') + 1, line.lastIndexOf(']'));
        parseTomlArrayItems(inner, i + 1);
        inDependenciesArray = false;
      }
      continue;
    }

    if (inDependenciesArray) {
      parseTomlArrayItems(line, i + 1);
      // Quoted items always end with a quote, so a trailing ']' means the array closes here
      if (line.startsWith(']') || line.endsWith(']')) {
        inDependenciesArray = false;
      }
      continue;
    }

    // Poetry key = value style
    const isPoetrySection = currentSection === 'tool.poetry.dependencies' ||
                            currentSection === 'tool.poetry.dev-dependencies' ||
                            /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(currentSection);

    if (isPoetrySection) {
      // Skip local path, git, or direct URL dependencies
      if (/(?:path|git|url)\s*=/i.test(line)) continue;

      const match = line.match(/^([a-zA-Z0-9_\-\.]+)\s*=/);
      if (match) {
        const key = match[1].toLowerCase();
        const sectionKeySet = seenKeys.get(currentSection) || new Set();
        if (sectionKeySet.has(key)) {
          packages.push({
            name: key,
            ecosystem: 'pypi',
            file: filePath,
            line: i + 1,
            status: 'UNKNOWN',
            risk: 'WARN',
            exists: null,
            message: `Malformed TOML: Duplicate key '${key}' in [${currentSection}] at line ${i + 1}`
          });
        }
        sectionKeySet.add(key);
        seenKeys.set(currentSection, sectionKeySet);

        if (key !== 'python') {
          packages.push({
            name: key,
            raw: line,
            ecosystem: 'pypi',
            file: filePath,
            line: i + 1
          });
        }
      }
    }
  }

  if (inDependenciesArray) {
    packages.push({
      name: path.basename(filePath),
      ecosystem: 'pypi',
      file: filePath,
      line: depStartLine,
      status: 'UNKNOWN',
      risk: 'WARN',
      exists: null,
      message: `Malformed TOML: Unclosed dependency array starting at line ${depStartLine} in ${filePath}`
    });
  }

  return packages;
}

export function extractSetupCfg(content, filePath = 'setup.cfg') {
  const packages = [];
  const lines = content.split(/\r?\n/);
  let inRequiresSection = false;
  let currentSection = '';

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    let line = rawLine.trim();
    const commentIdx = line.indexOf('#');
    if (commentIdx !== -1) line = line.slice(0, commentIdx).trim();

    if (!line) {
      if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
        inRequiresSection = false;
      }
      continue;
    }

    if (line.startsWith('[')) {
      currentSection = line.replace(/[\[\]]/g, '').trim().toLowerCase();
      inRequiresSection = false;
      continue;
    }

    if (
      (currentSection === 'options' && /^install_requires\s*=/i.test(line)) ||
      (currentSection === 'options.extras_require' && /^[a-zA-Z0-9_\-\.]+\s*=/i.test(line))
    ) {
      inRequiresSection = true;
      const afterEq = line.slice(line.indexOf('=') + 1).trim();
      if (afterEq) {
        parseReqItem(afterEq, i + 1);
      }
      continue;
    }

    if (inRequiresSection) {
      // Indented continuation line
      if (rawLine.startsWith(' ') || rawLine.startsWith('\t')) {
        parseReqItem(line, i + 1);
      } else {
        inRequiresSection = false;
      }
    }
  }

  function parseReqItem(item, lineNum) {
    if (!item || item.startsWith('-') || item.includes('://')) return;
    const semicolonIdx = item.indexOf(';');
    const cleanItem = semicolonIdx !== -1 ? item.slice(0, semicolonIdx).trim() : item;
    const match = cleanItem.match(/^([a-zA-Z0-9_\-\.]+)/);
    if (match) {
      const name = match[1].toLowerCase();
      if (name && /[a-zA-Z0-9]/.test(name) && !['and', 'or', 'not', 'in'].includes(name)) {
        packages.push({
          name,
          raw: item,
          ecosystem: 'pypi',
          file: filePath,
          line: lineNum
        });
      }
    }
  }

  return packages;
}

export function extractPipfile(content, filePath = 'Pipfile') {
  const packages = [];
  const lines = content.split(/\r?\n/);
  let currentSection = '';

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    const commentIdx = line.indexOf('#');
    if (commentIdx !== -1) line = line.slice(0, commentIdx).trim();
    if (!line) continue;

    const sectionMatch = line.match(/^\[+([^\]]+)\]+/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim().toLowerCase();
      continue;
    }

    if (currentSection === 'packages' || currentSection === 'dev-packages' || currentSection.endsWith('-packages')) {
      // Skip local path, git, or direct file dependencies
      if (/(?:path|git|file)\s*=/i.test(line)) continue;

      // Extras like requests[socks] are part of the key, not the name
      const match = line.match(/^(?:["']([^"'\[\]]+)["']|([a-zA-Z0-9_\-\.]+(?:\[[^\]=]+\])?))\s*=/);
      if (match) {
        const name = (match[1] || match[2]).toLowerCase().replace(/\[[^\]]*\]/g, '').trim();
        if (name && /[a-zA-Z0-9]/.test(name) && name !== 'python' && !['and', 'or', 'not', 'in'].includes(name)) {
          packages.push({
            name,
            raw: line,
            ecosystem: 'pypi',
            file: filePath,
            line: i + 1
          });
        }
      }
    }
  }

  return packages;
}

export function extractCargoToml(content, filePath = 'Cargo.toml') {
  const packages = [];
  const cleanContent = (content || '').replace(/^\uFEFF/, '');
  const lines = cleanContent.replace(/\r\n/g, '\n').split('\n');

  // One dependency per [dependencies.<crate>] sub-table or `crate = { ... }`
  // entry. TOML metadata keys (version, features, default-features, ...) are
  // never crates, git/path/registry sources never touch crates.io, and
  // `package = "real"` renames override the local key (#4, #5).
  const SECTION_RE = /^\[+([^\]]+)\]+/;
  const PLAIN_DEPS_RE = /^(?:workspace\.)?(?:dev-|build-)?dependencies$|^target\.[^.]+(?:\.[^]]*)?\.(?:dev-|build-)?dependencies$/;
  const SUB_DEPS_RE = /^(?:(?:workspace\.)?(?:dev-|build-)?dependencies|target\.[^.]+(?:\.[^]]*)?\.(?:dev-|build-)?dependencies)\.([a-zA-Z0-9_-]+)$/;
  const NON_DEP_KEYS = new Set(['version', 'features', 'default-features', 'default_features', 'optional', 'branch', 'rev', 'tag', 'package', 'path', 'git', 'registry', 'workspace', 'public']);
  const SOURCE_KEYS_RE = /\b(?:path|git|registry|workspace)\s*=/;

  const stripComment = (l) => {
    let inQ = null;
    for (let k = 0; k < l.length; k++) {
      const c = l[k];
      if (inQ) {
        if (c === '\\') k++;
        else if (c === inQ) inQ = null;
      } else if (c === '"' || c === "'") inQ = c;
      else if (c === '#') return l.slice(0, k);
    }
    return l;
  };

  const seenKeys = new Map();
  let section = '';
  let subDep = null;   // pending [dependencies.<crate>] table
  let inlineDep = null; // pending multi-line `crate = { ... }` in a plain section

  const flushSubDep = () => {
    if (!subDep) return;
    if (!subDep.src) {
      const name = (subDep.package || subDep.name).toLowerCase();
      if (name) packages.push({ name, raw: subDep.raw, ecosystem: 'cargo', file: filePath, line: subDep.line });
    }
    subDep = null;
  };

  const emitInlineOrKey = (name, value, line, lineNum) => {
    const src = SOURCE_KEYS_RE.test(value);
    // Read the rename from the raw table body before any key normalisation;
    // TOML allows both basic ("…") and literal ('…') strings here.
    const pkgM = value.match(/\bpackage\s*=\s*(?:"([^"]+)"|'([^']+)')/);
    if (src) return;
    const finalName = (pkgM ? (pkgM[1] ?? pkgM[2]) : name).toLowerCase();
    if (finalName) packages.push({ name: finalName, raw: line, ecosystem: 'cargo', file: filePath, line: lineNum });
  };

  for (let i = 0; i < lines.length; i++) {
    let line = stripComment(lines[i]).trim();
    if (!line) continue;

    const sectionMatch = line.match(SECTION_RE);
    if (sectionMatch && !inlineDep) {
      flushSubDep();
      section = sectionMatch[1].trim();
      const sub = section.match(SUB_DEPS_RE);
      if (sub) {
        subDep = { name: sub[1].toLowerCase(), package: null, src: false, line: i + 1, raw: section };
      }
      continue;
    }

    // Multi-line inline table continuation in a plain deps section
    if (inlineDep) {
      inlineDep.buf += line + '\n';
      for (const ch of line) {
        if (ch === '{') inlineDep.depth++;
        else if (ch === '}') inlineDep.depth--;
      }
      if (inlineDep.depth <= 0) {
        emitInlineOrKey(inlineDep.name, inlineDep.buf, inlineDep.buf.trim().slice(0, 200), inlineDep.line);
        inlineDep = null;
      }
      continue;
    }

    if (subDep) {
      const kv = line.match(/^([a-zA-Z0-9_-]+)\s*=\s*(.*)$/);
      if (kv) {
        const k = kv[1].toLowerCase();
        if (k === 'package') {
          const pm = kv[2].match(/^(?:"([^"]+)"|'([^']+)')/);
          if (pm) subDep.package = pm[1] ?? pm[2];
        } else if (SOURCE_KEYS_RE.test(line)) {
          subDep.src = true;
        }
        subDep.raw += '\n' + line;
      }
      continue;
    }

    if (!PLAIN_DEPS_RE.test(section)) continue;

    // Keys may be bare or quoted ("extra-platforms" = { … }); the rename
    // lookup in the inline-table branch must see the unquoted local key.
    const kv = line.match(/^(?:([a-zA-Z0-9_-]+)|"([^"]+)"|'([^']+)')\s*=\s*(.*)$/);
    if (!kv) continue;
    const name = (kv[1] ?? kv[2] ?? kv[3]).toLowerCase();
    const value = kv[4].trim();

    const sectionKeySet = seenKeys.get(section) || new Set();
    if (sectionKeySet.has(name)) {
      packages.push({
        name,
        ecosystem: 'cargo',
        file: filePath,
        line: i + 1,
        status: 'UNKNOWN',
        risk: 'WARN',
        exists: null,
        message: `Malformed TOML: Duplicate key '${name}' in [${section}] at line ${i + 1}`
      });
    }
    sectionKeySet.add(name);
    seenKeys.set(section, sectionKeySet);

    if (value.startsWith('{')) {
      let depth = 0;
      for (const ch of value) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      if (depth > 0) {
        inlineDep = { name, line: i + 1, depth, buf: value + '\n' };
      } else {
        emitInlineOrKey(name, value, line, i + 1);
      }
      continue;
    }

    // Metadata keys inside a plain deps section are malformed TOML, and
    // path/git/registry-only deps never touch crates.io
    if (NON_DEP_KEYS.has(name) || SOURCE_KEYS_RE.test(value)) continue;

    packages.push({ name, raw: line, ecosystem: 'cargo', file: filePath, line: i + 1 });
  }
  flushSubDep();

  return packages;
}

export function extractSetupPy(content, filePath = 'setup.py') {
  const packages = [];
  const listMatches = content.matchAll(/(?:install_requires|setup_requires|tests_require)\s*=\s*\[([\s\S]*?)\]/g);
  for (const m of listMatches) {
    const listBody = m[1];
    const itemMatches = listBody.matchAll(/(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)')/g);
    for (const item of itemMatches) {
      const spec = (item[1] !== undefined ? item[1] : item[2]).trim();
      if (!spec || spec.startsWith('-') || spec.includes('://')) continue;
      const semicolonIdx = spec.indexOf(';');
      const cleanSpec = semicolonIdx !== -1 ? spec.slice(0, semicolonIdx).trim() : spec;
      const nameMatch = cleanSpec.match(/^([a-zA-Z0-9_\-\.]+)/);
      if (nameMatch) {
        const name = nameMatch[1].toLowerCase();
        if (name && /[a-zA-Z0-9]/.test(name) && !['and', 'or', 'not', 'in'].includes(name)) {
          packages.push({
            name,
            raw: spec,
            ecosystem: 'pypi',
            file: filePath
          });
        }
      }
    }
  }

  const extrasMatch = content.match(/extras_require\s*=\s*\{([\s\S]*?)\}/);
  if (extrasMatch) {
    const dictBody = extrasMatch[1];
    const innerLists = dictBody.matchAll(/\[([\s\S]*?)\]/g);
    for (const inner of innerLists) {
      const itemMatches = inner[1].matchAll(/(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)')/g);
      for (const item of itemMatches) {
        const spec = (item[1] !== undefined ? item[1] : item[2]).trim();
        if (!spec || spec.startsWith('-') || spec.includes('://')) continue;
        const semicolonIdx = spec.indexOf(';');
        const cleanSpec = semicolonIdx !== -1 ? spec.slice(0, semicolonIdx).trim() : spec;
        const nameMatch = cleanSpec.match(/^([a-zA-Z0-9_\-\.]+)/);
        if (nameMatch) {
          const name = nameMatch[1].toLowerCase();
          if (name && /[a-zA-Z0-9]/.test(name) && !['and', 'or', 'not', 'in'].includes(name)) {
            packages.push({
              name,
              raw: spec,
              ecosystem: 'pypi',
              file: filePath
            });
          }
        }
      }
    }
  }

  return packages;
}

export function extractDenoJson(content, filePath = 'deno.json') {
  const packages = [];
  const cleanContent = (content || '').replace(/^\uFEFF/, '').replace(/\/\*[\s\S]*?\*\/|([^:]|^)\/\/.*$/gm, '$1');
  try {
    const config = JSON.parse(cleanContent);
    const extractFromMap = (mapObj) => {
      if (!mapObj || typeof mapObj !== 'object') return;
      for (const [alias, specifier] of Object.entries(mapObj)) {
        if (typeof specifier === 'string' && specifier.startsWith('npm:')) {
          let trimmed = specifier.slice(4).trim();
          let targetPkg = null;
          if (trimmed.startsWith('@')) {
            const parts = trimmed.split('/');
            if (parts.length >= 2) {
              const pkgPart = parts[1].split('@')[0];
              targetPkg = `${parts[0]}/${pkgPart}`;
            }
          } else {
            targetPkg = trimmed.split('/')[0].split('@')[0];
          }
          if (targetPkg) {
            packages.push({
              name: targetPkg,
              version: specifier,
              ecosystem: 'npm',
              file: filePath
            });
          }
        }
      }
    };

    extractFromMap(config.imports);
    if (config.scopes && typeof config.scopes === 'object') {
      for (const scopeMap of Object.values(config.scopes)) {
        extractFromMap(scopeMap);
      }
    }
  } catch {}

  return packages;
}

