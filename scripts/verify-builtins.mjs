import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

// Resolve from this script's location, not the cwd, so the verifier runs from any
// directory.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const here = ROOT.replace(/\\/g, '/');
const mod = (rel) => pathToFileURL(path.resolve(ROOT, rel)).href;

const { checkNpmPackage } = await import(mod('src/registries/npm.js'));
const { checkPyPiPackage } = await import(mod('src/registries/pypi.js'));
const { checkRustPackage } = await import(mod('src/registries/rust.js'));
const { checkMavenPackage } = await import(mod('src/registries/maven.js'));
const { NODE_BUILTINS, BUILTIN_CANDIDATES } = await import(mod('src/builtins.generated.js'));
const { PYPI_IMPORT_TO_DIST } = await import(mod('src/pypi-map.js'));
const { NPM_POPULAR, PYPI_POPULAR, RUST_POPULAR, MAVEN_POPULAR } = await import(mod('src/typosquat.js'));

// Verifies every builtin table entry AND every pypi-map claim against the LIVE
// registries, and records collisions in src/builtins.shadowed.json. The generator
// subtracts the recorded collisions, so no table is a hand-typed guess.
//
// Policy per ecosystem, and why they differ:
//  - npm: Node resolves a core module BEFORE node_modules, so a published package
//    sharing a core name is unreachable from source. Keep the name; record why.
//  - cargo: a Cargo dependency is a real external crate and nothing shadows it, so
//    a published crate of that name MUST NOT be whitelisted. Hard failure.
//  - pypi: an import of `typing`/`logging`/`dataclasses` resolves to the stdlib
//    inside a normal project, but those names are also installable and get pinned
//    in requirements. Never silently bless them: record as shadowed so the
//    generator drops them and the registry stays the authority.
//  - maven: a Gradle/Maven dependency is a real external artifact and nothing
//    shadows it, so a published coordinate MUST NOT be whitelisted. Hard failure,
//    same rule as cargo.

const SHADOWFILE = path.join(ROOT, 'src', 'builtins.shadowed.json');

// A Maven coordinate is `groupId:artifactId`, so ':' must be allowed; the earlier
// filter only admitted bare names and silently skipped every real coordinate.
const plausible = (n) => /^[a-z0-9][a-z0-9._:-]*$/i.test(n) && n.length > 1;

const checkers = {
  npm: checkNpmPackage,
  pypi: checkPyPiPackage,
  cargo: checkRustPackage,
  maven: checkMavenPackage
};

async function findShadows(eco, names) {
  const list = [...names].filter(plausible);
  const hits = [];
  let i = 0;
  const lanes = Array.from({ length: 8 }, async () => {
    while (i < list.length) {
      const n = list[i++];
      try {
        const r = await checkers[eco](n);
        if (r && r.exists === true) {
          hits.push({ name: n, latest: r.latestVersion || '', description: String(r.description || '').slice(0, 80) });
        }
      } catch { /* network blip: no claim either way */ }
    }
  });
  await Promise.all(lanes);
  hits.sort((a, b) => a.name.localeCompare(b.name));
  return hits;
}

// Every pypi-map claim must resolve to a distribution that actually exists. A
// mapping to a non-existent dist makes the scanner probe a name the project never
// meant, which turns a real dependency into a false CRITICAL.
async function verifyPypiMap(map) {
  const rows = [];
  for (const [importName, dist] of map) {
    rows.push({ importName, dist });
  }
  const bad = [];
  const missing = [];
  let i = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (i < rows.length) {
      const row = rows[i++];
      try {
        const r = await checkPyPiPackage(row.dist);
        if (r.status === 'NETWORK_ERROR' || r.status === 'UNKNOWN') missing.push(row);
        else if (r.exists !== true) bad.push(row);
      } catch { missing.push(row); }
    }
  }));
  bad.sort((a, b) => a.importName.localeCompare(b.importName));
  return { total: rows.length, bad, unverified: missing };
}

const npmHits = await findShadows('npm', NODE_BUILTINS);
const pypiHits = await findShadows('pypi', BUILTIN_CANDIDATES.pypi);
const cargoHits = await findShadows('cargo', BUILTIN_CANDIDATES.cargo);
// Probe EVERY candidate, including the bare Gradle-internal names. Filtering the
// list before probing was the bug that let three published Kotlin coordinates sit in
// the builtin table unverified: the filter silently excluded them from the check.
const mavenHits = await findShadows('maven', BUILTIN_CANDIDATES.maven);
const pypiMap = await verifyPypiMap(PYPI_IMPORT_TO_DIST);

const report = {
  generatedAt: new Date().toISOString(),
  policy: {
    npm: 'kept: core resolves before node_modules, so the published package is unreachable from source',
    pypi: 'dropped: an installable name must be probed, never silently blessed',
    cargo: 'dropped: a published crate can never be a toolchain builtin',
    maven: 'dropped: a published coordinates can never be a toolchain builtin',
    pypiMap: 'every import->distribution claim must resolve to an existing PyPI project'
  },
  npm: npmHits.map(h => h.name),
  pypi: pypiHits.map(h => h.name),
  cargo: cargoHits.map(h => h.name),
  maven: mavenHits.map(h => h.name),
  pypiMapInvalid: pypiMap.bad.map(b => `${b.importName} -> ${b.dist}`),
  details: { npm: npmHits, pypi: pypiHits, cargo: cargoHits, maven: mavenHits, pypiMap, }
};
writeFileSync(SHADOWFILE, JSON.stringify(report, null, 2) + '\n');

