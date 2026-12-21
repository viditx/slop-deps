# Changelog

Changes to `slop-deps` follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.0.9] - 2026-12-21

### Changed
- Bumped package version from `0.0.8.1` to SemVer-valid `0.0.9` so npm registry publishing catches up with the `v0.0.8.1` fixes below (`v0.0.8.1` remains tagged on GitHub).

## [0.0.8.1] - 2026-12-21

### Fixed
- Versionless Gradle plugins in multi-module builds now resolve from the root build file, `settings.gradle` `pluginManagement`, or version catalogs. Unresolved ones log at INFO (`--verbose`) instead of warning per submodule.
- Secret scanning runs by default (`--no-secrets` or `"secrets": false` opts out). Test certs, docs examples, and loopback DB URLs are demoted so fixtures pass while real leaks still exit 1.
- Summary counts now report unique packages checked and import references separately instead of calling every parsed reference a finding.
- Type-only TypeScript imports (`import type ... from`) resolve via DefinitelyTyped (`foo` -> `@types/foo`, `@org/foo` -> `@types/org__foo`) instead of flagging as missing runtime packages.
- JS reserved words (`new`, `typeof`, `await`, ...) and member access on call results (`makeUrl(x).href`) are no longer emitted as package names.
- Secret detection skips doc paths with fragments or queries (`README.md#authentication`), relative paths (`../../packages/...`), and route or identifier values.
- Default output collapses unresolvable dynamic imports and test-fixture notices into one counted line; `--verbose` prints them individually and JSON keeps all of them.
- `check` on npm security-holding or suspicious packages prints `▲ SUSPICIOUS` instead of contradicting itself with `✔ VERIFIED`.
- `loadRcConfig` and `loadSentinelProfile` strip leading UTF-8 BOM (`\uFEFF`) from `.slopdepsrc.json` so files saved by Windows PowerShell 5.1 or Notepad still apply `codeSlop` and `secrets` flags.
- `scanStagedFiles` canonicalizes both `targetDir` and git toplevel with `realpathSync.native` so Windows 8.3 short paths (`RUNNER~1`) match long paths (`runneradmin`) instead of dropping staged files.

### Changed
- Test suite has 137 assertions (137/137 pass).
- Release workflow (`.github/workflows/release.yml`) now pulls inline notes from `CHANGELOG.md` via `scripts/extract-release-notes.mjs` instead of dumping a bare compare URL.

## [0.0.8] - 2026-12-11

### Fixed
- `--staged` reads staged blobs straight from the git index (`git show :path`) using `-z` so non-ASCII paths are kept, index-only files are scanned, and unreadable blobs fail with `SCAN_ERROR` instead of falling back to disk. Windows drive-letter casing no longer bypasses the gate.
- Rust comment/string masking (`src/extractors/rust.js`) preserves length and newlines so `raw` and `line` match every `use` statement, including `r"..."` raw strings and nested block comments.
- Fixed false positives from scanning 32 popular repos: Gradle `plugins { id(...) }` ids are skipped as Maven coordinates, PyPI namespaces map to real distributions, Cargo `package = "..."` renames bridge to imports, PEP 735 `include-group` stays a reference, docs `.txt` files skip requirements parsing, concatenated `__import__("x_" + y)` is skipped, local `mod <name>;` no longer whitelists a manifest dep repo-wide, and the Gradle Plugin Portal is checked before calling a coordinate missing.
- Offline cache replay re-applies the npm security-holding placeholder check so stale entries cannot bless taken-down packages.
- Deliberately fake imports inside test fixtures are demoted to warnings, and `# noqa` works alongside `slop-deps-ignore`.
- `requirements*.txt` variants (`requirements-dev.txt`, `constraints19.txt`) are now collected.

### Changed
- Builtin/stdlib tables are generated via `npm run build:builtins` from the local interpreters and checked against live registries with `npm run verify:builtins`. `src/builtins.js` no longer carries hand-maintained package names.
- `prepare` and `prepublishOnly` regenerate the builtin tables automatically.
- Test suite expanded to 128 assertions.

## [0.0.7] - 2026-12-09

### Fixed
- Wired `VERSION` from `src/version.js` into the CLI banner (`src/reporter.js`) and Maven/Rust User-Agents so output stops printing stale `v0.0.5`.

## [0.0.6] - 2026-12-08

### Fixed
- JS/TS scanner (`src/extractors/js-ts.js`): JSX closing tags and unterminated regexes no longer hide later imports; `file:///`, URL-scheme, and relative-path template dynamic imports are skipped; fixed trailing double-backtick masking.
- Registry clients (`npm.js`, `maven.js`, `http.js`, `typosquat.js`): npm fetches full metadata for real `ageDays` instead of the old 999-day fallback, Maven keeps case sensitivity, retried 429/5xx bodies are cancelled, and PyPI/Cargo normalize `-`/`_`.
- Cargo/manifests (`manifests.js`, `rust.js`, `builtins.js`): `[dependencies.name]` sub-tables parse as single deps, `package = "..."` renames are honored, Rust strips comments/strings, removed ghost `sidecar_sdk` builtin, added `.vue`/`.svelte`/`.astro` scanning.
- CLI and fixer (`bin/slop-deps.js`, `ai.js`, `fixer.js`, `index.js`, `agent-guard.js`): fixed `check --crates` crash, `CRITICAL` (exit 1) wins over `WARN` (exit 2) under `--strict`, AI keys match the selected provider, secrets/code slop stay out of `--fix`, `--json`/`--sarif` stay read-only, atomic backup guards, and `slop-deps-ignore` / `.slopdepsrc.json` `ignore` lists.

