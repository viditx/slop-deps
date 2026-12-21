# slop-deps

> **Architected by vidit. Engineered by AI(Antigravity)**  
> Catch hallucinated, non-existent npm, PyPI, Crates.io, and Maven/Gradle packages *before* you run `install` and get owned.

**Web Scanner:** [slop-deps.pages.dev](https://slop-deps.pages.dev/) &middot; **npm:** [`npm install -g slop-deps`](https://www.npmjs.com/package/slop-deps)

```bash
# Instant scan, zero install
npx slop-deps

# Or install globally
npm install -g slop-deps
slopdeps
```

Windows standalone binary `slopdeps-installer.exe` is also available on [Releases](https://github.com/viditx/slop-deps/releases).

[![npm version](https://img.shields.io/npm/v/slop-deps?color=cb3837)](https://www.npmjs.com/package/slop-deps)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Dependencies: Zero](https://img.shields.io/badge/Dependencies-0-success.svg)](package.json)
[![Tests: 137 Passing](https://img.shields.io/badge/Tests-137%2F137%20PASS-brightgreen.svg)](test/run-tests.js)
[![Node.js: >=18](https://img.shields.io/badge/Node.js-%3E%3D18-brightgreen.svg)](https://nodejs.org)

```text
$ slopdeps

  CRITICAL  fake-jwt-decoder-super-auth-xyz (npm)
            src/auth/jwt.ts:4
            Package DOES NOT EXIST on npm. Potential AI hallucination trap!
            Did you mean 'jsonwebtoken'?

  WARN      reqeusts (pypi)
            services/api.py:12
            Typosquat risk: 1 edit from 'requests'.

  Summary: 2 flagged (1 CRITICAL, 1 WARN), 140 clean. 
  Elapsed: 142ms. Zero dependencies. Fail-closed exit.
```

---

## Why This Exists

AI coding assistants (Claude, Cursor, Copilot) invent package names that don't exist on public registries. Attackers crawl GitHub for these 404 imports, register the exact hallucinated package on npm/PyPI with a malicious `preinstall` payload, and wait.

The moment you run `npm install` or `pip install`:
1. Package manager executes lifecycle scripts (`preinstall`, `setup.py`) before compilers or linters touch the code.
2. The payload runs in your shell, exfiltrating `.env` secrets or SSH keys.
3. Traditional tools (`npm audit`, Snyk) only inspect dependencies *after* install scripts have already executed.

`slop-deps` statically scans raw source files (`.js`, `.ts`, `.py`, `.rs`, `.kt`, `.gradle`) and manifests (`package.json`, `deno.json`, `deno.jsonc`, `requirements.txt`, `pyproject.toml`, `setup.cfg`, `Pipfile`, `Cargo.toml`) to catch hallucinations *before* anything touches your disk or package manager.

---

## How It Works

- **Static Lexer:** Zero-dependency lexical parser for JS/TS, Python, Rust, Kotlin/Gradle, Deno/Bun (`deno.json`, `deno.jsonc`), and manifests. Handles dynamic imports, static concatenation (`'a' + 'b'`), and type-only imports without compiler overhead.
- **Bundled Popularity Corpus:** 4,202 ecosystem packages verified offline in memory with no telemetry.
- **Upstream Registry Probes:** Direct HTTPS checks to `npmjs.org`, `pypi.org`, `crates.io`, and Maven Central / Google Maven / Gradle Plugin Portal with local TTL disk caching.
- **Offline Typosquat Engine:** Damerau-Levenshtein and homoglyph detection for lookalike attacks targeting popular dependencies (`reqeusts` -> `requests`).
- **Private Scope Discovery:** Auto-detects internal enterprise packages from `.npmrc` and root `package.json` to prevent false alarms on internal monorepo code.

---

## Scan Profiles (Code Slop & Secrets)

Running `slopdeps` directly scans dependencies and leaked secrets by default (pass `--no-secrets` or set `"secrets": false` to skip secret checks). For repeatable repo config, `slopdeps init` writes a profile to `.slopdepsrc.json`:

| Profile | Modules |
|:---|:---|
| `lean` | Dependencies only (`codeSlop: false`, `secrets: false`) |
| `full` | Dependencies + Code Slop + Secrets |
| `custom` | Pick modules individually |

- **Code Slop Scanner** catches committed placeholders (`// TODO`, `// ...rest of code`, `pass  # TODO`, `raise NotImplementedError`, stray `debugger;`) while skipping string literals, URLs, and template text.
- **Secrets Scanner** catches leaked keys (`sk-`, `sk-ant-`, `ghp_`, `github_pat_`, `AKIA`/`ASIA`, `sk_live_`) plus high-entropy tokens in source and `.env` files. Output prints masked prefixes only, never raw keys; leaked keys in real source exit 1 (deliberate test fixtures, docs examples, and loopback DB URLs are demoted).
- `.slopdepsrc.json` stores a `scan` block like `{ "profile": "full", "scan": { "dependencies": true, "codeSlop": true, "secrets": true } }`. Disabling `dependencies: false` requires `--trust-config` so a repo file cannot quietly turn off package checks.

---

## CLI Reference

```bash
# Scan current repository
slopdeps

# Verify a single package BEFORE install (instant pre-install gate)
slopdeps check express
slopdeps check fake-jwt-decoder --json

# Install zero-dependency git pre-commit hook (blocks agent/human hallucinated commits)
# Interactive wizard: pick Lean & Fast / Full / Custom
slopdeps init
slopdeps init --profile full   # non-interactive alternative

# Scan only git-staged files (fast pre-commit)
slopdeps --staged

# Air-gapped mode (bundled corpus + cache only, zero network)
slopdeps --offline

# AI auto-repair with secondary hallucination guard (BYOK)
slopdeps --fix

# CI/CD integration
slopdeps --json
slopdeps --sarif > results.sarif
slopdeps --strict
```

| Command / Flag | Purpose |
|:---|:---|
| `check <name>` | Verify a single package name against registries before running `install`. |
| `init` | Interactive setup wizard: choose a scanning profile, install the zero-dependency `.git/hooks/pre-commit` hook, save the profile to `.slopdepsrc.json`. Accepts `--profile lean\\|full\\|custom` for non-interactive use. |
| `-d, --dir <path>` | Target directory to scan (default: cwd). |
| `--staged` | Pre-commit mode: only scans git-staged files. |
| `--offline` | Air-gapped verification via local corpus + cache (zero network calls). |
| `--fix` | AI-assisted import repair with atomic `.bak` backups and safety guards. |
| `--strict` | Fail-closed gate: exit code 2 on warnings, critical findings, or errors. |
| `--no-secrets` | Disable default secret scanning for the current run. |
| `--verbose` | Print collapsed non-gating notices (dynamic imports, test fixtures, unversioned Gradle plugins). |
| `--json / --sarif` | Machine-readable outputs for GitHub Code Scanning, agents, and CI pipelines. |
| `--update-corpus` | Refresh popularity dataset from live registries & recalculate SHA-256 manifest. |

---

## Autonomous AI Agent Guard (Cursor, Claude Code, Windsurf)

Autonomous coding agents frequently hallucinate dependencies and immediately run `npm install <fake>` or `pip install <fake>` in background tool calls before a human can inspect the command.

### 1. Pre-Commit Hook & SYSTEM.md Initialization (1-Command Install)
Run once in your repository to permanently block agents from committing hallucinated imports:
```bash
npx slop-deps init
```
This writes:
1. A lightweight, zero-dependency `.git/hooks/pre-commit` script that runs `npx slop-deps --staged --strict`.
2. An AI agent safety block in `SYSTEM.md` instructing autonomous agents never to install unverified packages.

### 2. Auto-Updating SYSTEM.md on Hallucination Detection
Whenever `slop-deps` catches a hallucinated package during local scans or pre-commit checks:
- It issues a prominent **SECURITY WARNING** advising you not to run `npm install` or `pip install`.
- It automatically injects the blocked package names into `SYSTEM.md` so the AI agent reads its own mistakes and self-corrects on its next turn.

### 3. Pre-Install Verification for Agents
Instruct your AI agent via `SYSTEM.md`, `.cursorrules`, or `CLAUDE.md`:
```markdown
Before executing `npm install <pkg>` or `pip install <pkg>`, verify the package exists:
$ npx slop-deps check <pkg>
If exit code is non-zero, DO NOT install. Choose a verified alternative.
```

---

## Exit Codes

Exit codes used by local gates and CI:

| Code | Meaning | Condition |
|:---:|:---|:---|
| `0` | **Clean** | All imports verified against registries or the offline corpus. |
| `1` | **Findings** | At least one hallucinated/non-existent package or leaked key in source. |
| `2` | **Strict Failure / Error** | With `--strict`: any `UNKNOWN` probe/lexer result; or invalid args, missing path, or scan error. |

---

## CI/CD GitHub Actions Integration

Block hallucinated packages in pull requests before they reach `main`. Add this 3-line step to `.github/workflows/security.yml`:

```yaml
name: Dependency Security Gate
on: [push, pull_request]

jobs:
  verify-dependencies:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Gate check against hallucinated packages
        run: npx slop-deps --strict
```

---

## Why Not Just Use a System Prompt?

**Q: Why not just tell the AI "never invent fake packages" in `CLAUDE.md` or `.cursorrules`?**

**A:** Prompt instructions fail quietly. Models drop negative rules mid-refactor or after context compaction, invent plausible near-matches (`react-router-dom-v6`, `fastapi-cors`), and developers paste snippets from web chats where repo instructions never ran.

Pre-commit hooks and CI need a deterministic exit code (`1` on findings, `2` on strict failures or errors), not markdown advice. `slop-deps` parses source imports and queries the offline corpus and live registries before `npm install` or `pip install` runs any postinstall script.

---

## Release Artifacts & Code-Signing Status

Every release publishes verified distribution artifacts on GitHub Releases:
- `slopdeps-installer.exe`: Standalone Windows desktop installer.
- `SHA256SUMS.txt`: Cryptographic SHA-256 checksums of all release binaries and assets.
- `sbom.spdx.json`: SPDX-2.3 compliant Software Bill of Materials (SBOM) cataloging all distributed source files with 0 runtime dependencies.

### Verifying Release Integrity
Verify downloaded assets against published checksums:
```powershell
# Windows PowerShell
Get-FileHash -Algorithm SHA256 slopdeps-installer.exe
```
```bash
# Linux / macOS
sha256sum -c SHA256SUMS.txt
```

### Code-Signing Status
Windows release binaries (`slopdeps-installer.exe`) are currently self-distributed and unsigned (no commercial Authenticode EV certificate). On first run, Windows SmartScreen may present a warning dialog ("Unknown Publisher"). Users can cryptographically verify the installer's authenticity before execution using the published SHA-256 digests in `SHA256SUMS.txt`.

---

## Popularity Corpus Integrity & Refresh

`slop-deps` bundles an offline popularity corpus verified against a cryptographically secured SHA-256 manifest (`corpus/manifest.json`):
- **Startup Integrity:** On startup, `slop-deps` verifies the bundled corpus file (`src/corpus.generated.js`) against the SHA-256 digest in `corpus/manifest.json`. Any modified or tampered corpus dataset is rejected immediately with an `ECORPUS_TAMPERED` error.
- **Corpus Version:** Tracked in `corpus/version`.
- **Refreshing the Corpus:** Run:
  ```bash
  slopdeps --update-corpus
  ```
  This queries registry endpoints for top packages, updates `src/corpus.generated.js`, and regenerates `corpus/manifest.json` with the updated SHA-256 checksum.

---

## How This Was Built & AI Authorship

Vidit wrote the threat model, scanner scope, and exit contracts. AI coding agents (Google Antigravity, Claude, DeepSeek) wrote the lexers, registry clients, tests, and Windows installer.

Every change runs against the 137-assertion suite (`test/run-tests.js`) and the CI check verifying zero runtime dependencies in `package.json`. Real-world false positives are checked against open-source repositories (type-only `@types` imports, Gradle versionless plugins, Rust renames, PEP 735 groups).

---

## My note (written by me)

slop-deps started as a throwaway weekend build: my AI agent kept inventing packages that do not exist, so I made a scanner that proves it. Two weeks later it became this. If it saved you from a fake dependency, drop a rating.

**[Rate slop-deps & Drop Feedback](https://slop-deps.pages.dev/feedback.html)**

---

## License

MIT © [Vidit Patil](https://github.com/viditx)
