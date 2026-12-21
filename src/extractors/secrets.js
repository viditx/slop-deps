// Zero-dependency leaked-credential scanner.
// Prefix rules catch known provider token formats (OpenAI, Anthropic, GitHub,
// AWS, Stripe); context rules catch generic key material via Shannon entropy.
// Raw secrets never leave this module — findings carry a 4-char masked preview.

const PREFIX_RULES = [
  {
    id: 'anthropic-api-key',
    label: 'Anthropic API key',
    re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g
  },
  {
    id: 'openai-api-key',
    label: 'OpenAI API key',
    // Two real shapes only: prefixed project/service/admin keys, and the legacy
    // long alphanumeric form. A loose `sk-<anything{20,}>` also matched locale and
    // voice identifiers (`sk-voice-en-us-premium-001` in voices.json). No locale
    // blocklist — the format itself is the discriminator. (?!ant-) keeps sk-ant-
    // keys attributed to the Anthropic rule above.
    re: /\bsk-(?!ant-)(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,})\b/g
  },
  {
    id: 'github-classic-pat',
    label: 'GitHub personal access token',
    re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g
  },
  {
    id: 'github-fine-grained-pat',
    label: 'GitHub fine-grained personal access token',
    re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g
  },
  {
    id: 'aws-access-key-id',
    label: 'AWS access key ID',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g
  },
  {
    id: 'stripe-secret-key',
    label: 'Stripe secret key',
    re: /\b(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{16,}\b/g
  },
  {
    id: 'npm-token',
    label: 'npm automation token',
    re: /\bnpm_[A-Za-z0-9]{30,}\b/g
  },
  {
    id: 'gitlab-pat',
    label: 'GitLab personal access token',
    re: /\bglpat-[A-Za-z0-9_\-]{20,}\b/g
  },
  {
    id: 'slack-token',
    label: 'Slack token',
    re: /\bxox[baprs]-[A-Za-z0-9\-]{10,}\b/g
  },
  {
    id: 'google-api-key',
    label: 'Google API key',
    re: /\bAIza[0-9A-Za-z_\-]{35}\b/g
  }
];

// Whole-content rules: multi-line blocks and URL credentials that never sit
// cleanly on one line (#20).
const CONTENT_RULES = [
  {
    id: 'pem-private-key',
    label: 'private key block',
    // Body must be base64 lines only. A certificate library CONSTRUCTING a PEM
    // (`append("-----BEGIN PRIVATE KEY-----\n")` + encode(key) + append(END))
    // spans code between the markers and must not match.
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\sA-Za-z0-9+/=]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    preview: (m) => '-----BEGIN…KEY'
  },
  {
    id: 'db-url-credentials',
    label: 'database URL with embedded credentials',
    re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|mariadb):\/\/[^:\/\s@]+:[^@\/\s]+@[^\s'"<>]+/gi,
    preview: (m) => m[0].replace(/:\/\/([^:\/\s@]+):[^@\/\s]+@/, '://$1:[REDACTED]@').slice(0, 24) + '…'
  }
];

