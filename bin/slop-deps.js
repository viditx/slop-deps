#!/usr/bin/env node

import path from 'path';
import os from 'os';
import { scanDirectory, scanStagedFiles } from '../src/index.js';
import { printBanner, printResults, printUserWarning } from '../src/reporter.js';
import { updateAgentSystemInstructions } from '../src/agent-guard.js';
import { toSarif } from '../src/sarif.js';
import { updateCorpus } from '../src/update-corpus.js';
import { profileFromChoice, applyProfile } from '../src/profiles.js';
import { VERSION } from '../src/version.js';

const FIX_SYSTEM = `You fix broken package imports in source code. The scanner found imports referencing packages that do not exist on the registry (AI hallucinations) or that typosquat popular packages. For each finding, return the corrected import line: keep the language, style and named bindings identical, only change the package specifier to the real package the code clearly intended. If no real package plausibly matches, set "new" to null. Respond ONLY with a JSON array, no prose, no code fences.`;

const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  console.log(`
slop-deps: Dependency Hallucination & Typosquat Scanner

USAGE:
  npx slop-deps [options]
  npx slop-deps check <package-name> [--npm | --pypi | --crates | --maven]
  npx slop-deps init

COMMANDS:
  check <name>        Verify a single package name against registry before install
  init                Interactive setup wizard: pick a scanning profile, install the
                      zero-dependency .git/hooks/pre-commit security gate, save profile
                      to .slopdepsrc.json

OPTIONS:
  -d, --dir <path>    Specify directory to scan (default: current working directory)
  --profile <name>    init only, non-interactive: lean | full | custom (default: lean)
  --staged            Scan only files staged in git (pre-commit mode)
  --offline           Privacy mode: bundled corpus + local cache only, zero network
  --private           Alias for --offline
  --trust-config      Load repository .slopdepsrc.json configuration
  --clear-cache       Wipe the local verdict cache and exit
  --update-corpus     Refresh the auto-generated typosquat corpus from live registries
  --fix               Attempt BYOK AI-assisted import repair with .slop-deps.bak backups
  --json              Output findings as raw JSON (ideal for CI/CD pipelines)
  --sarif             Output SARIF 2.1.0 for GitHub code scanning
  --strict            Exit 2 on suspicious/unverifiable findings (a confirmed
                      hallucination still exits 1 — code 1 always wins)
  --verbose           Also list informational notices (unresolved versionless
                      Gradle plugins) that are hidden by default
  --no-secrets        Disable the leaked-credential scan (on by default;
                      opt out per-repo with "secrets": false in .slopdepsrc.json)
  -v, --version       Display version number
  -h, --help          Display this help message

EXIT CODES:
  0   All dependencies verified or clean
  1   Confirmed hallucinated package detected (always wins over code 2;
      fails CI/CD or pre-commit)
  2   Target directory not found, tool error, network verification
      incomplete, or a package that exists but looks suspicious / could
      not be verified (only when no code-1 condition is present)
`);
  process.exit(0);
}

if (args.includes('--version') || args.includes('-v')) {
  console.log(VERSION);
  process.exit(0);
}

const isJson = args.includes('--json');
const isSarif = args.includes('--sarif');
const isStrict = args.includes('--strict');
const isStaged = args.includes('--staged');
const isOffline = args.includes('--offline') || args.includes('--private');
const isClearCache = args.includes('--clear-cache');
const isUpdateCorpus = args.includes('--update-corpus');
const isFix = args.includes('--fix');
let explicitDir = false;
let targetDir = process.cwd();