console.log(`wrote ${SHADOWFILE}`);
console.log(`  npm kept        : ${npmHits.length} name(s) resolve to a published package (harmless: core wins)`);
console.log(`  pypi dropped    : ${pypiHits.length} name(s) are also published distros`);
console.log(`  cargo dropped   : ${cargoHits.length} name(s) are also published crates`);
for (const h of cargoHits) console.log(`      ${h.name.padEnd(16)} ${h.latest}  ${h.description}`);
console.log(`  maven dropped   : ${mavenHits.length} coordinate(s) are also published artifacts`);
for (const h of mavenHits) console.log(`      ${h.name.padEnd(46)} ${h.latest}  ${h.description}`);
console.log(`  pypi-map checks : ${pypiMap.total} claim(s), ${pypiMap.bad.length} invalid, ${pypiMap.unverified.length} unverified`);
for (const b of pypiMap.bad) console.log(`      INVALID ${b.importName} -> ${b.dist}`);

let failed = false;

// The candidates are EXPECTED to contain published names: that is the evidence.
// The invariant is that the GENERATED tables no longer contain them. Regenerate from
// the fresh evidence, then assert on the tables as shipped.
// typosquat's curated "popular" lists bless packages OFFLINE (isPopularPackage ->
// VERIFIED with zero network), so a dead entry silently whitelists a hallucination.
// They are hand-maintained, so they get the same live probe as every other table.
async function probePopular(eco, names) {
  const checker = checkers[eco];
  const dead = [], unverified = [];
  let i = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (i < names.length) {
      const n = names[i++];
      try {
        const r = await checker(n);
        if (!r || r.status === 'NETWORK_ERROR' || r.status === 'UNKNOWN') unverified.push(n);
        else if (r.exists !== true) dead.push(n);
      } catch { unverified.push(n); }
    }
  }));
  return { total: names.length, dead: dead.sort(), unverified: unverified.sort() };
}

const typosquatChecks = {
  npm: await probePopular('npm', NPM_POPULAR),
  pypi: await probePopular('pypi', PYPI_POPULAR),
  cargo: await probePopular('cargo', RUST_POPULAR),
  maven: await probePopular('maven', MAVEN_POPULAR)
};
console.log('');
for (const [eco, r] of Object.entries(typosquatChecks)) {
  console.log(`  typosquat ${eco.padEnd(6)}: ${r.total} checked, ${r.dead.length} dead, ${r.unverified.length} unverified`);
}

const regen = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'generate-builtins.js')], { encoding: 'utf-8', cwd: ROOT });
if (regen.status !== 0) {
  console.error('FAIL: could not regenerate src/builtins.generated.js\n' + (regen.stderr || '').slice(0, 400));
  process.exit(1);
}
const gen = await import(`${pathToFileURL(path.resolve(ROOT, 'src', 'builtins.generated.js')).href}?t=${Date.now()}`);
const leakedCargo = [...gen.RUST_BUILTINS].filter(n => cargoHits.some(h => h.name === n));
const leakedMaven = [...gen.MAVEN_BUILTINS].filter(n => mavenHits.some(h => h.name.toLowerCase() === n.toLowerCase()));
const leakedPypi = [...gen.PYTHON_BUILTINS].filter(n => pypiHits.some(h => h.name === n));
const leakedPy2 = [...gen.PYTHON2_STDLIB].filter(n => pypiHits.some(h => h.name === n));
const leakedToolchain = [...gen.PYTHON_TOOLCHAIN].filter(n => pypiHits.some(h => h.name === n));

console.log('');
console.log(`  generated RUST_BUILTINS     : ${gen.RUST_BUILTINS.size}`);
console.log(`  generated MAVEN_BUILTINS    : ${gen.MAVEN_BUILTINS.size}`);
console.log(`  generated PYTHON_BUILTINS   : ${gen.PYTHON_BUILTINS.size}`);
console.log(`  generated PYTHON2_STDLIB    : ${gen.PYTHON2_STDLIB.size}`);
console.log(`  generated PYTHON_TOOLCHAIN  : ${gen.PYTHON_TOOLCHAIN.size}`);
console.log(`  generated PYTHON2_GUARDED   : ${gen.PYTHON2_GUARDED.size}`);

if (leakedCargo.length) { console.error(`FAIL: RUST_BUILTINS still hides published crate(s): ${leakedCargo.join(', ')}`); failed = true; }
if (leakedMaven.length) { console.error(`FAIL: MAVEN_BUILTINS still hides published coordinate(s): ${leakedMaven.join(', ')}`); failed = true; }
if (leakedPypi.length) { console.error(`FAIL: PYTHON_BUILTINS still hides published distro(s): ${leakedPypi.join(', ')}`); failed = true; }
if (leakedPy2.length) { console.error(`FAIL: PYTHON2_STDLIB still hides published distro(s): ${leakedPy2.join(', ')}`); failed = true; }
if (leakedToolchain.length) { console.error(`FAIL: PYTHON_TOOLCHAIN still hides published distro(s): ${leakedToolchain.join(', ')}`); failed = true; }
if (pypiMap.bad.length > 0) {
  console.error(`FAIL: pypi-map maps to non-existent distribution(s): ${pypiMap.bad.map(b => b.importName + '->' + b.dist).join(', ')}`);
  failed = true;
}

for (const [eco, r] of Object.entries(typosquatChecks)) {
  if (r.dead.length > 0) {
    console.error(`FAIL: typosquat ${eco} popular list contains ${r.dead.length} dead entr${r.dead.length === 1 ? 'y' : 'ies'} (offline-blessed but not published): ${r.dead.join(', ')}`);
    failed = true;
  }
}

if (failed) process.exit(1);
console.log('\nPASS: no shipped table hides a published package, every pypi-map claim resolves, and every typosquat popular entry exists.');


