import { promises as fs, existsSync, realpathSync } from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { extractJsImports } from './extractors/js-ts.js';
import { extractPythonImports } from './extractors/python.js';
import { extractRustUses } from './extractors/rust.js';
import { isLocalRustModule } from './extractors/rust.js';
import { extractPackageJson, extractRequirementsTxt, extractPyProjectToml, extractSetupCfg, extractPipfile, extractSetupPy, extractCargoToml, extractDenoJson } from './extractors/manifests.js';
import { isBuiltin, extendBuiltins } from './builtins.js';
import { checkNpmPackage, applyNpmPlaceholderSignal, npmTypesPackageName } from './registries/npm.js';
import { checkPyPiPackage } from './registries/pypi.js';
import { checkRustPackage } from './registries/rust.js';
import { checkMavenPackage } from './registries/maven.js';
import { extractGradleDependencies, extractLibsVersionsToml, extractPomXml, extractKotlinScriptDependsOn } from './extractors/kotlin.js';
import { extractCodeSlop } from './extractors/code-slop.js';
import { scanSecrets } from './extractors/secrets.js';
import { cacheGet, cacheFlush } from './registries/cache.js';
import { addPopularEntries, isPopularPackage } from './typosquat.js';
import { extendImportMap, resolvePyPiDistributionName } from './pypi-map.js';
import { redactSecrets } from './redact.js';

// Dev/build machinery that is never source code: skipped at ANY depth.
const ALWAYS_IGNORED_DIRS = new Set([
  'node_modules', '.git', '__pycache__', '.next', '.nuxt',
  'coverage', '.cache', '.env', 'venv', '.venv',
  '.tox', '.nox', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.svelte-kit', '.astro', '.output', '.turbo', '.parcel-cache',
  'site-packages', '.idea', '.vscode', '.gradle',
  // VitePress build/theme tool dir: its theme code resolves custom aliases
  // from the vitepress config (not tsconfig), which a static scan cannot
  // follow — scanning it only manufactures false hallucinations.
  '.vitepress'
]);

// Ambiguous names that ARE legitimate source directories in nested trees
// (src/build, src/out, src/env, src/windows): only skipped at the scan root,
// where they can only be tool/build output.
const ROOT_ONLY_IGNORED_DIRS = new Set([
  'dist', 'build', 'out', 'env',
  'appdata', 'application data', 'local settings', 'cookies',
  'nethood', 'printhood', 'recent', 'sendto', 'start menu',
  'templates', 'system volume information', '$recycle.bin',
  'program files', 'program files (x86)', 'programdata', 'windows'
]);

// Single-file components are first-class scan targets: the source branch below
// and cleanPackageName() already handle them (SvelteKit `$lib`, Nuxt `~~`), but
// the traversal never collected them, so every .vue/.svelte/.astro import was
// silently skipped.
const SUPPORTED_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.astro', '.py', '.pyi', '.rs', '.kt', '.kts', '.gradle']);
const CODE_SLOP_JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.rs', '.kt', '.kts', '.gradle']);
const CODE_SLOP_PY_EXTS = new Set(['.py', '.pyi']);
// Extensions worth scanning for leaked credentials when the secrets pass is on:
// config and key material lives here, not in source extensions. These files are
// collected for the sentinel pass only; dependency extraction ignores them.
const SECRET_FILE_EXTS = new Set(['.yaml', '.yml', '.json', '.pem', '.key']);
const SUPPORTED_MANIFESTS = new Set([
  'package.json', 'requirements.txt', 'pyproject.toml', 'setup.cfg',
  'pipfile', 'setup.py', 'cargo.toml', 'constraints.txt',
  'tsconfig.json', 'jsconfig.json',
  'build.gradle.kts', 'build.gradle', 'settings.gradle.kts', 'settings.gradle',
  'libs.versions.toml', 'pom.xml', 'deno.json', 'deno.jsonc'
]);

function isSupportedFile(filename) {
  const lower = filename.toLowerCase();
  if (SUPPORTED_MANIFESTS.has(lower) || (lower.startsWith('tsconfig.') && lower.endsWith('.json'))) return true;
  // requirements*.txt / constraints*.txt variants (requirements-dev.txt,
  // requirements-test.txt, constraints19.txt, ...) are manifests too. The exact-name
  // set above only admitted `requirements.txt`, so every variant was invisible to
  // the scan — a hallucination pinned only in a dev file passed unnoticed. The
  // pattern mirrors the content branch that consumes these files.
  if (lower.endsWith('.txt') && (lower.includes('requirements') || lower.includes('reqs') || lower.includes('constraint'))) return true;
  return SUPPORTED_EXTS.has(path.extname(lower));
}

// Lightweight concurrent pool (zero external dependencies)
async function mapConcurrent(items, limit, fn) {
  const results = new Array(items.length);
  let index = 0;

  async function worker() {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i], i);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function getFilesRecursively(dir, fileList = [], dirNames = null, rootDir = dir, errors = [], includeEnvFiles = false, localNodeModules = null) {
  if (localNodeModules === null) localNodeModules = new Set();
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    errors.push({ path: dir, message: err.message });
    return fileList;
  }

  for (const entry of entries) {
    const lowerName = entry.name.toLowerCase();
    // Directory ignores are case-folded only where the filesystem is. On a
    // case-sensitive FS (Linux) a root `Build/` is real source, not output, and
    // must not be skipped because it lowercases to an ignored name.
    const foldName = process.platform === 'win32' ? lowerName : entry.name;
    const isNodeModules = entry.isDirectory() && foldName === 'node_modules';
    // node_modules is not traversed for sources, but ANY node_modules dir at
    // any depth physically satisfies imports from it (vite nested test
    // fixtures). Record its direct children as locally-present packages.
    if (isNodeModules) {
      try {
        const nmEntries = await fs.readdir(path.join(dir, entry.name), { withFileTypes: true });
        for (const nm of nmEntries) {
          if (nm.name.startsWith('.')) continue;
          if (nm.name.startsWith('@')) {
            try {
              const scopeEntries = await fs.readdir(path.join(dir, entry.name, nm.name), { withFileTypes: true });
              for (const sub of scopeEntries) {
                if (sub.isDirectory()) {
                  localNodeModules.add(`${nm.name}/${sub.name}`.toLowerCase());
                }
              }
            } catch {}
          } else {
            localNodeModules.add(nm.name.toLowerCase());
          }
        }
      } catch {}
      continue;
    }
    if (entry.isDirectory()) {
      if (ALWAYS_IGNORED_DIRS.has(foldName)) continue;
      // Ambiguous names only block at the scan root: nested `src/build`,
      // `src/out`, `src/env` and friends are real source trees, not output.
      if (ROOT_ONLY_IGNORED_DIRS.has(foldName) && dir === rootDir) continue;
    }
    const fullPath = path.join(dir, entry.name);

    try {
      if (entry.isDirectory()) {
        // Unknown hidden directories below the root are scanned (`.storybook`,
        // `.husky` hold real code); known cache dirs were handled above.
        if (dirNames) {
          const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/').toLowerCase();
          dirNames.add(rel);
          // Only direct top-level subdirectories of rootDir can be root packages
          if (path.dirname(fullPath) === rootDir) {
            dirNames.add(lowerName);
          }
        }
        await getFilesRecursively(fullPath, fileList, dirNames, rootDir, errors, includeEnvFiles, localNodeModules);
      } else if (entry.isFile()) {
        if (isSupportedFile(entry.name) || (includeEnvFiles && (lowerName.startsWith('.env') || SECRET_FILE_EXTS.has(path.extname(lowerName))))) {
          fileList.push(fullPath);
        }
      }
    } catch (err) {
      errors.push({ path: fullPath, message: err.message });
      continue;
    }
  }

  return fileList;
}

function parseJsonc(raw) {
  // tsconfig files are JSONC: comments are legal, and so are trailing commas
  // (#19) — both must be stripped before JSON.parse.
  const clean = String(raw)
    .replace(/\/\*[\s\S]*?\*\/|([^:\\]|^)\/\/.*$/gm, '$1')
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(clean);
}

