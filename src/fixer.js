// --fix mode: send hallucinated/typosquatted import findings to a BYOK AI,
// get corrected import statements, apply them with .slop-deps.bak backups.
// Only ever touches the exact import lines flagged by the scanner.

import { promises as fs } from 'fs';
import path from 'path';
import { isPopularPackage } from './typosquat.js';
import { isBuiltin } from './builtins.js';
import { checkNpmPackage } from './registries/npm.js';
import { checkPyPiPackage } from './registries/pypi.js';
import { checkRustPackage } from './registries/rust.js';
import { checkMavenPackage } from './registries/maven.js';

const SYSTEM = `You fix broken package imports in source code. The scanner found imports referencing packages that do not exist on the registry (AI hallucinations) or that typosquat popular packages. For each finding, return the corrected import line: keep the language, style and named bindings identical, only change the package specifier to the real package the code clearly intended. If no real package plausibly matches, set "new" to null. Respond ONLY with a JSON array, no prose, no code fences.`;

// Findings --fix may hand to the AI provider. Leaked credentials and code slop
// are never fixable: shipping a secret's file/line/note to a third-party
// endpoint is a disclosure, and a stub marker has no specifier to repair.
export function selectFixableFindings(findings) {
  return findings.filter(
    f => f.type !== 'secret' && f.type !== 'code-slop'
      && (f.risk === 'CRITICAL' || f.risk === 'HIGH') && f.file && f.raw
  );
}

export function buildUserPrompt(targetDir, findings) {
  const payload = findings.map(f => ({
    file: f.file,
    line: f.line || null,
    ecosystem: f.ecosystem,
    package: f.name,
    import: f.raw || null,
    scanner_note: f.message || ''
  }));
  return `Project root: ${path.basename(targetDir)}\nFindings:\n${JSON.stringify(payload, null, 2)}\n\nReturn JSON: [{"file":"<same as input>","line":<number>,"old":"<exact current import line>","new":"<corrected import line or null>"}]`;
}

