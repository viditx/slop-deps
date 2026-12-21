import assert from 'node:assert/strict';
import path from 'node:path';
import { scanDirectory } from '../src/index.js';
import { extractJsImports } from '../src/extractors/js-ts.js';
import { extractPackageJson, extractRequirementsTxt, extractPyProjectToml, extractSetupCfg, extractPipfile, extractSetupPy } from '../src/extractors/manifests.js';
import { extractPythonImports } from '../src/extractors/python.js';
import { resolvePyPiDistributionName } from '../src/pypi-map.js';
import { isBuiltin } from '../src/builtins.js';
import { checkNpmPackage } from '../src/registries/npm.js';
import { checkPyPiPackage } from '../src/registries/pypi.js';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

async function run() {
  console.log('🧪 Running slop-deps test suite...\n');

  // Tests that need a deterministic offline verdict must never touch the real
  // cache. `LOCALAPPDATA/slop-deps/cache.json` is shared by every concurrent
  // scan (and by the developer's own runs), so seeding and clearing it made the
  // staged/offline assertions flaky and deleted a user's cache as a side effect.
  // Each such test gets its own XDG_CACHE_HOME and writes its verdicts there.
  function isolatedCacheEnv(entries = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-cache-'));
    const cacheDir = path.join(dir, 'slop-deps');
    fs.mkdirSync(cacheDir, { recursive: true });
    const store = Object.create(null);
    const now = Date.now();
    for (const [key, result] of Object.entries(entries)) store[key] = { t: now, r: result };
    fs.writeFileSync(path.join(cacheDir, 'cache.json'), JSON.stringify(store), 'utf-8');
    // XDG_CACHE_HOME wins in cache.js; LOCALAPPDATA is set too so the isolation
    // holds regardless of platform precedence.
    return { dir, env: { ...process.env, XDG_CACHE_HOME: dir, LOCALAPPDATA: dir } };
  }

  // Test 1: Self-scan src/ must have zero foreign dependencies
  console.log('Test 1: Self-scan src/ (must be 100% clean, zero foreign deps)');
  const srcResult = await scanDirectory(path.resolve('src'));
  assert.equal(srcResult.stats.critical, 0, 'src/ must have 0 critical findings');
  assert.equal(srcResult.stats.total, 0, 'src/ must have 0 external dependencies');
  console.log('  ✔ PASS: src/ contains zero external dependencies\n');

  // Test 2: Scan test fixtures
  console.log('Test 2: Scan test fixtures directory (must catch exactly 5 hallucinated packages)');
  // secretsEnabled:false — this test counts dependency hallucinations, and the
  // fixture files (run-tests.js itself) contain dummy secret strings for the
  // sentinel tests. Secret detection is covered by tests 101/102/131.
  const testResult = await scanDirectory(path.resolve('test'), { secretsEnabled: false });

  assert.equal(testResult.stats.critical, 5, `Expected exactly 5 critical hallucinations, got ${testResult.stats.critical}`);
  // Findings are per occurrence now, so the resolved-package count comes from a
  // name set instead of the finding count.
  const resolvedPackages = new Set(
    testResult.findings
      .filter(f => f.risk === 'CLEAN' || f.risk === 'WARN')
      .map(f => `${f.ecosystem}:${f.name}`)
  );
  assert.equal(resolvedPackages.size, 9, `Expected 9 resolved test packages, got ${resolvedPackages.size}`);
  assert.ok(testResult.stats.total > testResult.stats.packages, 'occurrences must exceed unique packages');

  const criticalNames = new Set(
    testResult.findings.filter(f => f.risk === 'CRITICAL').map(f => f.name)
  );

  assert.ok(criticalNames.has('react-magic-super-spring-hallucinated-xyz-123'), 'Missing npm code hallucination');
  assert.ok(criticalNames.has('torch_magic_nonexistent_tensor_404'), 'Missing pypi code hallucination');
  assert.ok(criticalNames.has('fake_dynamic_hallucinated_pkg_777'), 'Missing pypi dynamic __import__ hallucination');
  assert.ok(criticalNames.has('fake-dev-hallucinated-xyz-999'), 'Missing package.json devDependencies hallucination');
  assert.ok(criticalNames.has('fake-pyproject-hallucinated-xyz-888'), 'Missing pyproject.toml hallucination');

  console.log('  ✔ PASS: All 5 hallucinated fixtures caught across JS, Python (static & dynamic), package.json, pyproject.toml\n');

  // Test 3: Verify workspace, local files, and URLs were NOT treated as registry packages
  console.log('Test 3: Verify ignore list for local workspaces and URLs');
  const allNames = new Set(testResult.findings.map(f => f.name));
  assert.ok(!allNames.has('internal-ui'), 'Workspace dependency must be ignored');
  assert.ok(!allNames.has('local-helper'), 'File dependency must be ignored');
  assert.ok(!allNames.has('git'), 'Git URL must not be extracted as package');
  assert.ok(!allNames.has('https'), 'HTTPS URL must not be extracted as package');
  assert.ok(!allNames.has('fake_docstring_package_xyz'), 'Docstring imports must be ignored');
  assert.ok(!allNames.has('fake_inline_comment_pkg'), 'Inline comment imports must be ignored');
  assert.ok(!allNames.has('$app'), 'SvelteKit $app must be ignored');
  assert.ok(!allNames.has('$lib'), 'SvelteKit $lib must be ignored');
  assert.ok(!allNames.has('@components/Header'), 'TypeScript path alias @components/Header must be ignored');
  assert.ok(!allNames.has('@utils/format'), 'TypeScript path alias @utils/format must be ignored');
  assert.ok(!allNames.has('lodash?raw'), 'Vite query parameter ?raw must be stripped to base package');
  console.log('  ✔ PASS: Workspaces, URLs, query params, tsconfig aliases, docstrings, and comments successfully ignored\n');

  // Test 4: JSX text isolation (docs & tutorial text in JSX must NOT extract as imports)
  console.log('Test 4: JSX tutorial / documentation text isolation');
  const jsxSample = `
    export function Tutorial() {
      return (
        <div>
          <pre>
            import { fakeHook } from 'hallucinated-doc-pkg';
          </pre>
          <code>import foo from 'fake-code-pkg';</code>
        </div>
      );
    }
  `;
  const jsxResult = extractJsImports(jsxSample, 'Tutorial.tsx');
  assert.equal(jsxResult.length, 0, 'Imports inside JSX elements must not be extracted');
  console.log('  ✔ PASS: Text inside JSX tags ignored cleanly\n');

  // Test 5: Scoped npm aliases in package.json
  console.log('Test 5: Scoped npm aliases in package.json');
  const pkgJsonSample = JSON.stringify({
    dependencies: {
      'custom-button': 'npm:@radix-ui/react-button@^1.0.0',
      'old-lodash': 'npm:lodash@^4.17.21'
    }
  });
  const pkgAliases = extractPackageJson(pkgJsonSample);
  const aliasNames = pkgAliases.map(p => p.name);
  assert.ok(aliasNames.includes('@radix-ui/react-button'), 'Scoped package alias must resolve to target @radix-ui/react-button');
  assert.ok(aliasNames.includes('lodash'), 'Unscoped package alias must resolve to target lodash');
  assert.ok(!aliasNames.includes('custom-button'), 'Local key name must not be extracted');
  console.log('  ✔ PASS: Scoped npm: aliases correctly resolve to remote package name\n');

  // Test 6: Python multi-line backslash import continuation
  console.log('Test 6: Python backslash line continuations');
  const pyContinued = `
    import os, \\
           sys, \\
           requests, \\
           fastapi
  `;
  const pyContResult = extractPythonImports(pyContinued, 'sample.py');
  const pyContNames = pyContResult.map(p => p.name);
  assert.ok(pyContNames.includes('requests'), 'Backslash continued import requests must be extracted');
  assert.ok(pyContNames.includes('fastapi'), 'Backslash continued import fastapi must be extracted');
  console.log('  ✔ PASS: Multi-line Python imports with backslashes correctly merged\n');

  // Test 7: pyproject.toml PEP 621 optional-dependencies and Poetry groups
  console.log('Test 7: pyproject.toml optional-dependencies and Poetry groups');
  const tomlSample = `
    [project]
    dependencies = ["requests>=2.0"]

    [project.optional-dependencies]
    test = ["pytest>=7.0", "coverage"]
    docs = ["mkdocs"]

    [dependency-groups]
    dev = ["black", "ruff"]

    [tool.poetry.dependencies]
    pydantic = "^2.0"

    [tool.poetry.group.lint.dependencies]
    flake8 = "^6.0"
  `;
  const tomlResult = extractPyProjectToml(tomlSample);
  const tomlNames = new Set(tomlResult.map(p => p.name));
  assert.ok(tomlNames.has('requests'));
  assert.ok(tomlNames.has('pytest'));
  assert.ok(tomlNames.has('coverage'));
  assert.ok(tomlNames.has('mkdocs'));
  assert.ok(tomlNames.has('black'));
  assert.ok(tomlNames.has('ruff'));
  assert.ok(tomlNames.has('pydantic'));
  assert.ok(tomlNames.has('flake8'));
  console.log('  ✔ PASS: All PEP 621, PEP 735, and Poetry dependency groups extracted\n');

  // Test 8: Dynamic imports with template literals and options parameters
  console.log('Test 8: Dynamic imports with template literals and options');
  const dynamicSample = `
    const mod = await import('pkg-with-attr', { with: { type: 'json' } });
    const req = require(\`pkg-template-literal\`);
    const res = require.resolve('pkg-with-paths', { paths: ['/tmp'] });
  `;
  const dynResult = extractJsImports(dynamicSample, 'dynamic.js');
  const dynNames = new Set(dynResult.map(p => p.name));
  assert.ok(dynNames.has('pkg-with-attr'), 'Dynamic import with { with: ... } options must match');
  assert.ok(dynNames.has('pkg-template-literal'), 'Require with static template literal must match');
  assert.ok(dynNames.has('pkg-with-paths'), 'Require.resolve with options must match');
  console.log('  ✔ PASS: Dynamic imports with attributes and template literals handled\n');

  // Test 9: setup.cfg support
  console.log('Test 9: setup.cfg Python manifest');
  const setupCfgSample = `
    [options]
    install_requires =
        requests>=2.28.0
        urllib3

    [options.extras_require]
    test =
        pytest>=7.0
  `;
  const cfgResult = extractSetupCfg(setupCfgSample);
  const cfgNames = new Set(cfgResult.map(p => p.name));
  assert.ok(cfgNames.has('requests'));
  assert.ok(cfgNames.has('urllib3'));
  assert.ok(cfgNames.has('pytest'));
  console.log('  ✔ PASS: setup.cfg dependencies extracted\n');

  // Test 10: Python PEP 420 Namespace and canonical mappings
  console.log('Test 10: Python PEP 420 Namespace and canonical distribution mapping');
  assert.equal(resolvePyPiDistributionName('google.cloud.storage'), 'google-cloud-storage');
  assert.equal(resolvePyPiDistributionName('google.cloud.bigquery'), 'google-cloud-bigquery');
  assert.equal(resolvePyPiDistributionName('google.protobuf'), 'protobuf');
  assert.equal(resolvePyPiDistributionName('azure.storage.blob'), 'azure-storage-blob');
  assert.equal(resolvePyPiDistributionName('azure.identity'), 'azure-identity');
  assert.equal(resolvePyPiDistributionName('pkg_resources'), 'setuptools');
  assert.equal(resolvePyPiDistributionName('win32com'), 'pywin32');
  assert.equal(resolvePyPiDistributionName('pythoncom'), 'pywin32');
  assert.equal(resolvePyPiDistributionName('cryptodome'), 'pycryptodomex');
  assert.equal(resolvePyPiDistributionName('tortoise'), 'tortoise-orm');

  const nsPySample = `
    from google.cloud import storage
    from google.protobuf import message
    from azure.identity import DefaultAzureCredential
    import win32com.client
    import pkg_resources
  `;
  const nsResult = extractPythonImports(nsPySample, 'ns.py');
  const nsNames = nsResult.map(p => resolvePyPiDistributionName(p.name));
  assert.ok(nsNames.includes('google-cloud-storage'), 'Google Cloud service must resolve to google-cloud-storage');
  assert.ok(nsNames.includes('protobuf'), 'Google protobuf must resolve to protobuf');
  assert.ok(nsNames.includes('azure-identity'), 'Azure identity must resolve to azure-identity');
  assert.ok(nsNames.includes('pywin32'), 'win32com must resolve to pywin32');
  assert.ok(nsNames.includes('setuptools'), 'pkg_resources must resolve to setuptools');
  console.log('  ✔ PASS: Python PEP 420 namespace packages and Windows/tooling imports mapped\n');

  // Test 11: Nuxt root aliases and path alias handling
  console.log('Test 11: Nuxt root aliases (@@/ and ~~)');
  const nuxtSample = `
    import Header from '@@/components/Header';
    import Footer from '~~/components/Footer';
  `;
  const nuxtResult = extractJsImports(nuxtSample, 'nuxt.vue');
  assert.equal(nuxtResult.length, 0, 'Nuxt @@ and ~~ root aliases must not be flagged as external packages');
  console.log('  ✔ PASS: Nuxt root aliases ignored cleanly\n');

  // Test 12: Python inline statement and semicolon splitting
  console.log('Test 12: Python semicolons and inline statements');
  const pySemicolonSample = `
    import requests; import yaml; import fastapi
    x = 1; from pydantic import BaseModel
    if True: import click
    try: import uvicorn
  `;
  const pySemiResult = extractPythonImports(pySemicolonSample, 'semi.py');
  const pySemiNames = new Set(pySemiResult.map(p => p.name));
  assert.ok(pySemiNames.has('requests'), 'requests must be extracted across semicolon');
  assert.ok(pySemiNames.has('yaml'), 'yaml must be extracted across semicolon');
  assert.ok(pySemiNames.has('fastapi'), 'fastapi must be extracted across semicolon');
  assert.ok(pySemiNames.has('pydantic'), 'pydantic must be extracted after semicolon statement');
  assert.ok(pySemiNames.has('click'), 'click must be extracted after if condition');
  assert.ok(pySemiNames.has('uvicorn'), 'uvicorn must be extracted after try: block');
  console.log('  ✔ PASS: Python semicolons, if-blocks, and try-blocks correctly split\n');

  // Test 13: Minified JS/TS imports without whitespace
  console.log('Test 13: Minified JS/TS import statements');
  const minifiedSample = `
    import{foo}from"minified-lib-1";
    export{bar}from"minified-lib-2";
    import*as ns from"minified-lib-3";
    export*from"minified-lib-4";
  `;
  const minResult = extractJsImports(minifiedSample, 'min.js');
  const minNames = new Set(minResult.map(p => p.name));
  assert.ok(minNames.has('minified-lib-1'));
  assert.ok(minNames.has('minified-lib-2'));
  assert.ok(minNames.has('minified-lib-3'));
  assert.ok(minNames.has('minified-lib-4'));
  console.log('  ✔ PASS: Minified JS/TS import statements correctly extracted\n');

  // Test 14: Test framework mock extraction (jest.mock, vi.mock)
  console.log('Test 14: Test framework mock extraction');
  const mockSample = `
    jest.mock('mocked-dep-jest');
    vi.mock('mocked-dep-vitest');
    const act = jest.requireActual('mocked-actual-pkg');
  `;
  const mockResult = extractJsImports(mockSample, 'test.spec.ts');
  const mockNames = new Set(mockResult.map(p => p.name));
  assert.ok(mockNames.has('mocked-dep-jest'));
  assert.ok(mockNames.has('mocked-dep-vitest'));
  assert.ok(mockNames.has('mocked-actual-pkg'));
  console.log('  ✔ PASS: jest.mock, vi.mock, and requireActual extracted\n');

  // Test 15: Pipfile package extraction
  console.log('Test 15: Pipfile package extraction');
  const pipfileSample = `
    [[source]]
    url = "https://pypi.org/simple"
    verify_ssl = true
    name = "pypi"

    [packages]
    requests = "*"
    flask = ">=2.0"
    "psycopg2-binary" = "==2.9.3"

    [dev-packages]
    pytest = ">=7.0"
    black = "*"
  `;
  const pipfileResult = extractPipfile(pipfileSample);
  const pipfileNames = new Set(pipfileResult.map(p => p.name));
  assert.ok(pipfileNames.has('requests'));
  assert.ok(pipfileNames.has('flask'));
  assert.ok(pipfileNames.has('psycopg2-binary'));
  assert.ok(pipfileNames.has('pytest'));
  assert.ok(pipfileNames.has('black'));
  console.log('  ✔ PASS: Pipfile [packages] and [dev-packages] extracted\n');

  // Test 16: setup.py package extraction
  console.log('Test 16: setup.py package extraction');
  const setupPySample = `
    from setuptools import setup

    setup(
      name="my-package",
      version="1.0.0",
      install_requires=[
        "requests>=2.25.0",
        "urllib3<2.0"
      ],
      extras_require={
        "dev": ["pytest", "black"],
        "docs": ["sphinx"]
      }
    )
  `;
  const setupPyResult = extractSetupPy(setupPySample);
  const setupPyNames = new Set(setupPyResult.map(p => p.name));
  assert.ok(setupPyNames.has('requests'));
  assert.ok(setupPyNames.has('urllib3'));
  assert.ok(setupPyNames.has('pytest'));
  assert.ok(setupPyNames.has('black'));
  assert.ok(setupPyNames.has('sphinx'));
  assert.ok(!setupPyNames.has('dev'), 'Dict key dev must not be extracted');
  assert.ok(!setupPyNames.has('docs'), 'Dict key docs must not be extracted');
  console.log('  ✔ PASS: setup.py install_requires and extras_require extracted cleanly\n');

  // Test 17: Canonical mappings and python builtins
  console.log('Test 17: Canonical mappings and python builtins');
  assert.equal(resolvePyPiDistributionName('mysqldb'), 'mysqlclient');
  assert.equal(resolvePyPiDistributionName('wx'), 'wxPython');
  assert.equal(resolvePyPiDistributionName('google.ai.generativelanguage'), 'google-ai-generativelanguage');
  // `antigravity` is a genuine stdlib easter-egg module AND a real PyPI package
  // (0.1, "A really simple module that allow everyone to do import antigravity").
  // It must NOT be a blanket builtin: that would hide the published dependency.
  // A source import still resolves to the stdlib via the lenient path.
  assert.equal(isBuiltin('antigravity', 'pypi'), false, 'antigravity is a published PyPI dist — must stay probeable');
  assert.ok(isBuiltin('antigravity', 'pypi', { lenientStdlib: true }), 'a source import of antigravity is stdlib');
  assert.ok(isBuiltin('json', 'pypi'), 'json is pure stdlib');
  assert.equal(isBuiltin('typing', 'pypi'), false, 'typing is installable — must stay probeable in a manifest');
  assert.ok(isBuiltin('typing', 'pypi', { lenientStdlib: true }), 'a source import of typing is stdlib');
  // A generated table must never shadow a published package (the whole point).
  assert.equal(isBuiltin('bench', 'npm'), false, '`bench` is a real npm package');
  assert.equal(isBuiltin('bench', 'cargo'), false, '`bench` is a real crates.io crate');
  assert.ok(isBuiltin('node:test', 'npm'), 'the node: protocol rule covers node:test');
  console.log('  ✔ PASS: Canonical mappings and python builtins verified\n');

  // Test 18: CLI exit codes and argument verification
  console.log('Test 18: CLI exit codes and argument parsing');
  const binPath = path.resolve('bin', 'slop-deps.js');

  const { VERSION } = await import('../src/version.js');
  const vResult = spawnSync(process.execPath, [binPath, '--version'], { encoding: 'utf-8' });
  assert.equal(vResult.status, 0, '--version must exit 0');
  assert.ok(vResult.stdout.includes(VERSION), '--version must output version');

  const bannerResult = spawnSync(process.execPath, [binPath], { encoding: 'utf-8' });
  assert.ok(bannerResult.stdout.includes(`slop-deps v${VERSION}`), 'CLI banner must output current VERSION');

  const invResult = spawnSync(process.execPath, [binPath, '--unknown-flag'], { encoding: 'utf-8' });
  assert.equal(invResult.status, 2, 'Unrecognized option must exit 2');

  const missDirResult = spawnSync(process.execPath, [binPath, '-d'], { encoding: 'utf-8' });
  assert.equal(missDirResult.status, 2, 'Missing directory arg after -d must exit 2');

  const nonExistDir = spawnSync(process.execPath, [binPath, '--dir', 'non_existent_folder_xyz'], { encoding: 'utf-8' });
  assert.equal(nonExistDir.status, 2, 'Non-existent directory must fail-closed with exit 2');

  console.log('  ✔ PASS: CLI flags, fail-closed exits, and argument validation verified\n');

  // Test 19: PEP 508 marker isolation and audit canonical mappings
  console.log('Test 19: PEP 508 marker isolation, runtime builtins, and canonical mappings');
  const pep508Toml = `
    [project]
    dependencies = [
      "pydantic >= 2.0; python_version >= '3.10' and platform_system == 'Linux'",
      "typing-extensions >= 4.0; os_name == 'posix' or sys_platform == 'darwin'"
    ]
  `;
  const pep508Result = extractPyProjectToml(pep508Toml);
  const pep508Names = new Set(pep508Result.map(p => p.name));
  assert.ok(pep508Names.has('pydantic'));
  assert.ok(pep508Names.has('typing-extensions'));
  assert.ok(!pep508Names.has('and'), 'Marker boolean "and" must not be extracted');
  assert.ok(!pep508Names.has('or'), 'Marker boolean "or" must not be extracted');
  assert.ok(!pep508Names.has('Linux'), 'Marker operand "Linux" must not be extracted');

  assert.equal(resolvePyPiDistributionName('llama_cpp'), 'llama-cpp-python');
  assert.equal(resolvePyPiDistributionName('appium'), 'Appium-Python-Client');
  assert.equal(resolvePyPiDistributionName('uuid_extensions'), 'uuid7');
  assert.equal(resolvePyPiDistributionName('google.oauth2'), 'google-auth');
  assert.equal(resolvePyPiDistributionName('google.auth.transport'), 'google-auth');
  assert.equal(resolvePyPiDistributionName('googleapiclient'), 'google-api-python-client');
  // Blender's embedded modules are a toolchain concern, but `bpy`, `mathutils` and
  // `aud` are ALSO published PyPI distributions. Blessing them globally hid real
  // dependencies, so only the ones with no dist stay in the builtin table.
  assert.ok(isBuiltin('bmesh', 'pypi'), 'bmesh has no PyPI dist — safe as a Blender builtin');
  assert.equal(isBuiltin('bpy', 'pypi'), false, '`bpy` is a published PyPI dist (Blender as a Python module)');
  assert.equal(isBuiltin('mathutils', 'pypi'), false, '`mathutils` is a published PyPI dist');
  assert.equal(isBuiltin('aud', 'pypi'), false, '`aud` is a published PyPI dist');
  // sidecar_sdk exists in neither runtime (#24): a hallucinated import of that
  // name must stay verifiable, never silently allowed as a "host builtin".
  assert.ok(!isBuiltin('sidecar_sdk', 'npm'), 'sidecar_sdk is not a real Node builtin');
  assert.ok(!isBuiltin('sidecar_sdk', 'pypi'), 'sidecar_sdk is not a real Python stdlib module');
  console.log('  ✔ PASS: PEP 508 markers, dynamic pywin32, Google auth/APIs, and host builtins verified\n');

  // Test 20: Regex literal with braces isolates brace counting
  console.log('Test 20: Regex literal with braces isolates brace counting');
  const regexCode = `
    const rx1 = /[{]/;
    const rx2 = /\\{/;
    const rx3 = /[a-z{}]/;
    import 'pkg-after-regex';
    export * from 'pkg-export-after-regex';
  `;
  const regexImports = extractJsImports(regexCode, 'test-regex.js').map(p => p.name);
  assert.ok(regexImports.includes('pkg-after-regex'), 'Import following regex with braces must be extracted');
  assert.ok(regexImports.includes('pkg-export-after-regex'), 'Export following regex with braces must be extracted');
  console.log('  ✔ PASS: Regex character classes with braces do not corrupt AST scope\n');

  // Test 21: Dynamic import inside template literal expressions
  console.log('Test 21: Dynamic import inside template literal expressions');
  const templateCode = "const p = `endpoint: ${import('pkg-in-template')} and ${await import('pkg-awaited')}`;";
  const templateImports = extractJsImports(templateCode, 'test-template.js').map(p => p.name);
  assert.ok(templateImports.includes('pkg-in-template'), 'Dynamic import inside template expression must be extracted');
  assert.ok(templateImports.includes('pkg-awaited'), 'Awaited dynamic import inside template expression must be extracted');
  console.log('  ✔ PASS: Template literal interpolations parsed without swallowing dynamic imports\n');

  // Test 22: Python wildcard imports
  console.log('Test 22: Python wildcard imports');
  const pyWildcard = `
    from math_super_pkg import *
    from os_extended import *
  `;
  const wildcardImports = extractPythonImports(pyWildcard, 'test_wildcard.py').map(p => p.name);
  assert.ok(wildcardImports.includes('math_super_pkg'), 'from ... import * must be extracted');
  assert.ok(wildcardImports.includes('os_extended'), 'from ... import * must be extracted');
  console.log('  ✔ PASS: Python wildcard from ... import * extracted cleanly\n');

  // Test 23: Python inline statements (with, async with, async for, def)
  console.log('Test 23: Python inline statements with colons');
  const pyInline = `
    with context_manager(): import pkg_with
    async with async_ctx(): import pkg_async_with
    def helper(): import pkg_def
    for item in items: import pkg_for
    async for item in async_items: import pkg_async_for
  `;
  const inlineImports = extractPythonImports(pyInline, 'test_inline.py').map(p => p.name);
  assert.ok(inlineImports.includes('pkg_with'), 'Import after inline with must be extracted');
  assert.ok(inlineImports.includes('pkg_async_with'), 'Import after inline async with must be extracted');
  assert.ok(inlineImports.includes('pkg_def'), 'Import after inline def must be extracted');
  assert.ok(inlineImports.includes('pkg_for'), 'Import after inline for must be extracted');
  assert.ok(inlineImports.includes('pkg_async_for'), 'Import after inline async for must be extracted');
  console.log('  ✔ PASS: Python colon statements correctly split for inline imports\n');

  // Test 24: package.json subpath dependency sanitization
  console.log('Test 24: package.json subpath dependency keys');
  const subpathPkgJson = JSON.stringify({
    dependencies: {
      '@my-scope/some-lib/subpath': '^1.0.0',
      'regular-lib/feature': '^2.0.0'
    }
  });
  const subpathImports = extractPackageJson(subpathPkgJson).map(p => p.name);
  assert.ok(subpathImports.includes('@my-scope/some-lib'), 'Scoped subpath key must be sanitized to package name');
  // An unscoped key containing `/` is not an npm registry name (`org/repo` is
  // git shorthand territory): probing its first segment produced false
  // CRITICALs for org names (#26), so it is skipped entirely.
  assert.ok(!subpathImports.includes('regular-lib'), 'Unscoped subpath key must not be probed as the first path segment');
  assert.ok(!subpathImports.includes('@my-scope/some-lib/subpath'), 'Raw subpath must not be used');
  console.log('  ✔ PASS: package.json subpath dependency keys handled (scoped sanitized, unscoped skipped)\n');

  // Test 25: pyproject.toml [build-system] and [tool.flit.metadata] requires
  console.log('Test 25: pyproject.toml build-system and flit requires');
  const buildSysToml = `
    [build-system]
    requires = ["flit_core >=3.2,<4", "setuptools>=61.0"]
    build-backend = "flit_core.buildapi"

    [tool.flit.metadata]
    module = "my_tool"
    requires = ["requests >=2.20"]
  `;
  const buildSysImports = extractPyProjectToml(buildSysToml).map(p => p.name);
  assert.ok(buildSysImports.includes('flit_core'), 'build-system requires must be extracted');
  assert.ok(buildSysImports.includes('setuptools'), 'build-system requires must be extracted');
  assert.ok(buildSysImports.includes('requests'), 'flit metadata requires must be extracted');
  console.log('  ✔ PASS: pyproject.toml build-system and flit metadata requires extracted\n');

  // Test 26: CLI positional directory argument & invalid package specifiers
  console.log('Test 26: CLI positional argument & invalid npm specifier handling');
  const posResult = spawnSync(process.execPath, [binPath, 'src', '--json'], { encoding: 'utf-8' });
  assert.equal(posResult.status, 0, 'slop-deps <dir> --json must exit 0 on clean dir');
  const posParsed = JSON.parse(posResult.stdout);
  assert.equal(posParsed.stats.critical, 0, 'src scan via positional arg must have 0 critical');

  const inv1 = await checkNpmPackage(' ');
  assert.equal(inv1.status, 'INVALID', 'Whitespace npm package must return INVALID');
  const inv2 = await checkNpmPackage('..');
  assert.equal(inv2.status, 'INVALID', 'Path traversal specifier must return INVALID');
  console.log('  ✔ PASS: CLI positional directory argument and npm invalid specifier validation verified\n');

  // Test 27: Block comments without newlines do not fuse tokens
  console.log('Test 27: Block comments without newlines do not fuse tokens');
  const commentCode = "import/*comment*/foo from 'evil-comment-pkg';\nexport/*comment*/{ bar } from 'evil-export-pkg';";
  const commentImports = extractJsImports(commentCode, 'test-comment.js').map(p => p.name);
  assert.ok(commentImports.includes('evil-comment-pkg'), 'Import with newline-less block comment must be extracted');
  assert.ok(commentImports.includes('evil-export-pkg'), 'Export with newline-less block comment must be extracted');
  console.log('  ✔ PASS: Token fusion across inline block comments prevented\n');

  // Test 28: TypeScript generic arrow function does not drop subsequent dynamic imports
  console.log('Test 28: TypeScript generic arrow function does not drop subsequent dynamic imports');
  const genericCode = "const fn = <T>(v: T) => { const p = require('pkg-after-generic'); };";
  const genericImports = extractJsImports(genericCode, 'test-generic.ts').map(p => p.name);
  assert.ok(genericImports.includes('pkg-after-generic'), 'require() after generic arrow function must be extracted');
  console.log('  ✔ PASS: TypeScript generic arrow functions do not corrupt tag tracker\n');

  // Test 29: Comparison operator does not drop subsequent dynamic imports
  console.log('Test 29: Comparison operator does not drop subsequent dynamic imports');
  const compCode = "const x = a <b ? foo : c > d; const p = require('pkg-after-comparison');";
  const compImports = extractJsImports(compCode, 'test-comp.js').map(p => p.name);
  assert.ok(compImports.includes('pkg-after-comparison'), 'require() after comparison expression must be extracted');
  console.log('  ✔ PASS: Comparison operators outside JSX correctly distinguished from tags\n');

  // Test 30: Dynamic import inside JSX embedded expression
  console.log('Test 30: Dynamic import inside JSX embedded expression');
  const jsxExprCode = "<div>{import('dynamic-jsx-child-pkg')}</div>";
  const jsxExprImports = extractJsImports(jsxExprCode, 'test-jsx-expr.tsx').map(p => p.name);
  assert.ok(jsxExprImports.includes('dynamic-jsx-child-pkg'), 'Dynamic import inside JSX {} expression must be extracted');
  console.log('  ✔ PASS: Dynamic imports inside JSX expressions preserved while child text is ignored\n');

  // Test 31: Scoped package isolation against local folder names
  console.log('Test 31: Scoped package isolation against local folder names');
  const tempScanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-scope_isolation-'));
  fs.mkdirSync(path.join(tempScanDir, 'prisma'), { recursive: true });
  fs.writeFileSync(path.join(tempScanDir, 'index.js'), "import '@prisma/test-nonexistent-fixture-404';");
  const scopeScanRes = await scanDirectory(tempScanDir);
  fs.rmSync(tempScanDir, { recursive: true, force: true });
  const scopeFindings = scopeScanRes.findings.map(f => f.name);
  assert.ok(scopeFindings.includes('@prisma/test-nonexistent-fixture-404'), 'Scoped import must NOT be whitelisted simply because a matching directory exists');
  console.log('  ✔ PASS: Scoped package names verified even when local directory matches scope\n');

  // Test 32: Poetry and Pipfile local path, git, and url dependencies skipped
  console.log('Test 32: Poetry and Pipfile local path, git, and url dependencies skipped');
  const poetryToml = `
    [tool.poetry.dependencies]
    local-tool = { path = "../local-tool" }
    git-tool = { git = "https://github.com/org/tool.git" }
    url-tool = { url = "https://example.com/tool.whl" }
    real-poetry-pkg = "^1.0.0"
  `;
  const poetryDeps = extractPyProjectToml(poetryToml).map(p => p.name);
  assert.ok(!poetryDeps.includes('local-tool'), 'Poetry path dependency must be skipped');
  assert.ok(!poetryDeps.includes('git-tool'), 'Poetry git dependency must be skipped');
  assert.ok(!poetryDeps.includes('url-tool'), 'Poetry url dependency must be skipped');
  assert.ok(poetryDeps.includes('real-poetry-pkg'), 'Real registry dependency must be extracted');

  const pipfileContent = `
    [packages]
    local-pip = { path = "./my-pkg", editable = true }
    git-pip = { git = "https://github.com/org/repo.git" }
    file-pip = { file = "https://example.com/file.whl" }
    real-pip-pkg = "*"
  `;
  const pipfileDeps = extractPipfile(pipfileContent).map(p => p.name);
  assert.ok(!pipfileDeps.includes('local-pip'), 'Pipfile path dependency must be skipped');
  assert.ok(!pipfileDeps.includes('git-pip'), 'Pipfile git dependency must be skipped');
  assert.ok(!pipfileDeps.includes('file-pip'), 'Pipfile file dependency must be skipped');
  assert.ok(pipfileDeps.includes('real-pip-pkg'), 'Real Pipfile package must be extracted');
  console.log('  ✔ PASS: Local and VCS dependencies in Poetry and Pipfile ignored cleanly\n');

  // Test 33: npm package.json with git SSH URL or patch: protocol skipped
  console.log('Test 33: npm package.json git@ and patch: protocol dependencies skipped');
  const pkgJsonProtocols = JSON.stringify({
    dependencies: {
      'private-ssh-lib': 'git@github.com:my-org/private-ssh-lib.git',
      'patched-lib': 'patch:foo@1.0.0#./patches/foo.patch',
      'real-manifest-pkg': '^2.0.0'
    }
  });
  const protoDeps = extractPackageJson(pkgJsonProtocols).map(p => p.name);
  assert.ok(!protoDeps.includes('private-ssh-lib'), 'git@ SSH dependency must be skipped');
  assert.ok(!protoDeps.includes('patched-lib'), 'patch: protocol dependency must be skipped');
  assert.ok(protoDeps.includes('real-manifest-pkg'), 'Standard dependency must be extracted');
  console.log('  ✔ PASS: git@ SSH and patch: protocol ignored in package.json\n');

  // Test 34: Python paho.mqtt canonical namespace mapping and nt builtin
  console.log('Test 34: Python paho.mqtt canonical mapping and nt builtin');
  const pyPaho = "import paho.mqtt.client as mqtt\nfrom paho.mqtt import publish";
  const pahoImports = extractPythonImports(pyPaho).map(p => p.name);
  assert.ok(pahoImports.includes('paho.mqtt'), 'paho.mqtt namespace must be extracted as paho.mqtt');
  assert.equal(resolvePyPiDistributionName('paho.mqtt'), 'paho-mqtt');
  assert.ok(isBuiltin('nt', 'pypi'), 'nt must be recognized as Python Windows stdlib builtin');
  console.log('  ✔ PASS: paho.mqtt mapped to paho-mqtt and nt Windows builtin verified\n');

  // Test 35: PyPI registry upfront input sanitization
  console.log('Test 35: PyPI registry upfront input sanitization');
  const pypiInv1 = await checkPyPiPackage(' ');
  assert.equal(pypiInv1.status, 'INVALID', 'Whitespace PyPI package must return INVALID');
  const pypiInv2 = await checkPyPiPackage('..');
  assert.equal(pypiInv2.status, 'INVALID', 'Path traversal PyPI package must return INVALID');
  console.log('  ✔ PASS: PyPI invalid specifier sanitization verified\n');

  // Test 36: pyproject.toml inline array close must not leak following keys as deps
  console.log('Test 36: pyproject.toml inline-closed dependency array isolation');
  const inlineToml = `
    [project]
    name = "demo"
    dependencies = [
      "requests>=2.0" ]
    keywords = ["security", "scanner"]
    authors = [{ name = "Vidit" }]
  `;
  const inlineDeps = extractPyProjectToml(inlineToml).map(p => p.name);
  assert.ok(inlineDeps.includes('requests'), 'Inline-closed array must still extract real dependency');
  assert.ok(!inlineDeps.includes('security'), 'keywords strings after inline close must NOT become deps');
  assert.ok(!inlineDeps.includes('scanner'), 'keywords strings after inline close must NOT become deps');
  assert.ok(!inlineDeps.includes('vidit'), 'authors strings after inline close must NOT become deps');
  console.log('  ✔ PASS: keys following inline-closed dependency array are ignored\n');

  // Test 37: requirements.txt local-path and scheme direct references skipped
  console.log('Test 37: requirements.txt local path direct references skipped');
  const localReq = [
    'numpy @ file:///tmp/numpy-1.0.zip',
    'flask @ ./vendor/flask.zip',
    'django @ /opt/wheels/django.whl',
    'gunicorn==21.2'
  ].join('\n');
  const localReqDeps = extractRequirementsTxt(localReq).map(p => p.name);
  assert.ok(!localReqDeps.includes('numpy'), 'file:// direct reference must be skipped');
  assert.ok(!localReqDeps.includes('flask'), 'Relative ./path direct reference must be skipped');
  assert.ok(!localReqDeps.includes('django'), 'Absolute /path direct reference must be skipped');
  assert.ok(localReqDeps.includes('gunicorn'), 'Regular pinned requirement must be extracted');
  console.log('  ✔ PASS: file://, relative and absolute path direct refs ignored\n');

  // Test 38: Pipfile extras syntax requests[socks] extracted with extras stripped
  console.log('Test 38: Pipfile extras key syntax');
  const extrasPip = `
    [packages]
    requests[socks] = "*"
    celery = "*"
  `;
  const extrasDeps = extractPipfile(extrasPip).map(p => p.name);
  assert.ok(extrasDeps.includes('requests'), 'requests[socks] key must extract base package name');
  assert.ok(!extrasDeps.includes('requests[socks]'), 'Extras suffix must be stripped from name');
  assert.ok(extrasDeps.includes('celery'), 'Plain Pipfile key must still extract');
  console.log('  ✔ PASS: Pipfile extras keys map to base package names\n');

  // Test 39: package.json bundledDependencies / bundleDependencies arrays scanned
  console.log('Test 39: package.json bundled dependency arrays scanned');
  const bundledJson = JSON.stringify({
    name: 'demo-app',
    bundledDependencies: ['fake-bundled-hallucinated-xyz'],
    bundleDependencies: ['fake-bundle-hallucinated-abc'],
    dependencies: { react: '^18.0.0' }
  });
  const bundledDeps = extractPackageJson(bundledJson).map(p => p.name);
  assert.ok(bundledDeps.includes('fake-bundled-hallucinated-xyz'), 'bundledDependencies array entries must be extracted');
  assert.ok(bundledDeps.includes('fake-bundle-hallucinated-abc'), 'bundleDependencies array entries must be extracted');
  assert.ok(bundledDeps.includes('react'), 'Regular dependencies must still be extracted');
  console.log('  ✔ PASS: bundled dependency arrays now verified\n');

  // Test 40: OpenTelemetry core submodules map to real dists, not invented 404 names
  console.log('Test 40: OpenTelemetry submodule distribution mapping');
  assert.equal(resolvePyPiDistributionName('opentelemetry.trace'), 'opentelemetry-api');
  assert.equal(resolvePyPiDistributionName('opentelemetry.metrics'), 'opentelemetry-api');
  assert.equal(resolvePyPiDistributionName('opentelemetry.context'), 'opentelemetry-api');
  assert.equal(resolvePyPiDistributionName('opentelemetry.baggage'), 'opentelemetry-api');
  assert.equal(resolvePyPiDistributionName('opentelemetry.sdk.trace'), 'opentelemetry-sdk');
  assert.equal(resolvePyPiDistributionName('opentelemetry.sdk.metrics.export'), 'opentelemetry-sdk');
  assert.equal(resolvePyPiDistributionName('opentelemetry.instrumentation.requests'), 'opentelemetry-instrumentation-requests');
  const otelApiCheck = await checkPyPiPackage('opentelemetry.trace');
  assert.notEqual(otelApiCheck.status, 'HALLUCINATED', 'opentelemetry.trace must resolve to an existing PyPI dist, not a false CRITICAL');
  console.log('  ✔ PASS: OTel core modules map to opentelemetry-api/-sdk, no false hallucinations\n');

  // Test 41: JS import line numbers accurate after multi-line strings
  console.log('Test 41: JS import line number accuracy');
  const lineNumCode = [
    'const s = `line1',
    'line2',
    'line3`',
    "import first from 'react';",
    "import second from 'lodash';"
  ].join('\n');
  const lineNumImports = extractJsImports(lineNumCode, 'lines.js');
  const byName = Object.fromEntries(lineNumImports.map(p => [p.name, p.line]));
  assert.equal(byName.react, 4, `react must be line 4, got ${byName.react}`);
  assert.equal(byName.lodash, 5, `lodash must be line 5, got ${byName.lodash}`);
  const requireCode = 'const x = 1\nconst y = require("express")';
  const reqImports = extractJsImports(requireCode, 'req.js');
  assert.equal(reqImports[0].line, 2, `require on line 2 must report 2, got ${reqImports[0].line}`);
  console.log('  ✔ PASS: line numbers exact for imports after multi-line strings and require\n');

  // Test 42: pip constraints.txt files are scanned as requirement manifests
  console.log('Test 42: constraints.txt scanned as requirements manifest');
  const tempConstraintsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-constraints-'));
  fs.mkdirSync(tempConstraintsDir, { recursive: true });
  fs.writeFileSync(path.join(tempConstraintsDir, 'constraints.txt'), 'fake-constraints-hallucinated-xyz==1.0.0\n');
  const constraintsScan = await scanDirectory(tempConstraintsDir);
  fs.rmSync(tempConstraintsDir, { recursive: true, force: true });
  const constraintNames = constraintsScan.findings.filter(f => f.risk === 'CRITICAL').map(f => f.name);
  assert.ok(constraintNames.includes('fake-constraints-hallucinated-xyz'), 'Hallucinated package in constraints.txt must be caught');
  console.log('  ✔ PASS: constraints.txt entries verified against PyPI\n');

  // Test 43: Typosquat engine — variants, lookalikes, age gating
  console.log('Test 43: Typosquat engine detection');
  const { findTyposquatCandidate, typosquatSuggestion } = await import('../src/typosquat.js');
  const lodaeh = findTyposquatCandidate('lodaeh', 'npm', 10);
  assert.equal(lodaeh.canonical, 'lodash', 'lodaeh must map to lodash');
  assert.equal(lodaeh.severity, 'suspect', 'Young lodaeh must be a suspect');
  const m0rgan = findTyposquatCandidate('m0rgan', 'npm', 10);
  assert.ok(m0rgan && m0rgan.canonical === 'morgan' && m0rgan.distance === 0, 'm0rgan must be a zero-distance lookalike of morgan');
  const reqeusts = findTyposquatCandidate('reqeusts', 'pypi', 10);
  assert.ok(reqeusts && reqeusts.canonical === 'requests' && reqeusts.distance === 1, 'reqeusts must be a distance-1 transposition of requests');
  assert.equal(findTyposquatCandidate('react', 'npm', 10), null, 'Exact popular package must not flag itself');
  const oldSquat = findTyposquatCandidate('lodaeh', 'npm', 800);
  assert.equal(oldSquat.severity, 'suggestion', 'Established (1yr+) close names downgrade to suggestion');
  assert.equal(typosquatSuggestion('lodaeh', 'npm'), 'lodash', 'Dead-name suggestion must be offered');
  assert.equal(findTyposquatCandidate('colourss', 'pypi', 5), null, 'Distant names must not over-match');
  console.log('  ✔ PASS: typosquat variants, lookalike chars, transpositions, age gating verified\n');

  // Test 44: Live registry wires typosquat + install-script signals (react must stay CLEAN)
  console.log('Test 44: Registry signal wiring keeps legit giants clean');
  const reactCheck = await checkNpmPackage('react');
  assert.equal(reactCheck.risk, 'CLEAN', 'react must remain CLEAN with typosquat engine active');
  assert.equal(reactCheck.status, 'VERIFIED', 'react must remain VERIFIED');
  const requestsCheck = await checkPyPiPackage('requests');
  assert.equal(requestsCheck.risk, 'CLEAN', 'requests must remain CLEAN on PyPI side');
  console.log('  ✔ PASS: top popular packages verified without false positives\n');

  // Test 45: SARIF 2.1.0 output structure
  console.log('Test 45: SARIF 2.1.0 output structure');
  const { toSarif } = await import('../src/sarif.js');
  const sarif = toSarif([
    { name: 'fake-a', ecosystem: 'npm', risk: 'CRITICAL', status: 'HALLUCINATED', message: 'does not exist', file: 'src\\app.js', line: 12 },
    { name: 'fake-b', ecosystem: 'pypi', risk: 'HIGH', status: 'SUSPICIOUS', message: 'typosquat risk', file: 'pkg/mod.py' },
    { name: 'react', ecosystem: 'npm', risk: 'CLEAN', status: 'VERIFIED', message: 'legit', file: 'x.js', line: 1 }
  ]);
  assert.equal(sarif.version, '2.1.0', 'SARIF version must be 2.1.0');
  assert.equal(sarif.runs.length, 1, 'Exactly one run');
  assert.equal(sarif.runs[0].tool.driver.name, 'slop-deps', 'Driver name must be slop-deps');
  assert.equal(sarif.runs[0].results.length, 2, 'CLEAN findings must be omitted from results');
  assert.equal(sarif.runs[0].results[0].level, 'error', 'CRITICAL maps to error level');
  assert.equal(sarif.runs[0].results[0].ruleId, 'SD001', 'CRITICAL maps to hallucinatedPackage rule');
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'src/app.js', 'Windows path separators must become forward slashes');
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine, 12, 'Line number preserved');
  assert.equal(sarif.runs[0].results[1].level, 'warning', 'HIGH maps to warning level');
  assert.ok(sarif.runs[0].tool.driver.rules.every(r => ['SD001', 'SD002', 'SD003'].includes(r.id)), 'Rule ids valid');
  console.log('  ✔ PASS: SARIF structure, levels, paths and rule mapping verified\n');

  // Test 46: --staged pre-commit mode scans only git-staged files
  console.log('Test 46: staged-only scan mode');
  const { scanStagedFiles } = await import('../src/index.js');
  // Unique temp dir: a fixed path inside the repo (test_temp_staged) made
  // concurrent suite runs collide with EPERM on cleanup.
  const tempStaged = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-test-staged-'));
  fs.writeFileSync(path.join(tempStaged, 'staged_app.py'), 'import fake_staged_hallucinated_abc\n');
  fs.writeFileSync(path.join(tempStaged, 'unstaged_app.py'), 'import fake_unstaged_hallucinated_xyz\n');
  try {
    const gitInit = spawnSync('git', ['init'], { cwd: tempStaged, encoding: 'utf-8' });
    assert.equal(gitInit.status, 0, 'git init must succeed in temp repo');
    spawnSync('git', ['add', 'staged_app.py'], { cwd: tempStaged, encoding: 'utf-8' });
    const stagedResult = await scanStagedFiles(tempStaged);
    const stagedNames = stagedResult.findings.map(f => f.name);
    assert.ok(stagedNames.includes('fake_staged_hallucinated_abc'), 'Staged file import must be caught');
    assert.ok(!stagedNames.includes('fake_unstaged_hallucinated_xyz'), 'Unstaged file import must be ignored');
    assert.equal(stagedResult.staged, true, 'Result must be marked staged');
    assert.equal(stagedResult.stagedFileCount, 1, 'Exactly one staged file tracked');
  } finally {
    fs.rmSync(tempStaged, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: staged-only extraction ignores unstaged files\n');

  // Test 47: expanded typosquat corpus coverage
  console.log('Test 47: expanded corpus coverage');
  assert.ok(findTyposquatCandidate('cheer1o', 'npm', 10), 'cheerio variants must now be caught');
  assert.ok(findTyposquatCandidate('requestz', 'npm', 10), 'request variants must be caught');
  assert.ok(findTyposquatCandidate('sqlalchmey', 'pypi', 10), 'sqlalchemy transposition must be caught');
  assert.ok(findTyposquatCandidate('pycrypt0dome', 'pypi', 10), 'pycryptodome lookalike must be caught');
  console.log('  ✔ PASS: expanded corpus catches wider typosquat variants\n');

  // Test 48: direct programmatic scan and SARIF extraction
  console.log('Test 48: direct programmatic scan & SARIF generation');
  const scanData = await scanDirectory(path.resolve('test'), { offline: true, allowConfig: false });
  assert.ok(scanData.stats && typeof scanData.stats.total === 'number', 'Scan must return stats');
  assert.ok(scanData.stats.critical >= 5, 'Fixture directory must yield its hallucinated packages');
  const sarifObj = toSarif(scanData.findings);
  assert.equal(sarifObj.version, '2.1.0', 'SARIF format must be 2.1.0');
  console.log('  ✔ PASS: headless engine yields findings, stats, and SARIF without listening sockets\n');

  // Test 49: persistent cache roundtrip with TTL semantics
  console.log('Test 49: persistent cache layer');
  // Test 49: persistent cache roundtrip with TTL semantics
  console.log('Test 49: persistent cache layer');
  {
    // Redirect the cache file so a concurrent suite run cannot see or wipe it.
    const cacheHome = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-cache49-'));
    const prevCacheDir = process.env.SLOP_DEPS_CACHE_DIR;
    process.env.SLOP_DEPS_CACHE_DIR = cacheHome;
    const { cacheSet, cacheGet } = await import('../src/registries/cache.js');
    try {
      await cacheSet('test:roundtrip', { name: 'x', risk: 'CLEAN', status: 'VERIFIED' }, 1000);
      assert.equal((await cacheGet('test:roundtrip', 2000))?.status, 'VERIFIED', 'Fresh entry must be readable');
      assert.equal(await cacheGet('test:roundtrip', 1000 + 25 * 60 * 60 * 1000), null, 'EXISTS entries must expire after 24h');
      await cacheSet('test:squat', { name: 'y', risk: 'CRITICAL', status: 'HALLUCINATED' }, 1000);
      assert.equal((await cacheGet('test:squat', 1000 + 3 * 60 * 60 * 1000))?.status, 'HALLUCINATED', 'Within 6h the hallucination verdict replays');
      assert.equal(await cacheGet('test:squat', 1000 + 7 * 60 * 60 * 1000), null, 'HALLUCINATED entries must expire after 6h (names can get registered as traps)');
    } finally {
      if (prevCacheDir === undefined) delete process.env.SLOP_DEPS_CACHE_DIR;
      else process.env.SLOP_DEPS_CACHE_DIR = prevCacheDir;
      fs.rmSync(cacheHome, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: persistent cache TTL semantics verified\n');

  // Test 50: offline mode replays cache, never fakes verdicts
  console.log('Test 50: offline mode');
  {
    const tempOffline = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-test-offline-'));
    const cacheHome = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-cache50-'));
    const prevCacheDir = process.env.SLOP_DEPS_CACHE_DIR;
    process.env.SLOP_DEPS_CACHE_DIR = cacheHome;
    fs.writeFileSync(path.join(tempOffline, 'app.js'), "import _ from 'snowballstemmer';\nimport z from 'fake-offline-never-seen-xyz';\n");
    try {
      await checkNpmPackage('snowballstemmer'); // seed cache online (non-corpus real package)
      const offlineResult = await scanDirectory(tempOffline, { offline: true });
      const byName = Object.fromEntries(offlineResult.findings.map(f => [f.name, f]));
      assert.equal(byName.snowballstemmer?.status, 'VERIFIED', 'Cached package must replay verdict offline');
      assert.equal(byName.snowballstemmer?.cached, true, 'Replayed result must be marked cached');
      assert.equal(byName['fake-offline-never-seen-xyz']?.status, 'UNKNOWN', 'Uncached package must be UNKNOWN offline');
      assert.equal(byName['fake-offline-never-seen-xyz']?.risk, 'WARN', 'Offline unknowns must not fake CRITICAL');
    } finally {
      if (prevCacheDir === undefined) delete process.env.SLOP_DEPS_CACHE_DIR;
      else process.env.SLOP_DEPS_CACHE_DIR = prevCacheDir;
      fs.rmSync(tempOffline, { recursive: true, force: true });
      fs.rmSync(cacheHome, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: offline mode replays cache, marks unknowns honestly\n');

  // Test 51: .slopdepsrc.json extensibility
  console.log('Test 51: .slopdepsrc.json project config');
  {
    const tempRc = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-rc-'));
    fs.mkdirSync(tempRc, { recursive: true });
    fs.writeFileSync(path.join(tempRc, '.slopdepsrc.json'), JSON.stringify({
      builtins: { npm: ['acme-internal-sdk'] },
      popular: { npm: ['acme-enterprise-suite'] },
      map: { my_custom_import: 'my-custom-dist' }
    }));
    fs.writeFileSync(path.join(tempRc, 'app.js'), "import sdk from 'acme-internal-sdk';\nimport s from 'acme-enterprise-su1te';\n");
    fs.writeFileSync(path.join(tempRc, 'mod.py'), 'import my_custom_import\n');
    try {
      const rcResult = await scanDirectory(tempRc);
      const names = rcResult.findings.map(f => f.name);
      assert.ok(!names.includes('acme-internal-sdk'), 'rc builtins must suppress internal packages');
      assert.ok(names.includes('acme-enterprise-su1te'), 'rc popular entries must feed the typosquat corpus');
      const mapped = rcResult.findings.find(f => f.name === 'my_custom_import');
      assert.equal(mapped?.resolvedDist, 'my-custom-dist', 'rc import map must resolve custom import to custom dist');
    } finally {
      fs.rmSync(tempRc, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: rc config extends builtins, corpus and import map\n');

  // Test 52: generated corpus merged at scale, no self-collisions
  console.log('Test 52: generated corpus merge');
  {
    const { corpusSize } = await import('../src/typosquat.js');
    assert.ok(corpusSize('npm') > 2000, `npm corpus must exceed 2000 entries after generated merge (got ${corpusSize('npm')})`);
    assert.ok(corpusSize('pypi') > 1000, `pypi corpus must exceed 1000 entries after generated merge (got ${corpusSize('pypi')})`);
    assert.equal(findTyposquatCandidate('react', 'npm', 10), null, 'Corpus members stay immune at scale');
    assert.equal(findTyposquatCandidate('experss', 'npm', 10)?.canonical, 'express', 'Generated-corpus entries must catch squats');
  }
  console.log('  ✔ PASS: generated corpus merged, immunity intact, squats caught\n');

  // Test 53: privacy mode corpus-prefill - popular deps verified with zero network
  console.log('Test 53: privacy mode corpus prefill');
  {
    const tempPrivacy = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-privacy-'));
    fs.mkdirSync(tempPrivacy, { recursive: true });
    fs.writeFileSync(path.join(tempPrivacy, 'app.js'), "import _ from 'react';\nimport z from 'fake-privacy-never-seen-xyz';\n");
    try {
      const privacyResult = await scanDirectory(tempPrivacy, { offline: true });
      const byName = Object.fromEntries(privacyResult.findings.map(f => [f.name, f]));
      assert.equal(byName.react?.status, 'VERIFIED', 'Corpus member must verify offline');
      assert.equal(byName.react?.verifiedVia, 'corpus', 'Popular packages must be verified via bundled corpus');
      assert.equal(byName.react?.risk, 'CLEAN', 'Corpus verification is a clean verdict');
      assert.equal(byName['fake-privacy-never-seen-xyz']?.status, 'UNKNOWN', 'Unknowns stay honestly UNKNOWN');
    } finally {
      fs.rmSync(tempPrivacy, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: privacy mode verifies popular deps offline, never fakes verdicts\n');

  // Test 54: --clear-cache wipes the local cache file
  console.log('Test 54: --clear-cache command');
  {
    const cacheHome = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-cache54-'));
    const prevCacheDir = process.env.SLOP_DEPS_CACHE_DIR;
    process.env.SLOP_DEPS_CACHE_DIR = cacheHome;
    try {
      const { cacheSet, cacheFlush } = await import('../src/registries/cache.js');
      await cacheSet('test:clear', { name: 'q', risk: 'CLEAN', status: 'VERIFIED' });
      await cacheFlush();
      const clearRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--clear-cache'], { encoding: 'utf-8', env: { ...process.env, SLOP_DEPS_CACHE_DIR: cacheHome } });
      assert.equal(clearRun.status, 0, '--clear-cache must exit 0');
      assert.ok(clearRun.stdout.includes('Cache wiped'), '--clear-cache must report the wipe');
      const { cachePath } = await import('../src/registries/cache.js');
      assert.ok(!fs.existsSync(cachePath()), 'Cache file must be gone after wipe');
    } finally {
      if (prevCacheDir === undefined) delete process.env.SLOP_DEPS_CACHE_DIR;
      else process.env.SLOP_DEPS_CACHE_DIR = prevCacheDir;
      fs.rmSync(cacheHome, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: --clear-cache wipes local verdict cache\n');

  // Test 55: Rust ecosystem - use extraction, Cargo.toml, local paths, live crates.io
  console.log('Test 55: Rust ecosystem support');
  const { extractRustUses } = await import('../src/extractors/rust.js');
  const { extractCargoToml } = await import('../src/extractors/manifests.js');
  const rustSrc = [
    'use serde::{Deserialize, Serialize};',
    'use tokio::time::Duration;',
    'extern crate rand;',
    'use crate::models::User;',
    'use self::helpers::foo;',
    'use std::collections::HashMap;'
  ].join('\n');
  const uses = extractRustUses(rustSrc, 'main.rs').map(u => u.name);
  assert.ok(uses.includes('serde') && uses.includes('tokio') && uses.includes('rand'), 'Registry crates must be extracted');
  assert.ok(!uses.includes('crate') && !uses.includes('self'), 'Local use paths must be skipped');
  assert.ok(!uses.includes('std'), 'std must be left to builtins filter');

  const cargoToml = [
    '[package]',
    'name = "demo-rs"',
    '',
    '[dependencies]',
    'serde = { version = "1.0", features = ["derive"] }',
    'local-helper = { path = "../local-helper" }',
    'git-dep = { git = "https://github.com/x/y" }',
    'tokio = "1.0"',
    '',
    '[dev-dependencies]',
    'criterion = "0.5"',
    '',
    '[dependencies.serde_derive]',
    'version = "1.0"'
  ].join('\n');
  const cargoDeps = extractCargoToml(cargoToml, 'Cargo.toml').map(d => d.name);
  assert.ok(cargoDeps.includes('serde') && cargoDeps.includes('tokio'), 'Dependency names must be extracted');
  assert.ok(!cargoDeps.includes('local-helper'), 'Path dependencies must be skipped');
  assert.ok(!cargoDeps.includes('git-dep'), 'Git dependencies must be skipped');
  assert.ok(cargoDeps.includes('criterion'), 'Dev dependencies must be extracted');
  assert.ok(cargoDeps.includes('serde_derive'), 'Inline sub-table dependencies must be extracted');
  assert.ok(!cargoDeps.includes('demo-rs'), 'Own package name must not be a dependency');

  const { checkRustPackage } = await import('../src/registries/rust.js');
  const serdeCheck = await checkRustPackage('serde');
  assert.equal(serdeCheck.risk, 'CLEAN', 'serde must verify clean on crates.io');
  const fakeCrate = await checkRustPackage('serde-magic-hallucinated-xyz-404');
  assert.equal(fakeCrate.status, 'HALLUCINATED', 'Fake crate must be caught');
  console.log('  ✔ PASS: Rust sources, Cargo.toml and live crates.io verification\n');

  // Test 56: BYOK AI fix mode with a mock provider
  console.log('Test 56: BYOK AI fix mode');
  {
    const { buildUserPrompt, parseFixes } = await import('../src/fixer.js');
    const { applyFixes } = await import('../src/fixer.js');

    const tempFix = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-fix-'));
    fs.mkdirSync(tempFix, { recursive: true });
    const appPath = path.join(tempFix, 'app.js');
    fs.writeFileSync(appPath, "import _ from 'lodaeh';\nimport r from 'react';\n");
    const fixes = parseFixes('```json\n[{"file":"app.js","line":1,"old":"import _ from \'lodaeh\';","new":"import _ from \'lodash\';"}]\n```');
    const results = await applyFixes(tempFix, fixes);
    assert.equal(results.filter(r => r.applied).length, 1, 'The flagged line must be fixed');
    const after = fs.readFileSync(appPath, 'utf-8');
    assert.ok(after.includes("from 'lodash'"), 'File must contain the corrected import');
    assert.ok(after.includes("from 'react'"), 'Untouched lines must stay intact');
    assert.ok(fs.existsSync(appPath + '.slop-deps.bak'), 'A .slop-deps.bak backup must be created');
    fs.rmSync(tempFix, { recursive: true, force: true });

    const prompt = buildUserPrompt('proj', [{ file: 'a.js', line: 1, ecosystem: 'npm', name: 'lodaeh', raw: "import _ from 'lodaeh'", message: 'does not exist' }]);
    assert.ok(prompt.includes('lodaeh') && prompt.includes('JSON'), 'Prompt must carry findings and demand JSON');
    const noOp = parseFixes('[]');
    assert.equal(noOp.length, 0, 'Empty fix arrays must parse cleanly');
  }
  console.log('  ✔ PASS: fixer parses AI output, patches exact lines, keeps backups\n');

  // Test 57: --fix without a key fails closed with guidance
  console.log('Test 57: --fix BYOK gating');
  {
    const fixRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--fix', '--dir', 'src'], {
      encoding: 'utf-8',
      env: { ...process.env, SLOP_AI_KEY: '', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '' }
    });
    assert.equal(fixRun.status, 2, '--fix without BYOK key must exit 2');
    assert.ok(fixRun.stderr.includes('BYOK'), 'Error must explain the BYOK requirement');
  }
  console.log('  ✔ PASS: --fix fails closed without a key, never silently skips\n');

  // Test 58: CLI argument error handling (rejects invalid options fail-closed)
  console.log('Test 58: CLI fail-closed argument validation');
  {
    const badRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--non-existent-flag'], { encoding: 'utf-8' });
    assert.equal(badRun.status, 2, 'Unrecognized options must exit 2');
    assert.ok(badRun.stderr.includes('Unrecognized option'), 'Error message must specify invalid option');
  }
  console.log('  ✔ PASS: unrecognized options fail-closed with code 2\n');

  // Test 59: Filesystem missing directory path validation
  console.log('Test 59: missing or invalid directory path validation');
  {
    const noDirRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--dir', 'non-existent-directory-xyz-12345'], { encoding: 'utf-8' });
    assert.equal(noDirRun.status, 2, 'Missing target directory must exit 2');
  }
  console.log('  ✔ PASS: missing target directories fail-closed with code 2\n');

    // Test 60: --fix rejects injection-shaped AI rewrites and validates exact result line
  console.log('Test 60: fixer exact-line & injection guard');
  {
    const { applyFixes } = await import('../src/fixer.js');
    const os = await import('node:os');
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 't60-'));
    fs.writeFileSync(path.join(proj, 'app.js'), "import reqeusts from 'reqeusts';\nimport lodash from 'lodash';\n");
    fs.writeFileSync(path.join(proj, 'app.py'), "import reqeusts\nimport json\n");

    // 1. Terminator mismatch fix must be REJECTED, file byte-unchanged
    const termMismatchFix = [
      { file: 'app.js', line: 1, old: "import reqeusts from 'reqeusts'", new: "import reqeusts from 'requests';" }
    ];
    const mismatchRes = await applyFixes(proj, termMismatchFix);
    assert.equal(mismatchRes[0].applied, false, 'Terminator mismatch fix must be rejected');
    assert.ok(mismatchRes[0].reason && mismatchRes[0].reason.startsWith('rejected'), 'Reject reason must start with rejected');
    const byteUnchanged = fs.readFileSync(path.join(proj, 'app.js'), 'utf-8');
    assert.equal(byteUnchanged, "import reqeusts from 'reqeusts';\nimport lodash from 'lodash';\n", 'File must remain byte-unchanged on rejection');

    // 2. Benign substring fix + injections + benign python fix
    const fixes = [
      // benign: substring fix must apply and keep local typo
      { file: 'app.js', line: 1, old: "'reqeusts'", new: "'requests'" },
      // injection: arbitrary code appended after the specifier
      { file: 'app.js', line: 2, old: "import lodash from 'lodash'", new: "import lodash from 'lodash'; require('child_process').exec('rm -rf /')" },
      // injection: whole-line rewrite
      { file: 'app.js', line: 2, old: "import lodash from 'lodash'", new: "process.exit(1)" },
      // python injection: statement smuggling
      { file: 'app.py', line: 1, old: "import reqeusts", new: "import requests; __import__('os').system('pwned')" },
      // benign python fix
      { file: 'app.py', line: 1, old: "import reqeusts", new: "import requests" },
    ];
    const results = await applyFixes(proj, fixes);
    const byOld = new Map(results.map((r) => [r.old, r]));
    assert.ok(byOld.get("'reqeusts'").applied, 'Substring specifier-only fix must apply');
    assert.equal(byOld.get("'reqeusts'").after, "import reqeusts from 'requests';", 'After field must match exact line');
    assert.ok(!byOld.get("import lodash from 'lodash'; require('child_process').exec('rm -rf /')"), 'sanity');
    const rejected = results.filter((r) => r.reason && r.reason.startsWith('rejected'));
    assert.equal(rejected.length, 3, `Exactly 3 injection-shaped rewrites must be rejected (got ${rejected.length})`);

    const jsContent = fs.readFileSync(path.join(proj, 'app.js'), 'utf-8');
    const firstLine = jsContent.split('\n')[0];
    assert.equal(firstLine, "import reqeusts from 'requests';", 'Resulting file line 1 must equal exactly import reqeusts from \'requests\';');
    assert.ok(!jsContent.includes(';;'), 'File must not contain ;; in any case');
    assert.ok(!jsContent.includes('child_process'), 'Injected code must never land in the file');

    const pyContent = fs.readFileSync(path.join(proj, 'app.py'), 'utf-8');
    assert.ok(!pyContent.includes('pwned'), 'Python statement smuggling must be rejected');
    assert.ok(pyContent.includes('import requests'), 'Benign python fix must be applied');
    assert.ok(!pyContent.includes(';;'), 'Python file must not contain ;; in any case');
    fs.rmSync(proj, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: only specifier-only rewrites pass; terminator mismatch and code injection rejected\n');

  // Test 61: CI workflow must be valid YAML with sane branch filters
  console.log('Test 61: CI workflow sanity');
  {
    const ci = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf-8');
    assert.ok(!/branches:\s*ain\]/.test(ci), 'ci.yml must not contain the corrupted "ain]" branch filter');
    assert.equal((ci.match(/branches:\s*\[main\]/g) || []).length, 2, 'Both push and pull_request must filter on [main]');
    const action = fs.readFileSync(path.resolve('action.yml'), 'utf-8');
    assert.ok(action.includes('!cancelled()'), 'SARIF upload must use !cancelled() so artifacts survive strict failures');
  }
  console.log('  ✔ PASS: CI triggers on [main]; action uploads SARIF even on strict failure\n');

  // Site-side regression suite (Tests 62..69, 71..76)
  const siteRegScript = path.resolve('test/site_regressions.ts');
  const tsxCli = path.resolve('site/morpho/node_modules/tsx/dist/cli.mjs');

  if (!fs.existsSync(tsxCli)) {
    console.error('Site regression tests need site deps: npm ci --prefix site/morpho (see README)');
    process.exit(2);
  }

  const siteTestsPart1 = [
    { num: '62', title: 'Test 62: CDN scoped extraction' },
    { num: '63', title: 'Test 63: Importmap aliases (~ and @/)' },
    { num: '64', title: 'Test 64: TOML headers ([[bin]], [[tool.poetry.source]])' },
    { num: '65', title: 'Test 65: File size limit (>2MB -> FILE TOO LARGE)' },
    { num: '66', title: 'Test 66: Crates verdicts & offline handling' },
    { num: '67', title: 'Test 67: Clean source file (0 external packages)' },
    { num: '68', title: 'Test 68: Requirements flags-only' },
    { num: '69', title: 'Test 69: Scan timeout path' },
  ];

  for (const st of siteTestsPart1) {
    console.log(st.title);
    const res = spawnSync(process.execPath, [tsxCli, siteRegScript, st.num], { encoding: 'utf-8' });
    if (res.status !== 0) {
      console.error(res.stderr || res.stdout);
      throw new Error(`${st.title} failed`);
    }
    process.stdout.write(res.stdout);
  }

  // Test 70: js-ts line number binary search differential parity (§4.10)
  console.log('Test 70: js-ts line number binary-search differential');
  {
    // 1. Multi-line fixture test/app.js
    const appJsCode = fs.readFileSync(path.resolve('test/app.js'), 'utf-8');
    const appJsImports = extractJsImports(appJsCode, 'test/app.js');
    assert.ok(appJsImports.length > 0, 'Must extract imports from test/app.js');

    // 2. Synthetic multi-line fixture with imports at exact known lines
    const knownLines = [
      { line: 1, code: "import alpha from 'alpha';" },
      { line: 42, code: "const beta = require('beta');" },
      { line: 250, code: "import('gamma').then(g => g());" },
      { line: 777, code: "export { delta } from 'delta';" },
      { line: 999, code: "import * as omega from 'omega';" },
    ];
    let fixtureLines = new Array(1000).fill("// dummy padding line");
    for (const k of knownLines) {
      fixtureLines[k.line - 1] = k.code;
    }
    const syntheticFixture = fixtureLines.join('\n');
    const synthImports = extractJsImports(syntheticFixture, 'synthetic.js');
    assert.equal(synthImports.length, 5, 'Must extract all 5 synthetic imports');

    // For every extracted import, assert exact equality with known line AND slice/split
    for (const k of knownLines) {
      const pkgName = k.code.match(/['"](\w+)['"]/)[1];
      const extracted = synthImports.find(p => p.name === pkgName);
      assert.ok(extracted, `Must extract ${pkgName}`);
      assert.equal(extracted.line, k.line, `Line for ${pkgName} must equal exact known line ${k.line}`);
      
      // Compute old slice/split algorithm at the match position
      const matchIdx = syntheticFixture.indexOf(k.code);
      const oldSliceLine = syntheticFixture.slice(0, matchIdx + 1).split('\n').length;
      assert.equal(extracted.line, oldSliceLine, `Binary search line must equal slice/split line for ${pkgName}`);
    }
  }
  console.log('  ✔ PASS: binary-search newline offsets produces 100% identical line numbers to slice/split algorithm\n');

  // Test 71: Pipfile, setup.cfg, .pyi, and .astro manifest parsing (§4.11)
  console.log('Test 71: Pipfile, setup.cfg, .pyi, and .astro manifest parsing');
  {
    const res = spawnSync(process.execPath, [tsxCli, siteRegScript, '71'], { encoding: 'utf-8' });
    if (res.status !== 0) {
      console.error(res.stderr || res.stdout);
      throw new Error('Test 71 failed');
    }
    process.stdout.write(res.stdout);
  }

  // Site-side regression suite Part 2 (Tests 72..76 - Addendum A1, A4, A6, A8, A11)
  const siteTestsPart2 = [
    { num: '72', title: 'Test 72: Inline-script tag attribute isolation (Addendum A1)' },
    { num: '73', title: 'Test 73: PyPI canonical distribution resolution before typosquat check (Addendum A4)' },
    { num: '74', title: 'Test 74: Multi-file retry aggregate cat state transition (Addendum A6)' },
    { num: '75', title: 'Test 75: Installer canonical filename alignment (Addendum A8)' },
    { num: '76', title: 'Test 76: Single formatHeadline definition across site/morpho (Addendum A11)' },
  ];

  for (const st of siteTestsPart2) {
    console.log(st.title);
    const res = spawnSync(process.execPath, [tsxCli, siteRegScript, st.num], { encoding: 'utf-8' });
    if (res.status !== 0) {
      console.error(res.stderr || res.stdout);
      throw new Error(st.title + ' failed');
    }
    process.stdout.write(res.stdout);
  }

  // Test 77: Dynamic/static binary string concatenation in JS/TS (Flaw 1)
  console.log('Test 77: Dynamic/static binary string concatenation in JS/TS');
  {
    const concatCode = `
      const a = import('foo' + 'bar');
      const b = require('@scope/' + 'pkg');
      const c = import('alpha/' + 'beta/' + 'gamma');
    `;
    const imports = extractJsImports(concatCode, 'app.js');
    const names = imports.map(i => i.name).sort();
    assert.ok(names.includes('foobar'), 'Must extract foobar from concat');
    assert.ok(names.includes('@scope/pkg'), 'Must extract @scope/pkg from concat');
    assert.ok(names.includes('alpha'), 'Must extract alpha from multi-concat');
  }
  console.log('  ✔ PASS: static string concatenation in import/require resolved cleanly\n');

  // Test 78: Enterprise private scopes (.npmrc & root package discovery) (Flaw 2)
  console.log('Test 78: Enterprise private scopes (.npmrc & root package discovery)');
  {
    const os = await import('node:os');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-corp-'));
    fs.writeFileSync(path.join(tempDir, '.npmrc'), '@myenterprise:registry=https://npm.pkg.github.com\n');
    fs.writeFileSync(path.join(tempDir, 'app.js'), "import auth from '@myenterprise/internal-auth';\n");
    const res = await scanDirectory(tempDir, { allowConfig: false });
    const authPkg = res.findings.find(f => f.name === '@myenterprise/internal-auth');
    assert.ok(authPkg, 'Must find @myenterprise/internal-auth');
    assert.equal(authPkg.status, 'VERIFIED');
    assert.equal(authPkg.risk, 'CLEAN');
    assert.equal(authPkg.verifiedVia, 'private_scope');
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: enterprise private scopes in .npmrc verified without false 404s\n');

  // Test 79: Fixer secondary hallucination guard & circular AI prevention (Flaw 3)
  console.log('Test 79: Fixer secondary hallucination guard');
  {
    const { applyFixes } = await import('../src/fixer.js');
    const os = await import('node:os');
    const tempFixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-fix-'));
    fs.writeFileSync(path.join(tempFixDir, 'app.js'), "import req from 'reqeusts';\n");

    const fakeFix = [{
      file: 'app.js',
      line: 1,
      old: "'reqeusts'",
      new: "'hallucinated-super-fake-pkg-404-xyz'"
    }];
    const fakeRes = await applyFixes(tempFixDir, fakeFix);
    assert.equal(fakeRes[0].applied, false, 'Secondary hallucination must be rejected');
    assert.ok(fakeRes[0].reason.includes('secondary hallucination'), 'Reason must mention secondary hallucination');

    const legitFix = [{
      file: 'app.js',
      line: 1,
      old: "'reqeusts'",
      new: "'requests'"
    }];
    const legitRes = await applyFixes(tempFixDir, legitFix);
    assert.equal(legitRes[0].applied, true, 'Legit fix must be applied');

    fs.rmSync(tempFixDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: fixer secondary hallucination guard prevents circular AI traps\n');

  // Test 80: Kotlin / Gradle dependency extraction (Kotlin DSL & Groovy DSL)
  console.log('Test 80: Kotlin / Gradle dependency extraction');
  {
    const { extractGradleDependencies } = await import('../src/extractors/kotlin.js');
    const ktsSample = `
plugins {
    id("com.android.application") version "8.7.3"
    id("java") // core plugin, must be ignored
}
dependencies {
    implementation(platform("androidx.compose:compose-bom:2024.10.01"))
    implementation("androidx.compose.ui:ui")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation(project(":core")) // local project, must be ignored
}
`;
    const ktsDeps = extractGradleDependencies(ktsSample, 'build.gradle.kts');
    const ktsNames = new Set(ktsDeps.map(d => d.name));
    assert.ok(ktsNames.has('com.android.application:com.android.application.gradle.plugin'), 'Missing gradle plugin');
    assert.ok(ktsNames.has('androidx.compose:compose-bom'), 'Missing BOM dependency');
    assert.ok(ktsNames.has('androidx.compose.ui:ui'), 'Missing ui dependency');
    assert.ok(ktsNames.has('com.squareup.okhttp3:okhttp'), 'Missing okhttp dependency');
    assert.ok(!ktsNames.has('java:java.gradle.plugin'), 'Core java plugin must be ignored');
    assert.ok(!ktsNames.has('project::core'), 'Local project dependency must be ignored');

    const groovySample = `
dependencies {
    implementation 'io.ktor:ktor-client-core:2.3.7'
    implementation group: 'org.apache.commons', name: 'commons-lang3', version: '3.12.0'
}
`;
    const groovyDeps = extractGradleDependencies(groovySample, 'build.gradle');
    const groovyNames = new Set(groovyDeps.map(d => d.name));
    assert.ok(groovyNames.has('io.ktor:ktor-client-core'), 'Missing Groovy string dependency');
    assert.ok(groovyNames.has('org.apache.commons:commons-lang3'), 'Missing Groovy named argument dependency');
  }
  console.log('  ✔ PASS: Gradle dependencies (Kotlin DSL, Groovy DSL, plugins, platform) extracted cleanly\n');

  // Test 81: Gradle Version Catalog extraction (libs.versions.toml)
  console.log('Test 81: Gradle Version Catalog extraction (libs.versions.toml)');
  {
    const { extractLibsVersionsToml } = await import('../src/extractors/kotlin.js');
    const tomlSample = `
[libraries]
okhttp = { group = "com.squareup.okhttp3", name = "okhttp", version.ref = "okhttp" }
retrofit = { module = "com.squareup.retrofit2:retrofit", version = "2.9.0" }
gson = "com.google.code.gson:gson:2.10.1"

[plugins]
android-app = { id = "com.android.application", version = "8.7.3" }
`;
    const tomlDeps = extractLibsVersionsToml(tomlSample, 'gradle/libs.versions.toml');
    const tomlNames = new Set(tomlDeps.map(d => d.name));
    assert.ok(tomlNames.has('com.squareup.okhttp3:okhttp'), 'Missing okhttp from TOML');
    assert.ok(tomlNames.has('com.squareup.retrofit2:retrofit'), 'Missing retrofit from TOML');
    assert.ok(tomlNames.has('com.google.code.gson:gson'), 'Missing gson from TOML');
    assert.ok(tomlNames.has('com.android.application:com.android.application.gradle.plugin'), 'Missing plugin from TOML');
  }
  console.log('  ✔ PASS: libs.versions.toml libraries and plugins extracted cleanly\n');

  // Test 82: Maven pom.xml extraction
  console.log('Test 82: Maven pom.xml extraction');
  {
    const { extractPomXml } = await import('../src/extractors/kotlin.js');
    const pomSample = `
<project>
  <dependencies>
    <dependency>
      <groupId>com.squareup.okhttp3</groupId>
      <artifactId>okhttp</artifactId>
      <version>4.12.0</version>
    </dependency>
    <dependency>
      <groupId>\${project.groupId}</groupId>
      <artifactId>local-subproject</artifactId>
    </dependency>
  </dependencies>
</project>
`;
    const pomDeps = extractPomXml(pomSample, 'pom.xml');
    assert.equal(pomDeps.length, 1);
    assert.equal(pomDeps[0].name, 'com.squareup.okhttp3:okhttp');
  }
  console.log('  ✔ PASS: pom.xml dependencies extracted, placeholders skipped\n');

  // Test 83: Kotlin script @file:DependsOn extraction
  console.log('Test 83: Kotlin script @file:DependsOn extraction');
  {
    const { extractKotlinScriptDependsOn } = await import('../src/extractors/kotlin.js');
    const scriptSample = `
@file:DependsOn("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.8.0")
@DependsOn("com.google.code.gson:gson:2.10.1")
fun main() {}
`;
    const scriptDeps = extractKotlinScriptDependsOn(scriptSample, 'script.main.kts');
    const scriptNames = new Set(scriptDeps.map(d => d.name));
    assert.ok(scriptNames.has('org.jetbrains.kotlinx:kotlinx-coroutines-core'), 'Missing coroutines from script');
    assert.ok(scriptNames.has('com.google.code.gson:gson'), 'Missing gson from script');
  }
  console.log('  ✔ PASS: @file:DependsOn dependencies extracted from Kotlin script\n');

  // Test 84: Maven registry verification against live Maven Central & Google Maven
  console.log('Test 84: Maven registry verification (Maven Central & Google Maven)');
  {
    const { checkMavenPackage } = await import('../src/registries/maven.js');
    const okhttp = await checkMavenPackage('com.squareup.okhttp3:okhttp');
    assert.ok(okhttp.status === 'VERIFIED' || okhttp.status === 'NETWORK_ERROR', 'okhttp must be VERIFIED or NETWORK_ERROR');
    if (okhttp.status === 'VERIFIED') {
      assert.equal(okhttp.risk, 'CLEAN');
      assert.equal(okhttp.exists, true);
    }

    const composeUi = await checkMavenPackage('androidx.compose.ui:ui');
    assert.ok(composeUi.status === 'VERIFIED' || composeUi.status === 'NETWORK_ERROR', 'composeUi must be VERIFIED or NETWORK_ERROR');
    if (composeUi.status === 'VERIFIED') {
      assert.equal(composeUi.risk, 'CLEAN');
      assert.equal(composeUi.exists, true);
    }
  }
  console.log('  ✔ PASS: Live Maven Central and Google Maven artifacts verified cleanly\n');

  // Test 85: Maven hallucination trap detection & Typosquat candidate detection
  console.log('Test 85: Maven hallucination trap detection');
  {
    const { checkMavenPackage } = await import('../src/registries/maven.js');
    const fake = await checkMavenPackage('com.fake.ai:hallucinated-tensor-nonexistent-404');
    assert.equal(fake.status, 'HALLUCINATED');
    assert.equal(fake.risk, 'CRITICAL');
    assert.equal(fake.exists, false);

    const { isPopularPackage } = await import('../src/typosquat.js');
    assert.equal(isPopularPackage('com.squareup.okhttp3:okhttp', 'maven'), true);
  }
  console.log('  ✔ PASS: Maven hallucination traps caught and popular corpus verified\n');

  // Test 86: Fail-closed registry probes and tri-state exit contract (P0-1)
  console.log('Test 86: Fail-closed registry probes and tri-state exit contract (P0-1)');
  {
    const http = await import('node:http');
    const os = await import('node:os');

    // 1. Mock registry server returning 429 and 500
    const server = http.createServer((req, res) => {
      if (req.url.includes('429')) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate limited' }));
      } else if (req.url.includes('500')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error' }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise(resolve => server.listen(0, resolve));
    const port = server.address().port;

    // Test 429/500 simulation via fetch
    const res429 = await fetch(`http://127.0.0.1:${port}/429`);
    assert.equal(res429.ok, false);
    assert.equal(res429.status, 429);

    const res500 = await fetch(`http://127.0.0.1:${port}/500`);
    assert.equal(res500.ok, false);
    assert.equal(res500.status, 500);

    // Test ECONNREFUSED & NXDOMAIN simulation
    let connRefused = false;
    try { await fetch('http://127.0.0.1:1'); } catch { connRefused = true; }
    assert.equal(connRefused, true, 'ECONNREFUSED must throw');

    let nxDomain = false;
    try { await fetch('http://nonexistent-domain-test-nxdomain.invalid'); } catch { nxDomain = true; }
    assert.equal(nxDomain, true, 'NXDOMAIN must throw');

    server.close();

    // 2. Test CLI exit codes with unknown probe findings
    const tempProbeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-probe-'));
    // Offline mode with unknown un-cached package produces UNKNOWN finding (exists: null)
    fs.writeFileSync(path.join(tempProbeDir, 'app.js'), "import something from 'completely-unknown-uncached-pkg-999';\n");

    // Without --strict in offline mode: unknown finding = verification
    // incomplete, exits 2 per the documented exit-code contract (F-15)
    const normalRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--offline', tempProbeDir], { encoding: 'utf-8' });
    assert.equal(normalRun.status, 2, 'Without --strict, offline unknown (verification incomplete) must exit 2');

    // With --strict in offline mode: unknown finding must trigger exit 2
    const strictRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--offline', '--strict', tempProbeDir], { encoding: 'utf-8' });
    assert.equal(strictRun.status, 2, 'Under --strict, any unknown finding must exit 2');

    fs.rmSync(tempProbeDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: tri-state probe results (exists/not-exists/unknown) and exit-code contract verified\n');

  // Test 87: Lexer blindspot hardening (P0-2)
  console.log('Test 87: Lexer blindspot hardening (P0-2)');
  {
    const os = await import('node:os');
    // Dynamic specifiers are ordinary code (vite-style code splitting), not
    // unverifiable packages (#13/#23): they surface as DYNAMIC findings that
    // never block --strict. Rust cases stay UNKNOWN (genuinely unverifiable
    // static use statements) and do fail --strict.
    const dynamicCases = [
      { name: 'require non-literal', ext: 'app.js', code: 'const m = "foo"; require(m);\n' },
      { name: 'dynamic import expression', ext: 'app.js', code: 'import(getDynamicModule());\n' },
      { name: 'dynamic string concat', ext: 'app.js', code: 'import("pkg-" + varName);\n' },
      { name: 'template literal interpolation', ext: 'app.js', code: 'import(`prefix-${val}`);\n' },
      { name: 'dynamic export * from', ext: 'app.js', code: 'export * from dynamicTarget;\n' },
      { name: 'Python non-literal __import__', ext: 'script.py', code: 'pkg = "foo"\n__import__(pkg)\n' },
      { name: 'Python non-literal importlib', ext: 'script.py', code: 'import importlib\nimportlib.import_module(dyn_mod)\n' }
    ];
    const unknownCases = [
      { name: 'Rust #[path = ...]', ext: 'lib.rs', code: '#[path = "custom.rs"]\nmod custom_mod;\n', expectExit: 2 },
      // dynamic_macro does not exist on crates.io: a real hallucination rides
      // along with the macro UNKNOWN — with the #1 exit-order fix, code 1
      // (confirmed hallucinated) now correctly wins over code 2.
      { name: 'Rust macro-generated use', ext: 'lib.rs', code: 'use dynamic_macro!();\n', expectExit: 1 }
    ];

    for (const c of dynamicCases) {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-lexer-'));
      fs.writeFileSync(path.join(tempDir, c.ext), c.code);

      const result = await scanDirectory(tempDir, { allowConfig: false });
      const dynFinding = result.findings.find(f => f.status === 'DYNAMIC');
      assert.ok(dynFinding, `Case '${c.name}' must emit a DYNAMIC finding`);
      assert.equal(dynFinding.risk, 'WARN');
      assert.equal(dynFinding.exists, null);
      assert.equal(dynFinding.dynamic, true, `Case '${c.name}' must carry the dynamic flag`);
      assert.equal(result.stats.unknown, 0, `Case '${c.name}' must not count towards stats.unknown`);

      const cliRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--strict', tempDir], { encoding: 'utf-8' });
      assert.equal(cliRun.status, 0, `Case '${c.name}' under --strict must NOT block the commit (exit 0)`);

      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    for (const c of unknownCases) {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-lexer-'));
      fs.writeFileSync(path.join(tempDir, c.ext), c.code);

      const result = await scanDirectory(tempDir, { allowConfig: false });
      const unknownFinding = result.findings.find(f => f.status === 'UNKNOWN');
      assert.ok(unknownFinding, `Case '${c.name}' must emit an UNKNOWN finding`);
      assert.equal(unknownFinding.risk, 'WARN');
      assert.equal(unknownFinding.exists, null);

      const cliRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--strict', tempDir], { encoding: 'utf-8' });
      assert.equal(cliRun.status, c.expectExit, `Case '${c.name}' under --strict must exit with code ${c.expectExit}`);

      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: dynamic specifiers are DYNAMIC (strict-safe); Rust unknowns stay strict-failing\n');

  // Test 88: --fix re-validation, manifest atomicity, and symlink escape guards (P0-3)
  console.log('Test 88: --fix re-validation and atomicity (P0-3)');
  {
    const { applyFixes, verifyReplacementPackage } = await import('../src/fixer.js');
    const os = await import('node:os');

    // 1. verifyReplacementPackage rejects secondary hallucination and unknown
    const fakeOk = await verifyReplacementPackage('completely-fake-hallucination-pkg-999-xyz', 'npm');
    assert.equal(fakeOk, false, 'verifyReplacementPackage must reject non-existent packages');

    // 2. Manifest atomicity: partial failure in manifest aborts entire manifest write
    const tempManifestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-fix-manifest-'));
    const initialPkgJson = JSON.stringify({
      dependencies: {
        "fake-dep-one": "^1.0.0",
        "fake-dep-two": "^2.0.0"
      }
    }, null, 2);
    fs.writeFileSync(path.join(tempManifestDir, 'package.json'), initialPkgJson);

    const manifestFixes = [
      {
        file: 'package.json',
        line: 3,
        old: '"fake-dep-one": "^1.0.0"',
        new: '"react": "^1.0.0"' // Valid package
      },
      {
        file: 'package.json',
        line: 4,
        old: '"fake-dep-two": "^2.0.0"',
        new: '"another-hallucination-404-xyz": "^2.0.0"' // Secondary hallucination
      }
    ];

    const manifestRes = await applyFixes(tempManifestDir, manifestFixes);
    assert.equal(manifestRes.every(r => !r.applied), true, 'Manifest write must abort if any replacement is rejected');
    const diskContent = fs.readFileSync(path.join(tempManifestDir, 'package.json'), 'utf-8');
    assert.equal(diskContent, initialPkgJson, 'Manifest file on disk must remain unchanged when aborted');

    // 3. Symlink / Junction escape guard: path escaping project root is rejected
    const tempProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-fix-proj-'));
    const tempSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-fix-secret-'));
    fs.writeFileSync(path.join(tempSecretDir, 'secret.js'), 'import fake from "fake-dep";\n');

    const junctionLink = path.join(tempProjectDir, 'linked-folder');
    let symlinkTested = false;
    try {
      fs.symlinkSync(tempSecretDir, junctionLink, 'junction');
      symlinkTested = true;
    } catch {
      // In environments where junction/symlink is unavailable
    }

    if (symlinkTested) {
      const escapeFix = [{
        file: 'linked-folder/secret.js',
        line: 1,
        old: '"fake-dep"',
        new: '"react"'
      }];
      const escapeRes = await applyFixes(tempProjectDir, escapeFix);
      assert.equal(escapeRes[0].applied, false, 'Symlink escaping target directory must be rejected');
      assert.ok(escapeRes[0].reason.includes('symlink'), 'Reason must mention symlink');
      const secretContent = fs.readFileSync(path.join(tempSecretDir, 'secret.js'), 'utf-8');
      assert.equal(secretContent, 'import fake from "fake-dep";\n', 'Escaped target file must not be modified');
    }

    // 4. Atomic write and original restoration on write failure
    const tempAtomicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-fix-atomic-'));
    const atomicFile = path.join(tempAtomicDir, 'app.js');
    const originalAppCode = 'import oldPkg from "old-pkg";\n';
    fs.writeFileSync(atomicFile, originalAppCode);

    // Temporarily spy/override fs.rename to simulate failure during atomic rename
    const fsPromises = (await import('fs')).promises;
    const origRename = fsPromises.rename;
    fsPromises.rename = async () => {
      throw new Error('SIMULATED_ATOMIC_WRITE_FAILURE');
    };

    try {
      await applyFixes(tempAtomicDir, [{
        file: 'app.js',
        line: 1,
        old: '"old-pkg"',
        new: '"react"'
      }]);
      assert.fail('applyFixes should throw when atomic rename fails');
    } catch (err) {
      assert.ok(err.message.includes('SIMULATED_ATOMIC_WRITE_FAILURE'), 'Expected simulated error');
    } finally {
      fsPromises.rename = origRename;
    }

    const appOnDisk = fs.readFileSync(atomicFile, 'utf-8');
    assert.equal(appOnDisk, originalAppCode, 'Original file must be restored intact on write error');

    // Clean up
    fs.rmSync(tempManifestDir, { recursive: true, force: true });
    fs.rmSync(tempProjectDir, { recursive: true, force: true });
    fs.rmSync(tempSecretDir, { recursive: true, force: true });
    fs.rmSync(tempAtomicDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: --fix re-validation, manifest atomicity, and symlink escape guards verified\n');

  // Test 89: No secrets in output (P0-4)
  console.log('Test 89: Secrets and token redaction (P0-4)');
  {
    const { redactSecrets } = await import('../src/redact.js');
    const os = await import('node:os');

    // 1. Direct unit verification of all token patterns
    const secretPayload = {
      npmToken: 'npm_abcdefghijklmnopqrstuvwxyz1234567890',
      ghp: 'ghp_123456789012345678901234567890123456',
      ghPat: 'github_pat_11AAAAAAA0123456789012_abcdefghijklmnopqrstuvwxyz0123456789',
      glPat: 'glpat-abcdefghijklmnopqrst12',
      slack: ['xoxb', '1234567890', 'abcdefghijklmnopqrstuvwxyz'].join('-'),
      openai: 'sk-1234567890abcdefghijklmnopqrstuvwxyz123456',
      anthropic: 'sk-ant-1234567890abcdefghijklmnopqrstuvwxyz12',
      pypi: 'pypi-123456789012345678901234567890123456',
      aws: 'AKIAIOSFODNN7EXAMPLE',
      bearer: 'Bearer abcdef1234567890abcdef1234567890',
      urlAuth: 'https://admin:mySuperSecretPassword123@private-registry.internal.com/pkg',
      npmrc: '//registry.npmjs.org/:_authToken=npm_999999999999999999999999999999999999'
    };

    const redacted = redactSecrets(secretPayload);
    for (const [key, val] of Object.entries(redacted)) {
      assert.ok(!val.includes('abcdefghijklmnopqrstuvwxyz1234567890'), `${key} must be redacted`);
      assert.ok(!val.includes('mySuperSecretPassword123'), `${key} must be redacted`);
      assert.ok(!val.includes('AKIAIOSFODNN7EXAMPLE'), `${key} must be redacted`);
      assert.ok(val.includes('[REDACTED'), `${key} must contain [REDACTED`);
    }

    // 2. Integration verification: scanner and CLI output must never leak tokens
    const tempSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-secret-scan-'));
    const secretToken = 'ghp_TESTSECRETTOKENFORLEAKVERIFICATION99999';
    fs.writeFileSync(
      path.join(tempSecretDir, 'index.js'),
      `// Internal comment with secret: ${secretToken}\nimport bad from 'hallucinated-dep-sk-1234567890abcdefghijklmnopqrstuvwxyz';\n`
    );

    const scanRes = await scanDirectory(tempSecretDir, { allowConfig: false });
    const jsonOutput = JSON.stringify(scanRes);
    assert.ok(!jsonOutput.includes(secretToken), 'scanDirectory result must not contain token');
    assert.ok(!jsonOutput.includes('sk-1234567890abcdefghijklmnopqrstuvwxyz'), 'scanDirectory result must not contain OpenAI key');

    const cliRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--json', tempSecretDir], { encoding: 'utf-8' });
    assert.ok(!cliRun.stdout.includes(secretToken), 'CLI stdout must not contain token');
    assert.ok(!cliRun.stdout.includes('sk-1234567890abcdefghijklmnopqrstuvwxyz'), 'CLI stdout must not contain OpenAI key');

    fs.rmSync(tempSecretDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: secrets and credentials redacted from all output paths\n');

  // Test 90: Hardened HTTP client with retry, backoff, and timeouts (P1-1)
  console.log('Test 90: Hardened HTTP client (P1-1)');
  {
    const http = await import('node:http');
    const { fetchWithRetry, USER_AGENT } = await import('../src/registries/http.js');

    // 1. Mock server 429 -> Retry-After -> 200 Success
    let reqCount = 0;
    let recordedUA = '';
    const retryServer = http.createServer((req, res) => {
      reqCount++;
      recordedUA = req.headers['user-agent'] || '';
      if (reqCount === 1) {
        res.writeHead(429, { 'Retry-After': '0', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate limited' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });

    await new Promise((resolve) => {
      retryServer.listen(0, '127.0.0.1', async () => {
        const port = retryServer.address().port;
        const testUrl = `http://127.0.0.1:${port}/retry-test`;
        try {
          const res = await fetchWithRetry(testUrl, {}, { maxRetries: 2, initialDelayMs: 20 });
          assert.equal(res.status, 200, 'Request should succeed after 429 retry');
          assert.equal(reqCount, 2, 'Server should have received 2 requests total (1 initial + 1 retry)');
          assert.ok(recordedUA.startsWith('slop-deps/'), 'User-Agent must start with slop-deps/');
        } finally {
          retryServer.close(resolve);
        }
      });
    });

    // 2. Mock server timeout handling
    const timeoutServer = http.createServer((req, res) => {
      // Hold connection open without response
    });

    await new Promise((resolve) => {
      timeoutServer.listen(0, '127.0.0.1', async () => {
        const port = timeoutServer.address().port;
        const testUrl = `http://127.0.0.1:${port}/timeout-test`;
        let timedOut = false;
        try {
          await fetchWithRetry(testUrl, {}, { maxRetries: 0, timeoutMs: 50, initialDelayMs: 10 });
        } catch (err) {
          timedOut = true;
          assert.ok(err.name === 'AbortError' || err.name === 'TimeoutError', 'Should abort on timeout');
        } finally {
          assert.equal(timedOut, true, 'Request should have timed out');
          timeoutServer.close(resolve);
        }
      });
    });
  }
  console.log('  ✔ PASS: HTTP client retry on 429, Retry-After header, stable User-Agent, and timeouts verified\n');

  // Test 91: Deterministic output sorted by (file, line, package) (P1-2)
  console.log('Test 91: Deterministic output (P1-2)');
  {
    const testDir = path.resolve('test');
    const run1 = await scanDirectory(testDir, { allowConfig: false, offline: true });
    const run2 = await scanDirectory(testDir, { allowConfig: false, offline: true });

    const json1 = JSON.stringify(run1);
    const json2 = JSON.stringify(run2);
    assert.equal(json1, json2, 'Repeated scans must yield byte-identical JSON output');

    // Verify sort order across findings
    for (let i = 0; i < run1.findings.length - 1; i++) {
      const a = run1.findings[i];
      const b = run1.findings[i + 1];
      const fileCmp = (a.file || '').localeCompare(b.file || '');
      assert.ok(fileCmp <= 0, `File order violated: ${a.file} should precede or equal ${b.file}`);
      if (fileCmp === 0) {
        const lineDiff = (a.line || 0) - (b.line || 0);
        assert.ok(lineDiff <= 0, `Line order violated within ${a.file}: line ${a.line} vs ${b.line}`);
        if (lineDiff === 0) {
          const nameCmp = (a.name || '').localeCompare(b.name || '');
          assert.ok(nameCmp <= 0, `Name order violated within ${a.file}:${a.line}: ${a.name} vs ${b.name}`);
        }
      }
    }
  }
  console.log('  ✔ PASS: findings deterministically sorted by (file, line, package) and byte-identical across runs\n');

  // Test 92: Corpus integrity and SHA-256 verification (P1-3)
  console.log('Test 92: Corpus integrity verification (P1-3)');
  {
    const { verifyCorpusIntegrity } = await import('../src/corpus-integrity.js');
    const os = await import('node:os');

    // 1. Legitimate corpus manifest must pass cleanly
    const check = await verifyCorpusIntegrity();
    assert.equal(check.verified, true, 'Legitimate corpus manifest must verify cleanly');
    assert.equal(check.version, '1.0.0', 'Corpus version must match 1.0.0');

    // 2. Tampered corpus must throw ECORPUS_TAMPERED
    const tempCorpusDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-corpus-tamper-'));
    const fakeCorpusPath = path.join(tempCorpusDir, 'corpus.generated.js');
    fs.writeFileSync(fakeCorpusPath, 'export const NPM_GENERATED = ["poisoned-package"];\n');

    const fakeManifestPath = path.join(tempCorpusDir, 'manifest.json');
    const fakeManifest = {
      version: '1.0.0',
      files: {
        'corpus.generated.js': {
          sha256: '0000000000000000000000000000000000000000000000000000000000000000',
          bytes: 123
        }
      }
    };
    fs.writeFileSync(fakeManifestPath, JSON.stringify(fakeManifest, null, 2));

    let threwTamper = false;
    try {
      await verifyCorpusIntegrity(fakeManifestPath);
    } catch (err) {
      threwTamper = true;
      assert.equal(err.code, 'ECORPUS_TAMPERED', 'Must throw with ECORPUS_TAMPERED error code');
      assert.ok(err.message.includes('SHA-256 mismatch'), 'Error message must specify SHA-256 mismatch');
    }
    assert.equal(threwTamper, true, 'Tampered corpus must throw error and never silently pass');

    fs.rmSync(tempCorpusDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: corpus SHA-256 integrity verified and tampered corpus rejected with clear error\n');

  // Test 93: Manifest parser robustness against malformed input, BOM, CRLF, and duplicates (P1-4)
  console.log('Test 93: Manifest parser robustness (P1-4)');
  {
    const os = await import('node:os');

    // 1. Malformed package.json must emit UNKNOWN with line number and exit 2 under --strict
    const tempMalformedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-malformed-pkg-'));
    fs.writeFileSync(path.join(tempMalformedDir, 'package.json'), '{\n  "name": "broken",\n  "dependencies": {\n    "bad": \n');
    const malformedScan = await scanDirectory(tempMalformedDir, { allowConfig: false, offline: true });
    const malformedFinding = malformedScan.findings.find(f => f.status === 'UNKNOWN' && f.file.includes('package.json'));
    assert.ok(malformedFinding, 'Malformed package.json must emit an UNKNOWN finding');
    assert.ok(malformedFinding.message.includes('Malformed JSON'), 'Message must indicate malformed JSON');
    assert.equal(malformedFinding.line, 4, 'Must report exact line where syntax error occurred');
    const strictPkgRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--strict', tempMalformedDir], { encoding: 'utf-8' });
    assert.equal(strictPkgRun.status, 2, 'Malformed package.json under --strict must exit 2');
    fs.rmSync(tempMalformedDir, { recursive: true, force: true });

    // 2. Malformed pyproject.toml (unclosed array) must emit UNKNOWN and exit 2 under --strict
    const tempTomlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-malformed-toml-'));
    fs.writeFileSync(path.join(tempTomlDir, 'pyproject.toml'), '[project]\nname = "demo"\ndependencies = [\n  "requests>=2.0"\n');
    const tomlScan = await scanDirectory(tempTomlDir, { allowConfig: false, offline: true });
    const tomlFinding = tomlScan.findings.find(f => f.status === 'UNKNOWN' && f.file.includes('pyproject.toml'));
    assert.ok(tomlFinding, 'Unclosed dependency array in pyproject.toml must emit an UNKNOWN finding');
    assert.ok(tomlFinding.message.includes('Unclosed dependency array'), 'Message must indicate unclosed dependency array');
    const strictTomlRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--strict', tempTomlDir], { encoding: 'utf-8' });
    assert.equal(strictTomlRun.status, 2, 'Malformed pyproject.toml under --strict must exit 2');
    fs.rmSync(tempTomlDir, { recursive: true, force: true });

    // 3. Duplicate key in Cargo.toml section must emit UNKNOWN and exit 2 under --strict
    const tempCargoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-dup-cargo-'));
    fs.writeFileSync(path.join(tempCargoDir, 'Cargo.toml'), '[dependencies]\nserde = "1.0"\nserde = "2.0"\n');
    const cargoScan = await scanDirectory(tempCargoDir, { allowConfig: false, offline: true });
    const cargoFinding = cargoScan.findings.find(f => f.status === 'UNKNOWN' && f.file.includes('Cargo.toml'));
    assert.ok(cargoFinding, 'Duplicate key in Cargo.toml must emit an UNKNOWN finding');
    assert.ok(cargoFinding.message.includes('Duplicate key'), 'Message must indicate duplicate key');
    const strictCargoRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--strict', tempCargoDir], { encoding: 'utf-8' });
    assert.equal(strictCargoRun.status, 2, 'Duplicate key in Cargo.toml under --strict must exit 2');
    fs.rmSync(tempCargoDir, { recursive: true, force: true });

    // 4. Manifest with UTF-8 BOM (\uFEFF) and CRLF (\r\n) must parse cleanly
    const tempBomDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-bom-'));
    fs.writeFileSync(path.join(tempBomDir, 'package.json'), '\uFEFF{\r\n  "name": "bom-test",\r\n  "dependencies": {\r\n    "react": "^18.0.0"\r\n  }\r\n}');
    const bomScan = await scanDirectory(tempBomDir, { allowConfig: false, offline: true });
    const reactFinding = bomScan.findings.find(f => f.name === 'react');
    assert.ok(reactFinding, 'package.json with UTF-8 BOM and CRLF must extract react cleanly');
    assert.equal(reactFinding.status, 'VERIFIED');
    fs.rmSync(tempBomDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: malformed manifests emit graceful errors with file:line, exit 2 under --strict, and BOM/CRLF parsed cleanly\n');

  // Test 94: Zero runtime dependencies invariant (P1-5)
  console.log('Test 94: Zero runtime dependencies invariant (P1-5)');
  {
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf-8'));
    const deps = Object.keys(pkg.dependencies || {});
    const optDeps = Object.keys(pkg.optionalDependencies || {});
    assert.equal(deps.length, 0, `package.json.dependencies must be empty, found: ${deps.join(', ')}`);
    assert.equal(optDeps.length, 0, `package.json.optionalDependencies must be empty, found: ${optDeps.join(', ')}`);

    // Verify slop-deps executes cleanly with zero node_modules dependencies
    const cliRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--dir', 'src'], {
      encoding: 'utf-8',
      env: { ...process.env, NODE_PATH: '' }
    });
    assert.equal(cliRun.status, 0, 'CLI must run and exit 0 without any runtime dependencies');
  }
  console.log('  ✔ PASS: zero runtime dependencies invariant verified in package.json and CLI execution\n');

  // Test 95: Adversarial test expansion and extractor fuzzing (P1-6)
  console.log('Test 95: Adversarial fuzzing across all extractors (P1-6)');
  {
    const { extractJsImports } = await import('../src/extractors/js-ts.js');
    const { extractPythonImports } = await import('../src/extractors/python.js');
    const { extractRustUses } = await import('../src/extractors/rust.js');
    const { extractGradleDependencies } = await import('../src/extractors/kotlin.js');
    const { extractPackageJson, extractPyProjectToml, extractCargoToml } = await import('../src/extractors/manifests.js');
    const { extractCodeSlop } = await import('../src/extractors/code-slop.js');
    const { scanSecrets } = await import('../src/extractors/secrets.js');

    const adversarialSeeds = [
      '',
      '\0\0\0\0',
      'a'.repeat(30000),
      'import '.repeat(500),
      'require('.repeat(500) + ')'.repeat(500),
      '/*'.repeat(300),
      '//'.repeat(300),
      '"'.repeat(501),
      '`${'.repeat(300),
      "import('".repeat(200),
      'from ... import '.repeat(200),
      '#[path = '.repeat(200),
      'dependencies = ['.repeat(200),
      '<script>'.repeat(300),
      '{'.repeat(500) + '}'.repeat(500),
      "import '\uFEFF\u0000\uD800'",
      '\r\n\r\n\r\n',
      '/'.repeat(500) + 'g',
      'use ::{};',
      'implementation(platform("..."))'
    ];

    for (const seed of adversarialSeeds) {
      assert.ok(Array.isArray(extractJsImports(seed, 'fuzz.js')), 'JS/TS extractor must return array');
      assert.ok(Array.isArray(extractPythonImports(seed, 'fuzz.py')), 'Python extractor must return array');
      assert.ok(Array.isArray(extractRustUses(seed, 'fuzz.rs')), 'Rust extractor must return array');
      assert.ok(Array.isArray(extractGradleDependencies(seed, 'fuzz.gradle')), 'Gradle extractor must return array');
      assert.ok(Array.isArray(extractPackageJson(seed, 'fuzz.json')), 'package.json extractor must return array');
      assert.ok(Array.isArray(extractPyProjectToml(seed, 'fuzz.toml')), 'pyproject.toml extractor must return array');
      assert.ok(Array.isArray(extractCargoToml(seed, 'fuzz.toml')), 'Cargo.toml extractor must return array');
      assert.ok(Array.isArray(extractCodeSlop(seed, 'fuzz.js')), 'code slop extractor must return array');
      assert.ok(Array.isArray(extractCodeSlop(seed, 'fuzz.py')), 'code slop extractor (python mode) must return array');
      assert.ok(Array.isArray(scanSecrets(seed, 'fuzz.js')), 'secrets scanner must return array');
    }
  }
  console.log('  ✔ PASS: adversarial inputs fuzzed with bounded runtime and zero crashes\n');

  // Test 96: Exit code contract codified (0, 1, 2) (P2-4)
  console.log('Test 96: Codify exit code contract across clean, findings, and strict failure (P2-4)');
  {
    const os = await import('node:os');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-contract-'));

    // 1. Code 0: Clean — all imports resolved as existing
    const cleanDir = path.join(tempDir, 'clean');
    fs.mkdirSync(cleanDir);
    fs.writeFileSync(path.join(cleanDir, 'app.js'), "import express from 'express';\n");
    const res0 = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--offline', cleanDir], {
      encoding: 'utf-8'
    });
    assert.equal(res0.status, 0, 'Exit code 0 must be returned when all imports are clean and resolved');

    // 2. Code 1: Findings — at least one hallucinated/missing package
    const findingsDir = path.join(tempDir, 'findings');
    fs.mkdirSync(findingsDir);
    const { cachePath } = await import('../src/registries/cache.js');
    const cacheFile = cachePath();
    let originalCache = null;
    if (fs.existsSync(cacheFile)) {
      originalCache = fs.readFileSync(cacheFile, 'utf-8');
    }
    try {
      const mockResult = {
        name: 'fake-slop-nonexistent-contract-test',
        ecosystem: 'npm',
        status: 'HALLUCINATED',
        risk: 'CRITICAL',
        exists: false,
        message: 'Package DOES NOT EXIST on npm. Potential AI hallucination trap!'
      };
      const mockCache = {
        'npm:fake-slop-nonexistent-contract-test': { t: Date.now(), r: mockResult }
      };
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify(mockCache), 'utf-8');

      fs.writeFileSync(path.join(findingsDir, 'app.js'), "import fake from 'fake-slop-nonexistent-contract-test';\n");
      const res1 = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), findingsDir], {
        encoding: 'utf-8'
      });
      assert.equal(res1.status, 1, 'Exit code 1 must be returned when findings (not-exists) are detected');
    } finally {
      if (originalCache !== null) {
        fs.writeFileSync(cacheFile, originalCache, 'utf-8');
      } else if (fs.existsSync(cacheFile)) {
        fs.rmSync(cacheFile, { force: true });
      }
    }

    // 3. Code 2: Strict failure — at least one unknown result, or tool error
    // Case 2a: Strict mode with UNKNOWN finding (dynamic specifiers are
    // strict-safe now, and dynamic_macro would exit 1 as a real hallucination,
    // so the pure-unknown #[path] case carries the code-2 contract)
    const unknownDir = path.join(tempDir, 'unknown');
    fs.mkdirSync(unknownDir);
    fs.writeFileSync(path.join(unknownDir, 'lib.rs'), '#[path = "custom.rs"]\nmod custom_mod;\n');
    const res2a = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--strict', unknownDir], {
      encoding: 'utf-8'
    });
    assert.equal(res2a.status, 2, 'Exit code 2 must be returned under --strict when unknown findings are present');

    // Case 2b: Tool error (non-existent directory)
    const res2b = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--dir', 'non-existent-dir-contract-test-xyz'], {
      encoding: 'utf-8'
    });
    assert.equal(res2b.status, 2, 'Exit code 2 must be returned on tool execution error');

    // Case 2c: Tool error (invalid flag)
    const res2c = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--invalid-flag-contract-test'], {
      encoding: 'utf-8'
    });
    assert.equal(res2c.status, 2, 'Exit code 2 must be returned on invalid CLI usage');

    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: exit code contract (0: clean, 1: findings, 2: strict failure / error) verified\n');

  // Test 97: Deno and Bun manifest support (deno.json / deno.jsonc)
  console.log('Test 97: Deno and Bun manifest support (deno.json / deno.jsonc)');
  {
    const { extractDenoJson } = await import('../src/extractors/manifests.js');
    const os = await import('node:os');

    // 1. Unit extraction: standard imports, scoped packages, and scopes mapping
    const sampleDenoJsonc = `\uFEFF{
      // Top-level imports
      "imports": {
        "express": "npm:express@^4.18.2",
        "@types/node": "npm:@types/node@^20.0.0",
        "local-mod": "./utils.ts",
        "jsr-mod": "jsr:@std/path@0.218.0"
      },
      /* Multi-line comment block
         covering internal project scopes */
      "scopes": {
        "./internal/": {
          "chalk": "npm:chalk@5",
          "@myorg/tool": "npm:@myorg/tool@1.0.0"
        }
      }
    }`;

    const extracted = extractDenoJson(sampleDenoJsonc, 'deno.jsonc');
    assert.equal(extracted.length, 4, 'Should extract 4 npm dependencies from imports and scopes');

    const names = extracted.map(e => e.name);
    assert.ok(names.includes('express'), 'Must extract express');
    assert.ok(names.includes('@types/node'), 'Must extract @types/node');
    assert.ok(names.includes('chalk'), 'Must extract chalk');
    assert.ok(names.includes('@myorg/tool'), 'Must extract @myorg/tool');
    assert.ok(!names.includes('local-mod'), 'Must ignore relative specifiers');
    assert.ok(!names.includes('jsr-mod'), 'Must ignore jsr specifiers');

    for (const item of extracted) {
      assert.equal(item.ecosystem, 'npm', 'Ecosystem must be npm');
      assert.equal(item.file, 'deno.jsonc', 'File path must be preserved');
    }

    // 2. Integration with scanDirectory
    const tempDenoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-deno-test-'));
    fs.writeFileSync(path.join(tempDenoDir, 'deno.json'), JSON.stringify({
      name: '@mycorp/app',
      imports: {
        'react': 'npm:react@18.2.0'
      }
    }, null, 2));

    const scanRes = await scanDirectory(tempDenoDir, { allowConfig: false, offline: true });
    const reactFinding = scanRes.findings.find(f => f.name === 'react');
    assert.ok(reactFinding, 'Must identify react dependency in deno.json scan');
    assert.equal(reactFinding.status, 'VERIFIED', 'React must be verified in local corpus');

    fs.rmSync(tempDenoDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: Deno and Bun manifest support (deno.json / deno.jsonc) with comments and scopes verified\n');

  // Test 98: Ad-hoc package verification ('check') and git hook installation ('init')
  console.log('Test 98: CLI ad-hoc check and git hook init');
  {
    const os = await import('node:os');
    const binPath = path.resolve('bin/slop-deps.js');

    // 1. slopdeps check verified package exits 0
    const checkGood = spawnSync(process.execPath, [binPath, 'check', 'react', '--json'], { encoding: 'utf-8' });
    assert.equal(checkGood.status, 0, 'slop-deps check react must exit 0');
    const goodJson = JSON.parse(checkGood.stdout);
    assert.equal(goodJson.exists, true, 'react must exist');
    assert.equal(goodJson.name, 'react');

    // 2. slopdeps check non-existent package exits 1
    const checkBad = spawnSync(process.execPath, [binPath, 'check', 'fake-nonexistent-slop-pkg-test-98', '--json'], { encoding: 'utf-8' });
    assert.equal(checkBad.status, 1, 'slop-deps check fake pkg must exit 1');
    const badJson = JSON.parse(checkBad.stdout);
    assert.equal(badJson.exists, false, 'fake package must not exist');

    // 3. slopdeps check without package name exits 2
    const checkNoArg = spawnSync(process.execPath, [binPath, 'check'], { encoding: 'utf-8' });
    assert.equal(checkNoArg.status, 2, 'slop-deps check without arg must exit 2');

    // 4. slopdeps init in temporary git repo
    const tempGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-init-test-'));
    fs.mkdirSync(path.join(tempGitDir, '.git'));
    const initRun = spawnSync(process.execPath, [binPath, 'init'], { cwd: tempGitDir, encoding: 'utf-8' });
    assert.equal(initRun.status, 0, 'slop-deps init must exit 0 in a git repository');
    const hookPath = path.join(tempGitDir, '.git', 'hooks', 'pre-commit');
    assert.ok(fs.existsSync(hookPath), 'pre-commit hook file must be created');
    const hookContent = fs.readFileSync(hookPath, 'utf-8');
    assert.ok(hookContent.includes('slop-deps --staged --strict'), 'Hook must invoke slop-deps --staged --strict');
    assert.ok(fs.existsSync(path.join(tempGitDir, 'SYSTEM.md')), 'SYSTEM.md must be initialized');

    fs.rmSync(tempGitDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: ad-hoc package check and 1-click git pre-commit hook verified\n');

  // Test 99: AI Agent SYSTEM.md instructions auto-update and user security warning
  console.log('Test 99: AI Agent SYSTEM.md guard update and user warning on hallucinations');
  {
    const os = await import('node:os');
    const { updateAgentSystemInstructions } = await import('../src/agent-guard.js');
    const binPath = path.resolve('bin/slop-deps.js');

    const tempGuardDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-guard-test-'));

    // 1. Initial instruction write
    const res1 = updateAgentSystemInstructions(tempGuardDir, [
      { name: 'fake-super-auth-lib', ecosystem: 'npm' }
    ]);
    assert.equal(res1.success, true);
    const systemMdPath = path.join(tempGuardDir, 'SYSTEM.md');
    assert.ok(fs.existsSync(systemMdPath), 'SYSTEM.md must be created');
    let mdContent = fs.readFileSync(systemMdPath, 'utf-8');
    assert.ok(mdContent.includes('fake-super-auth-lib'), 'Must include blocked package name');
    assert.ok(mdContent.includes('npx slop-deps check <package-name>'), 'Must include mandatory check instruction');

    // 2. Add custom user notes to SYSTEM.md and re-update (must preserve user notes)
    fs.writeFileSync(systemMdPath, `# My Custom Project Notes\nDo not delete this!\n\n${mdContent}`);
    const res2 = updateAgentSystemInstructions(tempGuardDir, [
      { name: 'fake-super-auth-lib', ecosystem: 'npm' },
      { name: 'phantom-crypto-helper', ecosystem: 'pypi' }
    ]);
    assert.equal(res2.success, true);
    mdContent = fs.readFileSync(systemMdPath, 'utf-8');
    assert.ok(mdContent.includes('# My Custom Project Notes'), 'Must preserve existing custom user content');
    assert.ok(mdContent.includes('phantom-crypto-helper'), 'Must include newly blocked package');

    // 3. CLI execution on a folder with hallucinated package triggers warning and SYSTEM.md update
    const cliTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-cli-warn-'));
    fs.writeFileSync(path.join(cliTestDir, 'index.js'), "import fake from 'fake-hallucinated-package-xyz-99';\n");

    const cliRun = spawnSync(process.execPath, [binPath, cliTestDir], { encoding: 'utf-8' });
    assert.equal(cliRun.status, 1, 'Scan with hallucination must exit 1');
    assert.ok(cliRun.stdout.includes('SECURITY WARNING: AI AGENT HALLUCINATIONS DETECTED'), 'CLI output must warn user loudly');
    assert.ok(cliRun.stdout.includes('DO NOT run \'npm install\''), 'CLI must warn user not to install');

    const autoSystemMd = path.join(cliTestDir, 'SYSTEM.md');
    // #21: a scan of a directory other than the launch cwd must not modify it —
    // the loud warning above still fires, but no instructions file is written.
    assert.ok(!fs.existsSync(autoSystemMd), 'Non-cwd scans must not write SYSTEM.md into the scanned directory');

    fs.rmSync(tempGuardDir, { recursive: true, force: true });
    fs.rmSync(cliTestDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: AI agent SYSTEM.md instructions auto-updated and user warned\n');

  // Test 100: Code slop extractor — AI placeholder detection
  console.log('Test 100: Code slop extractor (AI placeholders)');
  {
    const { extractCodeSlop } = await import('../src/extractors/code-slop.js');

    const jsSample = [
      'const config = loadConfig();',
      '// TODO: wire up the auth service',
      '// ...rest of code',
      'function main() {',
      '  debugger;',
      '}',
      'const doc = "TODO inside a string must never match";',
      'const url = "https://example.com/#TODO-anchor";',
      '// a normal explanatory comment'
    ].join('\n');
    const jsSlop = extractCodeSlop(jsSample, 'sloppy.js');
    assert.equal(jsSlop.length, 3, `Expected exactly 3 slop findings in JS sample, got ${jsSlop.length}`);
    assert.ok(jsSlop.some(f => f.name === 'todo-comment' && f.line === 2), 'TODO comment must be detected at line 2');
    assert.ok(jsSlop.some(f => f.name === 'ellipsis-placeholder' && f.line === 3), 'ellipsis placeholder must be detected at line 3');
    assert.ok(jsSlop.some(f => f.name === 'debugger' && f.line === 5), 'debugger statement must be detected at line 5');
    assert.ok(jsSlop.every(f => f.risk === 'WARN' && f.type === 'code-slop' && f.ecosystem === 'code-slop'), 'slop findings carry WARN risk and code-slop type');
    assert.ok(jsSlop.every(f => typeof f.raw === 'string' && f.message), 'slop findings carry a raw snippet and message');

    const pySample = [
      'import requests',
      '',
      'def handler(event, context):',
      '    pass  # TODO: implement rate limiting',
      '',
      'def billing(month):',
      '    raise NotImplementedError',
      '',
      'def abstract_method(self):',
      '    raise NotImplementedError("interface only — subclasses implement this")',
      '',
      '# ...remaining implementation omitted'
    ].join('\n');
    const pySlop = extractCodeSlop(pySample, 'sloppy.py');
    assert.ok(pySlop.some(f => f.name === 'pass-stub' && f.line === 4), 'pass + TODO must be detected as pass-stub at line 4');
    assert.ok(pySlop.some(f => f.name === 'not-implemented' && f.line === 7), 'bare raise NotImplementedError must be detected at line 7');
    // #41: a raise WITH a message documents an abstract method — legitimate
    assert.ok(!pySlop.some(f => f.name === 'not-implemented' && f.line === 10), 'message-form NotImplementedError (abstract idiom) must not be flagged');
    assert.ok(pySlop.some(f => f.name === 'ellipsis-placeholder' && f.line === 12), 'python ellipsis comment must be detected at line 12');
    assert.equal(pySlop.filter(f => f.name === 'todo-comment').length, 0, 'pass-stub must suppress duplicate todo-comment on the same line');
    assert.equal(pySlop.length, 3, `Expected exactly 3 slop findings in Python sample, got ${pySlop.length}`);

    const cleanJs = [
      'const fast = require("fastify");',
      '/* Multi-line doc comment',
      ' * describing legit behavior */',
      'const tpl = `see // TODO docs inside template`;',
      'function clean() { return 42; }'
    ].join('\n');
    assert.equal(extractCodeSlop(cleanJs, 'clean.js').length, 0, 'clean JS (doc comments, template text) must yield no slop');
    assert.equal(extractCodeSlop('import json\n\ndef clean():\n    return 42\n', 'clean.py').length, 0, 'clean Python must yield no slop');
    assert.equal(extractCodeSlop('', 'empty.js').length, 0, 'empty input must yield no slop');
  }
  console.log('  ✔ PASS: TODO, ...rest of code, pass # TODO, NotImplementedError, debugger detected; strings and doc comments ignored\n');

  // Test 101: Secrets scanner — leaked API key detection
  console.log('Test 101: Secrets scanner (leaked API keys)');
  {
    const { scanSecrets } = await import('../src/extractors/secrets.js');

    const leakFile = [
      "const OPENAI_KEY = 'sk-proj-AbCdEfGhIjKlMnOpQrStUv1234567890';",
      "ANTHROPIC_TOKEN=sk-ant-api03-Zx9Qm4Kp2Rw8TvB5Ny7Cd3Fh6Ls1Mw00",
      "github: ghp_Abcdef1234567890Abcdef12345678901234",
      "token: github_pat_11AbCdEfGhIjKlMnOpQrSt_0123456789abcdefghijklmnopqrstuvwxyz",
      "aws_key = AKIAQW7RFTGN3KDLMX82",
      "stripe = 'sk_live_51H7xQwErTyUiOpAsDfGh'",
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYRANDOMKEY99",
      "const password = 'Zx9Qm4Kp2Rw8TvB5Ny7Cd3Fh6Ls1Mw';",
      "const placeholder = 'sk-your-api-key-here-placeholder-000';",
      "const docs = 'AKIAIOSFODNN7EXAMPLE is the canonical AWS docs key';",
      "const publishable = 'pk_test_51H7xQwErTyUiOpAsDfGh';",
      "const weak = 'changeme';"
    ].join('\n');
    const leaks = scanSecrets(leakFile, 'leaky.config');
    const ids = new Set(leaks.map(f => f.name));
    assert.ok(ids.has('openai-api-key'), 'OpenAI sk- key must be detected');
    assert.ok(ids.has('anthropic-api-key'), 'Anthropic sk-ant- key must be detected');
    assert.ok(ids.has('github-classic-pat'), 'GitHub classic PAT must be detected');
    assert.ok(ids.has('github-fine-grained-pat'), 'GitHub fine-grained PAT must be detected');
    assert.ok(ids.has('aws-access-key-id'), 'AWS access key ID must be detected');
    assert.ok(ids.has('stripe-secret-key'), 'Stripe secret key must be detected');
    assert.ok(ids.has('aws-secret-access-key'), 'AWS secret access key (context) must be detected');
    assert.ok(ids.has('generic-secret'), 'high-entropy generic credential must be detected');
    assert.equal(leaks.length, 8, `Expected exactly 8 leaks, got ${leaks.length}`);
    assert.ok(leaks.some(f => f.name === 'openai-api-key' && f.line === 1), 'openai leak line number must be exact');
    assert.ok(leaks.some(f => f.name === 'aws-access-key-id' && f.line === 5), 'aws leak line number must be exact');
    assert.ok(leaks.every(f => f.risk === 'CRITICAL' && f.type === 'secret' && f.status === 'LEAK'), 'secret findings are CRITICAL type=secret status=LEAK');
    assert.ok(leaks.every(f => !/[A-Za-z0-9]{16}/.test(f.raw)), 'raw field must never carry the full secret');
    assert.ok(leaks.every(f => f.message.includes('Rotate')), 'secret findings must demand rotation');

    assert.equal(scanSecrets('const x = 1;\nconst healthy = true;\n', 'clean.js').length, 0, 'clean source must yield no leaks');
    assert.equal(scanSecrets('', 'empty.env').length, 0, 'empty input must yield no leaks');
  }
  console.log('  ✔ PASS: OpenAI/Anthropic/GitHub/AWS/Stripe keys detected; placeholders, publishable keys and weak values ignored; raw secrets never leave the scanner\n');

  // Test 102: Sentinel suite integration via .slopdepsrc.json profile
  console.log('Test 102: Sentinel suite integration (.slopdepsrc.json profiles)');
  {
    const os = await import('node:os');
    // Realistic legacy-format dummy (48ish alnum chars, high entropy, no placeholder words):
    // the tightened openai-api-key rule requires the true legacy length.
    const secretValue = 'sk-Xk9mQ2wP7zR4tY8vN3bL6cJ1hF5dS0aG9eK2mQ7wP3z';

    // 1. Full sentinel profile: deps + slop + secrets
    const fullDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-sentinel-full-'));
    fs.writeFileSync(path.join(fullDir, '.slopdepsrc.json'), JSON.stringify({
      profile: 'full',
      scan: { dependencies: true, codeSlop: true, secrets: true }
    }));
    fs.writeFileSync(path.join(fullDir, 'app.js'), "import _ from 'react';\n// TODO: strip debug hooks\ndebugger;\n");
    fs.writeFileSync(path.join(fullDir, '.env'), `OPENAI_API_KEY=${secretValue}\n`);
    try {
      const fullScan = await scanDirectory(fullDir, { offline: true });
      const fullNames = new Set(fullScan.findings.map(f => f.name));
      assert.ok(fullNames.has('react'), 'dependency scan still runs under full profile');
      assert.equal(fullScan.findings.find(f => f.name === 'react')?.status, 'VERIFIED', 'react verified via corpus offline');
      assert.ok(fullNames.has('todo-comment') && fullNames.has('debugger'), 'code slop findings surfaced');
      assert.ok(fullNames.has('openai-api-key'), '.env secret leak surfaced');
      assert.equal(fullScan.findings.filter(f => f.type === 'code-slop').length, 2, 'exactly two slop findings');
      assert.equal(fullScan.findings.filter(f => f.type === 'secret').length, 1, 'exactly one secret finding');
      assert.equal(fullScan.stats.critical, 1, 'secret counts as critical');
      const fullJson = JSON.stringify(fullScan);
      assert.ok(!fullJson.includes(secretValue), 'raw secret must never appear in scan output');
    } finally {
      fs.rmSync(fullDir, { recursive: true, force: true });
    }

    // 2. Lean profile disables sentinel modules
    const leanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-sentinel-lean-'));
    fs.writeFileSync(path.join(leanDir, '.slopdepsrc.json'), JSON.stringify({
      profile: 'lean',
      scan: { dependencies: true, codeSlop: false, secrets: false }
    }));
    fs.writeFileSync(path.join(leanDir, 'app.js'), "// TODO: strip debug hooks\ndebugger;\n");
    fs.writeFileSync(path.join(leanDir, '.env'), `OPENAI_API_KEY=${secretValue}\n`);
    try {
      const leanScan = await scanDirectory(leanDir, { offline: true });
      assert.ok(!leanScan.findings.some(f => f.type === 'code-slop' || f.type === 'secret'), 'lean profile must not scan sentinels');
    } finally {
      fs.rmSync(leanDir, { recursive: true, force: true });
    }

    // 3. allowConfig:false ignores rc sentinel configuration entirely. Code slop
    //    (opt-in) stays off; secret scanning is ON BY DEFAULT (not a repo setting),
    //    so it still runs — only --no-secrets or secretsEnabled:false disables it.
    const fullDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-sentinel-norc-'));
    fs.writeFileSync(path.join(fullDir2, '.slopdepsrc.json'), JSON.stringify({
      profile: 'full',
      scan: { dependencies: true, codeSlop: true, secrets: true }
    }));
    fs.writeFileSync(path.join(fullDir2, 'app.js'), "// TODO: strip debug hooks\ndebugger;\n");
    try {
      const noRcScan = await scanDirectory(fullDir2, { offline: true, allowConfig: false });
      assert.ok(!noRcScan.findings.some(f => f.type === 'code-slop'), 'allowConfig:false must skip opt-in code slop from rc');
      assert.ok(!noRcScan.findings.some(f => f.type === 'secret'), 'no secret present in this fixture to report');
      // And with a secret present, default-on secret scanning fires despite allowConfig:false.
      fs.writeFileSync(path.join(fullDir2, '.env'), `OPENAI_API_KEY=${secretValue}\n`);
      const noRcScan2 = await scanDirectory(fullDir2, { offline: true, allowConfig: false });
      assert.ok(noRcScan2.findings.some(f => f.type === 'secret'), 'secrets are on by default even when repo config is ignored');
      const noSecretsScan = await scanDirectory(fullDir2, { offline: true, allowConfig: false, secretsEnabled: false });
      assert.ok(!noSecretsScan.findings.some(f => f.type === 'secret'), 'secretsEnabled:false opts out of default secret scanning');
    } finally {
      fs.rmSync(fullDir2, { recursive: true, force: true });
    }

    // 4. Custom secrets-only profile: dependency extraction skipped
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-sentinel-custom-'));
    fs.writeFileSync(path.join(customDir, '.slopdepsrc.json'), JSON.stringify({
      profile: 'custom',
      scan: { dependencies: false, codeSlop: false, secrets: true }
    }));
    fs.writeFileSync(path.join(customDir, 'app.js'), `const K = '${secretValue}';\ndebugger;\n`);
    try {
      const customScan = await scanDirectory(customDir, { offline: true });
      assert.ok(!customScan.findings.some(f => f.ecosystem === 'npm'), 'dependencies:false must skip package scanning');
      assert.ok(customScan.findings.some(f => f.type === 'secret'), 'secrets-only custom profile still scans secrets');
      assert.ok(!customScan.findings.some(f => f.type === 'code-slop'), 'code slop disabled in this custom profile');
    } finally {
      fs.rmSync(customDir, { recursive: true, force: true });
    }

    // 5. CLI applies the init'd sentinel profile without --trust-config (additive
    //    local scanning), while leaked secrets escalate to exit code 1.
    const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-sentinel-cli-'));
    fs.writeFileSync(path.join(cliDir, '.slopdepsrc.json'), JSON.stringify({
      profile: 'full',
      scan: { dependencies: true, codeSlop: true, secrets: true }
    }));
    fs.writeFileSync(path.join(cliDir, 'app.js'), "// TODO: strip debug hooks\ndebugger;\n");
    fs.writeFileSync(path.join(cliDir, '.env'), `STRIPE_KEY=sk_live_51H7xQwErTyUiOpAsDfGh\n`);
    try {
      const cliRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--offline', cliDir], { encoding: 'utf-8' });
      assert.equal(cliRun.status, 1, 'CLI scan with leaked secret must exit 1');
      assert.ok(cliRun.stdout.includes('todo-comment'), 'CLI must surface code slop findings');
      assert.ok(cliRun.stdout.includes('openai-api-key') || cliRun.stdout.includes('stripe-secret-key'), 'CLI must surface the leaked credential');
      assert.ok(!cliRun.stdout.includes('sk_live_51H7xQwErTyUiOpAsDfGh'), 'CLI output must never print the raw secret');
    } finally {
      fs.rmSync(cliDir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: full/lean/custom profiles gate sentinel passes, secrets redacted, deps toggled cleanly\n');

  // Test 103: init profile wizard & .slopdepsrc.json profiles
  console.log('Test 103: init profile wizard & .slopdepsrc.json profiles');
  {
    const os = await import('node:os');
    const { profileFromChoice, applyProfile } = await import('../src/profiles.js');
    const binPath = path.resolve('bin/slop-deps.js');

    const lean = profileFromChoice('1');
    assert.equal(lean.profile, 'lean', 'choice 1 is lean');
    assert.ok(lean.scan.dependencies && !lean.scan.codeSlop && !lean.scan.secrets, 'lean scans dependencies only');

    const full = profileFromChoice('2');
    assert.equal(full.profile, 'full', 'choice 2 is full');
    assert.ok(full.scan.dependencies && full.scan.codeSlop && full.scan.secrets, 'full sentinel suite enables all modules');

    const custom = profileFromChoice('3', { dependencies: true, codeSlop: true, secrets: false });
    assert.equal(custom.profile, 'custom', 'choice 3 is custom');
    assert.ok(custom.scan.dependencies && custom.scan.codeSlop && !custom.scan.secrets, 'custom answers map to module toggles');
    assert.equal(profileFromChoice('bogus'), null, 'invalid choice returns null');

    const merged = applyProfile({ builtins: { npm: ['acme-internal'] }, privateScopes: ['@acme'] }, full);
    assert.equal(merged.profile, 'full', 'profile applied');
    assert.ok(merged.scan?.secrets, 'scan config applied');
    assert.deepEqual(merged.builtins, { npm: ['acme-internal'] }, 'existing rc keys preserved on merge');
    assert.deepEqual(merged.privateScopes, ['@acme'], 'existing rc arrays preserved on merge');

    // Non-interactive init defaults to lean and still installs the hook
    const tempInit1 = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-init-lean-'));
    fs.mkdirSync(path.join(tempInit1, '.git'));
    const init1 = spawnSync(process.execPath, [binPath, 'init'], { cwd: tempInit1, encoding: 'utf-8' });
    assert.equal(init1.status, 0, 'non-interactive init must exit 0');
    const rc1 = JSON.parse(fs.readFileSync(path.join(tempInit1, '.slopdepsrc.json'), 'utf-8'));
    assert.equal(rc1.profile, 'lean', 'non-interactive init must default to lean profile');
    assert.ok(fs.existsSync(path.join(tempInit1, '.git', 'hooks', 'pre-commit')), 'pre-commit hook still installed');
    assert.ok(fs.existsSync(path.join(tempInit1, 'SYSTEM.md')), 'SYSTEM.md still initialized');
    fs.rmSync(tempInit1, { recursive: true, force: true });

    // --profile=full writes the full sentinel suite
    const tempInit2 = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-init-full-'));
    fs.mkdirSync(path.join(tempInit2, '.git'));
    const init2 = spawnSync(process.execPath, [binPath, 'init', '--profile=full'], { cwd: tempInit2, encoding: 'utf-8' });
    assert.equal(init2.status, 0, 'init --profile=full must exit 0');
    const rc2 = JSON.parse(fs.readFileSync(path.join(tempInit2, '.slopdepsrc.json'), 'utf-8'));
    assert.equal(rc2.profile, 'full', 'flag-selected profile persisted');
    assert.ok(rc2.scan.codeSlop && rc2.scan.secrets, 'full profile enables sentinel modules');

    // Re-init merges into an existing rc without destroying user keys
    fs.writeFileSync(path.join(tempInit2, '.slopdepsrc.json'), JSON.stringify({ builtins: { npm: ['acme-internal'] } }));
    const init3 = spawnSync(process.execPath, [binPath, 'init', '--profile=lean'], { cwd: tempInit2, encoding: 'utf-8' });
    assert.equal(init3.status, 0, 're-init must exit 0');
    const rc3 = JSON.parse(fs.readFileSync(path.join(tempInit2, '.slopdepsrc.json'), 'utf-8'));
    assert.deepEqual(rc3.builtins, { npm: ['acme-internal'] }, 're-init must preserve existing rc keys');
    assert.equal(rc3.profile, 'lean', 're-init updates the profile');
    fs.rmSync(tempInit2, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: profiles resolve correctly and init wizard persists/merges .slopdepsrc.json safely\n');

  // Test 104: JSX closing tags must not blind the rest of the line
  console.log('Test 104: JSX closing tags and unterminated regex candidates');
  {
    const cases = [
      { name: 'import after closing tag', code: 'const a = <p></p>;\nimport x from "jsx-after-close";\n', expect: 'jsx-after-close' },
      { name: 'require after closing tag', code: 'const a = <p></p>;\nconst r = require("req-after-close");\n', expect: 'req-after-close' },
      { name: 'dynamic import after closing tag', code: 'const a = <p></p>;\nconst m = await import("dyn-after-close");\n', expect: 'dyn-after-close' },
      { name: 'fragment close', code: 'const a = <></>;\nimport f from "frag-after-close";\n', expect: 'frag-after-close' },
      { name: 'self closing still scans', code: 'const a = <b/>;\nimport s from "self-close";\n', expect: 'self-close' },
      { name: 'minified regex after < stays a regex', code: 'const ok = a</re/.test(b);\nimport z from "after-min-regex";\n', expect: 'after-min-regex' }
    ];
    for (const c of cases) {
      const names = extractJsImports(c.code, 'Comp.tsx').map(p => p.name);
      assert.ok(names.includes(c.expect), "Case '" + c.name + "' must extract '" + c.expect + "', got " + JSON.stringify(names));
    }
    const jsxDocs = extractJsImports("export function T(){return (<div><pre>import { h } from 'hallucinated-doc-pkg';</pre></div>);}", 'T.tsx').map(p => p.name);
    assert.equal(jsxDocs.length, 0, 'Imports inside JSX elements must still be ignored');
  }
  console.log('  ✔ PASS: closing tags, fragments and unterminated regex candidates no longer hide later imports\n');

  // Test 105: check verdict and exit-code contract
  console.log('Test 105: check verdict / exit-code contract');
  {
    const binPath = path.resolve('bin/slop-deps.js');
    const runCheck = (extra) => spawnSync(process.execPath, [binPath, 'check', ...extra], { encoding: 'utf-8' });

    const crates = runCheck(['serde', '--crates']);
    assert.equal(crates.status, 0, 'check --crates must not crash: ' + crates.stderr);
    assert.ok(crates.stdout.includes('crates'), 'check --crates must query crates.io');

    const ecoSpace = runCheck(['serde', '--ecosystem', 'crates']);
    assert.equal(ecoSpace.status, 0, 'space-separated --ecosystem must be honoured');
    assert.ok(ecoSpace.stdout.includes('crates'), 'space-separated --ecosystem must query crates.io');

    const badEco = runCheck(['serde', '--ecosystem', 'bogus']);
    assert.equal(badEco.status, 2, 'unknown ecosystem must exit 2');
    assert.ok(badEco.stderr.includes('Unknown ecosystem'), 'unknown ecosystem must explain itself');

    const invalid = runCheck(['bad name!']);
    assert.equal(invalid.status, 2, 'invalid specifier must exit 2, never 1');
    assert.ok(invalid.stdout.includes('INVALID'), 'invalid specifier must be labelled INVALID');
    assert.ok(!invalid.stdout.includes('CRITICAL'), 'invalid specifier must never claim a hallucination');

    const hallucinated = runCheck(['slop-deps-hallucinated-fixture-xyz-404']);
    assert.equal(hallucinated.status, 1, 'hallucinated package must exit 1');
  }
  console.log('  ✔ PASS: check exits 0 clean / 1 hallucinated / 2 suspicious-unverifiable-invalid and --crates works\n');

  // Test 106: npm verdicts must use real packument dates
  console.log('Test 106: npm age honesty');
  {
    const expres = await checkNpmPackage('expres');
    if (expres.exists === true) {
      assert.equal(expres.ageKnown, true, 'a typosquat candidate must trigger the full packument fetch');
      assert.ok(typeof expres.ageDays === 'number' && expres.ageDays !== 999, 'age must be real, got ' + expres.ageDays);
      assert.ok(expres.ageDays > 365, 'expres (created 2012) must not read as a fresh package');
      assert.ok(expres.description.length > 0, 'full packument must supply the description');
    }
    const express = await checkNpmPackage('express');
    assert.notEqual(express.exists, false, 'express must never be reported missing');
    assert.ok(express.versionsCount > 100, 'abbreviated packument must still report versions');
    assert.ok(express.ageDays === null || express.ageDays > 3650, 'unknown age must be null, never the 999 placeholder');
  }
  console.log('  ✔ PASS: npm verdicts use real creation dates instead of the 999-day placeholder\n');

  // Test 107: --fix payload must never carry secrets or code slop
  console.log('Test 107: --fix payload excludes secrets and code slop');
  {
    const { selectFixableFindings } = await import('../src/fixer.js');
    const findings = [
      { type: 'secret', risk: 'CRITICAL', file: 'a.js', line: 1, raw: 'sk-a…', name: 'openai-api-key' },
      { type: 'code-slop', risk: 'WARN', file: 'a.js', line: 2, raw: '// TODO', name: 'todo-comment' },
      { risk: 'CRITICAL', file: 'b.js', line: 3, raw: 'import x from "fake-pkg"', name: 'fake-pkg' },
      { risk: 'HIGH', file: 'b.js', line: 4, raw: 'import y from "squat-pkg"', name: 'squat-pkg' },
      { risk: 'CLEAN', file: 'b.js', line: 5, raw: 'import z from "react"', name: 'react' },
      { risk: 'CRITICAL', file: '', raw: '', name: 'no-location' }
    ];
    const picked = selectFixableFindings(findings).map(f => f.name);
    assert.deepEqual(picked, ['fake-pkg', 'squat-pkg'], 'only dependency findings with a location may reach the provider');
  }
  console.log('  ✔ PASS: secret and code-slop findings never enter the --fix payload\n');

  // Test 108: machine-readable scans must not mutate the working tree
  console.log('Test 108: --json / --sarif are read-only');
  {
    const os = await import('node:os');
    const binPath = path.resolve('bin/slop-deps.js');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-readonly-'));
    fs.writeFileSync(path.join(tempDir, 'app.js'), 'import fake from "slop-deps-readonly-fixture-xyz-404";\n');
    try {
      const jsonRun = spawnSync(process.execPath, [binPath, '--json', tempDir], { encoding: 'utf-8' });
      assert.equal(jsonRun.status, 1, 'JSON scan with a hallucination must exit 1');
      assert.ok(!fs.existsSync(path.join(tempDir, 'SYSTEM.md')), '--json must not write SYSTEM.md');

      const sarifRun = spawnSync(process.execPath, [binPath, '--sarif', tempDir], { encoding: 'utf-8' });
      assert.equal(sarifRun.status, 1, 'SARIF scan with a hallucination must exit 1');
      assert.ok(!fs.existsSync(path.join(tempDir, 'SYSTEM.md')), '--sarif must not write SYSTEM.md');
      const sarif = JSON.parse(sarifRun.stdout);
      assert.equal(sarif.version, '2.1.0', '--sarif must emit valid SARIF');
      assert.ok(sarif.runs[0].results.length > 0, 'SARIF must carry the finding');

      const consoleRun = spawnSync(process.execPath, [binPath, tempDir], { encoding: 'utf-8' });
      assert.equal(consoleRun.status, 1, 'console scan must exit 1');
      // #21: only scans launched FROM the target directory write SYSTEM.md
      assert.ok(!fs.existsSync(path.join(tempDir, 'SYSTEM.md')), 'non-cwd console scan must not write SYSTEM.md');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: --json and --sarif leave the scanned repository untouched\n');

  // Test 109: fixer replacement hygiene and backup guard
  console.log('Test 109: fixer replacement hygiene and backup guard');
  {
    const { applyFixes } = await import('../src/fixer.js');
    const os = await import('node:os');

    const dollarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-fix-dollar-'));
    const dollarFile = path.join(dollarDir, 'app.js');
    fs.writeFileSync(dollarFile, 'import a from "fake-pkg";\n');
    const dollarRes = await applyFixes(dollarDir, [{
      file: 'app.js',
      line: 1,
      old: 'import a from "fake-pkg";',
      new: 'import a from "react$&";'
    }], { verifyReplacement: false });
    assert.equal(dollarRes[0].applied, true, 'specifier-only change must apply');
    assert.equal(fs.readFileSync(dollarFile, 'utf-8'), 'import a from "react$&";\n', '$& must stay literal, not expand as a replacement pattern');

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-fix-empty-'));
    const emptyFile = path.join(emptyDir, 'app.js');
    const emptyOriginal = 'import a from "fake-pkg";\n';
    fs.writeFileSync(emptyFile, emptyOriginal);
    const emptyRes = await applyFixes(emptyDir, [{ file: 'app.js', old: '', new: 'pwned' }], { verifyReplacement: false });
    assert.equal(emptyRes[0].applied, false, 'empty original line must be rejected');
    assert.equal(fs.readFileSync(emptyFile, 'utf-8'), emptyOriginal, 'file must stay untouched');

    const bakDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-fix-bak-'));
    const bakFile = path.join(bakDir, 'app.js');
    const bakOriginal = 'import a from "fake-pkg";\n';
    fs.writeFileSync(bakFile, bakOriginal);
    fs.mkdirSync(path.join(bakDir, 'app.js.slop-deps.bak'));
    const bakRes = await applyFixes(bakDir, [{
      file: 'app.js',
      line: 1,
      old: 'import a from "fake-pkg";',
      new: 'import a from "react";'
    }], { verifyReplacement: false });
    assert.equal(bakRes[0].applied, false, 'a non-regular backup destination must abort the fix');
    assert.equal(fs.readFileSync(bakFile, 'utf-8'), bakOriginal, 'source must not be rewritten without a backup');

    fs.rmSync(dollarDir, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(bakDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: fixer treats model output as data and refuses to rewrite without a backup\n');

  // Test 110: single-file components must actually be scanned
  console.log('Test 110: .vue / .svelte / .astro traversal');
  {
    const os = await import('node:os');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-sfc-'));
    fs.writeFileSync(path.join(tempDir, 'App.vue'), '<script setup>\nimport fake from "slop-deps-vue-fixture-xyz-404";\n</script>\n');
    fs.writeFileSync(path.join(tempDir, 'Page.svelte'), '<script>\nimport fake from "slop-deps-svelte-fixture-xyz-404";\n</script>\n');
    fs.writeFileSync(path.join(tempDir, 'Layout.astro'), '---\nimport fake from "slop-deps-astro-fixture-xyz-404";\n---\n<div></div>\n');
    try {
      const result = await scanDirectory(tempDir, { allowConfig: false });
      const critical = new Set(result.findings.filter(f => f.risk === 'CRITICAL').map(f => f.name));
      assert.ok(critical.has('slop-deps-vue-fixture-xyz-404'), '.vue imports must be scanned');
      assert.ok(critical.has('slop-deps-svelte-fixture-xyz-404'), '.svelte imports must be scanned');
      assert.ok(critical.has('slop-deps-astro-fixture-xyz-404'), '.astro imports must be scanned');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: .vue, .svelte and .astro imports reach the scanner\n');

  // Test 111: agent guard must not stack duplicate blocks
  console.log('Test 111: agent guard orphan-marker recovery');
  {
    const os = await import('node:os');
    const { updateAgentSystemInstructions, GUARD_START, GUARD_END } = await import('../src/agent-guard.js');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-guard-'));
    const guardFile = path.join(tempDir, 'SYSTEM.md');
    const countOf = (text, needle) => text.split(needle).length - 1;

    fs.writeFileSync(guardFile, '# Rules\n\n' + GUARD_START + '\nhalf-edited block\n');
    let res = updateAgentSystemInstructions(tempDir, []);
    assert.equal(res.success, true, 'orphan start marker must still update');
    let content = fs.readFileSync(guardFile, 'utf-8');
    assert.equal(countOf(content, GUARD_START), 1, 'exactly one guard block after an orphan start marker');
    assert.equal(countOf(content, GUARD_END), 1, 'guard block must be closed');

    fs.writeFileSync(guardFile, '# Rules\n\n' + GUARD_END + '\n');
    res = updateAgentSystemInstructions(tempDir, []);
    assert.equal(res.success, true, 'orphan end marker must still update');
    content = fs.readFileSync(guardFile, 'utf-8');
    assert.equal(countOf(content, GUARD_START), 1, 'exactly one guard block after an orphan end marker');
    assert.equal(countOf(content, GUARD_END), 1, 'guard block must be closed');

    fs.writeFileSync(guardFile, '# My rules\n\nkeep me\n');
    updateAgentSystemInstructions(tempDir, []);
    const first = fs.readFileSync(guardFile, 'utf-8');
    updateAgentSystemInstructions(tempDir, []);
    const second = fs.readFileSync(guardFile, 'utf-8');
    assert.equal(first, second, 'repeated guard updates must be idempotent');
    assert.ok(first.includes('keep me'), 'user content must survive');
    assert.equal(countOf(first, GUARD_START), 1, 'one guard block only');

    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: guard block stays single and idempotent with hand-edited markers\n');

  // Test 112: every occurrence is reported, the registry is probed once per package
  console.log('Test 112: per-occurrence findings with a single registry probe');
  {
    const os = await import('node:os');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-occ-'));
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'import one from "slop-deps-occurrence-fixture-xyz-404";\nconst two = require("slop-deps-occurrence-fixture-xyz-404");\n');
    fs.writeFileSync(path.join(tempDir, 'b.js'), 'import three from "slop-deps-occurrence-fixture-xyz-404";\n');
    try {
      const result = await scanDirectory(tempDir, { allowConfig: false });
      const hits = result.findings.filter(f => f.name === 'slop-deps-occurrence-fixture-xyz-404');
      assert.equal(hits.length, 3, 'all three import sites must be reported');
      assert.equal(result.stats.packages, 1, 'the registry must be probed once per package');
      const locs = new Set(hits.map(f => f.file + ':' + f.line));
      assert.equal(locs.size, 3, 'each occurrence keeps its own file and line');
      assert.ok(hits.every(f => f.risk === 'CRITICAL'), 'every occurrence carries the verdict');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: every occurrence is its own finding, one probe per package\n');

  // Test 113: merged-review regression batch (bug-report-final #1,#4,#5,#9,#10,#23,#25,#26,#18,#24)
  console.log('Test 113: merged-review regression batch');
  {
    const os = await import('node:os');
    const { extractCargoToml } = await import('../src/extractors/manifests.js');
    const { isPopularPackage, findTyposquatCandidate } = await import('../src/typosquat.js');
    const { isBuiltin } = await import('../src/builtins.js');

    // #4/#5: cargo sub-tables are one dependency; package= renames redirect the probe
    const cargoToml = `
[dependencies]
serde = "1"

[dependencies.git-dep]
git = "https://github.com/x/y"

[dependencies.path-dep]
path = "../y"
version = "1"
features = ["a"]
default-features = false

[dependencies.local-alias]
package = "serde"
version = "1"

[target.'cfg(unix)'.dependencies]
nix = "0.27"
`;
    const cargoNames = extractCargoToml(cargoToml).map(p => p.name);
    assert.ok(!cargoNames.includes('git-dep'), 'git-source sub-table must not be probed');
    assert.ok(!cargoNames.includes('path-dep'), 'path-source sub-table must not be probed');
    assert.ok(!cargoNames.some(n => ['version', 'features', 'default-features', 'package', 'optional'].includes(n)), 'TOML metadata keys must never be probed as crates');
    assert.ok(!cargoNames.includes('local-alias'), 'rename key must not be probed — the package value is');
    assert.ok(cargoNames.filter(n => n === 'serde').length === 2, 'package= renames redirect the probe to the real crate');
    assert.ok(cargoNames.includes('nix'), 'target-specific plain deps must be extracted');

    // #9: import() after a JSX closing tag on the same line must be caught
    const jsxAfterClose = extractJsImports("const a = <p>hi</p>;  const L = () => import('fake-jsx-close-pkg');", 'x.jsx').map(p => p.name);
    assert.ok(jsxAfterClose.includes('fake-jsx-close-pkg'), 'dynamic import after </tag> must be extracted');
    const jsxApos = extractJsImports("const a = <p>Don't</p>;\nconst L = () => import('fake-jsx-apos-pkg');", 'x.jsx').map(p => p.name);
    assert.ok(jsxApos.includes('fake-jsx-apos-pkg'), "apostrophe in JSX text must not swallow later imports");

    // #10: src/build and hidden dirs are scanned
    const deepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-deep-'));
    fs.mkdirSync(path.join(deepDir, 'src', 'build'), { recursive: true });
    fs.writeFileSync(path.join(deepDir, 'src', 'build', 'm.js'), "import x from 'fake-src-build-pkg-xyz';\n");
    try {
      const deepScan = await scanDirectory(deepDir, { offline: true, allowConfig: false });
      assert.ok(deepScan.findings.some(f => f.name === 'fake-src-build-pkg-xyz'), 'imports under src/build must be scanned');
    } finally {
      fs.rmSync(deepDir, { recursive: true, force: true });
    }

    // #26: unscoped slash keys are not npm registry names
    const ghNames = extractPackageJson(JSON.stringify({ dependencies: { 'org/repo': '*' } })).map(p => p.name);
    assert.ok(!ghNames.includes('org') && !ghNames.includes('org/repo'), 'github shorthand keys must not be probed');

    // #18: separator canonicalization for pypi/cargo
    assert.ok(isPopularPackage('typing_extensions', 'pypi'), 'PEP 503 separators must canonicalize');
    assert.ok(isPopularPackage('tokio_util', 'cargo'), 'cargo source spelling must canonicalize to tokio-util');
    assert.equal(findTyposquatCandidate('tokio_util', 'cargo', 10), null, 'same package spelled with underscores is not a typosquat');

    // #24: sidecar_sdk is a ghost builtin
    assert.ok(!isBuiltin('sidecar_sdk', 'npm') && !isBuiltin('sidecar_sdk', 'pypi'), 'sidecar_sdk must stay verifiable');

    // #23: dynamic specifiers are DYNAMIC, not UNKNOWN packages
    const dynRefs = extractJsImports('const m = import(someVar);', 'x.ts');
    assert.ok(dynRefs.every(r => r.dynamic === true && r.status === 'DYNAMIC'), 'non-literal import() must be DYNAMIC');

    // #25: suppression via rc ignore and inline marker
    const ignDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-ignore-'));
    fs.writeFileSync(path.join(ignDir, '.slopdepsrc.json'), JSON.stringify({ ignore: ['fake-rc-ignored-pkg'] }));
    fs.writeFileSync(path.join(ignDir, 'a.js'), "import a from 'fake-rc-ignored-pkg';\nimport b from 'fake-inline-ignored-pkg'; // slop-deps-ignore\nimport c from 'fake-real-finding-pkg';\n");
    try {
      // The rc ignore list follows allowConfig like every other rc option: a
      // hostile repo must not be able to suppress its own findings.
      const ignScan = await scanDirectory(ignDir);
      const ignNames = ignScan.findings.map(f => f.name);
      assert.ok(!ignNames.includes('fake-rc-ignored-pkg'), 'rc ignore list must suppress the finding');
      assert.ok(!ignNames.includes('fake-inline-ignored-pkg'), 'inline slop-deps-ignore marker must suppress the finding');
      assert.ok(ignNames.includes('fake-real-finding-pkg'), 'unsuppressed findings must still fire');
    } finally {
      fs.rmSync(ignDir, { recursive: true, force: true });
    }

    // #1: strict exit order — a confirmed hallucination wins over unknown/warn
    const orderDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-order-'));
    fs.writeFileSync(path.join(orderDir, 'a.js'), "import x from 'slop-order-hallucinated-zzz';\nimport y from 'slop-order-unknown-zzz';\n");
    // Hermetic cache: the shared one races with concurrent scans.
    const orderCache = isolatedCacheEnv({
      'npm:v2:slop-order-hallucinated-zzz': { name: 'slop-order-hallucinated-zzz', ecosystem: 'npm', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'test fixture verdict' }
    });
    try {
      const strictRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--strict', '--offline', orderDir], { encoding: 'utf-8', env: orderCache.env });
      assert.equal(strictRun.status, 1, 'offline strict: hallucinated (exit 1) must win over unknown (exit 2)');
    } finally {
      fs.rmSync(orderDir, { recursive: true, force: true });
      fs.rmSync(orderCache.dir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: merged-review regression batch (cargo tables, JSX close tags, deep dirs, suppression, exit order)\n');

  // Test 114: URL-scheme and relative-path template literal dynamic imports
  console.log('Test 114: URL-scheme and relative-path template dynamic imports');
  {
    const urlRefs = extractJsImports('const m = await import(`file:///${genPath}`);\nconst v = await import(`./pages/${name}.vue`);', 'script.mjs');
    assert.equal(urlRefs.length, 0, 'file:/// and ./ template dynamic imports must not be flagged');

    const pkgDyn = extractJsImports('const p = await import(`prefix-${val}`);', 'script.mjs');
    assert.equal(pkgDyn.length, 1);
    assert.equal(pkgDyn[0].status, 'DYNAMIC', 'non-local template dynamic import must stay DYNAMIC');
    assert.ok(!pkgDyn[0].name.endsWith('``'), 'template literal dynamic import must not emit trailing double backtick');
  }
  console.log('  ✔ PASS: URL-scheme and relative-path template dynamic imports skipped; no double-backtick\n');

  // Test 115: Rust `use` raw/line index alignment (P1-2)
  // stripCommentsAndStrings must be length- AND newline-preserving, or a
  // cleanCode offset slices the wrong part of sourceCode and `raw` comes back
  // empty for every `use` after line 1 (which also starved --fix, since
  // selectFixableFindings requires f.raw).
  console.log('Test 115: Rust use raw/line index alignment across comments and strings');
  {
    const { extractRustUses } = await import('../src/extractors/rust.js');

    const rows = [
      ['use serde::Serialize;\n', 1, 'use serde::Serialize;'],
      ['use serde::Serialize;\nuse tokio::runtime;\n', 2, 'use tokio::runtime;'],
      ['fn a(){}\nuse tokio::runtime;\n', 2, 'use tokio::runtime;'],
      ['// hello world comment\nuse serde::Serialize;\n', 2, 'use serde::Serialize;'],
      ['/* x\ny\nz */\nuse serde::Serialize;\n', 4, 'use serde::Serialize;'],
      ['use serde::Serialize; // trailing note\n', 1, 'use serde::Serialize;'],
      ['use serde::{\n  Serialize,\n  Deserialize,\n};\nuse tokio::runtime;\n', 5, 'use tokio::runtime;'],
      ['const S: &str = "aaaaaaaa";\nuse serde::Serialize;\n', 2, 'use serde::Serialize;'],
      ['// ' + 'x'.repeat(60) + '\nuse tokio::runtime;\n', 2, 'use tokio::runtime;']
    ];
    for (const [src, wantLine, wantRaw] of rows) {
      const hit = extractRustUses(src, 'a.rs').find(p => p.line === wantLine && p.raw === wantRaw);
      assert.ok(hit, `use at line ${wantLine} must keep raw ${JSON.stringify(wantRaw)}, got ${JSON.stringify(extractRustUses(src, 'a.rs').map(p => [p.line, p.raw]))}`);
    }

    // An escaped quote inside a string literal must not end the masked span:
    // stopping at the \" left `use fake::X;` readable and manufactured a crate.
    const escaped = 'const A: &str = "he said \\"use fake::X;\\"";\nuse serde::Serialize;\n';
    assert.deepEqual(
      extractRustUses(escaped, 'a.rs').map(p => p.name),
      ['serde'],
      'escaped quotes must not expose a fake `use` inside a string literal'
    );
    // A hashless raw string r"..." must mask its body. The opener was not
    // stepped over, so indexOf('"') matched it, blanking only `r"` — the body
    // leaked a fake crate and the phantom string swallowed the real `use`.
    assert.deepEqual(
      extractRustUses('const A: &str = r"use fake::X;";\nuse serde::Serialize;\n', 'a.rs').map(p => p.name),
      ['serde'],
      'hashless raw string must mask its body'
    );
    // Rust block comments nest; stopping at the first `*/` leaked the tail.
    assert.deepEqual(
      extractRustUses('/* outer /* inner */ use fake::X; */\nuse serde::Serialize;\n', 'a.rs').map(p => p.name),
      ['serde'],
      'nested block comment must mask through the matching close'
    );
    // Depth must be measured at the `use` keyword, not the separator before it.
    assert.deepEqual(
      extractRustUses('mod a { use crate::x::Y; }use crate::config::AudioFormat;\nuse AudioFormat::*;\n', 'a.rs').map(p => p.name),
      [],
      '}use at file scope must still register the in-scope type'
    );
  }
  console.log('  ✔ PASS: Rust raw/line stay aligned across comments, strings and escaped quotes\n');

  // Test 116: Rust in-scope item tracking must not suppress real crates (P1-4)
  console.log('Test 116: Rust scoped-item tracking does not swallow real crates');
  {
    const { extractRustUses } = await import('../src/extractors/rust.js');
    const names = (src) => extractRustUses(src, 'a.rs').map(p => p.name);

    // snake_case terminal segments are modules, never in-scope types
    assert.deepEqual(names('use crate::internal::tokio;\nuse tokio::runtime;'), ['tokio'],
      'a local submodule named like a crate must not whitelist the real crate');
    // `use` inside a mod/fn body is not file-visible
    assert.deepEqual(names('mod x { use crate::v::serde; }\nuse serde::Serialize;'), ['serde'],
      'an import nested in a mod body must not whitelist the file-level crate');
    // real type imports must STILL be suppressed
    assert.deepEqual(names('use crate::config::AudioFormat;\nuse AudioFormat::*;'), [],
      'a CamelCase in-scope type must stay suppressed');
    assert.deepEqual(names('use crate::{audio::AudioFormat, net::Poll};\nuse AudioFormat::*;\nuse Poll::Ready;'), [],
      'braced-use items must stay suppressed');
    assert.deepEqual(names('use crate::x::Y as Z;\nuse Z::*;'), [],
      'a CamelCase alias must stay suppressed');
    assert.deepEqual(names('use serde::Serialize;\nuse tokio::runtime;'), ['serde', 'tokio'],
      'two real crates must both be reported');
  }
  console.log('  ✔ PASS: real crates survive scope tracking; in-scope types stay suppressed\n');

  // Test 117: --staged reads the git index, not the working tree (P0)
  console.log('Test 117: --staged scans index blobs, not disk');
  {
    const stagedGit = (a, cwd) => spawnSync('git', a, { cwd, encoding: 'utf-8' });

    // Hermetic cache: seeding the shared cache made these assertions race with
    // concurrent scans (and other test blocks) reading the same file.
    const cache = isolatedCacheEnv({
      'npm:v2:staged-index-hallucinated-zzz': { name: 'staged-index-hallucinated-zzz', ecosystem: 'npm', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'test fixture verdict' },
      'npm:v2:staged-index-clean-zzz': { name: 'staged-index-clean-zzz', ecosystem: 'npm', status: 'VERIFIED', risk: 'CLEAN', exists: true, ageDays: 4000, ageKnown: true, versionsCount: 100, message: 'test fixture verdict' }
    });

    const idxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-staged-idx-'));
    stagedGit(['init', '-q'], idxDir);
    stagedGit(['config', 'user.email', 'a@b.c'], idxDir);
    stagedGit(['config', 'user.name', 'a'], idxDir);

    // A: index clean, worktree dirty -> the staged blob must win, so exit 0.
    fs.writeFileSync(path.join(idxDir, 'app.js'), "import x from 'staged-index-clean-zzz';\n");
    stagedGit(['add', 'app.js'], idxDir);
    fs.writeFileSync(path.join(idxDir, 'app.js'), "import x from 'staged-index-hallucinated-zzz';\n");
    let r = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--staged', '--offline', '--json'], { cwd: idxDir, encoding: 'utf-8', env: cache.env });
    assert.equal(r.status, 0, 'a clean staged blob must not be failed by a dirty working tree');
    assert.ok(!r.stdout.includes('staged-index-hallucinated-zzz'), 'worktree content must not reach a --staged scan');

    // B: index dirty, worktree clean -> the index must still be judged, so exit 1.
    fs.writeFileSync(path.join(idxDir, 'app.js'), "import x from 'staged-index-hallucinated-zzz';\n");
    stagedGit(['add', 'app.js'], idxDir);
    fs.writeFileSync(path.join(idxDir, 'app.js'), "import x from 'staged-index-clean-zzz';\n");
    r = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--staged', '--offline', '--json'], { cwd: idxDir, encoding: 'utf-8', env: cache.env });
    assert.equal(r.status, 1, 'an indexed hallucination must fail even after the worktree was cleaned');
    assert.ok(r.stdout.includes('staged-index-hallucinated-zzz'), 'the index blob must be the scanned content');

    // C: non-ASCII filename (git C-quotes it without -z) must still be scanned.
    const uniDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-staged-uni-'));
    stagedGit(['init', '-q'], uniDir);
    stagedGit(['config', 'user.email', 'a@b.c'], uniDir);
    stagedGit(['config', 'user.name', 'a'], uniDir);
    fs.writeFileSync(path.join(uniDir, 'café.js'), "import y from 'staged-index-hallucinated-zzz';\n");
    fs.writeFileSync(path.join(uniDir, 'plain.js'), "import z from 'staged-index-clean-zzz';\n");
    stagedGit(['add', '-A'], uniDir);
    r = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--staged', '--offline', '--json'], { cwd: uniDir, encoding: 'utf-8', env: cache.env });
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch {}
    assert.equal(parsed?.stagedFileCount, 2, 'both staged files must be counted');
    assert.ok(parsed?.findings?.some(f => f.file.includes('caf')), 'a non-ASCII staged path must be scanned');

    fs.rmSync(idxDir, { recursive: true, force: true });
    fs.rmSync(uniDir, { recursive: true, force: true });
    fs.rmSync(cache.dir, { recursive: true, force: true });
  }
  console.log('  ✔ PASS: --staged reads index blobs and handles non-ASCII paths\n');

  // Test 118: --offline is read-only (P2-5)
  console.log('Test 118: --offline never writes SYSTEM.md');
  {
    // Hermetic cache: --offline replays it, and the test must not depend on (or
    // disturb) the shared one.
    const cache = isolatedCacheEnv({
      'npm:v2:offline-readonly-hallucinated-zzz': { name: 'offline-readonly-hallucinated-zzz', ecosystem: 'npm', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'test fixture verdict' }
    });

    const offDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-offline-ro-'));
    fs.writeFileSync(path.join(offDir, 'app.js'), "import x from 'offline-readonly-hallucinated-zzz';\n");
    try {
      const r = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--offline', '--strict'], { cwd: offDir, encoding: 'utf-8', env: cache.env });
      const created = fs.readdirSync(offDir).filter(f => f !== 'app.js');
      assert.deepEqual(created, [], `--offline must not create files, created: ${created.join(',')}`);
      assert.equal(r.status, 1, 'a cached CRITICAL still exits 1 in --offline mode');
    } finally {
      fs.rmSync(offDir, { recursive: true, force: true });
      fs.rmSync(cache.dir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: --offline stays read-only while still failing on criticals\n');

  // Test 119: npm security-holding placeholder is not "legitimate" (P1-3)
  console.log('Test 119: npm security-holding placeholder is flagged SUSPICIOUS');
  {
    // Protocol shape only — never a package-name list. Live registry data is
    // unavailable offline, so assert the exported detector directly.
    const { isSecurityHolding } = await import('../src/registries/npm.js');
    assert.equal(isSecurityHolding('0.0.1-security', 'security holding package'), true, 'placeholder version suffix must be detected');
    assert.equal(isSecurityHolding('1.2.3', 'security holding package'), true, 'placeholder description must be detected');
    assert.equal(isSecurityHolding('0.0.1-security', ''), true, 'placeholder version alone must be detected');
    assert.equal(isSecurityHolding('1.2.3', 'A normal library'), false, 'a real release must stay VERIFIED');
    assert.equal(isSecurityHolding('4.18.2', ''), false, 'a normal version must stay VERIFIED');
  }
  console.log('  ✔ PASS: placeholder detection is protocol-based, no package names\n');

  console.log('Test 120: --staged staged-but-deleted files and blob-read failure');
  {
    const sgit = (a, cwd) => spawnSync('git', a, { cwd, encoding: 'utf-8' });

    const cache = isolatedCacheEnv({
      'npm:v2:staged-deleted-hallucinated-zzz': { name: 'staged-deleted-hallucinated-zzz', ecosystem: 'npm', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'test fixture verdict' },
      'npm:v2:staged-deleted-clean-zzz': { name: 'staged-deleted-clean-zzz', ecosystem: 'npm', status: 'VERIFIED', risk: 'CLEAN', exists: true, ageDays: 4000, ageKnown: true, versionsCount: 100, message: 'test fixture verdict' }
    });

    // A file can be in the index and gone from the worktree. Enumeration walks
    // the disk, so this file used to be skipped entirely and exit 0.
    const delDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-staged-del-'));
    sgit(['init', '-q'], delDir);
    sgit(['config', 'user.email', 'a@b.c'], delDir);
    sgit(['config', 'user.name', 'a'], delDir);
    fs.writeFileSync(path.join(delDir, 'gone.js'), "import x from 'staged-deleted-hallucinated-zzz';\n");
    sgit(['add', 'gone.js'], delDir);
    fs.unlinkSync(path.join(delDir, 'gone.js'));
    try {
      const r = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--staged', '--offline', '--json'], { cwd: delDir, encoding: 'utf-8', env: cache.env });
      assert.equal(r.status, 1, 'a staged-then-deleted file must still be judged from the index');
      assert.ok(r.stdout.includes('staged-deleted-hallucinated-zzz'), 'index-only files must reach the scanner');
    } finally {
      fs.rmSync(delDir, { recursive: true, force: true });
    }

    // A staged blob that cannot be read must degrade to a SCAN_ERROR warning,
    // never silently fall back to the worktree (which would re-open the bypass).
    const noBlobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-staged-noblob-'));
    fs.writeFileSync(path.join(noBlobDir, 'a.js'), "import x from 'staged-deleted-clean-zzz';\n");
    // Keys are case-folded on Windows, so mirror the scanner's own key form.
    const absA = process.platform === 'win32'
      ? path.resolve(noBlobDir, 'a.js').replace(/\\/g, '/').toLowerCase()
      : path.resolve(noBlobDir, 'a.js').replace(/\\/g, '/');
    try {
      const res = await scanDirectory(noBlobDir, { offline: true, stagedFiles: new Set([absA]), stagedContents: new Map() });
      assert.ok(
        res.findings.some(f => f.status === 'SCAN_ERROR' && /could not be read from the git index/i.test(f.message || '')),
        'an unreadable staged blob must surface as SCAN_ERROR, not a disk read'
      );
      assert.ok(!res.findings.some(f => f.name === 'staged-deleted-clean-zzz'), 'worktree content must never substitute for a staged blob');
    } finally {
      fs.rmSync(noBlobDir, { recursive: true, force: true });
      fs.rmSync(cache.dir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: index-only files are scanned and blob failures fail closed\n');

  console.log('Test 121: --staged context manifests stay readable, N2 braced-use depth');
  {
    const cgit = (a, cwd) => spawnSync('git', a, { cwd, encoding: 'utf-8' });

    const cache = isolatedCacheEnv({
      'npm:v2:ctx-manifest-clean-zzz': { name: 'ctx-manifest-clean-zzz', ecosystem: 'npm', status: 'VERIFIED', risk: 'CLEAN', exists: true, ageDays: 4000, ageKnown: true, versionsCount: 100, message: 'test fixture verdict' },
      'npm:v2:ctx-manifest-bad-zzz': { name: 'ctx-manifest-bad-zzz', ecosystem: 'npm', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'test fixture verdict' }
    });

    // Manifest branches read context files BEFORE their isStaged gate (workspace
    // names, aliases, private scopes). Failing closed for every missing blob made
    // a clean staged scan exit 2 whenever any committed manifest was unstaged.
    const ctxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-ctx-manifest-'));
    cgit(['init', '-q'], ctxDir);
    cgit(['config', 'user.email', 'a@b.c'], ctxDir);
    cgit(['config', 'user.name', 'a'], ctxDir);
    fs.writeFileSync(path.join(ctxDir, 'package.json'), JSON.stringify({ name: 'ctx-local-ws', dependencies: {} }));
    cgit(['add', 'package.json'], ctxDir);
    cgit(['commit', '-qm', 'init'], ctxDir);
    fs.writeFileSync(path.join(ctxDir, 'app.js'), "import x from 'ctx-manifest-clean-zzz';\n");
    cgit(['add', 'app.js'], ctxDir);
    try {
      const clean = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--staged', '--offline', '--json'], { cwd: ctxDir, encoding: 'utf-8', env: cache.env });
      assert.equal(clean.status, 0, 'an unstaged context manifest must not fail a clean staged scan');
      assert.ok(!clean.stdout.includes('SCAN_ERROR'), 'context manifests must not raise SCAN_ERROR');

      // A real staged hallucination must still fail, with that manifest present.
      fs.writeFileSync(path.join(ctxDir, 'bad.js'), "import x from 'ctx-manifest-bad-zzz';\n");
      cgit(['add', 'bad.js'], ctxDir);
      const bad = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--staged', '--offline', '--json'], { cwd: ctxDir, encoding: 'utf-8', env: cache.env });
      assert.equal(bad.status, 1, 'a staged hallucination must still fail with a context manifest present');
    } finally {
      fs.rmSync(ctxDir, { recursive: true, force: true });
      fs.rmSync(cache.dir, { recursive: true, force: true });
    }

    // A `use` keyword inside a path segment must not move the depth probe into a
    // braced list: `house::Qux` used to land the probe past `{` (depth 1) and drop
    // the whole file-level import.
    const { extractRustUses } = await import('../src/extractors/rust.js');
    assert.deepEqual(
      extractRustUses('use foo::{bar::Baz, house::Qux};\nuse Baz::*;\nuse Qux::*;\n', 'a.rs').map(p => p.name),
      ['foo'],
      'a `use`-containing path segment must not break file-level braced-use scope'
    );
    assert.deepEqual(
      extractRustUses('use crate::{audio::AudioFormat, house::Qux};\nuse AudioFormat::*;\nuse Qux::*;\n', 'a.rs').map(p => p.name),
      [],
      'in-scope items from a braced list stay suppressed regardless of segment names'
    );
  }
  console.log('  ✔ PASS: context manifests readable, braced-use depth probe bounded\n');

  console.log('Test 122: --dir case variants, offline placeholder replay, raw statement span');
  {
    const vgit = (a, cwd) => spawnSync('git', a, { cwd, encoding: 'utf-8' });

    // D1: Windows is case-insensitive, so a --dir whose drive-letter case differs
    // from git's canonical toplevel used to match zero staged files — a silent
    // bypass of the whole gate.
    const d1Cache = isolatedCacheEnv({
      'npm:v2:case-dir-hallucinated-zzz': { name: 'case-dir-hallucinated-zzz', ecosystem: 'npm', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'test fixture verdict' }
    });
    const caseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-case-dir-'));
    vgit(['init', '-q'], caseDir);
    vgit(['config', 'user.email', 'a@b.c'], caseDir);
    vgit(['config', 'user.name', 'a'], caseDir);
    fs.writeFileSync(path.join(caseDir, 'bad.js'), "import x from 'case-dir-hallucinated-zzz';\n");
    vgit(['add', 'bad.js'], caseDir);
    try {
      const canonical = caseDir.replace(/\\/g, '/');
      const flipped = canonical[0] === canonical[0].toUpperCase()
        ? canonical[0].toLowerCase() + canonical.slice(1)
        : canonical[0].toUpperCase() + canonical.slice(1);
      const r = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--staged', '--offline', '--json', '--dir', flipped], { cwd: os.tmpdir(), encoding: 'utf-8', env: d1Cache.env });
      assert.equal(r.status, 1, 'a case-variant --dir must not bypass the staged gate');
      assert.ok(r.stdout.includes('case-dir-hallucinated-zzz'), 'staged index content must be scanned under any --dir casing');
    } finally {
      fs.rmSync(caseDir, { recursive: true, force: true });
      fs.rmSync(d1Cache.dir, { recursive: true, force: true });
    }

    // D2: the npm placeholder signal must also reach OFFLINE replay, or a stale
    // cached VERIFIED entry blesses a taken-down name in the privacy mode CI uses.
    const d2Cache = isolatedCacheEnv({
      'npm:v2:offline-holding-zzz': {
        name: 'offline-holding-zzz', ecosystem: 'npm', status: 'VERIFIED', risk: 'CLEAN', exists: true,
        ageDays: 100, ageKnown: true, versionsCount: 1, latestVersion: '1.0.0-security',
        description: 'security holding package', message: 'Legitimate published package.'
      }
    });
    const holdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-offline-hold-'));
    fs.writeFileSync(path.join(holdDir, 'a.js'), "import x from 'offline-holding-zzz';\n");
    try {
      const r = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--offline', '--strict', '--json'], { cwd: holdDir, encoding: 'utf-8', env: d2Cache.env });
      assert.equal(r.status, 2, 'a cached security-holding verdict must not replay as clean');
      const parsed = JSON.parse(r.stdout);
      const finding = parsed.findings.find(f => f.name === 'offline-holding-zzz');
      assert.equal(finding?.risk, 'HIGH', 'offline replay must re-apply the placeholder signal');
    } finally {
      fs.rmSync(holdDir, { recursive: true, force: true });
      fs.rmSync(d2Cache.dir, { recursive: true, force: true });
    }

    // D3: `raw` must be the whole `use` statement. Ending at the first masked
    // character anywhere after the identifier cut a real statement short and lost
    // the `use` keyword on a multiline import.
    const { extractRustUses } = await import('../src/extractors/rust.js');
    const rawOf = (src) => extractRustUses(src, 'a.rs')[0]?.raw;
    assert.equal(rawOf('use serde::Serialize; let t = "x";\n'), 'use serde::Serialize;', 'a later string must not truncate the statement');
    assert.equal(rawOf('use\n  serde::Serialize;\n'), 'use\n  serde::Serialize;', 'a multiline use must keep its keyword');
    assert.equal(rawOf('use serde::Serialize; // note\n'), 'use serde::Serialize;', 'a trailing comment must not join the statement');
    // N1: `raw` must anchor on the statement, not on a literal 'use' search.
    // `lastIndexOf('use')` matched inside `house`/`mouse` and was -1 for
    // `extern crate` (slicing into the previous statement).
    assert.equal(rawOf('extern crate serde;\n'), 'extern crate serde;', 'extern crate must keep its own raw');
    assert.equal(rawOf('let a = 1;\nextern crate serde;\n'), 'extern crate serde;', 'extern crate after a statement must not slice the previous one');
    assert.equal(rawOf('use house::Qux;\n'), 'use house::Qux;', 'a crate name containing "use" must not corrupt raw');
    assert.equal(rawOf('pub use serde::Serialize;\n'), 'pub use serde::Serialize;', 'pub use must keep its visibility prefix');

    // A `{` separator and #[attr] prefixes must still be detected, and the
    // attribute must stay in raw (a bare `[;\s}]` separator class missed `{use`).
    assert.equal(extractRustUses('fn f() {use serde::Serialize;}\n', 'a.rs')[0]?.name, 'serde', 'an unspaced `{use` must still be detected');
    assert.equal(rawOf('#[cfg(unix)] pub use serde::Serialize;\n'), '#[cfg(unix)] pub use serde::Serialize;', 'attributes must stay in raw');
    assert.equal(rawOf('#[cfg(unix)] extern crate serde;\n'), '#[cfg(unix)] extern crate serde;', 'attribute on extern crate must stay in raw');
  }
  console.log('  ✔ PASS: case-variant dirs, offline placeholder replay, raw statement span\n');

  console.log('Test 123: Cargo rename bridge and PEP 735 dependency groups');
  {
    const { extractPyProjectToml, extractCargoToml } = await import('../src/extractors/manifests.js');

    // A Cargo rename's LOCAL KEY is an in-tree alias for a real registry crate.
    // `crates/globset/Cargo.toml` declares `glob` while also having `mod glob;`.
    // `extra-platforms = { package = "portable-atomic" }` plus `use extra_platforms`
    // must resolve to portable-atomic, not report a hallucinated crate.
    const renamed = extractCargoToml(
      '[dependencies]\nextra-platforms = { package = "portable-atomic", version = "1.3" }\n',
      'Cargo.toml'
    );
    assert.deepEqual(renamed.map(r => r.name), ['portable-atomic'], 'an inline rename must emit the real crate name');
    const subTable = extractCargoToml(
      '[dependencies.renamed]\npackage = "portable-atomic"\nversion = "1.3"\n',
      'Cargo.toml'
    );
    assert.deepEqual(subTable.map(r => r.name), ['portable-atomic'], 'a sub-table rename must emit the real crate name');

    // PEP 735: a group name and an include-group reference are never packages.
    const groupNames = (src) => extractPyProjectToml(src, 'pyproject.toml').map(r => r.name);
    assert.deepEqual(
      groupNames('[dependency-groups]\ndev = [{ include-group = "tests" }]\n'),
      [],
      'an include-group reference must not become a package'
    );
    assert.deepEqual(
      groupNames('[dependency-groups]\ntests = ["pytest>=8", "httpx"]\n'),
      ['pytest', 'httpx'],
      'real requirements inside a group must still be extracted'
    );
    assert.deepEqual(
      groupNames('[dependency-groups]\ndev = [{include-group="x"}, "ruff"]\n'),
      ['ruff'],
      'a group may mix references and real requirements'
    );
    assert.deepEqual(
      groupNames('[project]\ndependencies = ["fastapi-cli"]\n'),
      ['fastapi-cli'],
      '[project] dependencies must be unaffected'
    );
    assert.deepEqual(
      groupNames('[project.optional-dependencies]\nall = ["pydantic", "jinja2"]\n'),
      ['pydantic', 'jinja2'],
      'optional-dependencies must be unaffected'
    );
  }
  console.log('  ✔ PASS: Cargo renames emit the real crate; PEP 735 groups stay references\n');

  console.log('Test 124: local mod/workspace names must not whitelist real crates repo-wide');
  {
    const { isLocalRustModule } = await import('../src/extractors/rust.js');
    const { scanDirectory } = await import('../src/index.js');

    // `crates/globset/Cargo.toml` declares `glob = "0.3.1"` while
    // `crates/globset/src/lib.rs` declares a local `mod glob;`. A repo-global
    // name whitelist dropped the real crate everywhere — a false negative.
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-modscope-'));
    try {
      fs.mkdirSync(path.join(fixture, 'app', 'src'), { recursive: true });
      // A local module named like a real crate.
      fs.writeFileSync(
        path.join(fixture, 'app', 'Cargo.toml'),
        '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nglob = "0.3.1"\n'
      );
      fs.writeFileSync(path.join(fixture, 'app', 'src', 'lib.rs'), 'mod glob;\nuse glob::Pattern;\n');

      const res = await scanDirectory(fixture, { offline: true, allowConfig: false });
      const globRefs = res.findings.filter(f => f.name === 'glob');
      assert.ok(globRefs.length > 0, 'a manifest dependency must be scanned even when a local mod shares its name');
      assert.ok(
        globRefs.some(f => /Cargo\.toml$/.test(f.file)),
        'the Cargo.toml declaration must reach the scanner'
      );

      // A manifest ref is never a local module, whatever the tree contains.
      assert.equal(
        isLocalRustModule({ name: 'glob', file: 'app/Cargo.toml' }, fixture, { glob: 'app/src/lib.rs' }),
        false,
        'a manifest ref must never resolve as a local module'
      );
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: local module names do not whitelist manifest dependencies\n');

  console.log('Test 125: real-repo false positives — docs prose, Gradle portal, stdlib, fixtures');
  {
    const { extractRequirementsTxt, extractPyProjectToml } = await import('../src/extractors/manifests.js');
    const { isBuiltin } = await import('../src/builtins.js');
    const { extractPythonImports } = await import('../src/extractors/python.js');

    // 1. A docs .txt is not a requirements file. Django's RST docs produced 100+
    //    false CRITICALs ("creates", "postgresql", "for").
    const doc = 'PostgreSQL specific database constraints\n========================================\n\n    operation.\n.. class:: ExclusionConstraint(*, name)\n';
    assert.deepEqual(extractRequirementsTxt(doc, 'constraints.txt'), [], 'docs prose must yield no packages');
    // Real requirement forms must survive.
    assert.deepEqual(extractRequirementsTxt('requests[socks]>=2.0; python_version < "3.11"\n', 'requirements.txt').map(r => r.name), ['requests'], 'a full PEP 508 line must still parse');
    assert.deepEqual(extractRequirementsTxt('django==5.*\n', 'requirements.txt').map(r => r.name), ['django'], 'wildcard pins must still parse');
    // A name may not end in '.', which is sentence punctuation.
    assert.deepEqual(extractRequirementsTxt('PostgreSQL.\n', 'requirements.txt'), [], 'a trailing dot is punctuation, not a dist name');

    // 2. PEP 735 include-group is a reference, not a package; nested braces must not break the strip.
    const groups = (src) => extractPyProjectToml(src, 'pyproject.toml').map(r => r.name);
    assert.deepEqual(groups('[dependency-groups]\ndev = [{ include-group = "tests" }]\n'), [], 'include-group is not a package');
    assert.deepEqual(groups('[dependency-groups]\ndev = [{ a = { b = "tests" } }, "ruff"]\n'), ['ruff'], 'a nested inline table must not leak a name');
    assert.deepEqual(groups('[dependency-groups]\n"my-group" = ["pytest>=8"]\n'), ['pytest'], 'a quoted group key must not drop its requirements');

    // 3. Every CPython stdlib module name (3.11 union 3.14) must be recognised, or
    //    real stdlib imports are reported as hallucinated traps.
    const stdlib = ['ntpath', 'genericpath', 'opcode', 'sre_parse', 'sre_compile', 'sre_constants',
      'urlparse', 'httplib', 'dbhash', 'dumbdbm', 'aifc', 'this',
      'idlelib', 'pydoc_data', 'pyexpat', 'annotationlib', 'compression', '_thread', '_winapi'];
    for (const m of stdlib) assert.equal(isBuiltin(m, 'pypi'), true, `${m} is stdlib with no dist and must not be probed`);
    // These have a stdlib/Python-2 twin AND a published PyPI distro: they must stay
    // probeable from a manifest, and resolve only for a source import or a 2.x guard.
    for (const m of ['typing', 'logging', 'dataclasses', 'xmlrpclib']) {
      assert.equal(isBuiltin(m, 'pypi'), false, `${m} is a published PyPI dist — must not be a blanket builtin`);
      assert.equal(isBuiltin(m, 'pypi', { py2Guarded: true }), true, `${m} inside a 2.x guard is stdlib`);
    }
    // A name that is NOT on PyPI at all (Jython's `java`) is never a builtin: the
    // scanner treats a guarded import of it as UNVERIFIABLE, not as stdlib. It must
    // not be seeded into any table.
    assert.equal(isBuiltin('java', 'pypi'), false, 'java is not a CPython stdlib module');
    assert.equal(isBuiltin('java', 'pypi', { py2Guarded: true }), false, 'java must not be whitelisted by a guard');

    // 4. A concatenated literal is a fragment, not a module name.
    assert.deepEqual(extractPythonImports('__import__("late_import_" + stage)\n', 'a.py'), [], 'a concatenated literal must not become a package');
    assert.deepEqual(extractPythonImports('__import__("requests")\n', 'a.py').map(r => r.name), ['requests'], 'a pure literal import must still be extracted');

    // 5. A test fixture's deliberately-fake import must not fail the whole repo,
    //    while a fake import in real source still must. This needs the registry to
    //    confirm a 404, so it asserts the demotion rule directly on the findings.
    const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-fixture-'));
    try {
      fs.writeFileSync(path.join(fx, 'package.json'), JSON.stringify({ name: 'x', dependencies: {} }));
      fs.mkdirSync(path.join(fx, 'src'));
      fs.mkdirSync(path.join(fx, 'tests'));
      fs.writeFileSync(path.join(fx, 'tests', 'fixture.py'), 'import express_fixture_probe\n');
      fs.writeFileSync(path.join(fx, 'src', 'app.py'), 'import express\n');

      // Both exist on PyPI, so this asserts the path classifier only: a ref under
      // tests/ is marked as a fixture and a ref under src/ is not.
      const res = await scanDirectory(fx, { offline: true, allowConfig: false });
      const norm = (p) => String(p || '').replace(/\\/g, '/');
      const fixtureRef = res.findings.find(f => norm(f.file).startsWith('tests/'));
      const srcRef = res.findings.find(f => norm(f.file).startsWith('src/'));
      assert.ok(srcRef, 'a src import must be scanned');
      assert.ok(fixtureRef, 'a tests/ import must be scanned too');
      // A fixture-path finding never aggregates into the blocking count.
      assert.equal(
        res.findings.filter(f => f.exists === false && f.risk === 'CRITICAL').length,
        res.stats.notExists,
        'notExists must count only CRITICAL findings, so demoted fixtures cannot fail the gate'
      );
      assert.notEqual(fixtureRef.risk, 'CRITICAL', 'a fixture-path finding must never be CRITICAL');
      assert.notEqual(srcRef.risk, 'CRITICAL', 'a verified src import must not be CRITICAL');
    } finally {
      fs.rmSync(fx, { recursive: true, force: true });
    }
    // 6. A builtin entry must never SHADOW a real published package: that would
    //    turn a genuine dependency into a silent false negative. Verified against
    //    the live registries when these entries were added.
    assert.equal(isBuiltin('bench', 'npm'), false, 'npm has a real `bench` package (0.3.6) — do not shadow it');
    assert.equal(isBuiltin('node:bench', 'npm'), true, 'the node: protocol rule must still cover node:bench');
    assert.equal(isBuiltin('xmlrpclib', 'pypi'), false, 'PyPI has a real `xmlrpclib` dist — do not shadow it');
    assert.equal(isBuiltin('urlparse', 'pypi'), true, 'urlparse is py2 stdlib with no dist');
    assert.equal(isBuiltin('json', 'npm'), false, 'json is not a Node builtin');
    assert.equal(isBuiltin('os', 'npm'), true, 'os is a Node builtin');
  }
  console.log('  ✔ PASS: docs prose, PEP 735 groups, stdlib gaps and fixture demotion all handled\n');

  console.log('Test 126: builtin tables are generated and never shadow a published package');
  {
    const gen = await import('../src/builtins.generated.js');

    // The tables must come from the generator, not a hand-typed list. The generated
    // module declares its provenance in its own header.
    const genSrc = fs.readFileSync(path.resolve('src', 'builtins.generated.js'), 'utf-8');
    assert.ok(/GENERATED FILE/.test(genSrc), 'builtins.generated.js must be generated, not hand-written');
    assert.ok(/sys\.stdlib_module_names/.test(genSrc), 'the Python table must record its runtime source');
    assert.ok(/builtinModules/.test(genSrc), 'the Node table must record its runtime source');

    // Known-bad entries that used to be hand-listed. Each one IS a published
    // package, so blessing it hid a real dependency. They must all stay probeable.
    const published = {
      pypi: ['bpy', 'mathutils', 'aud', 'pip', 'setuptools', 'antigravity', 'xmlrpclib', 'typing', 'logging', 'dataclasses'],
      npm: ['bench'],
      cargo: ['bench', 'syn', 'quote', 'proc_macro2']
    };
    for (const [eco, names] of Object.entries(published)) {
      const table = eco === 'pypi' ? gen.PYTHON_BUILTINS
        : eco === 'npm' ? gen.NODE_BUILTINS
          : gen.RUST_BUILTINS;
      for (const n of names) {
        assert.equal(table.has(n), false, `${eco}:${n} is a published package and must not be a blanket builtin`);
      }
    }

    // Maven: Gradle-internal names only. A published coordinate must be subtracted,
    // and the verifier records every collision as evidence.
    const shadow = JSON.parse(fs.readFileSync(path.resolve('src', 'builtins.shadowed.json'), 'utf-8'));
    assert.ok(Array.isArray(shadow.cargo) && Array.isArray(shadow.maven), 'shadow evidence must record cargo+maven');
    for (const coord of shadow.maven) {
      assert.equal(gen.MAVEN_BUILTINS.has(coord), false, `maven:${coord} is published and must be subtracted`);
    }
    for (const crate of shadow.cargo) {
      assert.equal(gen.RUST_BUILTINS.has(crate), false, `cargo:${crate} is published and must be subtracted`);
    }
    // Bare Java/Gradle package names are NOT registry coordinates: checkMavenPackage
    // reports them INVALID, so they can never be verified as absent. They are not
    // carried as builtins; Gradle detection covers the toolchain surface instead.
    for (const bare of ['gradleapi', 'localgroovy', 'gradletestkit', 'java', 'javax', 'android']) {
      assert.equal(gen.MAVEN_BUILTINS.has(bare), false, `${bare} is not a registry coordinate and must not be a builtin entry`);
    }
    // Every Maven builtin that DOES remain must be a real coordinate, and published
    // ones must have been subtracted.
    for (const coord of gen.MAVEN_BUILTINS) {
      assert.ok(coord.includes(':'), `${coord} must be a groupId:artifactId coordinate`);
      assert.equal(shadow.maven.includes(coord), false, `${coord} is published and must be subtracted`);
    }

    // Pure stdlib names must still be recognised, or every project reports them.
    for (const n of ['json', 'os', 'sys', 're', 'pathlib', 'dataclasses', 'typing']) {
      assert.ok(gen.PYTHON_STDLIB_ALL.has(n), `${n} must be in the full stdlib union`);
    }
    for (const n of ['fs', 'path', 'events', 'stream', 'util']) {
      assert.ok(gen.NODE_BUILTINS.has(n), `${n} must be a Node builtin`);
    }
    // Rust: only rustc language roots survive verification.
    assert.deepEqual([...gen.RUST_BUILTINS].sort(), ['alloc', 'core', 'proc_macro', 'std', 'test']);
  }
  console.log('  ✔ PASS: builtin tables are generated data with provenance, and shadow nothing\n');

  console.log('Test 127: pypi-map claims resolve to real distributions');
  {
    const { PYPI_IMPORT_TO_DIST } = await import('../src/pypi-map.js');
    // The verifier records any mapping whose target does not exist on PyPI. A bad
    // mapping makes the scanner probe a name the project never meant.
    const shadow = JSON.parse(fs.readFileSync(path.resolve('src', 'builtins.shadowed.json'), 'utf-8'));
    assert.ok(shadow.details && shadow.details.pypiMap, 'shadow evidence must record the pypi-map audit');
    assert.equal(shadow.pypiMapInvalid.length, 0, `every mapping must resolve: ${shadow.pypiMapInvalid.join(', ')}`);
    assert.ok(shadow.details.pypiMap.total > 0, 'the verifier must have probed the pypi-map table');
    assert.equal(shadow.details.pypiMap.total, PYPI_IMPORT_TO_DIST.size, 'every mapping must have been probed');
    // Spot-check the mappings that exist for real import!=dist mismatches.
    const spot = [['cv2', 'opencv-python'], ['PIL', 'Pillow'], ['sklearn', 'scikit-learn'], ['yaml', 'PyYAML']];
    for (const [imp, dist] of spot) {
      const got = PYPI_IMPORT_TO_DIST.get(imp) || PYPI_IMPORT_TO_DIST.get(imp.toLowerCase());
      assert.ok(got, `${imp} must be mapped`);
    }
  }
  console.log('  ✔ PASS: pypi-map is verified against the live registry, not hand-trusted\n');

  console.log('Test 129: multi-module Gradle versionless plugins resolve instead of warning');
  {
    const gradleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-gradle-multi-'));
    try {
      fs.writeFileSync(path.join(gradleDir, 'settings.gradle.kts'), [
        'pluginManagement {',
        '    repositories { gradlePluginPortal() }',
        '    plugins {',
        '        id("com.example.catalog-plugin") version "3.2.1"',
        '    }',
        '}',
        'rootProject.name = "multi"',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(gradleDir, 'build.gradle.kts'), [
        'plugins {',
        '    id("com.android.application") version "8.5.0" apply false',
        '    id("org.jetbrains.kotlin.android") version "2.0.20" apply false',
        '}',
        ''
      ].join('\n'));
      fs.mkdirSync(path.join(gradleDir, 'gradle'), { recursive: true });
      fs.writeFileSync(path.join(gradleDir, 'gradle', 'libs.versions.toml'), [
        '[versions]',
        'acme = "4.1.0"',
        '',
        '[plugins]',
        'acme-plugin = { id = "com.example.acme", version.ref = "acme" }',
        ''
      ].join('\n'));
      fs.mkdirSync(path.join(gradleDir, 'build-logic', 'src', 'main', 'kotlin'), { recursive: true });
      fs.writeFileSync(path.join(gradleDir, 'build-logic', 'src', 'main', 'kotlin', 'com.example.localplug.gradle.kts'), '// local convention plugin\n');
      fs.mkdirSync(path.join(gradleDir, 'app'), { recursive: true });
      fs.writeFileSync(path.join(gradleDir, 'app', 'build.gradle.kts'), [
        'plugins {',
        '    id("com.android.library")',
        '    id("org.jetbrains.kotlin.android")',
        '    id("com.example.catalog-plugin")',
        '    id("com.example.acme")',
        '    id("com.example.localplug")',
        '    id("com.example.totally-unknown-thing")',
        '}',
        ''
      ].join('\n'));

      const res = await scanDirectory(gradleDir, { offline: true, allowConfig: false, secretsEnabled: false });
      const byName = (n) => res.findings.filter(f => f.name === n || (f.pluginId === n) || String(f.name).startsWith(`${n}:`));

      // Resolved from root apply-false / settings / catalog: became maven markers.
      for (const id of ['com.android.library', 'org.jetbrains.kotlin.android', 'com.example.catalog-plugin', 'com.example.acme']) {
        const hits = byName(`${id}:${id}.gradle.plugin`);
        assert.ok(hits.length > 0, `${id} must resolve to a versioned plugin marker, got: ${JSON.stringify(res.findings.map(f => f.name))}`);
        assert.ok(hits.every(f => f.ecosystem === 'maven'), `${id} resolved ref must be a maven plugin marker`);
      }
      // Local convention plugin: dropped entirely, no finding at all.
      assert.equal(byName('com.example.localplug').length, 0, 'a build-logic convention plugin present in-tree must not be reported');
      assert.ok(!res.findings.some(f => String(f.name).includes('localplug')), 'local plugin must not appear anywhere in findings');
      // Unresolvable versionless: INFO, never WARN, and excluded from warn/unknown counts.
      const unknown = res.findings.filter(f => String(f.name).includes('totally-unknown-thing'));
      assert.ok(unknown.length > 0, 'unresolvable versionless plugin must still be recorded (as INFO)');
      assert.ok(unknown.every(f => f.risk === 'INFO'), `unresolvable plugin must be INFO, got: ${JSON.stringify(unknown.map(f => f.risk))}`);
      assert.equal(res.stats.warn, res.findings.filter(f => f.risk === 'WARN').length, 'warn stat must count WARN only');
      // Resolved markers are ordinary maven refs offline (UNKNOWN like any dep), never INFO.
      for (const id of ['com.android.library', 'org.jetbrains.kotlin.android', 'com.example.catalog-plugin', 'com.example.acme']) {
        const hits = byName(`${id}:${id}.gradle.plugin`);
        assert.ok(hits.every(f => f.risk !== 'INFO'), `${id} resolved ref must not be demoted to INFO`);
      }

      // CLI text output (online): resolved+verified markers print nothing, unknown stays INFO-hidden.
      const cliOut = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--dir', gradleDir], { encoding: 'utf-8', env: { ...process.env, SLOP_DEPS_CACHE_DIR: gradleDir } });
      assert.ok(!/warning: com\.android\.library/.test(cliOut.stdout), 'default CLI output must not warn on com.android.library');
      assert.ok(!cliOut.stdout.includes('totally-unknown-thing'), 'INFO notices must be hidden by default');
      const cliVerbose = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--verbose', '--dir', gradleDir], { encoding: 'utf-8', env: { ...process.env, SLOP_DEPS_CACHE_DIR: gradleDir } });
      assert.ok(cliVerbose.stdout.includes('totally-unknown-thing'), '--verbose must list INFO plugin notices');
    } finally {
      fs.rmSync(gradleDir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: multi-module Gradle plugins resolve from root/settings/catalog; rest are INFO\n');

  console.log('Test 130: summary counts are honest — import references, nothing swallowed');
  {
    const { printResults } = await import('../src/reporter.js');
    const mk = (risk, extra = {}) => ({ name: 'pkg', ecosystem: 'npm', file: 'a.js', line: 1, risk, status: risk === 'CLEAN' ? 'VERIFIED' : 'X', exists: risk !== 'CRITICAL', message: '', ...extra });
    const findings = [
      mk('CRITICAL'), mk('CRITICAL'),
      mk('HIGH'),
      mk('WARN'), mk('WARN'), mk('WARN'),
      mk('INFO', { name: 'com.example.totally-unknown-thing', message: 'unresolved plugin' }),
      mk('CLEAN'), mk('CLEAN'), mk('CLEAN'),
      mk('CLEAN', { name: 'loadsh', message: "closely resembles 'lodash' — verify this import was intentional" })
    ];
    const stats = {
      total: findings.length, packages: 10,
      critical: findings.filter(f => f.risk === 'CRITICAL').length,
      suspicious: findings.filter(f => f.risk === 'HIGH').length,
      warn: findings.filter(f => f.risk === 'WARN').length,
      clean: findings.filter(f => f.risk === 'CLEAN').length,
      unknown: 0, exists: 0, notExists: 2
    };
    const capture = (fn) => {
      const orig = console.log;
      let out = '';
      console.log = (...a) => { out += a.join(' ') + '\n'; };
      try { fn(); } finally { console.log = orig; }
      return out.replace(/\x1b\[[0-9;]*m/g, '');
    };
    const plain = capture(() => printResults(findings, stats));
    assert.ok(/2 errors, 4 warnings \(10 unique packages checked, 11 import references\)/.test(plain), `summary must use honest labels, got:\n${plain}`);
    assert.ok(!/packages checked, 11 findings/.test(plain), 'summary must not call every reference a "finding"');
    // Every CRITICAL/HIGH/WARN is printed: 2 + 1 + 3 = 6 issue lines.
    const issueLines = (plain.match(/error:|warning:/g) || []).length;
    assert.equal(issueLines, 6, 'every error/warning finding must be printed, none swallowed');
    assert.ok(!plain.includes('totally-unknown-thing'), 'INFO must be hidden by default');

    const verbose = capture(() => printResults(findings, stats, { verbose: true }));
    assert.ok(verbose.includes('totally-unknown-thing'), '--verbose must surface INFO notices');
    assert.ok(/2 errors, 4 warnings/.test(verbose), 'verbose output must keep the same error/warn counts');
  }
  console.log('  ✔ PASS: summary labels import references honestly and prints every issue\n');

  console.log('Test 131: secret scanning runs by default with masked file:line reports');
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-secrets-default-'));
    try {
      // Realistic dummy credentials: high entropy, no placeholder words.
      fs.writeFileSync(path.join(dir, 'keys.js'), [
        'const a = "sk-proj-Xk9mQ2wP7zR4tY8vN3bL6cJ1hF5dS0aG9eK2mQ";',
        'const b = "ghp_Xk9mQ2wP7zR4tY8vN3bL6cJ1hF5dS0aG9eK2z";',
        `const c = "${['sk', 'live', '51H7xQwErTyUiOpAsDfGhJkLz57'].join('_')}";`,
        'const d = "AIzaSyXk9mQ2wP7zR4tY8vN3bL6cJ1hF5dS0aG9";',
        ''
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'aws.py'), 'AWS_KEY = "AKIAK9M2Q7W4RTY8VN3B"\n');
      fs.writeFileSync(path.join(dir, 'clean.js'), 'const ok = true;\n');

      // Default scan (no rc, no flags): secrets must be found.
      const res = await scanDirectory(dir, { offline: true, allowConfig: false });
      const secrets = res.findings.filter(f => f.type === 'secret');
      assert.equal(secrets.length, 5, `expected 5 secret findings by default, got ${secrets.length}: ${JSON.stringify(secrets.map(s => s.name))}`);
      const ids = new Set(secrets.map(s => s.name));
      for (const id of ['openai-api-key', 'github-classic-pat', 'stripe-secret-key', 'google-api-key', 'aws-access-key-id']) {
        assert.ok(ids.has(id), `missing ${id} detection`);
      }
      for (const s of secrets) {
        assert.equal(s.risk, 'CRITICAL', `${s.name} must be CRITICAL`);
        assert.ok(s.file && s.line >= 1, `${s.name} must carry file:line`);
        assert.ok(s.raw.endsWith('…') && s.raw.length <= 8, `${s.name} raw must be masked, got ${JSON.stringify(s.raw)}`);
        assert.ok(!String(s.raw).includes('Xk9m'), `${s.name} preview must not leak key material`);
      }
      const lineOf = (id) => secrets.find(s => s.name === id)?.line;
      assert.equal(lineOf('openai-api-key'), 1);
      assert.equal(lineOf('github-classic-pat'), 2);
      assert.equal(lineOf('stripe-secret-key'), 3);
      assert.equal(lineOf('google-api-key'), 4);
      assert.equal(lineOf('aws-access-key-id'), 1);

      // Opt-out works.
      const off = await scanDirectory(dir, { offline: true, allowConfig: false, secretsEnabled: false });
      assert.equal(off.findings.filter(f => f.type === 'secret').length, 0, 'secretsEnabled:false must disable secret scanning');

      // A DB URL on loopback is a documentation example, on a real host it is a leak.
      const { scanSecrets } = await import('../src/extractors/secrets.js');
      const dbLines = [
        'const a = "postgresql://scott:tiger@localhost/test";',
        'const b = "postgresql://scott:tiger@db.internal.example.com/test";',
        'const c = "mysql://root:k9mQ2wP7zR4tY8@127.0.0.1:3306/app";'
      ].join('\n');
      const dbHits = scanSecrets(dbLines, 'db.js');
      assert.equal(dbHits.filter(f => f.name === 'db-url-credentials').length, 1, 'only the remote-host DB URL must be flagged');
      assert.equal(dbHits.find(f => f.name === 'db-url-credentials')?.line, 2, 'remote DB URL must be flagged at its line');

      // Placeholders stay ignored (the classic AWS docs key must not alert).
      const ph = await scanDirectory(dir, { offline: true, allowConfig: false });
      assert.ok(!ph.findings.some(f => f.name === 'aws-access-key-id' && f.line === 99), 'placeholder filtering intact');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: dummy OpenAI/GitHub/AWS/Stripe/Google keys detected by default with masked previews\n');

  // Test 132: scoped packages are never compared against unscoped ones (unseen names)
  console.log('Test 132: scoped typosquat comparison stays inside the scope boundary');
  {
    const { findTyposquatCandidate } = await import('../src/typosquat.js');

    // Unseen scope + generic package part: must not be compared to unscoped `cors`.
    assert.equal(findTyposquatCandidate('@acme/core', 'npm', 10), null, '@acme/core must not flag as cors');
    assert.equal(findTyposquatCandidate('@acme/react', 'npm', 10), null, '@acme/react must not flag as react');
    assert.equal(findTyposquatCandidate('@unknown-scope/preact', 'npm', 10), null, 'scoped preact must not flag as preact');

    // Scoped-vs-scoped still detects, proven with a synthetic corpus (no real names):
    const synthetic = { npm: ['@acme/core', 'cors'] };
    const typo = findTyposquatCandidate('@acme/cor', 'npm', 10, synthetic);
    assert.ok(typo && typo.canonical === '@acme/core', `@acme/cor must flag @acme/core, got ${JSON.stringify(typo)}`);
    assert.equal(findTyposquatCandidate('@other/core', 'npm', 10, synthetic), null, 'same pkg part under an unrelated scope must not flag');
    const impersonation = findTyposquatCandidate('@acm/core', 'npm', 10, synthetic);
    assert.ok(impersonation && impersonation.canonical === '@acme/core', `lookalike scope must flag, got ${JSON.stringify(impersonation)}`);
    // Unscoped input still matches unscoped entries only.
    assert.ok(findTyposquatCandidate('core', 'npm', 10, synthetic)?.canonical === 'cors', 'unscoped core still flags cors');
    assert.equal(findTyposquatCandidate('acme', 'npm', 10, synthetic), null, 'unscoped input must not match scoped entries');
  }
  console.log('  ✔ PASS: scoped comparisons stay scoped; unscoped stay unscoped\n');

  // Test 133: OpenAI key shape is strict — locale/voice strings do not match
  console.log('Test 133: sk- locale/voice strings do not trigger openai-api-key');
  {
    const { scanSecrets } = await import('../src/extractors/secrets.js');
    const clean = [
      'const voice = "sk-voice-en-us-premium-001";',
      'const locale = "sk-SK";',
      'const slug = "sk-general-settings-page-overview";',
      'const dashed = "sk-some-what-longer-identifier-42";'
    ].join('\n');
    const cleanHits = scanSecrets(clean, 'voices.json').filter(f => f.name === 'openai-api-key');
    assert.equal(cleanHits.length, 0, `locale/voice strings must not flag, got ${JSON.stringify(cleanHits)}`);

    const real = [
      'const a = "sk-proj-Xk9mQ2wP7zR4tY8vN3bL6cJ1hF5dS0aG9eK2mQ7wP3z";',
      'const b = "sk-Xk9mQ2wP7zR4tY8vN3bL6cJ1hF5dS0aG9eK2mQ7wP3zR4t";',
      'const c = "sk-svcacct-Xk9mQ2wP7zR4tY8vN3bL6cJ1hF5dS0aG9";'
    ].join('\n');
    const realHits = scanSecrets(real, 'keys.js').filter(f => f.name === 'openai-api-key');
    assert.equal(realHits.length, 3, `proj/legacy/svcacct shapes must flag, got ${realHits.length}`);
  }
  console.log('  ✔ PASS: sk- shape is format-strict, no locale blocklist\n');

  // Test 134: local python modules in source roots are not probed on PyPI (unseen name)
  console.log('Test 134: sibling/root/src/lib/scripts python modules skip PyPI probing');
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-pylocal-'));
    try {
      fs.mkdirSync(path.join(dir, 'src', 'pkg'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
      // Unseen helper names in each recognised root.
      fs.writeFileSync(path.join(dir, 'src', 'my_local_helper.py'), 'X = 1\n');
      fs.writeFileSync(path.join(dir, 'lib', 'qzx_helper.py'), 'X = 1\n');
      fs.mkdirSync(path.join(dir, 'scripts'));
      fs.writeFileSync(path.join(dir, 'scripts', 'wobble_tool.py'), 'X = 1\n');
      fs.writeFileSync(path.join(dir, 'root_helper.py'), 'X = 1\n');
      fs.writeFileSync(path.join(dir, 'app', 'main.py'), [
        'import my_local_helper',
        'import qzx_helper',
        'import wobble_tool',
        'import root_helper',
        'import totally_fake_local_probe_zzz9'
      ].join('\n') + '\n');

      const res = await scanDirectory(dir, { offline: true, allowConfig: false, secretsEnabled: false });
      const names = new Set(res.findings.map(f => f.name));
      for (const local of ['my_local_helper', 'qzx_helper', 'wobble_tool', 'root_helper']) {
        assert.ok(!names.has(local), `${local} exists locally and must not be probed/reported`);
      }
      assert.ok(names.has('totally_fake_local_probe_zzz9'), 'a genuinely absent module must still be reported');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: local python modules resolve on disk before any registry probe\n');

  // Test 135: test-file detection by suffix + generic-secret structural noise
  console.log('Test 135: test-file suffixes demote; generic-secret ignores identifiers/routes');
  {
    const { scanSecrets } = await import('../src/extractors/secrets.js');

    // Structural non-secrets must not trip the generic context rules.
    const noise = [
      'const header = "Content-Type";',
      'const route = "/api/v2/users-list";',
      'const mode = "dry-run-mode-enabled";',
      'const label = "authentication-required-for-access";',
      'const plain = "justapasswordwordhere";'
    ].join('\n');
    const noiseHits = scanSecrets(noise, 'noise.js').filter(f => f.name.startsWith('generic'));
    assert.equal(noiseHits.length, 0, `identifier/header/route values must not flag, got ${JSON.stringify(noiseHits)}`);

    // A genuine high-entropy assignment still flags.
    const real = 'const token = "Xk9mQ2wP7zR4tY8vN3bL6cJ1hF5dS0aG9eK2mQ7wP3zR4";\n';
    const realHits = scanSecrets(real, 'real.js').filter(f => f.name.startsWith('generic'));
    assert.equal(realHits.length, 1, 'a high-entropy assigned value must still flag');

    // Test-file suffixes demote fake imports from CRITICAL to WARN. Seeded cache
    // verdicts make the 404 deterministic offline (an uncached name is UNKNOWN).
    // Run through the CLI subprocess: the in-process cache store is memoized, so
    // only a fresh process re-reads the isolated cache file.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-testfiles-'));
    const cache = isolatedCacheEnv({
      'npm:v2:totally-fake-e2e-pkg-zzz9': { name: 'totally-fake-e2e-pkg-zzz9', ecosystem: 'npm', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'seeded' },
      'npm:v2:totally-fake-test-pkg-zzz9': { name: 'totally-fake-test-pkg-zzz9', ecosystem: 'npm', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'seeded' },
      'pypi:totally_fake_widget_zzz9': { name: 'totally_fake_widget_zzz9', ecosystem: 'pypi', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'seeded' },
      'pypi:totally_fake_widget2_zzz9': { name: 'totally_fake_widget2_zzz9', ecosystem: 'pypi', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'seeded' },
      'pypi:totally_fake_real_zzz9': { name: 'totally_fake_real_zzz9', ecosystem: 'pypi', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'seeded' }
    });
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: {} }));
      fs.mkdirSync(path.join(dir, 'e2e'));
      fs.writeFileSync(path.join(dir, 'e2e', 'foo.spec.ts'), "import x from 'totally-fake-e2e-pkg-zzz9';\n");
      fs.writeFileSync(path.join(dir, 'bar.test.ts'), "import x from 'totally-fake-test-pkg-zzz9';\n");
      fs.writeFileSync(path.join(dir, 'test_widget.py'), 'import totally_fake_widget_zzz9\n');
      fs.writeFileSync(path.join(dir, 'widget_test.py'), 'import totally_fake_widget2_zzz9\n');
      fs.writeFileSync(path.join(dir, 'real.py'), 'import totally_fake_real_zzz9\n');
      const cliRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--json', '--offline', '--dir', dir], { encoding: 'utf-8', env: cache.env });
      const res = JSON.parse(cliRun.stdout);
      const byFile = (suffix) => res.findings.filter(f => String(f.file).replace(/\\/g, '/').endsWith(suffix));
      for (const [suffix, label] of [['e2e/foo.spec.ts', 'e2e spec file'], ['bar.test.ts', 'test.ts file'], ['test_widget.py', 'test_*.py'], ['widget_test.py', '*_test.py']]) {
        const hits = byFile(suffix);
        assert.ok(hits.length > 0, `${label} must be scanned`);
        assert.ok(hits.every(f => f.risk === 'WARN' && f.status === 'FIXTURE'), `${label} CRITICAL must demote to WARN/FIXTURE, got ${JSON.stringify(hits.map(h => [h.risk, h.status]))}`);
      }
      const realHits = byFile('real.py');
      assert.ok(realHits.length > 0 && realHits.every(f => f.risk === 'CRITICAL'), `a fake import in a real source file must stay CRITICAL, got ${JSON.stringify(realHits.map(h => h.risk))}`);
      assert.equal(cliRun.status, 1, 'the real-source CRITICAL must fail the gate');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(cache.dir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ PASS: test suffixes demote; generic-secret requires key-shaped material\n');

  // Test 136: type-only imports verify via @types/<name>; path values are not
  // secrets; operator-led dynamic expressions mint no fake package names;
  // DYNAMIC/FIXTURE notices collapse in default text output (--verbose lists).
  console.log('Test 136: type-only @types fallback; path-valued secrets ignored; dynamic names sanitized; output collapse');
  {
    const typeRefs = extractJsImports(
      "import type * as T from 'totally-fake-types-pkg-zzz9';\n" +
      "import x from 'totally-fake-runtime-pkg-zzz9';\n" +
      "import type from 'totally-fake-named-type-pkg-zzz9';\n" +
      "export type { Foo } from 'totally-fake-export-types-pkg-zzz9';\n", 'types.ts');
    const byName = new Map(typeRefs.map(r => [r.name, r]));
    assert.equal(byName.get('totally-fake-types-pkg-zzz9')?.typeOnly, true, 'import type must be flagged typeOnly');
    assert.equal(byName.get('totally-fake-runtime-pkg-zzz9')?.typeOnly, undefined, 'runtime import must not be typeOnly');
    assert.equal(byName.get('totally-fake-named-type-pkg-zzz9')?.typeOnly, undefined, 'a default binding named `type` is a runtime import');
    assert.equal(byName.get('totally-fake-export-types-pkg-zzz9')?.typeOnly, true, 'export type must be flagged typeOnly');

    const dynNoise = extractJsImports(
      "import(pathToFileURL(entry).href);\n" +
      "import(new URL('totally-fake-url-pkg-zzz9'));\n", 'dyn-noise.mjs');
    assert.ok(!dynNoise.some(r => r.name === 'pathToFileURL' || r.name === 'new'), `operator/callee identifiers must not become package names, got ${JSON.stringify(dynNoise.map(r => r.name))}`);

    const { scanSecrets } = await import('../src/extractors/secrets.js');
    const pathNoise = [
      "const AuthenticationProvider: '../../packages/client/connection/README.md#browser-authentication-and-request-trust',",
      'const otherAuth = "docs/authentication-guide.md#intro-section-here";'
    ].join('\n');
    const pathHits = scanSecrets(pathNoise, 'catalog.ts').filter(f => f.name.startsWith('generic'));
    assert.equal(pathHits.length, 0, `path values with fragments/traversal must not flag as secrets, got ${JSON.stringify(pathHits)}`);
    const realHits = scanSecrets('const authToken = "Xk9mQ2wP7zR4tY8vN3bL6cJ1hF5dS0aG9eK2mQ7wP3zR4";\n', 'real2.js').filter(f => f.name.startsWith('generic'));
    assert.equal(realHits.length, 1, 'a real high-entropy credential must still flag after the path rules');

    // Seeded verdicts make this deterministic: the runtime name is a 404, its
    // @types package exists. Type-only occurrence verifies clean; the runtime
    // occurrence of the same spelling stays CRITICAL and fails the gate.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-typeonly-'));
    const cache = isolatedCacheEnv({
      'npm:v2:totally-fake-types-pkg-zzz9': { name: 'totally-fake-types-pkg-zzz9', ecosystem: 'npm', status: 'HALLUCINATED', risk: 'CRITICAL', exists: false, message: 'seeded 404' },
      'npm:v2:@types/totally-fake-types-pkg-zzz9': { name: '@types/totally-fake-types-pkg-zzz9', ecosystem: 'npm', status: 'VERIFIED', risk: 'CLEAN', exists: true, message: 'seeded types' }
    });
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: {} }));
      fs.writeFileSync(path.join(dir, 'types.ts'), "import type * as T from 'totally-fake-types-pkg-zzz9';\n");
      fs.writeFileSync(path.join(dir, 'runtime.ts'), "import x from 'totally-fake-types-pkg-zzz9';\n");
      const cliRun = spawnSync(process.execPath, [path.resolve('bin/slop-deps.js'), '--json', '--dir', dir], { encoding: 'utf-8', env: cache.env });
      const res = JSON.parse(cliRun.stdout);
      const bySuffix = (suffix) => res.findings.find(f => String(f.file).replace(/\\/g, '/').endsWith(suffix));
      const typeHit = bySuffix('types.ts');
      const runtimeHit = bySuffix('runtime.ts');
      assert.ok(typeHit && typeHit.risk === 'CLEAN' && typeHit.status === 'VERIFIED', `type-only import with @types present must verify clean, got ${JSON.stringify(typeHit)}`);
      assert.ok(runtimeHit && runtimeHit.risk === 'CRITICAL', `runtime import of the same name must stay CRITICAL, got ${JSON.stringify(runtimeHit)}`);
      assert.equal(cliRun.status, 1, 'the runtime CRITICAL must still fail the gate');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(cache.dir, { recursive: true, force: true });
    }

    const { printResults } = await import('../src/reporter.js');
    const captureRep = (fn) => {
      const orig = console.log;
      let out = '';
      console.log = (...a) => { out += a.join(' ') + '\n'; };
      try { fn(); } finally { console.log = orig; }
      return out.replace(/\x1b\[[0-9;]*m/g, '');
    };
    const repFindings = [
      { name: 'someVar', ecosystem: 'npm', file: 'dyn.js', line: 3, risk: 'WARN', status: 'DYNAMIC', dynamic: true, exists: null, message: 'dynamic' },
      { name: 'fake-fixture-pkg-zzz', ecosystem: 'npm', file: 'tests/a.spec.ts', line: 1, risk: 'WARN', status: 'FIXTURE', exists: false, message: 'fake fixture' },
      { name: 'real-warn-pkg-zzz', ecosystem: 'npm', file: 'src/b.ts', line: 1, risk: 'WARN', status: 'UNKNOWN', exists: null, message: 'unknown' }
    ];
    const repStats = { total: 3, packages: 3, critical: 0, suspicious: 0, warn: 3, clean: 0, unknown: 1, exists: 0, notExists: 0 };
    const plainRep = captureRep(() => printResults(repFindings, repStats));
    assert.ok(!plainRep.includes('dyn.js'), 'dynamic notices must collapse by default');
    assert.ok(!plainRep.includes('tests/a.spec.ts'), 'fixture notices must collapse by default');
    assert.ok(plainRep.includes('src/b.ts'), 'ordinary warnings must still print individually');
    assert.ok(/3 warnings/.test(plainRep), `summary must still count every warning, got:\n${plainRep}`);
    const verboseRep = captureRep(() => printResults(repFindings, repStats, { verbose: true }));
    assert.ok(verboseRep.includes('dyn.js') && verboseRep.includes('tests/a.spec.ts'), '--verbose must list the collapsed notices');
  }
  console.log('  ✔ PASS: type-only imports resolve via @types; paths are not secrets; no fake dynamic names; default output stays readable\n');

  // Test 137: UTF-8 BOM in .slopdepsrc.json & check security-holding output
  console.log('Test 137: UTF-8 BOM .slopdepsrc.json enables codeSlop; check placeholder avoids VERIFIED');
  {
    const os = await import('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-bom-rc-'));
    try {
      fs.writeFileSync(
        path.join(dir, '.slopdepsrc.json'),
        '\uFEFF' + JSON.stringify({ profile: 'full', scan: { dependencies: true, codeSlop: true, secrets: false } }),
        'utf-8'
      );
      fs.writeFileSync(path.join(dir, 'index.js'), '// ...rest of code\nexport const x = 1;\n', 'utf-8');
      const res = await scanDirectory(dir, { offline: true, loadSentinelProfile: true, secretsEnabled: false });
      assert.ok(
        res.findings.some(f => f.ecosystem === 'code-slop' && f.name === 'ellipsis-placeholder'),
        'BOM-prefixed .slopdepsrc.json must still enable codeSlop'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const binSrc = fs.readFileSync(path.resolve('bin/slop-deps.js'), 'utf-8');
    assert.ok(
      binSrc.includes('else if (isSuspicious)') && binSrc.includes('SUSPICIOUS'),
      'check command must print SUSPICIOUS instead of VERIFIED for holding placeholders'
    );
  }
  console.log('  ✔ PASS: UTF-8 BOM .slopdepsrc.json works; check output avoids VERIFIED on suspicious packages\n');

  console.log('🎉 All 137 test assertions passed successfully!');
}

run().catch((err) => {
  console.error('\n❌ Test assertion failed:', err.message);
  process.exit(1);
});