### Changed
- Added single-source `src/version.js` (`0.0.6`).
- Test suite expanded to 114 assertions.

## [0.0.5] - 2026-11-28

### Added
- Code slop lexer (`src/extractors/code-slop.js`) for JS/TS, Python, Rust, and Kotlin. Skips strings and docstrings; catches `// TODO`, `// ...rest of code`, `pass # TODO`, bare `raise NotImplementedError`, and `debugger;`.
- Secret scanner (`src/extractors/secrets.js`) for OpenAI, Anthropic, GitHub PATs, AWS keys, Stripe live keys, and high-entropy generic tokens with placeholder filtering. Prints masked previews only; exits 1 (2 with `--strict`).
- Interactive `slopdeps init` wizard with Lean, Full, and Custom profiles saved to `.slopdepsrc.json` without clobbering existing maps or scopes.
- SARIF rules `SD004` (code slop) and `SD005` (secrets).

### Fixed
- Python venv folders named `.env` no longer block scanning `.env` files.
- Additive slop and secret profile toggles run without `--trust-config`.

### Changed
- Bumped version string to `0.0.5` across banner, `--version`, SARIF, and User-Agents.
- Test suite expanded to 103 assertions.

## [0.0.4] - 2026-11-27

### Added
- `SYSTEM.md` agent guardrail sync: updates a `<!-- SLOP-DEPS:AI-GUARD -->` block with blocked packages and `npx slop-deps check <pkg>` rules while keeping surrounding text intact.
- Terminal warning advising against running install commands when fake packages are found.
- `slopdeps init` initializes `SYSTEM.md` alongside the pre-commit hook.

### Changed
- Added Test 99 for `SYSTEM.md` updates and user-note preservation (99/99 pass).

## [0.0.3] - 2026-11-27

### Added
- `check` subcommand (`npx slop-deps check <pkg>`) with `--npm`, `--pypi`, `--crates`, `--maven`, and `--json`.
- Git pre-commit hook installed by `slopdeps init` running `slop-deps --staged --strict`.
- Deno/Bun manifest support (`deno.json`, `deno.jsonc`) with JSONC comments and UTF-8 BOM handling.
- Switched default fixer model in `src/ai.js` to `claude-sonnet-5-5`.

### Changed
- Test suite expanded to 98 assertions.
- Synced version string to `0.0.3`.

## [0.0.2] - 2026-11-20

### Added
- Kotlin/Gradle extraction (`.kts`, `.kt`, `.gradle`) checked against Maven Central, Google Maven, and Gradle Plugin Portal, plus offline popular Maven artifacts.
- Browser-safe stubs for client-side scanning on `slop-deps.pages.dev`.

## [0.0.1-alpha] - 2026-11-18

### Added
- Tri-state registry probes (`exists` | `not-exists` | `unknown`); timeouts, 429s, 5xx errors, and DNS failures return `UNKNOWN` and exit 2 under `--strict`.
- Dynamic/unresolvable import warnings with `file:line` for JS/TS (`require`, `import`, templates, concatenation, dynamic re-exports), Python (`__import__`, `importlib.import_module`, `sys.modules`), and Rust (`#[path]`, macro calls).
- `--fix` re-verifies every AI-suggested replacement against registries before writing, uses temp-file + atomic rename with rollback, and checks `.bak` paths against traversal and symlink escapes.
- Secret redaction across stdout, stderr, JSON, SARIF, and `--fix` diffs.
- Bounded HTTP client (`<= 8` concurrent requests), exponential backoff honoring `Retry-After`, request timeouts, and `User-Agent: slop-deps/<version>`.
- Deterministic finding sort order `(file, line, package, ecosystem)` for stable CI diffs.
- SHA-256 corpus integrity check (`corpus/manifest.json`); tampered corpora abort with `ECORPUS_TAMPERED`.
- Manifest parsing handles UTF-8 BOM, CRLF, multiline strings, duplicate keys, and unclosed arrays without crashing.
- CI check enforcing empty `dependencies` and `optionalDependencies` in `package.json`, plus fuzz tests covering null bytes, deep nesting, and malformed syntax.
- Pinned GitHub Actions SHAs, least-privilege workflow permissions, and `.github/workflows/release.yml` generating `slopdeps-installer.exe`, `SHA256SUMS.txt`, and `sbom.spdx.json`.
- Audit table in `PRIVACY.md` mapping every outbound host, protocol, payload, and purpose.
- Exit code tests (Test 96) covering `0` (clean), `1` (findings), and `2` (strict/tool error).