if (args[0] !== 'init' && args[0] !== 'check') {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '-d') {
      if (args[i + 1] && !args[i + 1].startsWith('-')) {
        targetDir = path.resolve(process.cwd(), args[++i]);
        explicitDir = true;
      } else {
        console.error(`\x1b[31m✖ ERROR:\x1b[0m Option '${arg}' requires a directory path.\n`);
        process.exit(2);
      }
    } else if (arg.startsWith('--dir=')) {
      targetDir = path.resolve(process.cwd(), arg.slice(6));
      explicitDir = true;
    } else if (arg.startsWith('-d=')) {
      targetDir = path.resolve(process.cwd(), arg.slice(3));
      explicitDir = true;
    } else if (['--json', '--strict', '--sarif', '--staged', '--offline', '--private', '--trust-config', '--verbose', '--no-secrets', '--clear-cache', '--update-corpus', '--fix'].includes(arg)) {
      // Valid flags
    } else if (!arg.startsWith('-')) {
      targetDir = path.resolve(process.cwd(), arg);
      explicitDir = true;
    } else if (arg.startsWith('-')) {
      console.error(`\x1b[31m✖ ERROR:\x1b[0m Unrecognized option: '${arg}'. Run 'slop-deps --help' for usage.\n`);
      process.exit(2);
    }
  }
}

function getProfileFlag() {
  const eq = args.find(a => a.startsWith('--profile='));
  if (eq) return eq.slice('--profile='.length).trim().toLowerCase();
  const idx = args.indexOf('--profile');
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('-')) return args[idx + 1].trim().toLowerCase();
  return null;
}

async function runProfileWizard() {
  const readline = await import('node:readline/promises');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log(`
  Choose a scanning profile for this repository:

  \x1b[1m[1]\x1b[0m Lean & Fast   Dependencies only
  \x1b[1m[2]\x1b[0m Full          Dependencies + Code Slop + Secrets
  \x1b[1m[3]\x1b[0m Custom        Pick modules individually
`);
  let choice = '1';
  try {
    choice = ((await rl.question('  Select profile [1-3] (default 1): ')) || '1').trim();
  } catch {
    choice = '1';
  }

  let profile;
  if (choice === '3') {
    const ask = async (label, def) => {
      const raw = ((await rl.question(`  ${label} [y/n] (default ${def ? 'y' : 'n'}): `)) || '').trim().toLowerCase();
      if (!raw) return def;
      return raw.startsWith('y');
    };
    profile = profileFromChoice('3', {
      dependencies: await ask('Scan dependencies for hallucinations & typosquats', true),
      codeSlop: await ask('Scan code for AI placeholder slop (TODO, ...rest of code, debugger, NotImplementedError)', true),
      secrets: await ask('Scan for leaked API keys & secrets (OpenAI, Anthropic, GitHub, AWS, Stripe)', false)
    });
    if (!profile.scan.dependencies && !profile.scan.codeSlop && !profile.scan.secrets) {
      console.log('  \x1b[33m•\x1b[0m Nothing selected — keeping dependency scanning enabled.');
      profile = profileFromChoice('3', { dependencies: true, codeSlop: false, secrets: false });
    }
  } else {
    profile = profileFromChoice(choice === '2' ? '2' : '1');
  }
  rl.close();
  return profile;
}