async function loadPathAliases(targetDir) {
  const aliases = new Set();
  const configs = ['tsconfig.json', 'jsconfig.json', 'tsconfig.base.json', 'tsconfig.app.json'];

  const collectFrom = (parsed, configDir, depth) => {
    if (!parsed || typeof parsed !== 'object' || depth > 5) return;
    // `extends` chains (#19): the base config may hold the real paths mapping
    const ext = parsed.extends;
    if (typeof ext === 'string') {
      try {
        const extPath = ext.startsWith('.') ? path.resolve(configDir, ext) : null;
        if (extPath && existsSync(extPath)) {
          const baseParsed = parseJsonc(fs.readFileSync(extPath, 'utf-8'));
          collectFrom(baseParsed, path.dirname(extPath), depth + 1);
        }
      } catch {}
    }
    const paths = parsed.compilerOptions?.paths;
    if (paths && typeof paths === 'object') {
      for (const aliasKey of Object.keys(paths)) {
        const cleanKey = aliasKey.replace(/\*$/, '').replace(/\/$/, '').trim();
        if (cleanKey) aliases.add(cleanKey.toLowerCase());
      }
    }
  };

  for (const cfg of configs) {
    try {
      const fullPath = path.join(targetDir, cfg);
      const raw = await fs.readFile(fullPath, 'utf-8');
      const parsed = parseJsonc(raw);
      collectFrom(parsed, targetDir, 0);

      const baseUrl = parsed.compilerOptions?.baseUrl;
      if (baseUrl && typeof baseUrl === 'string') {
        const baseDir = path.resolve(targetDir, baseUrl);
        try {
          const subEntries = await fs.readdir(baseDir, { withFileTypes: true });
          for (const sub of subEntries) {
            if (sub.isDirectory()) {
              aliases.add(sub.name.toLowerCase());
            } else if (sub.isFile() && /\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(sub.name)) {
              aliases.add(sub.name.replace(/\.[^.]+$/, '').toLowerCase());
            }
          }
        } catch {}
      }
    } catch {}
  }
  return aliases;
}

async function loadRcConfig(targetDir) {
  try {
    const raw = await fs.readFile(path.join(targetDir, '.slopdepsrc.json'), 'utf-8');
    const rc = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (rc.builtins?.npm) extendBuiltins('npm', rc.builtins.npm);
    if (rc.builtins?.pypi) extendBuiltins('pypi', rc.builtins.pypi);
    if (rc.popular?.npm) addPopularEntries('npm', rc.popular.npm);
    if (rc.popular?.pypi) addPopularEntries('pypi', rc.popular.pypi);
    if (rc.map) extendImportMap(rc.map);
    return rc;
  } catch {
    return null;
  }
}

// Sentinel profile loader, separate from loadRcConfig: the scan toggles saved
// by `slop-deps init` in the user's own repo are trusted for additive, purely
// local scanning (code slop / secrets). The dependencies toggle stays behind
// allowConfig/--trust-config, since turning it off can hide hallucinations.
async function loadSentinelProfile(targetDir) {
  try {
    const raw = await fs.readFile(path.join(targetDir, '.slopdepsrc.json'), 'utf-8');
    const rc = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!rc?.scan) return null;
    // Preserve tri-state for secrets: absent means "use the default (on)", an explicit
    // boolean is honoured as written. Collapsing absent to false was why secret
    // scanning never ran unless a profile explicitly enabled it.
    return {
      scan: {
        codeSlop: rc.scan.codeSlop === true,
        ...(typeof rc.scan.secrets === 'boolean' ? { secrets: rc.scan.secrets } : {})
      }
    };
  } catch {
    return null;
  }
}

async function loadPrivateScopes(targetDir, rc) {
  const scopes = new Set();
  if (rc?.privateScopes && Array.isArray(rc.privateScopes)) {
    for (const s of rc.privateScopes) {
      const clean = String(s).trim().toLowerCase();
      if (clean) scopes.add(clean.startsWith('@') ? clean : `@${clean}`);
    }
  }
  if (rc?.ignoreScopes && Array.isArray(rc.ignoreScopes)) {
    for (const s of rc.ignoreScopes) {
      const clean = String(s).trim().toLowerCase();
      if (clean) scopes.add(clean.startsWith('@') ? clean : `@${clean}`);
    }
  }
  const envScopes = process.env.SLOP_DEPS_PRIVATE_SCOPES || process.env.SLOP_DEPS_IGNORE_SCOPES;
  if (envScopes) {
    for (const s of envScopes.split(',')) {
      const clean = s.trim().toLowerCase();
      if (clean) scopes.add(clean.startsWith('@') ? clean : `@${clean}`);
    }
  }
  const npmrcCandidates = [
    path.join(targetDir, '.npmrc'),
    path.join(process.cwd(), '.npmrc')
  ];
  for (const nPath of npmrcCandidates) {
    try {
      if (existsSync(nPath)) {
        const raw = await fs.readFile(nPath, 'utf-8');
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
          const m = trimmed.match(/^@([a-zA-Z0-9_.-]+):registry\s*=/i);
          if (m && m[1]) {
            scopes.add(`@${m[1].toLowerCase()}`);
          }
        }
      }
    } catch {}
  }
  return scopes;
}

