import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Resolve everything from THIS script's location, never the cwd: the generator must
// work when invoked from any directory (`node /path/to/scripts/generate-builtins.js`).
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const p = (...parts) => path.join(ROOT, ...parts);

// Generates src/builtins.generated.js.
//
// There are no package-name lists in this file. Every table is derived from one of:
//   1. the running interpreter  (Node builtinModules, CPython sys.stdlib_module_names)
//   2. scripts/builtins-candidates.json  (documented historical/runtime candidates)
//   3. src/builtins.shadowed.json        (live-registry evidence, written by the verifier)
//
// Rule applied to every candidate table: if the name is a PUBLISHED package it is
// subtracted. A supply-chain scanner must never bless a name that resolves on a
// registry, because that hides a real dependency.

const CANDIDATES = JSON.parse(readFileSync(p('scripts', 'builtins-candidates.json'), 'utf-8'));

// Live-registry evidence. Absent on a clean checkout; the verifier writes it.
const shadowPath = p('src', 'builtins.shadowed.json');
let SHADOW = { npm: [], pypi: [], cargo: [], maven: [] };
try {
  const parsed = JSON.parse(readFileSync(shadowPath, 'utf-8'));
  SHADOW = {
    npm: Array.isArray(parsed.npm) ? parsed.npm : [],
    pypi: Array.isArray(parsed.pypi) ? parsed.pypi : [],
    cargo: Array.isArray(parsed.cargo) ? parsed.cargo : [],
    maven: Array.isArray(parsed.maven) ? parsed.maven : []
  };
} catch {
  console.warn(`warn: ${shadowPath} missing — run "npm run verify:builtins" first, otherwise no candidate is trusted.`);
}
const shadowed = (eco) => new Set(SHADOW[eco].map(n => String(n).toLowerCase()));
const SHADOWED = {
  npm: shadowed('npm'), pypi: shadowed('pypi'),
  cargo: shadowed('cargo'), maven: shadowed('maven')
};

const out = [];
const hdr = (label) => out.push(`// ${label}`);
const emitSet = (name, arr) => {
  out.push(`export const ${name} = new Set(${JSON.stringify(arr, null, 0).replace(/","/g, '", "')});`);
  out.push('');
};
const emitJson = (name, value) => {
  out.push(`export const ${name} = ${JSON.stringify(value)};`);
  out.push('');
};

// ---- Node: the interpreter's own answer, minus any published npm package.
// Node resolves a core module BEFORE node_modules, so a published package sharing a
// core name is unreachable from source and cannot hide a dependency. Those names are
// kept, and recorded as evidence in the shadow file.
const nodeAll = [...new Set(builtinModules
  .filter(m => !m.startsWith('node:'))
  .map(m => m.replace(/^node:/, '')))].sort();

// ---- Python 3: every installed interpreter's stdlib, minus published distros.
const pyVersions = ['3.11', '3.14'];
const pySets = [];
for (const v of pyVersions) {
  // Portable discovery: Windows `py` launcher first, then POSIX interpreter
  // names. A machine may have any subset; the union uses what exists, and a
  // machine with no Python at all still generates a Node-only table.
  const PY_QUERY = 'import sys,json;print(json.dumps(sorted(sys.stdlib_module_names)))';
  let names = null;
  for (const [cmd, pre] of [['py', [`-${v}`]], [`python${v}`, []], ['python3', []], ['python', []]]) {
    const r = spawnSync(cmd, [...pre, '-c', PY_QUERY], { encoding: 'utf-8' });
    if (r.status !== 0) continue;
    try { names = JSON.parse(r.stdout); break; } catch { /* not a usable python */ }
  }
  if (!names) { console.error(`warn: no python${v} found (tried py, python${v}, python3, python)`); continue; }
  pySets.push({ v, names });
}
const pyAll = [...new Set(pySets.flatMap(s => s.names))].map(n => n.toLowerCase()).sort();

// ---- Python 2: the recorded 2.x stdlib snapshot, minus published distros.
const py2Candidates = CANDIDATES.python2Stdlib.map(n => n.toLowerCase());
// ---- Interpreter-embedded, not importable stdlib (Blender), minus published.
const pyToolchainCandidates = CANDIDATES.pythonToolchain.map(n => n.toLowerCase());
// ---- Alternative-runtime modules are NOT listed here: a name the registry cannot
// resolve is handled as unverifiable at scan time (see index.js), not whitelisted.

const pyBuiltins = pyAll.filter(n => !SHADOWED.pypi.has(n));
const py2Builtins = [...new Set(py2Candidates)].filter(n => !SHADOWED.pypi.has(n)).sort();
const pyToolchain = [...new Set(pyToolchainCandidates)].filter(n => !SHADOWED.pypi.has(n)).sort();

// The guarded set is COMPUTED from verified evidence only: a name qualifies when the
// live registry proved it is a published distribution AND it is also a stdlib module
// name (in either the 3.x union or the 2.x snapshot). Nothing is seeded by hand.
// A guarded import of a name the registry CANNOT resolve at all is not "hallucinated"
// either — it belongs to another runtime (Jython's `java`, PyPy's `_pypy_*`), so the
// scanner demotes it to unverifiable instead of inventing a name. See index.js.
const guardedCandidates = [
  ...py2Candidates.filter(n => SHADOWED.pypi.has(n)),
  ...pyAll.filter(n => SHADOWED.pypi.has(n))
];
const pyGuarded = [...new Set(guardedCandidates)].sort();

// ---- Rust: candidate roots (recorded data), minus published crates.
const rustBuiltins = [...new Set(CANDIDATES.rustCandidates.map(n => n.toLowerCase()))]
  .filter(n => !SHADOWED.cargo.has(n)).sort();

