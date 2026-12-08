import { promises as fs, existsSync } from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { extractJsImports } from './extractors/js-ts.js';
import { extractPythonImports } from './extractors/python.js';
import { extractRustUses } from './extractors/rust.js';
import { collectRustModDeclarations, isLocalRustModule } from './extractors/rust.js';
import { extractPackageJson, extractRequirementsTxt, extractPyProjectToml, extractSetupCfg, extractPipfile, extractSetupPy, extractCargoToml, extractDenoJson } from './extractors/manifests.js';
import { isBuiltin, extendBuiltins } from './builtins.js';
import { checkNpmPackage } from './registries/npm.js';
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
    const isNodeModules = entry.isDirectory() && lowerName === 'node_modules';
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
      if (ALWAYS_IGNORED_DIRS.has(lowerName)) continue;
      // Ambiguous names only block at the scan root: nested `src/build`,
      // `src/out`, `src/env` and friends are real source trees, not output.
      if (ROOT_ONLY_IGNORED_DIRS.has(lowerName) && dir === rootDir) continue;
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
        if (isSupportedFile(entry.name) || (includeEnvFiles && lowerName.startsWith('.env'))) {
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
    const rc = JSON.parse(raw);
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
    const rc = JSON.parse(raw);
    if (!rc?.scan) return null;
    return { scan: { codeSlop: rc.scan.codeSlop === true, secrets: rc.scan.secrets === true } };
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

  const rc = options.allowConfig !== false ? await loadRcConfig(targetDir) : null;
  // Per-package suppression (#25): "ignore": ["pkg", "@scope/b"] in
  // .slopdepsrc.json. Dependency findings only — secrets/code-slop sentinels
  // can never be silenced this way.
  const ignoreList = new Set((rc?.ignore && Array.isArray(rc.ignore) ? rc.ignore : [])
    .map(s => String(s).trim().toLowerCase()).filter(Boolean));
  const sentinelRc = rc ?? (options.loadSentinelProfile === true ? await loadSentinelProfile(targetDir) : null);
  const privateScopes = await loadPrivateScopes(targetDir, rc);

  // Sentinel modules (code slop / secrets) are opt-in via the profile saved by
  // `slop-deps init` in .slopdepsrc.json. Default remains dependencies-only.
  const sentinelScan = (sentinelRc?.scan && (sentinelRc.scan.codeSlop === true || sentinelRc.scan.secrets === true))
    ? { codeSlop: sentinelRc.scan.codeSlop === true, secrets: sentinelRc.scan.secrets === true }
    : null;
  const scanDeps = rc?.scan?.dependencies !== false;

  const dirNames = new Set();
  const traversalErrors = [];
  const scanWarnings = [];
  const localNodeModules = new Set();
  const allFiles = await getFilesRecursively(targetDir, [], dirNames, targetDir, traversalErrors, sentinelScan?.secrets === true, localNodeModules);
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
  // Rust module declarations found in scanned .rs files (`mod x;` -> x.rs
  // sibling). Keys are lowercase module names; localness is confirmed per-ref
  // against the declaring file's directory in the filter pass below.
  const rustModDeclarations = new Map();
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
  const filterIgnoredLines = (refs, content) => {
    if (!content.includes('slop-deps-ignore')) return refs;
    const srcLines = content.split(/\r?\n/);
    return refs.filter(r => {
      const lineText = srcLines[(r.line || 1) - 1] || '';
      return !lineText.includes('slop-deps-ignore');
    });
  };

  const packageReferences = [];

  const safeReadFile = async (filePath) => {
    try {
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
    const isStaged = !stagedFilter || stagedFilter.has(file.replace(/\\/g, '/'));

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
              localWorkspacePackages.add(ref.name.toLowerCase());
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
        for (const modName of collectRustModDeclarations(content)) {
          rustModDeclarations.set(modName, file);
        }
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

  // Sentinel pass: code-slop and secret scanning (profile-gated, purely local).
  const sentinelFindings = [];
  if (sentinelScan) {
    for (const file of allFiles) {
      const isStaged = !stagedFilter || stagedFilter.has(file.replace(/\\/g, '/'));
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

  // Filter builtins/local modules and group occurrences by package key
  // (ecosystem:name). Every occurrence becomes its own finding; the registry is
  // still probed once per package.
  const refsByKey = new Map();
  for (const ref of packageReferences) {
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
    if (isBuiltin(ref.name, ref.ecosystem)) continue;

    // Python local tree check
    if (ref.ecosystem === 'pypi') {
      const lower = ref.name.toLowerCase();
      const isLocalInFileDir = ref.file ? (
        existsSync(path.resolve(targetDir, path.dirname(ref.file), ref.name)) ||
        existsSync(path.resolve(targetDir, path.dirname(ref.file), `${ref.name}.py`)) ||
        existsSync(path.resolve(targetDir, path.dirname(ref.file), `${ref.name}.pyi`))
      ) : false;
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
      if (localWorkspacePackages.has(lowerName)) continue;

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
      if (ref.ecosystem === 'cargo' && isLocalRustModule(ref, targetDir, rustModDeclarations.has(ref.name.toLowerCase()) ? rustModDeclarations : null)) continue;

      if (ref.ecosystem === 'cargo' && dirNames.has(lowerName)) continue;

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

    const key = `${ref.ecosystem}:${ref.name.toLowerCase()}`;
    if (!refsByKey.has(key)) refsByKey.set(key, []);
    refsByKey.get(key).push(ref);
  }

  const targetKeys = [...refsByKey.keys()];
  const targets = targetKeys.map(key => refsByKey.get(key)[0]);
  for (const error of traversalErrors) {
    scanWarnings.push({
      name: error.path,
      ecosystem: 'scanner',
      file: path.relative(targetDir, error.path).replace(/\\/g, '/'),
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
        if (cached) return { ...target, ...cached, cached: true };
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

  const sortedFindings = [...sanitizedFindings].sort((a, b) => {
    const fileCmp = (a.file || '').localeCompare(b.file || '');
    if (fileCmp !== 0) return fileCmp;
    const lineDiff = (a.line || 0) - (b.line || 0);
    if (lineDiff !== 0) return lineDiff;
    const nameCmp = (a.name || '').localeCompare(b.name || '');
    if (nameCmp !== 0) return nameCmp;
    return (a.ecosystem || '').localeCompare(b.ecosystem || '');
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
      unknown: sortedFindings.filter(f => !f.dynamic && (f.exists === null || f.status === 'UNKNOWN' || f.status === 'NETWORK_ERROR')).length,
      exists: sortedFindings.filter(f => f.exists === true).length,
      notExists: sortedFindings.filter(f => f.exists === false).length
    }
  };
}

function git(dir, args) {
  const res = spawnSync('git', args, { cwd: dir, encoding: 'utf-8', windowsHide: true });
  if (res.error || res.status !== 0) {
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
  const listed = git(targetDir, ['diff', '--cached', '--name-only', '--diff-filter=ACMR'])
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);

  const stagedFiles = new Set();
  for (const rel of listed) {
    const abs = path.resolve(topLevel, rel).replace(/\\/g, '/');
    if (abs === path.resolve(targetDir).replace(/\\/g, '/')) continue;
    if (abs.startsWith(path.resolve(targetDir).replace(/\\/g, '/') + '/')) {
      stagedFiles.add(abs);
    }
  }

  const result = await scanDirectory(targetDir, { ...options, stagedFiles });
  result.staged = true;
  result.stagedFileCount = stagedFiles.size;
  return result;
}

export { updateAgentSystemInstructions, buildAgentInstructions } from './agent-guard.js';
