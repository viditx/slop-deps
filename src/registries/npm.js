import { findTyposquatCandidate, typosquatSuggestion } from '../typosquat.js';
import { cacheGet, cacheSet } from './cache.js';
import { fetchWithRetry, discardBody } from './http.js';

const CACHE = new Map();
const IN_FLIGHT = new Map();

// Protocol signal, not a name list: npm replaces a removed package
// (malware/legal/name seizure) with a "<x.y.z>-security" placeholder release
// described as "security holding package". The name resolves, but calling that
// legitimate would bless a deliberate takedown.
export function isSecurityHolding(latestVersion, description) {
  return /^\d+\.\d+\.\d+-security$/.test(latestVersion || '')
    || String(description || '').trim().toLowerCase() === 'security holding package';
}
const SECURITY_HOLDING_MESSAGE = 'npm replaced this package with its security holding placeholder (the original package was removed/taken down). Do not install it.';

// Apply the placeholder signal to a verdict from any source (live registry, the
// in-memory cache, or the offline replay cache), so a cached VERIFIED/CLEAN entry
// cannot outlive the fix. Shared by checkNpmPackage and the offline scan path.
export function applyNpmPlaceholderSignal(verdict) {
  if (!verdict || verdict.exists !== true) return verdict;
  if (!isSecurityHolding(verdict.latestVersion, verdict.description)) return verdict;
  if (verdict.status === 'SUSPICIOUS' && verdict.risk === 'HIGH') return verdict;
  return { ...verdict, status: 'SUSPICIOUS', risk: 'HIGH', message: SECURITY_HOLDING_MESSAGE };
}

// TypeScript resolves `import type ... from '<name>'` through the
// DefinitelyTyped publishing convention: unscoped `foo` -> `@types/foo`,
// scoped `@org/foo` -> `@types/org__foo` (the slash becomes a double
// underscore). A specifier with no runtime package can therefore still be a
// legitimate type-only import when its declarations package exists.
export function npmTypesPackageName(name) {
  if (!name || name.startsWith('node:') || name.startsWith('@types/')) return null;
  if (name.startsWith('@')) {
    const slash = name.indexOf('/');
    if (slash === -1) return null;
    return `@types/${name.slice(1, slash)}__${name.slice(slash + 1)}`;
  }
  return `@types/${name}`;
}