// Windows filesystems are case-insensitive but git reports the canonical-case
// toplevel while --dir keeps whatever case the user typed. Folding here keeps the
// staged-file set, the index blob map and the isStaged gates agreeing; comparing
// raw strings let a `c:\` vs `C:\` mismatch drop every staged file.
const stageKey = (p) => {
  const fwd = String(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? fwd.toLowerCase() : fwd;
};

export async function scanDirectory(targetDir = process.cwd(), options = {}) {
  // Fail-closed: Ensure root directory actually exists!
  try {
    const stat = await fs.stat(targetDir);
    if (!stat.isDirectory()) {
      const err = new Error(`Target path is not a directory: ${targetDir}`);
      err.code = 'ENOTDIR';
      throw err;
    }
  } catch (err) {
    if (err.code === 'ENOENT') {
      const missingErr = new Error(`Target directory does not exist: ${targetDir}`);
      missingErr.code = 'ENOENT';
      throw missingErr;
    }
    throw err;
  }

  // staged mode: only content-read files present in this set (forward-slash absolute paths)
  const stagedFilter = options.stagedFiles || null;
  // Index blobs for staged files. A pre-commit gate must judge the bytes that
  // are about to be committed, so content comes from here when present and
  // only falls back to the working tree otherwise.
  const stagedContents = options.stagedContents || null;

  const rc = options.allowConfig !== false ? await loadRcConfig(targetDir) : null;
  // Per-package suppression (#25): "ignore": ["pkg", "@scope/b"] in
  // .slopdepsrc.json. Dependency findings only — secrets/code-slop sentinels
  // can never be silenced this way.
  const ignoreList = new Set((rc?.ignore && Array.isArray(rc.ignore) ? rc.ignore : [])
    .map(s => String(s).trim().toLowerCase()).filter(Boolean));
  const sentinelRc = rc ?? (options.loadSentinelProfile === true ? await loadSentinelProfile(targetDir) : null);
  const privateScopes = await loadPrivateScopes(targetDir, rc);

  // Sentinel modules: secrets run BY DEFAULT — a credential scanner that stays off
  // until a flag is found is a false promise, and leaked keys are the highest-
  // severity finding this tool makes. Code slop stays opt-in (TODO noise in every
  // repo). An explicit `secrets: false` in .slopdepsrc.json, or --no-secrets, opts out.
  // Test fixtures and documentation examples deliberately contain fake imports,
  // dummy keys and test certificates. Marking a path keeps the finding but lets the
  // verdict be downgraded instead of failing the gate: a repo must not be
  // un-scannable because its own fixtures are fake. Path shape, not a name list.
  const FIXTURE_PATH_RE = /(?:^|\/)(?:tests?|__tests__|spec|e2e|fixtures?|testdata|test_data|mocks?|docs(?:_src)?|examples?)\/|(?:^|\/)[^\/]*\.(?:test|spec)\.[^\/]+$|(?:^|\/)test_[^\/]+\.py$|(?:^|\/)[^\/]+_test\.py$/;
  const isFixturePath = (p) => FIXTURE_PATH_RE.test(String(p || '').replace(/\\/g, '/').toLowerCase());

  const sentinelScan = {
    codeSlop: sentinelRc?.scan?.codeSlop === true,
    secrets: options.secretsEnabled !== false && sentinelRc?.scan?.secrets !== false
  };
  const scanDeps = rc?.scan?.dependencies !== false;

  const dirNames = new Set();
  const traversalErrors = [];
  const scanWarnings = [];
  const localNodeModules = new Set();
  const allFiles = await getFilesRecursively(targetDir, [], dirNames, targetDir, traversalErrors, sentinelScan.secrets === true, localNodeModules);
  // --staged: a file can be in the index and gone from the worktree (git rm
  // --cached, or staged then deleted). Enumeration walked the disk, so those
  // files were never scanned at all and a hallucinated import passed the gate.
  if (stagedContents) {
    const seen = new Set(allFiles.map(stageKey));
    for (const abs of stagedContents.keys()) {
      if (!seen.has(abs)) {
        allFiles.push(abs);
        seen.add(abs);
      }
    }
  }
  const pathAliases = await loadPathAliases(targetDir);

  for (const file of allFiles) {
    const b = path.basename(file).toLowerCase();
    if (b === 'tsconfig.json' || b === 'jsconfig.json' || (b.startsWith('tsconfig.') && b.endsWith('.json'))) {
      const subAliases = await loadPathAliases(path.dirname(file));
      for (const a of subAliases) pathAliases.add(a);
    }
  }

  // Monorepo workspace packages and local Python modules
  const localWorkspacePackages = new Set();
  const localSelfReferentialImports = new Map();
  // Local Python modules. Two trust levels (#33):
  // - localPyGlobal: package dirs (__init__.py), manifest-declared names and
  //   runtime-created test modules — importable via sys.path tricks, trusted
  //   repo-wide (the F-18/F-19 real-world cases).
  // - localPyScoped: plain module FILES — scoped to their defining directory,
  //   because an empty fake_pkg.py anywhere used to whitelist `import
  //   fake_pkg` across the whole repo (the #33 evasion).
  const localPyGlobal = new Set();
  const localPyScoped = new Map();
  const addLocalPyModule = (name, definingFile, global_ = false) => {
    if (!name) return;
    const key = String(name).toLowerCase();
    if (global_) {
      localPyGlobal.add(key);
      return;
    }
    if (!localPyScoped.has(key)) localPyScoped.set(key, new Set());
    if (definingFile) localPyScoped.get(key).add(path.resolve(targetDir, path.dirname(definingFile)));
  };
  // Maven reactor module artifactIds + module dir names (F-04)
  const localMavenArtifacts = new Set();

  for (const file of allFiles) {
    if (file.toLowerCase().endsWith('.py') || file.toLowerCase().endsWith('.pyi')) {
      addLocalPyModule(path.basename(file).replace(/\.pyi?$/i, ''), file);
    }
  }

  // Python src-layout (F-18): `src/task_app/...` packages are imported by
  // their directory name. Any top-level dir under src/ behaves like a local
  // package. Also: any directory containing __init__.py anywhere in the tree
  // is a real local Python package.
  for (const file of allFiles) {
    if (file.toLowerCase().endsWith('__init__.py')) {
      const pkgDir = path.dirname(file);
      const pkgName = path.basename(pkgDir).toLowerCase();
      if (pkgName && pkgName !== 'src') addLocalPyModule(pkgName, file, true);
      if (path.basename(path.dirname(pkgDir)).toLowerCase() === 'src') {
        addLocalPyModule(pkgName, file, true);
      }
    }
  }

  // node_modules presence (F-09): a package importable in the tree because it
  // is physically installed under node_modules/ (at ANY depth — vite nests
  // test fixtures deeply) is not a hallucination. localNodeModules is filled
  // by getFilesRecursively above; merge it here, after the set is declared.
  for (const nmName of localNodeModules) localWorkspacePackages.add(nmName);

  // Test-created Python modules (flask real-world): a test that does
  // `(tmp / "name.py").write_text(...)` and later `from name import app`
  // references a module that only exists at test runtime. A quoted
  // `<ident>.py` string literal appearing anywhere in a scanned Python file
  // marks that name as a locally-created module, not a PyPI hallucination.
  const pyModuleCreateRe = /["']([a-zA-Z_][a-zA-Z0-9_]*)\.py["']/g;

  // Per-line suppression (#25): a line carrying the `slop-deps-ignore` marker
  // (// or # comment) drops its own dependency refs — the escape hatch that
  // keeps --strict usable without `git commit --no-verify`.
  // `# noqa` counts too: it is the Python ecosystem's standard "this import is
  // deliberately unresolved" marker (test fixtures that must fail to import),
  // so honouring it is the general form rather than a per-project allowlist.
  const IGNORE_MARKER = /(?:slop-deps-ignore|\bnoqa\b)/i;
  const filterIgnoredLines = (refs, content) => {
    if (!IGNORE_MARKER.test(content)) return refs;
    const srcLines = content.split(/\r?\n/);
    return refs.filter(r => {
      const lineText = srcLines[(r.line || 1) - 1] || '';
      return !IGNORE_MARKER.test(lineText);
    });
  };

  const packageReferences = [];
  // Plugin versions declared anywhere in the tree (root apply-false, settings
  // pluginManagement, version catalogs), used to resolve versionless submodule
  // plugin declarations instead of warning on every one.
  const gradlePluginVersions = new Map();

  const safeReadFile = async (filePath) => {
    try {
      const normalized = filePath.replace(/\\/g, '/');
      // Keys come from git's canonical-case toplevel while the disk walk uses the
      // casing the user typed; fold on Windows so `c:\` and `C:\` resolve alike.
      const lookupKey = stageKey(normalized);
      // Staged content wins over disk: reading the working tree here let a
      // dirty file hide a hallucinated import behind clean staged text.
      if (stagedContents) {
        const staged = stagedContents.get(lookupKey);
        if (staged !== undefined) {
          return staged.charCodeAt(0) === 0xFEFF ? staged.slice(1) : staged;
        }
        // Fail closed ONLY for files this --staged run is meant to judge. A
        // missing blob there means the index read failed (oversized blob,
        // unmerged entry), and reading the disk would silently judge the
        // worktree instead of what gets committed.
        //
        // Files outside the staged set are context, not targets: manifest
        // branches read them (for workspace names, aliases, private scopes)
        // before their own isStaged gate, and a committed-but-unstaged
        // package.json must not turn a clean pre-commit scan into exit 2.
        if (stagedFilter && stagedFilter.has(lookupKey)) {
          traversalErrors.push({
            file: path.relative(targetDir, filePath),
            message: 'Staged blob could not be read from the git index; file skipped rather than scanned from the working tree.'
          });
          return null;
        }
      }
      const data = await fs.readFile(filePath, 'utf-8');
      return data.charCodeAt(0) === 0xFEFF ? data.slice(1) : data;
    } catch (err) {
      traversalErrors.push({
        file: path.relative(targetDir, filePath),
        message: `Failed to read file: ${err.message}`
      });
      return null;
    }
  };

  for (const file of allFiles) {
    if (!scanDeps) continue;
    const ext = path.extname(file).toLowerCase();
    const basename = path.basename(file).toLowerCase();
    const isStaged = !stagedFilter || stagedFilter.has(stageKey(file));

    // Manifests
    if (basename === 'package.json') {
      const content = await safeReadFile(file);
      if (content === null) continue;
      try {
        const parsed = JSON.parse(content);
        if (parsed.name && typeof parsed.name === 'string') {
          localWorkspacePackages.add(parsed.name.toLowerCase());
          if (parsed.name.startsWith('@')) {
            privateScopes.add(parsed.name.split('/')[0].toLowerCase());
          }
        }
        // npm: alias deps (F-07): 'slash3': 'npm:slash@^3' means the import
        // name 'slash3' resolves to a real registry package under a different
        // name. The alias key is local, not a hallucinated package.
        // file: deps (F-10): the dep key maps to a local folder; the folder's
        // real package name may differ, so the KEY is what imports resolve to.
        // browser:false (F-11): a bundler removes the module entirely, so
        // importing it is intentional and must not be a hallucination probe.
        for (const depField of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
          const deps = parsed[depField];
          if (!deps || typeof deps !== 'object') continue;
          for (const [depName, spec] of Object.entries(deps)) {
            if (typeof spec !== 'string') continue;
            const trimmedSpec = spec.trim();
            if (trimmedSpec.startsWith('npm:') || trimmedSpec.startsWith('file:') || trimmedSpec.startsWith('link:')) {
              localWorkspacePackages.add(depName.toLowerCase());
            }
          }
        }
        const browserField = parsed.browser;
        if (typeof browserField === 'object' && browserField !== null) {
          for (const [mod, mapped] of Object.entries(browserField)) {
            if (mapped === false && typeof mod === 'string' && !mod.startsWith('./') && !mod.startsWith('/')) {
              localWorkspacePackages.add(mod.toLowerCase());
            }
          }
        }
      } catch {}
      if (!isStaged) continue;
      const rel = path.relative(targetDir, file);
      packageReferences.push(...extractPackageJson(content, rel));
      continue;
    }

    if (basename === 'cargo.toml') {
      const content = await safeReadFile(file);
      if (content === null) continue;
      const nameMatch = content.match(/^\s*name\s*=\s*"([^"]+)"/m);
      if (nameMatch) {
        localWorkspacePackages.add(nameMatch[1].toLowerCase());
        localWorkspacePackages.add(nameMatch[1].toLowerCase().replace(/-/g, '_'));
      }
      // Cargo dependency renames (`key = { package = "real-crate" }` and the
      // `[dependencies.key] package = "real-crate"` sub-table form): `use key`
      // resolves through the LOCAL KEY, not the registry name. Register the key
      // in both spellings so the import is not probed; `real-crate` itself
      // stays probeable because the manifest still has to be verifiable.
      {
        // A rename is only a rename when the local key differs from the real
        // crate name. `serde = { package = "serde" }` must NOT be treated as
        // local, or the real crate would escape verification entirely.
        const normalizeKey = (value) => value.trim().replace(/-/g, '_').toLowerCase();
        const registerCargoKey = (rawKey, packageName) => {
          const key = rawKey.trim().replace(/^["']|["']$/g, '').toLowerCase();
          if (!key) return;
          if (packageName && normalizeKey(packageName) === normalizeKey(key)) return;
          localWorkspacePackages.add(key);
          localWorkspacePackages.add(key.replace(/-/g, '_'));
        };
        const SECTION_RE = /^\s*\[+([^\]]+)\]+/;
        const PLAIN_DEPS_RE = /^(?:workspace\.)?(?:dev-|build-)?dependencies$/;
        const TARGET_DEPS_RE = /^target\.[^.]+(?:\.[^]]*)?\.(?:dev-|build-)?dependencies$/;
        const SUB_DEPS_KEY_RE = /(?:^|\.)(?:dev-|build-)?dependencies\.(.+)$/;
        const strValue = (s) => {
          const dq = s.match(/^\s*"([^"]*)"/);
          if (dq) return dq[1];
          const sq = s.match(/^\s*'([^']*)'/);
          return sq ? sq[1] : null;
        };
        const stripComment = (s) => {
          let quote = null;
          for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (quote) {
              if (ch === '\\' && quote === '"') { i++; continue; }
              if (ch === quote) quote = null;
            } else if (ch === '"' || ch === "'") quote = ch;
            else if (ch === '#') return s.slice(0, i);
          }
          return s;
        };
        const braceDelta = (s) => {
          let quote = null;
          let d = 0;
          for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (quote) {
              if (ch === '\\' && quote === '"') { i++; continue; }
              if (ch === quote) quote = null;
            } else if (ch === '"' || ch === "'") quote = ch;
            else if (ch === '{') d++;
            else if (ch === '}') d--;
          }
          return d;
        };
        const DEP_ENTRY_RE = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=\s*\{(.*)$/;
        // Matches `package = "…"` / `package = '…'` only when it starts a field
        // (start of the table body, or after whitespace/comma), so a feature
        // string like `"package = x"` is never mistaken for a rename.
        const PACKAGE_DECL_RE = /(?:^|[\s,{])package\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/;
        const findPackageValue = (text) => {
          const m = text.match(PACKAGE_DECL_RE);
          return m ? strValue(m[1]) : null;
        };
        let cargoSection = '';
        let inlinePending = null;
        for (const rawCargoLine of content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')) {
          const cargoLine = stripComment(rawCargoLine);
          const sectionMatch = cargoLine.match(SECTION_RE);
          if (sectionMatch) {
            cargoSection = sectionMatch[1].trim();
            inlinePending = null;
            continue;
          }
          if (inlinePending) {
            inlinePending.text += `\n${cargoLine}`;
            inlinePending.depth += braceDelta(cargoLine);
            if (inlinePending.depth <= 0) {
              const value = findPackageValue(inlinePending.text);
              if (value) registerCargoKey(inlinePending.key, value);
              inlinePending = null;
            }
            continue;
          }
          const isPlainDeps = PLAIN_DEPS_RE.test(cargoSection) || TARGET_DEPS_RE.test(cargoSection);
          if (!isPlainDeps) {
            // `[dependencies.key]` sub-table form: `package = "real"` renames
            // the table key, so the key is what `use key` resolves to.
            const subKeyMatch = cargoSection.match(SUB_DEPS_KEY_RE);
            if (subKeyMatch) {
              const pkgMatch = cargoLine.match(/^\s*package\s*=\s*(.+)$/);
              if (pkgMatch) {
                const value = strValue(pkgMatch[1]);
                if (value) registerCargoKey(subKeyMatch[1], value);
              }
            }
            continue;
          }
          const depEntry = cargoLine.match(DEP_ENTRY_RE);
          if (depEntry) {
            const key = depEntry[1] || depEntry[2] || depEntry[3];
            const tail = depEntry[4] || '';
            const depth = 1 + braceDelta(tail);
            if (depth <= 0) {
              const value = findPackageValue(tail);
              if (value) registerCargoKey(key, value);
            } else {
              inlinePending = { key, text: tail, depth };
            }
          }
        }
      }
      if (!isStaged) continue;
      const rel = path.relative(targetDir, file);
      packageReferences.push(...extractCargoToml(content, rel));
      continue;
    }

    if (basename === 'deno.json' || basename === 'deno.jsonc') {
      const content = await safeReadFile(file);
      if (content !== null) {
        try {
          const clean = content.replace(/^\uFEFF/, '').replace(/\/\*[\s\S]*?\*\/|([^:]|^)\/\/.*$/gm, '$1');
          const parsed = JSON.parse(clean);
          if (parsed.name && typeof parsed.name === 'string') {
            localWorkspacePackages.add(parsed.name.toLowerCase());
            if (parsed.name.startsWith('@')) {
              privateScopes.add(parsed.name.split('/')[0].toLowerCase());
            }
          }
          // Import-map entries (F-13): keys mapping to jsr:/https:/data:/cdn
          // specifiers resolve locally via the map — the alias name must not
          // be probed against the npm registry. 'npm:' aliases stay probeable:
          // they name a real npm package and map to a real npm package, so a
          // finding on them is still meaningful (and the corpus check in the
          // registry lookup handles popular ones like react).
          const importMap = parsed.imports || parsed.scopes && Object.values(parsed.scopes).reduce((acc, s) => ({ ...acc, ...s }), {});
          if (importMap && typeof importMap === 'object') {
            for (const [alias, spec] of Object.entries(importMap)) {
              if (typeof spec === 'string' && /^(jsr:|https:|data:|cdn)/.test(spec.trim())) {
                localWorkspacePackages.add(alias.toLowerCase());
              }
            }
          }
        } catch {}
        if (!isStaged) continue;
        const rel = path.relative(targetDir, file);
        packageReferences.push(...extractDenoJson(content, rel));
      }
      continue;
    }

    if (!isStaged) continue;

    if (basename.endsWith('.txt') && (basename.includes('requirements') || basename.includes('reqs') || basename.includes('constraint'))) {
      const content = await safeReadFile(file);
      if (content !== null) {
        const rel = path.relative(targetDir, file);
        packageReferences.push(...extractRequirementsTxt(content, rel));
      }
      continue;
    }

    if (basename === 'pyproject.toml') {
      const content = await safeReadFile(file);
      if (content !== null) {
        const nameMatch = content.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
        if (nameMatch) {
          addLocalPyModule(nameMatch[1].replace(/[-_]/g, '_'), file, true);
          addLocalPyModule(nameMatch[1], file, true);
        }
        const rel = path.relative(targetDir, file);
        packageReferences.push(...extractPyProjectToml(content, rel));
      }
      continue;
    }

    if (basename === 'setup.cfg') {
      const content = await safeReadFile(file);
      if (content !== null) {
        const nameMatch = content.match(/^\s*name\s*=\s*(.+)$/m);
        if (nameMatch) {
          const cleanName = nameMatch[1].trim().toLowerCase();
          addLocalPyModule(cleanName.replace(/[-_]/g, '_'), file, true);
          addLocalPyModule(cleanName, file, true);
        }
        const rel = path.relative(targetDir, file);
        packageReferences.push(...extractSetupCfg(content, rel));
      }
      continue;
    }

    if (basename === 'pipfile') {
      const content = await safeReadFile(file);
      if (content !== null) {
        const rel = path.relative(targetDir, file);
        packageReferences.push(...extractPipfile(content, rel));
      }
      continue;
    }

    if (basename === 'setup.py') {
      const content = await safeReadFile(file);
      if (content !== null) {
        const nameMatch = content.match(/name\s*=\s*["']([^"']+)["']/);
        if (nameMatch) {
          const cleanName = nameMatch[1].trim().toLowerCase();
          addLocalPyModule(cleanName.replace(/[-_]/g, '_'), file, true);
          addLocalPyModule(cleanName, file, true);
        }
        const rel = path.relative(targetDir, file);
        packageReferences.push(...extractSetupPy(content, rel));
      }
      continue;
    }

    // Source files (JS, TS, React, Vue, Svelte, Astro components)
    if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.astro'].includes(ext)) {
      const content = await safeReadFile(file);
      if (content !== null) {
        const rel = path.relative(targetDir, file);
        let refs = extractJsImports(content, rel);
        refs = filterIgnoredLines(refs, content);
        packageReferences.push(...refs);
        // Vite/Rollup virtual modules (vite real-world): a declared
        // `const *_MODULE_ID = 'name'` names a module this code itself
        // resolves — importing that name is not a registry probe. Also
        // treat the resolving package.json's own name plus sibling files:
        // playground test fixtures import locally-created helper names that
        // only exist as fixture siblings.
        const vmRe = /(?:const|let|var)\s+[A-Za-z_$][\w$]*_MODULE_ID\s*=\s*["']([^"']+)["']/g;
        let vmMatch;
        while ((vmMatch = vmRe.exec(content)) !== null) {
          const vn = vmMatch[1];
          if (vn && !vn.startsWith('\0') && !vn.startsWith('.') && !vn.startsWith('/')) {
            localWorkspacePackages.add(vn.toLowerCase());
          }
        }
        // `import 'missing-modules'` style: bare-word import of a name that
        // matches the importing file's own directory name is a self-referent
        // fixture import (vite hmr/missing-import/a.js), not a registry name.
        for (const ref of refs) {
          if (ref.name && !ref.name.includes('/') && !ref.name.startsWith('@')) {
            if (path.basename(path.dirname(path.resolve(targetDir, rel))).toLowerCase() === ref.name.toLowerCase()) {
              const name = ref.name.toLowerCase();
              if (!localSelfReferentialImports.has(name)) localSelfReferentialImports.set(name, new Set());
              localSelfReferentialImports.get(name).add(path.resolve(targetDir, path.dirname(rel)));
            }
          }
        }
      }
      continue;
    }

    if (ext === '.py' || ext === '.pyi') {
      const content = await safeReadFile(file);
      if (content !== null) {
        const rel = path.relative(targetDir, file);
        packageReferences.push(...filterIgnoredLines(extractPythonImports(content, rel), content));
        // Runtime-created modules (flask): `"config_module_app.py"` in a test
        // body means the module is built by the test itself. Also: a file
        // that writes `("__init__.py")` via path-building creates whole
        // packages at test runtime — its identifier-like string literals
        // name those local packages.
        let cMatch;
        const cre = new RegExp(pyModuleCreateRe.source, 'g');
        while ((cMatch = cre.exec(content)) !== null) {
          addLocalPyModule(cMatch[1], file, true);
        }
        // Runtime-registered modules: `sys.modules["name"] = ...` makes `name`
        // importable without ever being a distribution (SQLAlchemy bootstraps its
        // test plugin this way). This is the Python-level declaration of a local
        // module — a shape, not a package-name list.
        const sysModulesRe = /sys\.modules\s*\[\s*["']([a-zA-Z_][a-zA-Z0-9_.]*)["']\s*\]/g;
        while ((cMatch = sysModulesRe.exec(content)) !== null) {
          addLocalPyModule(cMatch[1].split('.')[0], file, true);
        }
        // `spec_from_file_location("name", ...)` loads a module from a file that
        // is resolved at runtime, so `name` is not a registry package either.
        const specFromFileRe = /spec_from_file_location\s*\(\s*["']([a-zA-Z_][a-zA-Z0-9_.]*)["']/g;
        while ((cMatch = specFromFileRe.exec(content)) !== null) {
          addLocalPyModule(cMatch[1].split('.')[0], file, true);
        }
        if (content.includes('__init__.py') && /\.write_text\(/.test(content)) {
          const idRe = /["']([a-zA-Z_][a-zA-Z0-9_]*)["']/g;
          while ((cMatch = idRe.exec(content)) !== null) {
            addLocalPyModule(cMatch[1], file, true);
          }
        }
        // Also: any quoted ident used as a path segment joined with `/` and
        // written through: `app = tmp / "config_package_app"` then
        // `(app / "__init__.py").write_text(...)` in the same file.
        if (content.includes('__init__.py') && /\.write_text\(/.test(content)) {
          const idRe2 = /["']([a-zA-Z_][a-zA-Z0-9_]*)["']/g;
          while ((cMatch = idRe2.exec(content)) !== null) {
            addLocalPyModule(cMatch[1], file, true);
          }
        }
      }
      continue;
    }

    if (ext === '.rs') {
      const content = await safeReadFile(file);
      if (content !== null) {
        const rel = path.relative(targetDir, file);
        packageReferences.push(...filterIgnoredLines(extractRustUses(content, rel), content));
      }
      continue;
    }

    // Gradle build scripts (build.gradle.kts, build.gradle, settings.gradle.kts, settings.gradle, *.gradle)
    if (basename === 'build.gradle.kts' || basename === 'build.gradle' || basename === 'settings.gradle.kts' || basename === 'settings.gradle' || ext === '.gradle') {
      const content = await safeReadFile(file);
      if (content !== null) {
        const rel = path.relative(targetDir, file);
        packageReferences.push(...extractGradleDependencies(content, rel));
      }
      continue;
    }

    // Gradle Version Catalogs (libs.versions.toml)
    if (basename === 'libs.versions.toml' || (ext === '.toml' && file.toLowerCase().includes('gradle'))) {
      const content = await safeReadFile(file);
      if (content !== null) {
        const rel = path.relative(targetDir, file);
        packageReferences.push(...extractLibsVersionsToml(content, rel));
        // Capture [plugins] versions (including version.ref targets) so a versionless
        // submodule id() can be resolved against the catalog instead of warned on.
        {
          let catSection = '';
          const catVersions = new Map();
          const catPlugins = [];
          for (const rawLine of content.split(/\r?\n/)) {
            const t = rawLine.split('#')[0].trim();
            const sec = t.match(/^\[([^\]]+)\]/);
            if (sec) { catSection = sec[1].trim().toLowerCase(); continue; }
            if (catSection === 'versions') {
              const vm = t.match(/^([A-Za-z0-9_.-]+)\s*=\s*['"]([^'"]+)['"]/);
              if (vm) catVersions.set(vm[1], vm[2]);
            } else if (catSection === 'plugins') {
              const idM = t.match(/\bid\s*=\s*['"]([^'"]+)['"]/);
              const vM = t.match(/\bversion\s*=\s*['"]([^'"]+)['"]/);
              const refM = t.match(/\bversion\.ref\s*=\s*['"]([^'"]+)['"]/);
              if (idM) catPlugins.push({ id: idM[1], version: vM ? vM[1] : (refM ? catVersions.get(refM[1]) : undefined) });
            }
          }
          for (const cp of catPlugins) {
            if (cp.version && !gradlePluginVersions.has(cp.id)) gradlePluginVersions.set(cp.id, cp.version);
          }
        }
      }
      continue;
    }

    // Maven POM
    if (basename === 'pom.xml') {
      const content = await safeReadFile(file);
      if (content !== null) {
        const rel = path.relative(targetDir, file);
        packageReferences.push(...extractPomXml(content, rel));
        // Reactor siblings (F-04): <modules><module>child</module></modules>
        // declares locally-built artifacts. Record the coordinate the parent
        // uses to reference them; the child pom's own <artifactId> may differ
        // from the directory name, so both name forms land in the local set.
        const moduleMatches = content.matchAll(/<module>([^<]+)<\/module>/g);
        for (const m of moduleMatches) {
          const dirName = m[1].trim();
          if (!dirName || dirName.startsWith('$')) continue;
          const childPom = path.join(path.dirname(file), dirName, 'pom.xml');
          try {
            const childContent = await safeReadFile(childPom);
            if (childContent) {
              const aid = childContent.match(/<artifactId>([^<]+)<\/artifactId>/);
              if (aid && aid[1].trim()) localMavenArtifacts.add(aid[1].trim().toLowerCase());
            }
          } catch {}
          localMavenArtifacts.add(dirName.toLowerCase());
        }
      }
      continue;
    }

    // Kotlin source & script files (.kt, .kts)
    if (ext === '.kt' || ext === '.kts') {
      const content = await safeReadFile(file);
      if (content !== null) {
        const rel = path.relative(targetDir, file);
        packageReferences.push(...extractKotlinScriptDependsOn(content, rel));
      }
      continue;
    }
  }

  // Sentinel pass: secret scanning (default on) and code slop (opt-in via profile).
  const sentinelFindings = [];
  if (sentinelScan.codeSlop || sentinelScan.secrets) {
    for (const file of allFiles) {
      const isStaged = !stagedFilter || stagedFilter.has(stageKey(file));
      if (!isStaged) continue;
      const ext = path.extname(file).toLowerCase();
      const isSlopTarget = sentinelScan.codeSlop && (CODE_SLOP_JS_EXTS.has(ext) || CODE_SLOP_PY_EXTS.has(ext));
      if (!isSlopTarget && !sentinelScan.secrets) continue;
      const rel = path.relative(targetDir, file);
      const content = await safeReadFile(file);
      if (content === null) continue;
      if (sentinelScan.secrets) sentinelFindings.push(...scanSecrets(content, rel));
      if (isSlopTarget) sentinelFindings.push(...extractCodeSlop(content, rel));
    }
  }
  // Same fixture policy as package refs: a test certificate, a docs example key, or
  // spec test-vector URL under a test/docs path is deliberately fake material, so it
  // stays visible as a warning instead of failing the whole repository's gate.
  for (const f of sentinelFindings) {
    if (f.risk === 'CRITICAL' && isFixturePath(f.file)) {
      f.risk = 'WARN';
      f.status = 'FIXTURE';
      f.message = `${f.message} (under a test/fixture/docs path; not treated as a gate failure)`;
    }
  }

  // Gradle versionless-plugin resolution. A submodule that declares
  // `id("com.android.library")` without a version is normally resolved from the
  // root build file (`apply false`), settings pluginManagement, or the version
  // catalog — warning on every one of those (the old behaviour) makes a clean
  // multi-module Android build look broken. Resolve what we can; demote the rest
  // to INFO so default output stays clean (--verbose lists them, JSON keeps them).
  for (const ref of packageReferences) {
    if (ref.isPlugin && ref.ecosystem === 'maven' && ref.pluginId && ref.version
      && !gradlePluginVersions.has(ref.pluginId)) {
      gradlePluginVersions.set(ref.pluginId, ref.version);
    }
  }
  // Some plugin ids share ONE artifact: com.android.application and
  // com.android.library are both provided by the Android Gradle Plugin, and the
  // org.jetbrains.kotlin.* ids by kotlin-gradle-plugin. Declaring the artifact
  // once at the root makes its sibling ids resolvable, so inherit the version by
  // family prefix (first two segments) when that prefix declares exactly one
  // version anywhere in the tree. A prefix with two different versions is
  // ambiguous and never inherits.
  const pluginFamilyVersions = new Map();
  for (const [pid, ver] of gradlePluginVersions) {
    const parts = pid.split('.');
    if (parts.length < 3) continue;
    const family = `${parts[0]}.${parts[1]}`;
    if (!pluginFamilyVersions.has(family)) pluginFamilyVersions.set(family, new Set());
    pluginFamilyVersions.get(family).add(ver);
  }
  for (const ref of packageReferences) {
    if (ref.ecosystem !== 'gradle-plugin') continue;
    const pluginId = ref.pluginId || ref.name;
    // Convention plugin defined in this tree (build-logic/buildSrc script plugin):
    // a local file, not a registry dependency at all.
    if ((ref.localPluginPaths || []).some(p => existsSync(path.join(targetDir, p)))) {
      ref._drop = true;
      continue;
    }
    let resolvedVersion = gradlePluginVersions.get(pluginId);
    if (!resolvedVersion) {
      const parts = pluginId.split('.');
      if (parts.length >= 3) {
        const familyVersions = pluginFamilyVersions.get(`${parts[0]}.${parts[1]}`);
        if (familyVersions && familyVersions.size === 1) resolvedVersion = [...familyVersions][0];
      }
    }
    if (resolvedVersion) {
      // Resolved: probe it like any versioned plugin declaration.
      ref.name = `${pluginId}:${pluginId}.gradle.plugin`;
      ref.ecosystem = 'maven';
      ref.version = resolvedVersion;
      delete ref.status;
      delete ref.risk;
      delete ref.exists;
      delete ref.localPluginPaths;
      delete ref.message;
    } else {
      ref.risk = 'INFO';
      ref.message = `Gradle plugin '${pluginId}' declared without a version and none was found in the root build file, settings pluginManagement, or the version catalog; not probed. Pass --verbose to list these.`;
    }
  }

  // Filter builtins/local modules and group occurrences by package key
  // (ecosystem:name). Every occurrence becomes its own finding; the registry is
  // still probed once per package.
  const refsByKey = new Map();
  for (const ref of packageReferences) {
    if (ref._drop) continue;
    // #[path = "..."] mod refs (F-14) arrive pre-flagged as UNKNOWN, but their
    // target file may well exist in the scanned tree — resolve before the
    // unknown-warning bucket: an existing target means a purely local module.
    if (ref.ecosystem === 'cargo' && ref.pathTarget) {
      const absTarget = path.resolve(targetDir, path.dirname(ref.file || '.'), ref.pathTarget);
      const targetExists =
        existsSync(absTarget) ||
        existsSync(absTarget + '.rs') ||
        existsSync(path.join(absTarget, 'mod.rs')) ||
        existsSync(path.join(absTarget, `${ref.modName || 'mod'}.rs`));
      if (targetExists) continue;
    }
    if (ref.status === 'UNKNOWN') {
      scanWarnings.push(ref);
      continue;
    }
    // A stdlib module shadows a bare IMPORT of its own name, but a manifest
    // declaration of that name is a real requirement: `typing`, `logging`,
    // `dataclasses` etc. are installable PyPI distributions and projects pin them
    // (`typing; python_version < "3.10"`). Only source imports may be blessed.
    const isManifestRef = /(?:^|[\\/])(?:requirements[^\\/]*\.txt|constraints[^\\/]*\.txt|pyproject\.toml|setup\.py|setup\.cfg|pipfile|package\.json|cargo\.toml)$/i
      .test(ref.file || '');
    if (!isManifestRef && isBuiltin(ref.name, ref.ecosystem, {
      py2Guarded: ref.py2Guarded === true,
      lenientStdlib: true
    })) continue;

    // Python local tree check
    if (ref.ecosystem === 'pypi') {
      const lower = ref.name.toLowerCase();
      // Local module resolution: the importer's own directory, the scanned root, and
      // the conventional source roots (src-layout, lib/, scripts/) — the places
      // Python setups actually put on sys.path. A module file in an arbitrary other
      // subtree does NOT whitelist repo-wide (see isScopedLocal below); only these
      // roots count, checked on disk against the real tree.
      const pyLocalRoots = [path.dirname(ref.file || '.'), '.', 'src', 'lib', 'scripts'];
      const isLocalInFileDir = ref.file ? pyLocalRoots.some((root) => {
        const base = path.resolve(targetDir, root, ref.name);
        return existsSync(base) || existsSync(`${base}.py`) || existsSync(`${base}.pyi`)
          || existsSync(path.join(base, '__init__.py'));
      }) : false;
      // #33: a module FILE defined in some other subtree no longer whitelists
      // this import. File-scoped modules resolve only when the importer sits
      // in the defining directory tree (either direction); package dirs,
      // manifest names and runtime-created test modules stay repo-wide.
      const pyDefs = localPyScoped.get(lower);
      let isScopedLocal = false;
      if (pyDefs) {
        const importerDir = path.resolve(targetDir, path.dirname(ref.file || '.'));
        for (const defDir of pyDefs) {
          if (defDir === path.resolve(targetDir) || defDir === importerDir ||
              importerDir.startsWith(defDir + path.sep) || defDir.startsWith(importerDir + path.sep)) {
            isScopedLocal = true;
            break;
          }
        }
      }
      if (localPyGlobal.has(lower) || isScopedLocal || dirNames.has(lower) || isLocalInFileDir) continue;
    }

    // Maven reactor siblings (F-04): com.example:child built by a <module>
    // in the same tree is a local artifact, not a registry coordinate.
    if (ref.ecosystem === 'maven') {
      const coordArtifact = ref.name.split(':').pop()?.toLowerCase();
      if (coordArtifact && localMavenArtifacts.has(coordArtifact)) continue;
    }

    // JS/TS + Rust local workspace & local folder checks
    if (ref.ecosystem === 'npm' || ref.ecosystem === 'cargo') {
      const lowerName = ref.name.toLowerCase();
      const isRustSourceRef = ref.ecosystem === 'cargo' && /\.rs$/i.test(ref.file || '');
      if (ref.ecosystem === 'npm' && localWorkspacePackages.has(lowerName)) continue;
      if (isRustSourceRef && localWorkspacePackages.has(lowerName)) continue;

      if (ref.ecosystem === 'npm' && ref.file) {
        const importerDir = path.resolve(targetDir, path.dirname(ref.file));
        const localDirs = localSelfReferentialImports.get(lowerName);
        if (localDirs && [...localDirs].some((dir) => importerDir === dir || importerDir.startsWith(dir + path.sep))) continue;
      }

      // #[path = "..."] mod declaration (F-14): resolve the declared target
      // against the real tree; an existing target makes the ref purely local.
      if (ref.ecosystem === 'cargo' && ref.pathTarget) {
        const absTarget = path.resolve(targetDir, path.dirname(ref.file || '.'), ref.pathTarget);
        const targetExists =
          existsSync(absTarget) ||
          existsSync(absTarget + '.rs') ||
          existsSync(path.join(absTarget, 'mod.rs')) ||
          existsSync(path.join(absTarget, `${ref.modName || 'mod'}.rs`));
        if (targetExists) continue;
      }

      // `mod x;` sibling-module resolution (F-05/F-16): a use of a locally
      // declared module (x.rs next to the declaring file) is not a crate.
      if (isRustSourceRef && isLocalRustModule(ref, targetDir)) continue;

      if (isRustSourceRef && dirNames.has(lowerName)) continue;

      let isAlias = false;
      for (const alias of pathAliases) {
        if (lowerName === alias || lowerName.startsWith(alias + '/')) {
          isAlias = true;
          break;
        }
      }
      if (isAlias) continue;

      // Handle non-standard @folder/file alias convention ONLY if the target file actually exists on disk
      if (ref.ecosystem === 'npm' && ref.name.startsWith('@') && !ref.name.includes('..')) {
        const subPath = ref.name.slice(1);
        const candidatePaths = [
          path.resolve(targetDir, subPath),
          path.resolve(targetDir, 'src', subPath)
        ];
        const exts = ['', '.ts', '.tsx', '.js', '.jsx', '.vue', '.svelte', '.astro', '/index.ts', '/index.js', '/index.tsx'];
        let fileExistsOnDisk = false;
        for (const cand of candidatePaths) {
          for (const ext of exts) {
            if (existsSync(cand + ext)) {
              fileExistsOnDisk = true;
              break;
            }
          }
          if (fileExistsOnDisk) break;
        }
        if (fileExistsOnDisk) continue;
      }
    }

    // Type-only imports resolve through `@types/<name>`, a different registry
    // question than the runtime package of the same spelling — group them
    // separately so `import type ... from 'x'` never inherits (or contaminates)
    // the verdict of a runtime `import ... from 'x'`.
    const key = `${ref.ecosystem}:${ref.name.toLowerCase()}${ref.typeOnly && ref.ecosystem === 'npm' ? '|type' : ''}`;
    // Test fixtures deliberately import unresolvable names to exercise error
    // paths (`import non_existent  # noqa`, a fake package.json dep under
    // tests/). Marking the ref keeps the finding but lets the verdict be
    // downgraded instead of failing the gate: a repo must not be un-scannable
    // because its own fixtures are fake. The marker is a path shape, not a list.
    if (ref.file && isFixturePath(ref.file)) {
      ref.fixturePath = true;
    }
    if (!refsByKey.has(key)) refsByKey.set(key, []);
    refsByKey.get(key).push(ref);
  }

  const targetKeys = [...refsByKey.keys()];
  const targets = targetKeys.map(key => refsByKey.get(key)[0]);
  for (const error of traversalErrors) {
    // Readers record `file` (already target-relative), the traversal records
    // `path` (absolute). Reading `error.path` blindly crashed the whole scan with
    // a TypeError when a staged blob could not be read.
    const relPath = error.path !== undefined
      ? path.relative(targetDir, error.path).replace(/\\/g, '/')
      : String(error.file || '').replace(/\\/g, '/');
    scanWarnings.push({
      name: relPath,
      ecosystem: 'scanner',
      file: relPath,
      status: 'SCAN_ERROR',
      risk: 'WARN',
      exists: null,
      message: `Could not inspect path: ${error.message}`
    });
  }

  // Offline / privacy mode: bundled corpus answers popular packages with zero
  // network, the persistent cache replays past verdicts, everything else is an
  // honest UNKNOWN — never a faked CRITICAL or CLEAN.
  const verdicts = options.offline
    ? await mapConcurrent(targets, 8, async (target) => {
        // Dynamic specifiers (require(var), import(`x${y}`)) are code shapes,
        // not package names — no registry probe, the finding passes through
        if (target.dynamic) return { ...target };
        if (target.ecosystem === 'npm' && target.name.startsWith('@')) {
          const scope = target.name.split('/')[0].toLowerCase();
          if (privateScopes.has(scope)) {
            return {
              ...target,
              status: 'VERIFIED',
              risk: 'CLEAN',
              exists: true,
              verifiedVia: 'private_scope',
              message: `Private enterprise scope '${scope}' (configured via .npmrc / .slopdepsrc.json).`
            };
          }
        }
        // A type-only import whose runtime name has no package can still be
        // legitimate when its `@types/<name>` declarations package is known:
        // answer from the same corpus/cache the runtime path uses.
        if (target.typeOnly && target.ecosystem === 'npm') {
          const typesName = npmTypesPackageName(target.name);
          if (typesName) {
            const cachedTypes = await cacheGet(`npm:v2:${typesName.toLowerCase()}`);
            if (cachedTypes) {
              const verdict = applyNpmPlaceholderSignal(cachedTypes);
              if (verdict.exists) {
                return { ...target, ...verdict, name: target.name, cached: true, message: `Type-only import; declarations are provided by '${typesName}'.` };
              }
            } else if (isPopularPackage(typesName, 'npm')) {
              return { ...target, status: 'VERIFIED', risk: 'CLEAN', exists: true, verifiedVia: 'corpus', message: `Type-only import; declarations are provided by '${typesName}' (bundled corpus).` };
            }
          }
        }
        if (isPopularPackage(target.name, target.ecosystem) ||
            // Offline checks must use the resolved distribution, not the import
            // spelling: `yaml` resolves to PyYAML, `cv2` to opencv-python (#18).
            (target.ecosystem === 'pypi' && isPopularPackage(resolvePyPiDistributionName(target.name), 'pypi'))) {
          return {
            ...target,
            status: 'VERIFIED',
            risk: 'CLEAN',
            exists: true,
            verifiedVia: 'corpus',
            message: 'Verified offline via the bundled popularity corpus (no network call).'
          };
        }
        // Cache keys must match the ones each registry writes (npm.js uses
        // `npm:v2:`, pypi resolves the distribution first) or offline replay
        // silently misses fresh verdicts.
        const cacheKey = target.ecosystem === 'npm' ? `npm:v2:${target.name.toLowerCase()}`
          : target.ecosystem === 'cargo' ? `cargo:${target.name.toLowerCase()}`
          : target.ecosystem === 'maven' ? `maven:${target.name}`
          : `pypi:${resolvePyPiDistributionName(target.name).toLowerCase()}`;
        const cached = await cacheGet(cacheKey);
        if (cached) {
          // A cached entry predating the npm placeholder signal would replay as
          // VERIFIED/CLEAN and bless a taken-down name in exactly the privacy mode
          // CI uses. Re-apply it here too, and not only inside checkNpmPackage.
          const verdict = target.ecosystem === 'npm' ? applyNpmPlaceholderSignal(cached) : cached;
          return { ...target, ...verdict, cached: true };
        }
        return {
          ...target,
          status: 'UNKNOWN',
          risk: 'WARN',
          exists: null,
          message: 'Offline mode: no cached verdict for this package. Run an online scan to verify.'
        };
      })
    : await mapConcurrent(targets, 8, async (target) => {
        if (target.dynamic) return { ...target };
        if (target.ecosystem === 'npm' && target.name.startsWith('@')) {
          const scope = target.name.split('/')[0].toLowerCase();
          if (privateScopes.has(scope)) {
            return {
              ...target,
              status: 'VERIFIED',
              risk: 'CLEAN',
              exists: true,
              verifiedVia: 'private_scope',
              message: `Private enterprise scope '${scope}' (configured via .npmrc / .slopdepsrc.json).`
            };
          }
        }
        let check;
        if (target.ecosystem === 'npm') {
          check = await checkNpmPackage(target.name);
          // `import type ... from 'x'` where `x` has no runtime package: the
          // specifier may still be legitimate via `@types/x`. Only a missing
          // runtime package can be rescued this way — an existing-but-risky
          // verdict stands, and a missing types package changes nothing.
          if (target.typeOnly && check.exists === false) {
            const typesName = npmTypesPackageName(target.name);
            if (typesName) {
              const typesCheck = await checkNpmPackage(typesName);
              if (typesCheck.exists) {
                check = { ...typesCheck, name: target.name, message: `Type-only import: no runtime package '${target.name}' on npm, but '${typesName}' provides its declarations.` };
              }
            }
          }
        } else if (target.ecosystem === 'cargo') {
          check = await checkRustPackage(target.name);
        } else if (target.ecosystem === 'maven') {
          check = await checkMavenPackage(target.name);
        } else {
          check = await checkPyPiPackage(target.name);
        }
        return {
          ...target,
          ...check
        };
      });

  // One verdict per package, one finding per occurrence: clone the verdict onto
  // every ref so each import site keeps its own file/line/raw.
  const findings = [];
  const seenOccurrence = new Set();
  for (let i = 0; i < targets.length; i++) {
    const verdict = verdicts[i];
    for (const ref of refsByKey.get(targetKeys[i])) {
      const loc = {};
      for (const field of ['file', 'line', 'raw', 'section', 'version', 'name']) {
        if (ref[field] !== undefined) loc[field] = ref[field];
      }
      const occurrence = { ...verdict, ...loc };
      // A test fixture's deliberately-fake import must not fail the gate for the
      // whole repository. Keep the finding (a human can still see it) but demote
      // CRITICAL to an unreachable-package warning, so exit stays 0 unless real
      // source imports a hallucinated name.
      if (ref.fixturePath && (occurrence.risk === 'CRITICAL' || occurrence.risk === 'HIGH')) {
        occurrence.risk = 'WARN';
        occurrence.status = 'FIXTURE';
        occurrence.message = `${occurrence.message} (declared under a test/fixture path; not treated as a gate failure)`;
      }
      // A name imported INSIDE an alternative-runtime guard (Jython's `java`, PyPy's
      // `_pypy_*`) can legitimately exist only off PyPI. The registry says "absent",
      // but that is not evidence of an AI hallucination: the branch is unreachable on
      // CPython. Demote to unverifiable instead of inventing a hallucination. This is
      // a general rule keyed on the guard, not on the name.
      if (ref.py2Guarded && occurrence.exists === false && occurrence.risk === 'CRITICAL') {
        occurrence.risk = 'WARN';
        occurrence.status = 'UNKNOWN';
        occurrence.exists = null;
        occurrence.message = `${occurrence.message} (imported inside an alternative-runtime guard; not verifiable against PyPI)`;
      }
      const occKey = [
        occurrence.ecosystem,
        occurrence.name,
        occurrence.file ?? '',
        occurrence.line ?? '',
        occurrence.raw ?? ''
      ].join('|');
      if (seenOccurrence.has(occKey)) continue;
      seenOccurrence.add(occKey);
      findings.push(occurrence);
    }
  }

  findings.push(...scanWarnings, ...sentinelFindings);

  // Suppression (#25): rc ignore list drops matching dependency findings
  let suppressedCount = 0;
  if (ignoreList.size > 0) {
    const before = findings.length;
    for (let i = findings.length - 1; i >= 0; i--) {
      const f = findings[i];
      if (!f.type && ignoreList.has(String(f.name || '').toLowerCase())) {
        findings.splice(i, 1);
      }
    }
    suppressedCount = before - findings.length;
  }

  if (!options.offline) {
    await cacheFlush();
  }

  const sanitizedFindings = redactSecrets(findings);

  // Byte-order comparison, not localeCompare: findings order must be identical on
  // every machine and locale, or JSON output differs between dev and CI.
  const byteCmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  const sortedFindings = [...sanitizedFindings].sort((a, b) => {
    const fileCmp = byteCmp(a.file || '', b.file || '');
    if (fileCmp !== 0) return fileCmp;
    const lineDiff = (a.line || 0) - (b.line || 0);
    if (lineDiff !== 0) return lineDiff;
    const nameCmp = byteCmp(a.name || '', b.name || '');
    if (nameCmp !== 0) return nameCmp;
    return byteCmp(a.ecosystem || '', b.ecosystem || '');
  });

  return {
    findings: sortedFindings,
    stats: {
      total: sortedFindings.length,
      packages: verdicts.length,
      critical: sortedFindings.filter(f => f.risk === 'CRITICAL').length,
      suspicious: sortedFindings.filter(f => f.risk === 'HIGH').length,
      warn: sortedFindings.filter(f => f.risk === 'WARN').length,
      clean: sortedFindings.filter(f => f.risk === 'CLEAN').length,
      unknown: sortedFindings.filter(f => !f.dynamic && f.risk !== 'INFO' && (f.exists === null || f.status === 'UNKNOWN' || f.status === 'NETWORK_ERROR')).length,
      exists: sortedFindings.filter(f => f.exists === true).length,
      // `notExists` drives the exit-1 gate, so it must count only findings that
      // are genuinely blocking. A fixture-demoted finding has exists === false but
      // risk WARN; counting it here failed whole repos for their own fake fixtures.
      notExists: sortedFindings.filter(f => f.exists === false && f.risk === 'CRITICAL').length
    }
  };
}

function git(dir, args, { allowFailure = false } = {}) {
  const res = spawnSync('git', args, {
    cwd: dir,
    encoding: 'utf-8',
    windowsHide: true,
    // A staged blob is binary-safe to read but the scan is text-only; keeping
    // maxBuffer generous stops a large committed file from truncating silently.
    maxBuffer: 64 * 1024 * 1024
  });
  if (res.error || res.status !== 0) {
    if (allowFailure) return null;
    const err = new Error(
      `--staged requires a git repository with staged files (git add). ${res.error ? res.error.message : (res.stderr || '').trim()}`
    );
    err.code = 'EGIT';
    throw err;
  }
  return res.stdout;
}

export async function scanStagedFiles(targetDir = process.cwd(), options = {}) {
  const topLevel = git(targetDir, ['rev-parse', '--show-toplevel']).trim();
  const resolveCanonical = (dirPath) => {
    const abs = path.resolve(dirPath);
    try { return realpathSync.native(abs); } catch { return abs; }
  };
  const canonicalTop = resolveCanonical(topLevel);
  const canonicalTarget = resolveCanonical(targetDir);

  // -z: without it git C-quotes non-ASCII paths ("caf\303\251.js"), the name
  // never matches an absolute path, and the file is silently skipped.
  const listed = git(targetDir, ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'])
    .split('\0')
    .filter(Boolean);

  // Windows filesystems are case-insensitive and os.tmpdir() can return 8.3 short
  // names (`RUNNER~1`) while git reports the canonical long name (`runneradmin`).
  // Canonicalize both roots before startsWith() or every staged file is silently
  // dropped — a complete bypass of the gate.
  const targetRootSelf = stageKey(canonicalTarget);
  const targetRoot = targetRootSelf + '/';

  const stagedFiles = new Set();
  const stagedRel = new Map(); // folded abs path -> repo-relative path
  for (const rel of listed) {
    const abs = path.resolve(canonicalTop, rel);
    const folded = stageKey(abs);
    if (folded === targetRootSelf) continue;
    if (folded.startsWith(targetRoot)) {
      // Store the folded key: the disk walk yields paths in the user's casing and
      // the isStaged gates compare with the same folded form.
      stagedFiles.add(folded);
      stagedRel.set(folded, rel);
    }
  }

  // Read every staged blob out of the INDEX. `git show :path` is the index
  // object, so the scan judges what will actually be committed.
  const stagedContents = new Map();
  for (const [foldedAbs, rel] of stagedRel) {
    const blob = git(targetDir, ['show', `:${rel}`], { allowFailure: true });
    if (blob !== null) stagedContents.set(foldedAbs, blob);
  }

  const result = await scanDirectory(canonicalTarget, { ...options, stagedFiles, stagedContents });
  result.staged = true;
  result.stagedFileCount = stagedFiles.size;
  return result;
}

export { updateAgentSystemInstructions, buildAgentInstructions } from './agent-guard.js';