export function parseFixes(text) {
  const jsonText = text.replace(/```(?:json)?/g, '').trim();
  const start = jsonText.indexOf('[');
  const end = jsonText.lastIndexOf(']');
  if (start === -1 || end === -1) throw new Error('AI response contained no JSON array');
  const parsed = JSON.parse(jsonText.slice(start, end + 1));
  if (!Array.isArray(parsed)) throw new Error('AI response was not a JSON array');
  return parsed.filter(fx => fx && typeof fx.file === 'string' && typeof fx.old === 'string');
}

// Security: --fix sends flagged import lines to an AI, and the scanned code is
// untrusted (a malicious repo can carry prompt-injection instructions telling
// the model to rewrite lines arbitrarily). These guards make a fix acceptable
// ONLY when the resulting line is still a plain import/manifest entry —
// arbitrary code injection through fx.new is rejected.

function onlyQuotedSpecifierChanged(oldLine, newLine) {
  // JS/TS/JSON/TOML: the line must stay identical except for the first quoted
  // string (the module specifier / dependency key).
  const re = /(['"])([^'"]*)\1/;
  const a = re.exec(oldLine);
  const b = re.exec(newLine);
  if (!a || !b) return null; // no quoted specifier on one side — caller falls back to grammar
  if (a.index !== b.index) return false;
  return oldLine.slice(0, a.index) === newLine.slice(0, b.index)
    && oldLine.slice(a.index + a[0].length) === newLine.slice(b.index + b[0].length);
}

const PY_LINE = /^\s*(?:from\s+[A-Za-z0-9_.]+\s+import\s+[A-Za-z0-9_.*\s,]+|import\s+[A-Za-z0-9_.\s,]+)$/;
const RS_LINE = /^\s*(?:pub\s+)?use\s+[A-Za-z0-9_:{}*;,\s]+;?\s*$/;
const REQ_LINE = /^\s*[A-Za-z0-9_][A-Za-z0-9_.\-[\]]*(\s*[=<>~!]=?\s*[A-Za-z0-9._\-*,\s]+)?\s*$/;
const ASSIGN_LINE = /^\s*["']?[A-Za-z0-9_.\-]+["']?\s*[:=]\s*["'][A-Za-z0-9_.,^~<>=*!+\- ]*["']\s*,?\s*$/;

function isSafeReplacement(oldLine, newLine, relFile) {
  if (typeof newLine !== 'string' || newLine === oldLine) return true;
  if (/\.pyi?$/i.test(relFile)) return PY_LINE.test(oldLine) && PY_LINE.test(newLine);
  if (/\.rs$/i.test(relFile)) return RS_LINE.test(oldLine) && RS_LINE.test(newLine);
  if (/\.txt$/i.test(relFile)) return REQ_LINE.test(oldLine) && REQ_LINE.test(newLine);
  if (/\.(json|toml)$/i.test(relFile)) {
    const shape = onlyQuotedSpecifierChanged(oldLine, newLine);
    if (shape === true) return true;
    return ASSIGN_LINE.test(oldLine) && ASSIGN_LINE.test(newLine);
  }
  // .js/.ts/.tsx/.jsx/.vue/.svelte/.astro and anything else with quotes
  return onlyQuotedSpecifierChanged(oldLine, newLine) === true;
}

export function extractReplacementPackage(line, relFile) {
  if (!line || typeof line !== 'string') return null;
  const lower = (relFile || '').toLowerCase();

  if (lower.endsWith('.py') || lower.endsWith('.pyi')) {
    const fromMatch = line.match(/^\s*from\s+([A-Za-z0-9_.]+)/);
    if (fromMatch) return fromMatch[1].split('.')[0];
    const impMatch = line.match(/^\s*import\s+([A-Za-z0-9_.]+)/);
    if (impMatch) return impMatch[1].split('.')[0];
  }

  if (lower.endsWith('.rs')) {
    const rsMatch = line.match(/^\s*(?:pub\s+)?use\s+([A-Za-z0-9_]+)/);
    if (rsMatch) return rsMatch[1];
  }

  if (lower.endsWith('.gradle.kts') || lower.endsWith('.gradle') || lower.endsWith('.xml') || lower.endsWith('.kt') || lower.endsWith('.kts') || (lower.endsWith('.toml') && !lower.endsWith('cargo.toml'))) {
    const coordMatch = line.match(/['"]([a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+)(?::[a-zA-Z0-9_.-]+)?['"]/);
    if (coordMatch) return coordMatch[1];
  }

  const qMatch = line.match(/['"]([^'"]+)['"]/);
  if (qMatch) {
    const raw = qMatch[1].trim();
    if (raw.startsWith('@')) {
      const parts = raw.split('/');
      return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
    }
    return raw.split('/')[0].split('@')[0];
  }

  if (lower.endsWith('.txt')) {
    const reqMatch = line.match(/^\s*([A-Za-z0-9_.\-]+)/);
    if (reqMatch) return reqMatch[1];
  }

  return null;
}

export async function verifyReplacementPackage(pkgName, ecosystem = 'npm') {
  if (!pkgName) return false;
  const clean = pkgName.trim();
  const eco = ecosystem === 'cargo' ? 'cargo' : (ecosystem === 'maven' ? 'maven' : (ecosystem === 'pypi' ? 'pypi' : 'npm'));

  if (isBuiltin(clean, eco)) return true;
  if (isPopularPackage(clean, eco)) return true;

  try {
    let res;
    if (eco === 'npm') res = await checkNpmPackage(clean);
    else if (eco === 'pypi') res = await checkPyPiPackage(clean);
    else if (eco === 'cargo') res = await checkRustPackage(clean);
    else res = await checkMavenPackage(clean);

    return Boolean(res && res.exists === true);
  } catch {
    return false;
  }
}

export async function applyFixes(targetDir, fixes, { dryRun = false, verifyReplacement = true } = {}) {
  const results = [];
  const byFile = new Map();
  for (const fx of fixes) {
    if (!fx.new || typeof fx.new !== 'string') {
      results.push({ ...fx, applied: false, reason: 'no suggestion' });
      continue;
    }
    if (!byFile.has(fx.file)) byFile.set(fx.file, []);
    byFile.get(fx.file).push(fx);
  }

  const realTargetDir = await fs.realpath(targetDir).catch(() => path.resolve(targetDir));

  for (const [relFile, fileFixes] of byFile) {
    const abs = path.resolve(targetDir, relFile);
    const relative = path.relative(path.resolve(targetDir), abs);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      for (const fx of fileFixes) results.push({ ...fx, applied: false, reason: 'file outside target directory' });
      continue;
    }

    // Guard against symlink traversal / escaping target directory
    let realAbs;
    try {
      realAbs = await fs.realpath(abs);
    } catch (err) {
      for (const fx of fileFixes) results.push({ ...fx, applied: false, reason: `read error: ${err.code || err.message}` });
      continue;
    }

    const realRel = path.relative(realTargetDir, realAbs);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      for (const fx of fileFixes) results.push({ ...fx, applied: false, reason: 'rejected: symlinked path points outside target directory' });
      continue;
    }

    // The backup destination must be absent or a plain file. A symlink — or a
    // directory squatting on the .bak name — would read as "backup exists"
    // while nothing is actually preserved.
    const bakPath = `${abs}.slop-deps.bak`;
    const bakStat = await fs.lstat(bakPath).catch(() => null);
    if (bakStat && (bakStat.isSymbolicLink() || !bakStat.isFile())) {
      const reason = bakStat.isSymbolicLink()
        ? 'rejected: backup destination is a symlink'
        : 'rejected: backup destination exists and is not a regular file';
      for (const fx of fileFixes) results.push({ ...fx, applied: false, reason });
      continue;
    }

    let content;
    try {
      content = await fs.readFile(abs, 'utf-8');
    } catch (err) {
      for (const fx of fileFixes) results.push({ ...fx, applied: false, reason: `read error: ${err.code || err.message}` });
      continue;
    }

    const lines = content.split('\n');
    let changed = 0;
    const fileResults = [];

    for (const fx of fileFixes) {
      if (!fx.old.trim()) {
        fileResults.push({ ...fx, applied: false, reason: 'rejected: empty original line' });
        continue;
      }
      const idx = fx.line && fx.line >= 1 && fx.line <= lines.length ? fx.line - 1
        : lines.findIndex(l => l.includes(fx.old));
      if (idx === -1 || !lines[idx] || !lines[idx].includes(fx.old.trim().slice(0, 20))) {
        fileResults.push({ ...fx, applied: false, reason: 'original line not found' });
        continue;
      }
      const before = lines[idx];
      // Function replacer: a string replacement expands `$&`, `$1`, `$'` in the
      // model-supplied line, which would smuggle text past isSafeReplacement().
      const after = before.replace(fx.old, () => fx.new);
      if (!isSafeReplacement(before, after, relFile)) {
        fileResults.push({ ...fx, applied: false, reason: 'rejected: only the package specifier may change (possible injection)' });
        continue;
      }
      if (after === before) {
        fileResults.push({ ...fx, applied: false, reason: 'no textual change' });
        continue;
      }
      if (verifyReplacement) {
        const lowerRel = relFile.toLowerCase();
        const base = path.basename(lowerRel);
        // Manifest-aware ecosystem: pyproject.toml / Cargo.toml must verify
        // against their own registries, not npm (#8)
        const eco = /\.pyi?$/.test(lowerRel)
          || /(?:^|[\\/])(?:requirements|constraints)(?:[-.][^\\/]*)?\.txt$/.test(lowerRel)
          || base === 'pyproject.toml' || base === 'pipfile' || base === 'setup.cfg' || base === 'setup.py' ? 'pypi'
          : lowerRel.endsWith('.rs') || base === 'cargo.toml' ? 'cargo'
          : /\.(?:gradle|gradle\.kts|xml|kt|kts)$/.test(lowerRel) ? 'maven'
          : 'npm';
        const cand = extractReplacementPackage(after, relFile);
        if (cand) {
          const ok = await verifyReplacementPackage(cand, eco);
          if (!ok) {
            fileResults.push({
              ...fx,
              applied: false,
              reason: `rejected: AI suggested replacement '${cand}' does not exist on registry (secondary hallucination)`
            });
            continue;
          }
        }
      }
      lines[idx] = after;
      changed++;
      fileResults.push({ ...fx, applied: true, line: idx + 1, before, after });
    }

    // Manifest atomicity check: never partially write a manifest
    const isManifest = /\.(json|toml|xml|cfg|txt)$/i.test(relFile) || /^(Pipfile|setup\.py|build\.gradle.*|pom\.xml)$/i.test(path.basename(relFile));
    if (isManifest && fileResults.some(r => !r.applied)) {
      for (const r of fileResults) {
        if (r.applied) {
          r.applied = false;
          r.reason = 'manifest write aborted: one or more package replacements in this manifest were rejected or unresolvable';
        }
      }
      changed = 0;
    }

    results.push(...fileResults);

    if (changed > 0 && !dryRun) {
      // Keep the FIRST backup only: flag 'wx' fails (EEXIST) if a .bak already
      // exists. Any other failure means the source would be rewritten with no
      // backup at all, so abort this file instead of destroying the original.
      try {
        await fs.writeFile(bakPath, content, { encoding: 'utf-8', flag: 'wx' });
      } catch (err) {
        if (err.code !== 'EEXIST') {
          for (const r of fileResults) {
            if (r.applied) {
              r.applied = false;
              r.reason = `rejected: backup could not be written (${err.code || err.message})`;
            }
          }
          continue;
        }
      }

      // Atomic write via temp file + rename with rollback; rename drops the
      // original mode, so re-apply it (a 755 script must stay executable)
      let mode = null;
      try { mode = (await fs.stat(abs)).mode & 0o777; } catch {}
      const tmpPath = `${abs}.tmp.${Date.now()}.${Math.random().toString(36).slice(2)}`;
      try {
        await fs.writeFile(tmpPath, lines.join('\n'), 'utf-8');
        if (mode !== null) await fs.chmod(tmpPath, mode).catch(() => {});
        await fs.rename(tmpPath, abs);
      } catch (writeErr) {
        await fs.unlink(tmpPath).catch(() => {});
        await fs.writeFile(abs, content, 'utf-8').catch(() => {});
        throw writeErr;
      }
    }
  }

  return results;
}
