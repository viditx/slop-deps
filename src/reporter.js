import { VERSION } from './version.js';

const RAW = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

const isColorSupported = Boolean((process.stdout.isTTY || process.env.CI) && !process.env.NO_COLOR);
const c = isColorSupported
  ? RAW
  : Object.fromEntries(Object.keys(RAW).map(k => [k, '']));

export function printBanner() {
  console.log(`${c.dim}slop-deps v${VERSION}${c.reset}\n`);
}

export function printResults(findings, stats, { verbose = false } = {}) {
  if (findings.length === 0) {
    console.log(`  ${c.green}✔${c.reset} No foreign packages found to verify.\n`);
    return;
  }

  // findings are per occurrence now; stats.packages stays the probed-package count
  const pkgCount = stats.packages ?? stats.total;
  const critical = findings.filter(f => f.risk === 'CRITICAL');
  const high = findings.filter(f => f.risk === 'HIGH');
  const warn = findings.filter(f => f.risk === 'WARN');
  const clean = findings.filter(f => f.risk === 'CLEAN');

  // Non-gating notices flood default output on real repos (a monorepo can
  // carry hundreds of dynamic imports and deliberately-fake fixture imports):
  // collapse them to one counted line by default, list every one under
  // --verbose. JSON output is unaffected — findings still carry them all.
  const dynamicWarn = warn.filter(f => f.dynamic);
  const fixtureWarn = warn.filter(f => f.status === 'FIXTURE');
  const shownWarn = verbose ? warn : warn.filter(f => !f.dynamic && f.status !== 'FIXTURE');

  const issues = [...critical, ...high, ...shownWarn];

  if (issues.length > 0) {
    for (const item of issues) {
      const loc = `${item.file}${item.line ? `:${item.line}` : ''}`;
      const prefix = item.risk === 'CRITICAL'
        ? `${c.red}error${c.reset}`
        : `${c.yellow}warning${c.reset}`;

      console.log(`  ${c.bold}${loc}${c.reset}`);

      if (item.risk === 'CRITICAL') {
        if (item.type === 'secret') {
          console.log(`    ${prefix}: leaked credential \x1b[1m${item.name}\x1b[0m${item.raw ? ` (${item.raw})` : ''} — ${item.message}\n`);
        } else {
          console.log(`    ${prefix}: package '${c.bold}${item.name}${c.reset}' does not exist on ${item.ecosystem}\n`);
        }
      } else {
        const detail = item.message || (item.suggestion ? `looks like typosquat of '${item.suggestion}'` : 'unverified package');
        console.log(`    ${prefix}: ${item.name} (${item.ecosystem}) - ${detail}\n`);
      }
    }
  }

  if (!verbose && (dynamicWarn.length > 0 || fixtureWarn.length > 0)) {
    const breakdown = [];
    if (dynamicWarn.length > 0) breakdown.push(`${dynamicWarn.length} dynamic import${dynamicWarn.length > 1 ? 's' : ''} not statically resolvable`);
    if (fixtureWarn.length > 0) breakdown.push(`${fixtureWarn.length} in test/fixture paths`);
    console.log(`  ${c.yellow}▲${c.reset} ${breakdown.join(', ')} — not printed individually; run with --verbose to list them.\n`);
  }

  // Summary line
  const parts = [];
  if (critical.length > 0) {
    parts.push(`${c.red}${critical.length} error${critical.length > 1 ? 's' : ''}${c.reset}`);
  }
  if (high.length + warn.length > 0) {
    const totalWarn = high.length + warn.length;
    parts.push(`${c.yellow}${totalWarn} warning${totalWarn > 1 ? 's' : ''}${c.reset}`);
  }

  if (parts.length > 0) {
    console.log(`  ${parts.join(', ')} (${pkgCount} unique packages checked, ${stats.total} import reference${stats.total === 1 ? '' : 's'})\n`);
  } else {
    console.log(`  ${c.green}✔${c.reset} All ${pkgCount} packages verified on registry.\n`);
  }

  // Lookalike notes on CLEAN findings (#37): "closely resembles X" hints only
  // reached JSON output before — surface them in the human report too.
  const notes = clean.filter(f => f.message && /resembles|verify this/i.test(f.message));
  if (notes.length > 0) {
    console.log(`  ${c.yellow}▲ Notes${c.reset} (verified, but worth a look):`);
    const seenNotes = new Set();
    for (const n of notes) {
      const key = `${n.name}|${n.message}`;
      if (seenNotes.has(key)) continue;
      seenNotes.add(key);
      console.log(`    ${n.name} (${n.ecosystem}) — ${n.message}`);
    }
    console.log('');
  }

  // Informational notices (unresolved versionless Gradle plugins). Hidden by
  // default so a clean multi-module build prints no warnings; --verbose lists them.
  const infos = findings.filter(f => f.risk === 'INFO');
  if (verbose && infos.length > 0) {
    console.log(`  ${c.dim}Info${c.reset} (${infos.length} unresolved, not probed):`);
    for (const item of infos) {
      console.log(`    ${c.dim}${item.file}${item.line ? `:${item.line}` : ''}${c.reset} ${item.name} — ${item.message || 'unresolved'}`);
    }
    console.log('');
  }
}

export function printUserWarning(criticalCount) {
  console.log(`  ${c.red}${c.bold}⚠️  SECURITY WARNING: AI AGENT HALLUCINATIONS DETECTED!${c.reset}`);
  console.log(`  ${c.red}------------------------------------------------------------------------${c.reset}`);
  console.log(`  Found ${c.bold}${criticalCount}${c.reset}${c.red} non-existent package import(s) hallucinated by AI coding assistants.${c.reset}`);
  console.log(`  ${c.bold}DO NOT run 'npm install' or 'pip install' on this repository right now!${c.reset}`);
  console.log(`  Attackers actively monitor and register hallucinated package names with malicious`);
  console.log(`  preinstall/setup.py scripts to compromise developer machines.`);
  console.log(`  ${c.red}------------------------------------------------------------------------${c.reset}\n`);
}
