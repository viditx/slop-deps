// Builtin / stdlib resolution.
//
// The name tables are GENERATED (src/builtins.generated.js) from authoritative
// sources — the running Node interpreter's `builtinModules`, and installed
// CPython's `sys.stdlib_module_names` — not hand-typed lists. Hand-typed lists rot
// and silently hide real dependencies, which is the one thing a supply-chain
// scanner must never do.
//
// `scripts/verify-builtins.mjs` re-checks every entry against the live registries
// and records collisions in src/builtins.shadowed.json; the generator subtracts
// the PyPI ones so an installable name is never blessed.

import {
  NODE_BUILTINS,
  PYTHON_BUILTINS,
  PYTHON_STDLIB_ALL,
  PYTHON2_STDLIB,
  PYTHON2_GUARDED,
  PYTHON_TOOLCHAIN,
  RUST_BUILTINS,
  MAVEN_BUILTINS
} from './builtins.generated.js';

export {
  NODE_BUILTINS,
  PYTHON_BUILTINS,
  PYTHON_STDLIB_ALL,
  PYTHON2_STDLIB,
  PYTHON2_GUARDED,
  PYTHON_TOOLCHAIN,
  RUST_BUILTINS,
  MAVEN_BUILTINS
};

const EXTRA_BUILTINS = { npm: new Set(), pypi: new Set(), cargo: new Set(), maven: new Set() };

// Runtime extension for .slopdepsrc.json (private toolchains, internal SDKs)
export function extendBuiltins(ecosystem, names) {
  if (!EXTRA_BUILTINS[ecosystem] || !Array.isArray(names)) return;
  for (const name of names) {
    if (typeof name === 'string' && name.trim()) {
      EXTRA_BUILTINS[ecosystem].add(name.trim().toLowerCase());
    }
  }
}

export function isBuiltin(pkgName, ecosystem, { py2Guarded = false, lenientStdlib = false } = {}) {
  if (typeof pkgName !== 'string' || !pkgName) return false;

  if (ecosystem === 'npm') {
    // `node:` is the builtin protocol: npm names cannot contain ':', so nothing
    // with this prefix can ever resolve on the registry. The rule covers modules
    // the table omits (test, sqlite, sea, assert/strict) without listing them.
    if (pkgName.startsWith('node:') && pkgName.length > 5) return true;
    const lower = pkgName.toLowerCase();
    return NODE_BUILTINS.has(lower) || EXTRA_BUILTINS.npm.has(lower);
  }

  if (ecosystem === 'pypi') {
    const lower = pkgName.toLowerCase();
    // _-prefixed names are C-level stdlib internals (_thread, _collections_abc,
    // _interpreters). None is a publishable PyPI distribution spelling.
    if (lower.startsWith('_')) return true;
    // A submodule import resolves by its top-level root (dbm.sqlite3,
    // concurrent.interpreters, compression.zstd, string.templatelib).
    const root = lower.split('.')[0];
    // A Python 2 module name that is ALSO a published distribution counts as a
    // builtin only inside an explicit 2.x version guard; elsewhere `import urlparse`
    // is a broken import and must be reported.
    if (py2Guarded && (PYTHON2_GUARDED.has(lower) || PYTHON2_GUARDED.has(root))) return true;
    // A source import of a stdlib name resolves to the stdlib even when the same
    // name is also installable (`typing`, `logging`, `dataclasses`). Only the
    // caller that knows the ref came from source may ask for this; a manifest
    // declaration is a real requirement and stays probeable.
    if (lenientStdlib && (PYTHON_STDLIB_ALL.has(lower) || PYTHON_STDLIB_ALL.has(root))) return true;
    return PYTHON_BUILTINS.has(lower) || PYTHON_BUILTINS.has(root) ||
      PYTHON2_STDLIB.has(lower) || PYTHON2_STDLIB.has(root) ||
      PYTHON_TOOLCHAIN.has(lower) || EXTRA_BUILTINS.pypi.has(lower) ||
      EXTRA_BUILTINS.pypi.has(root);
  }

  if (ecosystem === 'cargo') {
    const lower = pkgName.toLowerCase();
    return RUST_BUILTINS.has(lower) || EXTRA_BUILTINS.cargo.has(lower);
  }

  if (ecosystem === 'maven') {
    const lower = pkgName.toLowerCase();
    return MAVEN_BUILTINS.has(lower) || EXTRA_BUILTINS.maven.has(lower);
  }

  return false;
}