// ---- Maven: candidate coordinates (recorded data), minus published artifacts.
// Bare Java/Gradle package names are deliberately absent: a Gradle dependency is
// always group:artifact, so a bare name is not a coordinate and cannot be verified.
const mavenBuiltins = [...new Set(CANDIDATES.mavenCandidates.map(n => n.toLowerCase()))]
  .filter(n => !SHADOWED.maven.has(n)).sort();

out.unshift(`// GENERATED FILE — do not edit by hand.
// Regenerate: node scripts/generate-builtins.js  (or: npm run build:builtins)
//
// No package-name list is hand-typed in the generator. Sources:
//  - Node   : require('node:module').builtinModules of the running interpreter
//  - Python3: sys.stdlib_module_names of every installed interpreter
//  - Python2 / toolchain / alt-runtime / Rust / Maven candidates:
//            scripts/builtins-candidates.json (documented data, see its provenance)
// Every candidate is re-probed against the live registries by
// scripts/verify-builtins.mjs, and any entry that IS published is subtracted here
// (see src/builtins.shadowed.json). A name that resolves on a registry is a real
// dependency; blessing it would hide it.
`);

hdr(`Node.js ${process.version}: builtinModules (${nodeAll.length})`);
emitSet('NODE_BUILTINS', nodeAll);

hdr(`Python: sys.stdlib_module_names of ${pySets.map(s => s.v).join(' + ')} minus ${pyAll.length - pyBuiltins.length} published distro(s) (${pyBuiltins.length})`);
emitSet('PYTHON_BUILTINS', pyBuiltins);

hdr(`Python: full stdlib union incl. names that are also published distros (${pyAll.length})`);
out.push('// Used only to decide a SOURCE import: `typing`/`logging`/`dataclasses` resolve to the');
out.push('// stdlib inside a project. A manifest declaration of the same name stays probeable.');
emitSet('PYTHON_STDLIB_ALL', pyAll);

hdr(`Python 2.7 stdlib snapshot minus published distros (${py2Builtins.length} of ${new Set(py2Candidates).size})`);
out.push('// Legacy `sys.version_info[0] < 3` shims import these 2.x module names, which never');
out.push('// existed as distributions. Names that ARE published are excluded here and move to');
out.push('// PYTHON2_GUARDED instead.');
emitSet('PYTHON2_STDLIB', py2Builtins);

hdr(`Python 2.7 stdlib snapshot, unfiltered candidates (${new Set(py2Candidates).size})`);
out.push('// Kept UNFILTERED so the verifier re-probes the whole set: probing only the');
out.push('// survivors would be circular and the collision evidence would vanish after one run.');
emitSet('PYTHON2_STDLIB_CANDIDATES', [...new Set(py2Candidates)].sort());

hdr(`Interpreter-embedded non-stdlib modules, minus published (${pyToolchain.length})`);
emitSet('PYTHON_TOOLCHAIN', pyToolchain);

hdr(`Alternative-runtime modules + stdlib names that are also published (guard-only, ${pyGuarded.length})`);
out.push('// Each entry is here because the LIVE REGISTRY proved the name exists as a package.');
out.push('// Such a name resolves only inside an `if sys.version_info`/`sys.platform` guard, so a');
out.push('// bare `import urlparse` in Python 3 code is still reported.');
emitSet('PYTHON2_GUARDED', pyGuarded);

hdr(`Rust language roots minus published crates (${rustBuiltins.length} of ${new Set(CANDIDATES.rustCandidates).size})`);
out.push('// rustc ships these roots. Anything published on crates.io is a real dependency and is');
out.push('// excluded below (see src/builtins.shadowed.json).');
emitSet('RUST_BUILTINS', rustBuiltins);

hdr(`Gradle toolchain coordinates minus published artifacts (${mavenBuiltins.length} of ${new Set(CANDIDATES.mavenCandidates).size})`);
out.push('// Gradle ships the embedded Kotlin runtime; a published coordinate is a real dependency');
out.push('// and is excluded below. Bare Java package names are not coordinates at all, so they are');
out.push('// not listed — Gradle detection covers the Android/Gradle API surface instead.');
emitSet('MAVEN_BUILTINS', mavenBuiltins);

hdr('Verification candidate sets (unfiltered)');
emitJson('BUILTIN_CANDIDATES', {
  pypi: [...new Set([...py2Candidates, ...pyToolchainCandidates, ...pyAll])].sort(),
  cargo: [...new Set(CANDIDATES.rustCandidates.map(n => n.toLowerCase()))].sort(),
  maven: [...new Set(CANDIDATES.mavenCandidates.map(n => n.toLowerCase()))].sort()
});

mkdirSync(p('src'), { recursive: true });
writeFileSync(p('src', 'builtins.generated.js'), out.join('\n') + '\n');

console.log('wrote src/builtins.generated.js');
console.log('  node          :', nodeAll.length);
console.log('  python        :', pyBuiltins.length, `of ${pyAll.length} (${pySets.map(s => s.v).join(' + ')})`);
console.log('  python2       :', py2Builtins.length, `of ${new Set(py2Candidates).size}`);
console.log('  toolchain     :', pyToolchain.length);
console.log('  guard-only    :', pyGuarded.length);
console.log('  rust          :', rustBuiltins.length, `of ${new Set(CANDIDATES.rustCandidates).size}`);
console.log('  maven         :', mavenBuiltins.length, `of ${new Set(CANDIDATES.mavenCandidates).size}`);
console.log('  shadow records:', Object.entries(SHADOW).map(([k, v]) => `${k}=${v.length}`).join(' '));
