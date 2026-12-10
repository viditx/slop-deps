import { resolvePyPiDistributionName } from '../pypi-map.js';
import { findTyposquatCandidate, typosquatSuggestion } from '../typosquat.js';
import { cacheGet, cacheSet } from './cache.js';
import { fetchWithRetry, discardBody } from './http.js';

const CACHE = new Map();
const IN_FLIGHT = new Map();

export async function checkPyPiPackage(pkgName) {
  const distName = resolvePyPiDistributionName(pkgName);
  const cacheKey = distName?.toLowerCase();

  if (CACHE.has(cacheKey)) return CACHE.get(cacheKey);
  if (IN_FLIGHT.has(cacheKey)) return IN_FLIGHT.get(cacheKey);

  const clean = distName?.trim();
  if (!clean || clean.includes('..') || clean === '.' || !/^[a-zA-Z0-9_.-]+$/i.test(clean)) {
    const invalidResult = {
      name: pkgName,
      resolvedDist: distName,
      ecosystem: 'pypi',
      status: 'INVALID',
      risk: 'WARN',
      exists: false,
      message: 'Invalid package specifier format.'
    };
    CACHE.set(cacheKey || pkgName, invalidResult);
    return invalidResult;
  }

  const promise = (async () => {
    const persisted = await cacheGet(`pypi:${cacheKey}`);
    if (persisted) {
      CACHE.set(cacheKey, persisted);
      return persisted;
    }

    const url = `https://pypi.org/pypi/${encodeURIComponent(distName)}/json`;

    try {
      const res = await fetchWithRetry(url);

      if (res.status === 404) {
        discardBody(res);
        const suggestion = typosquatSuggestion(distName.toLowerCase(), 'pypi');
        return {
          name: pkgName,
          resolvedDist: distName,
          ecosystem: 'pypi',
          status: 'HALLUCINATED',
          risk: 'CRITICAL',
          exists: false,
          message: (distName !== pkgName
            ? `Import '${pkgName}' maps to distribution '${distName}', which DOES NOT EXIST on PyPI. Potential AI hallucination trap!`
            : `Package '${distName}' DOES NOT EXIST on PyPI. Potential AI hallucination trap!`)
            + (suggestion ? ` Did you mean '${suggestion}'?` : '')
        };
      }

      if (!res.ok) {
        discardBody(res);
        return {
          name: pkgName,
          resolvedDist: distName,
          ecosystem: 'pypi',
          status: 'UNKNOWN',
          risk: 'WARN',
          exists: null,
          message: `PyPI returned HTTP ${res.status}`
        };
      }

      const data = await res.json();
      const releases = data.releases || {};
      const versions = Object.keys(releases);

      // Find earliest release date
      let earliestDate = null;
      for (const v of versions) {
        for (const file of releases[v] || []) {
          if (file.upload_time) {
            const d = new Date(file.upload_time);
            if (!Number.isNaN(d.getTime()) && (!earliestDate || d < earliestDate)) earliestDate = d;
          }
        }
      }

      const ageKnown = Boolean(earliestDate);
      const ageDays = ageKnown
        ? Math.floor((Date.now() - earliestDate.getTime()) / (1000 * 60 * 60 * 24))
        : null;

      let status = 'VERIFIED';
      let risk = 'CLEAN';
      let message = 'Legitimate published PyPI package.';

      // Unknown age must never read as "established": passing 0 keeps the
      // candidate at suspect severity instead of silently downgrading it.
      const squat = findTyposquatCandidate(distName.toLowerCase(), 'pypi', ageKnown ? ageDays : 0);
      if (squat && squat.severity === 'suspect') {
        status = 'SUSPICIOUS';
        risk = 'HIGH';
        message = `Typosquat / supply-chain risk: ${
          squat.distance === 0
            ? `name uses lookalike characters of '${squat.canonical}'`
            : `name is ${squat.distance} edit${squat.distance > 1 ? 's' : ''} from '${squat.canonical}'`
        }. Inspect before installing.`;
      } else if (squat && squat.severity === 'suggestion') {
        message = `Legitimate package, but the name closely resembles '${squat.canonical}' — verify this dependency was intentional.`;
      } else if (versions.length === 0) {
        status = 'SUSPICIOUS';
        risk = 'HIGH';
        message = 'Package exists on PyPI registry, but has 0 published releases.';
      } else if (ageKnown && ageDays < 30 && versions.length <= 2) {
        status = 'SUSPICIOUS';
        risk = 'HIGH';
        message = `Created recently (${ageDays}d ago) on PyPI. Review carefully.`;
      }

      return {
        name: pkgName,
        resolvedDist: distName,
        ecosystem: 'pypi',
        status,
        risk,
        exists: true,
        ageDays,
        ageKnown,
        versionsCount: versions.length,
        latestVersion: data.info?.version || '',
        description: data.info?.summary || '',
        message
      };
    } catch (err) {
      return {
        name: pkgName,
        resolvedDist: distName,
        ecosystem: 'pypi',
        status: 'NETWORK_ERROR',
        risk: 'WARN',
        exists: null,
        message: `Failed to query PyPI: ${err.message}`
      };
    }
  })();

  IN_FLIGHT.set(cacheKey, promise);
  try {
    const result = await promise;
    if (result.status !== 'NETWORK_ERROR' && result.status !== 'UNKNOWN') {
      CACHE.set(cacheKey, result);
      cacheSet(`pypi:${cacheKey}`, result);
    }
    return result;
  } finally {
    IN_FLIGHT.delete(cacheKey);
  }
}