async function run() {
  if (args[0] === 'init') {
    const fs = await import('fs');
    // Worktrees and submodules keep .git as a FILE — ask git for the real
    // repository dir instead of assuming ./.git exists (#11)
    const { spawnSync } = await import('child_process');
    const rev = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: process.cwd(), encoding: 'utf-8' });
    let gitDir = null;
    if (rev.status === 0 && rev.stdout.trim()) {
      gitDir = path.resolve(process.cwd(), rev.stdout.trim());
    } else {
      const legacy = path.resolve(process.cwd(), '.git');
      if (fs.existsSync(legacy) && fs.statSync(legacy).isDirectory()) gitDir = legacy;
    }
    if (!gitDir) {
      console.error('\x1b[31m✖ ERROR:\x1b[0m No .git repository found in current directory. Run this inside your git repo.\n');
      process.exit(2);
    }

    // Profile selection: --profile flag for scripting, interactive wizard on a
    // TTY, lean default otherwise (keeps CI/non-interactive runs deterministic).
    const profileFlag = getProfileFlag();
    let profile;
    if (profileFlag) {
      profile = profileFlag === 'full'
        ? profileFromChoice('2')
        : profileFlag === 'custom'
          ? profileFromChoice('3')
          : profileFromChoice('1');
    } else if (process.stdin.isTTY) {
      profile = await runProfileWizard();
    } else {
      profile = profileFromChoice('1');
      console.log('  \x1b[33m•\x1b[0m Non-interactive session: defaulting to \x1b[1mLean & Fast\x1b[0m (dependencies only). Re-run in a terminal to pick a profile.');
    }

    // Honor core.hooksPath (husky & friends install there) so the hook
    // actually runs (#11)
    const hp = spawnSync('git', ['config', 'core.hooksPath'], { cwd: process.cwd(), encoding: 'utf-8' });
    const hooksDir = (hp.status === 0 && hp.stdout.trim())
      ? path.resolve(process.cwd(), hp.stdout.trim())
      : path.join(gitDir, 'hooks');
    if (!fs.existsSync(hooksDir)) {
      fs.mkdirSync(hooksDir, { recursive: true });
    }
    const preCommitHook = path.join(hooksDir, 'pre-commit');

    // Never destroy an existing hook (#11): back it up first and say where.
    if (fs.existsSync(preCommitHook)) {
      const existing = fs.readFileSync(preCommitHook, 'utf-8');
      if (!existing.includes('slop-deps')) {
        const bak = `${preCommitHook}.slop-deps.bak`;
        if (!fs.existsSync(bak)) {
          fs.copyFileSync(preCommitHook, bak);
          console.log(`  \x1b[33m•\x1b[0m Existing pre-commit hook backed up to ${path.basename(bak)} (git runs only one hook — merge it back if needed).`);
        }
      }
    }

    // Prefer the locally installed binary and never fetch code from npm at
    // commit time — npx without --no-install executes unpinned remote code on
    // every commit and blocks offline work (#12).
    const hookScript = `#!/bin/sh
# slop-deps pre-commit security gate against hallucinated packages
if [ -x "./node_modules/.bin/slop-deps" ]; then
  exec "./node_modules/.bin/slop-deps" --staged --strict
fi
if command -v slop-deps >/dev/null 2>&1; then
  exec slop-deps --staged --strict
fi
echo "slop-deps pre-commit: not installed locally, skipping the dependency gate." >&2
echo "  install it with: npm install -D slop-deps" >&2
exit 0
`;
    fs.writeFileSync(preCommitHook, hookScript, { mode: 0o755 });
    console.log(`  \x1b[32m✔\x1b[0m Installed git pre-commit hook at ${path.relative(process.cwd(), preCommitHook) || preCommitHook}`);

    const rcPath = path.join(process.cwd(), '.slopdepsrc.json');
    let existingRc = {};
    try {
      existingRc = JSON.parse(fs.readFileSync(rcPath, 'utf-8'));
    } catch {}
    const mergedRc = applyProfile(existingRc, profile);
    fs.writeFileSync(rcPath, JSON.stringify(mergedRc, null, 2) + '\n');
    const enabledModules = [
      mergedRc.scan.dependencies ? 'dependencies' : null,
      mergedRc.scan.codeSlop ? 'code slop' : null,
      mergedRc.scan.secrets ? 'secrets' : null
    ].filter(Boolean).join(' + ');
    console.log(`  \x1b[32m✔\x1b[0m Profile \x1b[1m${mergedRc.profile}\x1b[0m saved to .slopdepsrc.json (scanning: ${enabledModules})`);

    const guardRes = updateAgentSystemInstructions(process.cwd(), []);
    if (guardRes.success) {
      console.log(`  \x1b[32m✔\x1b[0m Initialized AI agent dependency safety guard in \x1b[1m${guardRes.file}\x1b[0m`);
    }

    console.log('  Git will now automatically block any commit containing unverified AI dependencies.\n');
    process.exit(0);
  }

  if (args[0] === 'check') {
    const pkgArg = args[1];
    if (!pkgArg || pkgArg.startsWith('-')) {
      console.error('\x1b[31m✖ ERROR:\x1b[0m Package name required: slop-deps check <package-name> [--ecosystem npm|pypi|crates|maven]\n');
      process.exit(2);
    }
    let eco = 'npm';
    for (let i = 2; i < args.length; i++) {
      const a = args[i];
      if (a === '--pypi' || a === '-p') eco = 'pypi';
      else if (a === '--crates' || a === '-c') eco = 'crates';
      else if (a === '--maven' || a === '-m') eco = 'maven';
      else if (a === '--npm') eco = 'npm';
      else if (a.startsWith('--ecosystem=')) eco = a.slice('--ecosystem='.length).trim().toLowerCase();
      else if (a === '--ecosystem' || a === '-e') {
        const val = args[i + 1];
        if (!val || val.startsWith('-')) {
          console.error(`\x1b[31m✖ ERROR:\x1b[0m Option '${a}' requires an ecosystem: npm | pypi | crates | maven\n`);
          process.exit(2);
        }
        eco = val.trim().toLowerCase();
        i++;
      }
    }

    // Accept ecosystem aliases: cargo/rust == crates (#15)
    if (eco === 'cargo' || eco === 'rust') eco = 'crates';

    if (!['npm', 'pypi', 'crates', 'maven'].includes(eco)) {
      console.error(`\x1b[31m✖ ERROR:\x1b[0m Unknown ecosystem '${eco}'. Use npm | pypi | crates | maven.\n`);
      process.exit(2);
    }

    let checkResult;
    if (eco === 'pypi') {
      const { checkPyPiPackage } = await import('../src/registries/pypi.js');
      checkResult = await checkPyPiPackage(pkgArg);
    } else if (eco === 'crates') {
      const { checkRustPackage } = await import('../src/registries/rust.js');
      checkResult = await checkRustPackage(pkgArg);
    } else if (eco === 'maven') {
      const { checkMavenPackage } = await import('../src/registries/maven.js');
      checkResult = await checkMavenPackage(pkgArg);
    } else {
      const { checkNpmPackage } = await import('../src/registries/npm.js');
      checkResult = await checkNpmPackage(pkgArg);
    }

    // Verdict contract, aligned with the scan exit codes: 0 verified-clean,
    // 1 hallucinated, 2 suspicious / unverifiable / invalid. A network blip or
    // a malformed name must never be reported as a hallucinated package.
    const status = checkResult.status;
    const isUnverifiable = checkResult.exists === null || status === 'UNKNOWN' || status === 'NETWORK_ERROR';
    const isInvalid = status === 'INVALID';
    const isSuspicious = checkResult.exists === true && (status === 'SUSPICIOUS' || checkResult.risk === 'HIGH');
    const looksLikeLookalike = checkResult.exists === true && /resembles|verify this/i.test(checkResult.message || '');

    let exitCode;
    if (isInvalid || isUnverifiable) exitCode = 2;
    else if (checkResult.exists === false) exitCode = 1;
    else if (isSuspicious) exitCode = 2;
    else exitCode = 0;

    if (args.includes('--json')) {
      console.log(JSON.stringify(checkResult, null, 2));
    } else {
      printBanner();
      if (isInvalid) {
        console.log(`  \x1b[31m✖ INVALID\x1b[0m   \x1b[1m${checkResult.name}\x1b[0m (${eco}) is not a valid package specifier.`);
        console.log(`              ${checkResult.message}\n`);
      } else if (isUnverifiable) {
        console.log(`  \x1b[33m? UNVERIFIED\x1b[0m \x1b[1m${checkResult.name}\x1b[0m (${eco}) could not be checked.`);
        console.log(`              ${checkResult.message}\n`);
      } else if (checkResult.exists === false) {
        console.log(`  \x1b[31m✖ CRITICAL\x1b[0m  \x1b[1m${checkResult.name}\x1b[0m (${eco})`);
        console.log(`              ${checkResult.message}\n`);
      } else if (isSuspicious) {
        console.log(`  \x1b[33m▲ SUSPICIOUS\x1b[0m \x1b[1m${checkResult.name}\x1b[0m (${eco})`);
        console.log(`              ${checkResult.message}\n`);
      } else {
        console.log(`  \x1b[32m✔ VERIFIED\x1b[0m  \x1b[1m${checkResult.name}\x1b[0m (${eco}) exists on registry.`);
        if (checkResult.risk === 'WARN' || looksLikeLookalike) {
          console.log(`  \x1b[33m▲ RISK\x1b[0m      ${checkResult.message}`);
        }
        console.log('');
      }
    }
    process.exit(exitCode);
  }
  if (isClearCache) {
    const { cacheClear, cachePath } = await import('../src/registries/cache.js');
    const wiped = await cacheClear();
    console.log(wiped ? `  \x1b[32m✔\x1b[0m Cache wiped: ${cachePath()}\n` : `  \x1b[33m•\x1b[0m No cache file present at ${cachePath()}\n`);
    process.exit(0);
  }

  if (isUpdateCorpus) {
    printBanner();
    console.log('  Refreshing typosquat corpus from live registries...');
    const result = await updateCorpus();
    console.log(`  \x1b[32m✔\x1b[0m Corpus regenerated: ${result.npm} npm + ${result.pypi} pypi names -> ${path.basename(result.file)}\n`);
    process.exit(0);
  }

  if (!isJson && !isSarif) {
    printBanner();
    
  }

  const resolvedTarget = path.resolve(targetDir);
  const homeDir = path.resolve(os.homedir());
  const rootDir = path.parse(resolvedTarget).root;

  if (!explicitDir && !isStaged && (resolvedTarget === homeDir || resolvedTarget === rootDir)) {
    if (!isJson && !isSarif) {
      console.log(`  Run slop-deps inside a project directory or pass a target path:
    slopdeps <path-to-project>
    slopdeps --help\n`);
    } else if (isJson) {
      console.log(JSON.stringify({ findings: [], stats: { total: 0, critical: 0, high: 0, warn: 0, clean: 0 }, message: 'Bare scan in user home/root directory skipped. Provide a project directory.' }, null, 2));
    } else if (isSarif) {
      console.log(JSON.stringify(toSarif([]), null, 2));
    }
    process.exit(0);
  }

  let result;
  try {
    result = isStaged
      ? await scanStagedFiles(targetDir, { offline: isOffline, allowConfig: args.includes('--trust-config'), loadSentinelProfile: true, secretsEnabled: !args.includes('--no-secrets') })
      : await scanDirectory(targetDir, { offline: isOffline, allowConfig: args.includes('--trust-config'), loadSentinelProfile: true, secretsEnabled: !args.includes('--no-secrets') });
  } catch (err) {
    if (!isJson && !isSarif) {
      process.stdout.write('\x1b[2K\r');
      console.error(`\x1b[31m\x1b[1m✖ ERROR:\x1b[0m ${err.message}\n`);
    } else {
      console.error(JSON.stringify({ error: err.message, code: err.code }));
    }
    process.exit(2);
  }

  const { findings, stats } = result;

  if (isSarif) {
    console.log(JSON.stringify(toSarif(findings), null, 2));
  } else if (isJson) {
    console.log(JSON.stringify({ findings, stats, ...(result.staged ? { staged: true, stagedFileCount: result.stagedFileCount } : {}) }, null, 2));
  } else {
    printResults(findings, stats, { verbose: args.includes('--verbose') });
  }

  // AI Agent & User Warning Condition: Blocked packages update SYSTEM.md and alert user
  // Sentinel findings (secrets/code slop) print their own dedicated alerts.
  const criticalPackages = findings.filter(f => (f.risk === 'CRITICAL' || f.status === 'HALLUCINATED') && !f.type);
  if (criticalPackages.length > 0 && !isJson && !isSarif && !isOffline) {
    printUserWarning(criticalPackages.length);
    // Machine-readable and privacy modes are read-only: --json / --sarif /
    // --offline must never rewrite SYSTEM.md as a side effect of a scan.
    // Scanning a directory other than the launch cwd is also side-effect free
    // (#21): instructions files belong to the project the agent works in.
    if (path.resolve(targetDir) === path.resolve(process.cwd())) {
      const guardRes = updateAgentSystemInstructions(targetDir, criticalPackages);
      if (guardRes.success) {
        console.log(`  \x1b[32m✔\x1b[0m Auto-updated AI agent rules in \x1b[1m${guardRes.file}\x1b[0m with blocked package list.\n`);
      }
    }
  }

  if (isFix && (isSarif || isJson)) {
    // --fix mutates files and prints a diff-style report; it cannot be
    // represented in JSON/SARIF output (#44) — fail loudly instead of silently
    // ignoring the flag.
    console.error('\x1b[31m✖ ERROR:\x1b[0m --fix cannot be combined with --json or --sarif (it writes files and prints a diff).\n');
    process.exit(2);
  }

  if (isFix && !isSarif && !isJson) {
    const { getAiConfig, aiChat } = await import('../src/ai.js');
    const { buildUserPrompt, parseFixes, applyFixes, selectFixableFindings } = await import('../src/fixer.js');
    const ai = getAiConfig();
    if (!ai) {
      console.error(`\x1b[31m✖ --fix needs a BYOK key.\x1b[0m Set one of:
  SLOP_AI_KEY (or OPENAI_API_KEY / ANTHROPIC_API_KEY)
Optional: SLOP_AI_PROVIDER=openai|anthropic, SLOP_AI_MODEL, SLOP_AI_BASE_URL
Tip: point SLOP_AI_BASE_URL at http://127.0.0.1:11434/v1 (Ollama) to keep fixes fully local.\n`);
      process.exit(2);
    }
    const fixable = selectFixableFindings(findings);
    if (fixable.length === 0) {
      console.log('  \x1b[32m✔\x1b[0m Nothing to fix : no critical/suspicious import findings.\n');
      process.exit(stats.critical > 0 ? 1 : 0);
    }
    console.log(`  AI fix via \x1b[36m${ai.baseUrl}\x1b[0m (model: ${ai.model})${ai.local ? ' \x1b[32m[local endpoint]\x1b[0m' : ''}`);
    console.log(`  \x1b[33mPrivacy:\x1b[0m sending ${fixable.length} flagged import line(s) to the provider you configured.\n`);
    let fixes;
    try {
      const reply = await aiChat(ai, FIX_SYSTEM, buildUserPrompt(targetDir, fixable));
      fixes = parseFixes(reply);
    } catch (err) {
      console.error(`\x1b[31m✖ AI fix failed:\x1b[0m ${err.message}\n`);
      process.exit(2);
    }
    const { redactSecrets } = await import('../src/redact.js');
    const applied = await applyFixes(targetDir, fixes);
    let changed = 0;
    for (const r of applied.filter(x => x.applied)) {
      changed++;
      console.log(`  \x1b[32m✔\x1b[0m ${redactSecrets(r.file)}:${r.line}`);
      console.log(`    \x1b[31m- ${redactSecrets(r.before.trim())}\x1b[0m`);
      console.log(`    \x1b[32m+ ${redactSecrets(r.after.trim())}\x1b[0m`);
    }
    const skipped = applied.filter(x => !x.applied).length;
    if (changed > 0) console.log(`\n  ${changed} line(s) fixed. Backups: *.slop-deps.bak`);
    if (skipped > 0) {
      console.log(`  \x1b[33m•\x1b[0m ${skipped} finding(s) left untouched (no safe suggestion).\n`);
      process.exit(1);
    }
    console.log('');
    process.exit(0);
  }

  const hasUnknown = stats.unknown > 0 || (stats.warn > 0 && findings.some(f => f.exists === null && !f.dynamic));
  const hasNotExists = stats.critical > 0 || stats.notExists > 0;

  // Offline scans cannot verify against live registries (F-15): when every
  // non-clean finding is an UNKNOWN/WARN (exists === null) the verification is
  // incomplete, not clean — exit 2 as the docs' strict-failure/error code, so
  // CI gates on "could not verify" instead of silently passing.
  if (isOffline && !hasNotExists && hasUnknown) {
    process.exit(2);
  }

  if (isStrict) {
    // Dynamic specifiers (require(var), import(`x${y}`)) are ordinary code
    // shapes: they never fail --strict (#13)
    const hasBlockingWarn = findings.some(f => f.risk === 'WARN' && !f.dynamic);
    // Order matters (#1): a confirmed hallucination is the harder failure and
    // must win the exit code — CI that treats 2 as soft/retry would otherwise
    // let a fake package through whenever any warning is also present.
    if (hasNotExists) {
      process.exit(1);
    }
    if (hasUnknown || stats.suspicious > 0 || hasBlockingWarn) {
      process.exit(2);
    }
    process.exit(0);
  } else {
    if (hasNotExists) {
      process.exit(1);
    }
    process.exit(0);
  }
}

run().catch(err => {
  console.error('\x1b[31mFatal error during scan:\x1b[0m', err.message);
  process.exit(2);
});