export async function checkNpmPackage(pkgName) {
  if (CACHE.has(pkgName)) return CACHE.get(pkgName);
  if (IN_FLIGHT.has(pkgName)) return IN_FLIGHT.get(pkgName);

  const clean = pkgName?.trim();
  if (!clean || clean.includes('..') || clean === '.' || !/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(clean)) {
    const invalidResult = {
      name: pkgName,
      ecosystem: 'npm',
      status: 'INVALID',
      risk: 'WARN',
      exists: false,
      message: 'Invalid package specifier format.'
    };
    CACHE.set(pkgName, invalidResult);
    return invalidResult;
  }

  const promise = (async () => {
    // v2 payload: v1 entries cached ageDays 999 from the abbreviated packument,
    // so an upgraded install would keep reading the placeholder for 24h.
    const persisted = await cacheGet(`npm:v2:${clean.toLowerCase()}`);
    if (persisted) {
      // Verdicts cached before placeholder detection landed can still read
      // VERIFIED/CLEAN for up to 24h; re-apply the protocol signal on read and
      // write the correction back so offline replay cannot resurrect the stale
      // "legitimate" verdict.
      const corrected = applyNpmPlaceholderSignal(persisted);
      CACHE.set(pkgName, corrected);
      if (corrected !== persisted) cacheSet(`npm:v2:${clean.toLowerCase()}`, corrected);
      return corrected;
    }

    // Encode scoped packages properly: @org/pkg -> @org%2Fpkg
    const encodedName = clean.startsWith('@') 
      ? `@${clean.slice(1).replace('/', '%2F')}` 
      : clean;

    const url = `https://registry.npmjs.org/${encodedName}`;

    try {
      // Abbreviated packument first: ~2.4x smaller and enough for existence,
      // version count and dist-tags. It carries no `time`, `description` or
      // per-version `scripts`, so every age-driven signal used to read the
      // 999-day placeholder. The full document is fetched only when one of
      // those signals can actually fire.
      const res = await fetchWithRetry(url, {
        headers: {
          'Accept': 'application/vnd.npm.install-v1+json'
        }
      });

    if (res.status === 404) {
      discardBody(res);
      const suggestion = typosquatSuggestion(clean, 'npm');
      const result = {
        name: pkgName,
        ecosystem: 'npm',
        status: 'HALLUCINATED',
        risk: 'CRITICAL',
        exists: false,
        message: `Package DOES NOT EXIST on npm. Potential AI hallucination trap!`
          + (suggestion ? ` Did you mean '${suggestion}'?` : '')
      };
      CACHE.set(pkgName, result);
      return result;
    }

    if (!res.ok) {
      discardBody(res);
      return {
        name: pkgName,
        ecosystem: 'npm',
        status: 'UNKNOWN',
        risk: 'WARN',
        exists: null,
        message: `NPM registry returned HTTP ${res.status}`
      };
    }

    let data = await res.json();

    // The abbreviated document has no `time`, `description` or `scripts`. Pull
    // the full packument only when the verdict depends on them: a name-based
    // typosquat candidate, a package small enough to trip the install-script /
    // fresh-release heuristics, or a `-security` dist-tag (placeholder
    // detection needs the description the abbreviated document lacks).
    const abbrevVersions = Object.keys(data.versions || {});
    const needsFullMetadata = abbrevVersions.length <= 3 || Boolean(findTyposquatCandidate(clean, 'npm'))
      || /^\d+\.\d+\.\d+-security$/.test(data['dist-tags']?.latest || '');
    if (needsFullMetadata && !data.time) {
      try {
        const full = await fetchWithRetry(url, { headers: { 'Accept': 'application/json' } });
        if (full.ok) {
          data = await full.json();
        } else {
          discardBody(full);
        }
      } catch {
        // Keep the abbreviated document. Unknown age stays unknown and is
        // treated fail-closed below, never as an established package.
      }
    }

    // Check for unpublished tombstone
    if (data.time?.unpublished) {
      const result = {
        name: pkgName,
        ecosystem: 'npm',
        status: 'HALLUCINATED',
        risk: 'CRITICAL',
        exists: false,
        message: 'Package was UNPUBLISHED from npm. No installable release exists!'
      };
      CACHE.set(pkgName, result);
      return result;
    }

    const createdDate = data.time?.created ? new Date(data.time.created) : null;
    const ageKnown = Boolean(createdDate) && !Number.isNaN(createdDate.getTime());
    const ageDays = ageKnown ? Math.floor((Date.now() - createdDate.getTime()) / 86400000) : null;
    const versions = Object.keys(data.versions || {});
    const latestTag = data['dist-tags']?.latest;
    const latestScripts = (latestTag && data.versions?.[latestTag]?.scripts) || null;
    const hasInstallScripts = Boolean(
      latestScripts && (latestScripts.install || latestScripts.preinstall || latestScripts.postinstall || latestScripts.prepare)
    );
    const description = data.description || '';

    // Placeholder check wins over every heuristic below: a taken-down name
    // is suspicious no matter how legitimate its remaining metadata looks.
    if (isSecurityHolding(latestTag, description)) {
      const result = {
        name: pkgName,
        ecosystem: 'npm',
        status: 'SUSPICIOUS',
        risk: 'HIGH',
        exists: true,
        ageDays,
        ageKnown,
        versionsCount: versions.length,
        latestVersion: latestTag || versions[versions.length - 1] || 'none',
        description,
        hasInstallScripts,
        message: SECURITY_HOLDING_MESSAGE
      };
      CACHE.set(pkgName, result);
      return result;
    }

    let status = 'VERIFIED';
    let risk = 'CLEAN';
    let message = 'Legitimate published package.';
    let signals = [];

    // Typosquat: name is one or two edits from a hugely popular package
    // Unknown age must never read as "established": passing 0 keeps the
    // candidate at suspect severity instead of silently downgrading it.
    const squat = findTyposquatCandidate(clean, 'npm', ageKnown ? ageDays : 0);
    if (squat && squat.severity === 'suspect') {
      signals.push(
        squat.distance === 0
          ? `name uses lookalike characters of '${squat.canonical}'`
          : `name is ${squat.distance} edit${squat.distance > 1 ? 's' : ''} from '${squat.canonical}'`
      );
    }

    if (hasInstallScripts && versions.length <= 3 && (!ageKnown || ageDays < 365)) {
      signals.push('runs install scripts');
    }

    if (signals.length > 0) {
      status = 'SUSPICIOUS';
      risk = 'HIGH';
      message = `Typosquat / supply-chain risk signals: ${signals.join(' + ')}. Inspect before installing.`;
    } else if (squat && squat.severity === 'suggestion') {
      message = `Legitimate package, but the name closely resembles '${squat.canonical}' — verify this import was intentional.`;
    } else if (versions.length === 0) {
      status = 'SUSPICIOUS';
      risk = 'HIGH';
      message = 'Package exists on npm registry, but has 0 published versions.';
    } else if (ageKnown && ageDays < 30 && versions.length <= 2) {
      status = 'SUSPICIOUS';
      risk = 'HIGH';
      message = `Created recently (${ageDays}d ago) with only ${versions.length} release(s). Review carefully.`;
    }

    return {
        name: pkgName,
        ecosystem: 'npm',
        status,
        risk,
        exists: true,
        ageDays,
        ageKnown,
        versionsCount: versions.length,
        latestVersion: latestTag || versions[versions.length - 1] || 'none',
        description,
        hasInstallScripts,
        message
      };
    } catch (err) {
      return {
        name: pkgName,
        ecosystem: 'npm',
        status: 'NETWORK_ERROR',
        risk: 'WARN',
        exists: null,
        message: `Failed to query npm: ${err.message}`
      };
    }
  })();

  IN_FLIGHT.set(pkgName, promise);
  try {
    const result = await promise;
    if (result.status !== 'NETWORK_ERROR' && result.status !== 'UNKNOWN') {
      CACHE.set(pkgName, result);
      cacheSet(`npm:v2:${clean.toLowerCase()}`, result);
    }
    return result;
  } finally {
    IN_FLIGHT.delete(pkgName);
  }
}