const CONTEXT_RULES = [
  {
    id: 'aws-secret-access-key',
    label: 'AWS secret access key',
    re: /\baws[_-]?secret[_-]?access[_-]?key\s*[:=]\s*['"]?([A-Za-z0-9/+]{35,50})['"]?/gi
  },
  {
    id: 'generic-secret',
    label: 'high-entropy credential',
    re: /\b[A-Za-z0-9_]*(?:api[_-]?key|apikey|secret|token|password|passwd|auth)[A-Za-z0-9_]*\s*[:=]\s*['"]([A-Za-z0-9_+/=!@#$%^&*.~-]{20,})['"]/gi
  },
  {
    id: 'generic-env-secret',
    label: 'high-entropy credential',
    re: /\b([A-Z][A-Z0-9_]{2,}(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH)[A-Z0-9_]*)\s*=\s*([A-Za-z0-9_+/=-]{20,})(?=\s|$)/g
  }
];

const PLACEHOLDER_HINTS = [
  'your', 'placeholder', 'changeme', 'change-me', 'example', 'dummy',
  'todo', 'fixme', 'redacted', 'sample-key', 'xxxx'
];

const ALL_X_RE = /^[x*.\-_]{8,}$/;

function shannonEntropy(str) {
  const freq = new Map();
  for (const ch of str) {
    freq.set(ch, (freq.get(ch) || 0) + 1);
  }
  let bits = 0;
  for (const count of freq.values()) {
    const p = count / str.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function isPlausibleSecret(token, minEntropy, minLen = 16) {
  if (!token || token.length < minLen) return false;
  const lower = token.toLowerCase();
  if (PLACEHOLDER_HINTS.some(hint => lower.includes(hint))) return false;
  if (ALL_X_RE.test(token)) return false;
  // A path is not a credential: `Authentication: 'advanced/authentication.md'` matches
  // the generic context rule (auth + quoted string) but the value is a filename.
  // Require BOTH a separator and a file-extension ending, so base64 secrets that
  // merely contain '/' still count. The extension may be followed by a fragment
  // or query (`README.md#authentication`) — still a document path, not key material.
  if (token.includes('/') && /\.[a-z0-9]{2,5}(?:$|[#?\/])/i.test(token)) return false;
  // Relative traversal (`../../packages/...`) is a filesystem path by
  // construction; no credential format begins with a dot segment.
  if (/^\.{1,2}[\/\\]/.test(token)) return false;
  if (token.includes('://')) return false;
  return shannonEntropy(token) >= minEntropy;
}

// Structural non-secrets for the GENERIC context rules: plain words, kebab/camel
// identifiers, header names and route slugs share one shape — letters (and -/_)
// with no digits and no base64 symbols. Real key material mixes character classes.
// Applied only to generic rules; format-specific prefix rules already prove shape.
function looksLikeIdentifier(token) {
  if (token.startsWith('/') || token.startsWith('.')) return true; // route/path value
  if (/\d/.test(token)) return false;
  if (/[+/=]/.test(token)) return false;
  return /^[A-Za-z]+(?:[-_][A-Za-z]+)*$/.test(token);
}

function maskToken(token) {
  return token.length <= 8 ? token.slice(0, 2) + '…' : token.slice(0, 4) + '…';
}

function buildFinding(id, label, token, filePath, lineNo, contextName) {
  return {
    name: id,
    type: 'secret',
    ecosystem: 'secrets',
    file: filePath,
    line: lineNo,
    raw: maskToken(token),
    status: 'LEAK',
    risk: 'CRITICAL',
    exists: null,
    message: contextName
      ? `Possible ${label} assigned to '${contextName}'. Rotate this credential immediately.`
      : `Possible ${label} committed to source. Rotate this credential immediately.`
  };
}

export function scanSecrets(sourceCode, filePath = '') {
  const findings = [];
  const lines = sourceCode.split(/\r?\n/);

  const lineOf = (idx) => sourceCode.slice(0, idx).split(/\r?\n/).length;
  for (const rule of CONTENT_RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(sourceCode)) !== null) {
      // A DB URL on loopback, or on a bare single-label host with a short dummy
      // password (`postgresql://scott:tiger@host/test`), is a documentation/dev
      // example by construction. Real leaked credentials point at an FQDN/IP with a
      // real password. Protocol rule, not a name list.
      if (rule.id === 'db-url-credentials') {
        const m2 = m[0].match(/\/\/[^:\/\s@]+:([^@\/\s]+)@([^:\/\s]+)/);
        const pw = m2 ? m2[1] : '';
        const host = m2 ? m2[2].toLowerCase() : '';
        const isLoopback = host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');
        const isBareHost = host.length > 0 && !host.includes('.');
        if (isLoopback || (isBareHost && pw.length < 10)) continue;
      }
      findings.push({
        name: rule.id,
        type: 'secret',
        ecosystem: 'secrets',
        file: filePath,
        line: lineOf(m.index),
        raw: rule.preview(m),
        status: 'LEAK',
        risk: 'CRITICAL',
        exists: null,
        message: `Possible ${rule.label} committed to source. Rotate this credential immediately.`
      });
    }
  }

  for (let li = 0; li < lines.length; li++) {
    const text = lines[li];
    if (!text) continue;
    const lineNo = li + 1;

    let specificFound = false;
    for (const rule of PREFIX_RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(text)) !== null) {
        if (!isPlausibleSecret(m[0], 2.8)) continue;
        specificFound = true;
        findings.push(buildFinding(rule.id, rule.label, m[0], filePath, lineNo, null));
      }
    }
    if (specificFound) continue;

    let contextFound = false;
    for (const rule of CONTEXT_RULES) {
      if (contextFound) break;
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(text)) !== null) {
        const token = m[2] ?? m[1] ?? m[0];
        // Generic assignment rules are the noisy ones, so they demand more: longer
        // values, higher entropy, and a shape that key material actually has. The
        // AWS-secret rule keeps its own strict shape and only needs plausibility.
        const isGeneric = rule.id === 'generic-secret' || rule.id === 'generic-env-secret';
        if (!isPlausibleSecret(token, isGeneric ? 4.0 : 3.5, isGeneric ? 24 : 16)) continue;
        if (isGeneric && looksLikeIdentifier(token)) continue;
        contextFound = true;
        findings.push(buildFinding(rule.id, rule.label, token, filePath, lineNo, rule.id === 'generic-env-secret' ? m[1] : null));
        break;
      }
    }
  }

  return findings;
}
