// Typosquat detection engine — bundled popular-package corpus, confusable-character
// normalization, and edit-distance matching. Zero network, zero dependencies.

const CONFUSABLES = { '0': 'o', '1': 'l', '3': 'e', '4': 'a', '5': 's', '7': 't', '$': 's' };
const DIGRAPHS = [['rn', 'm'], ['vv', 'w'], ['cl', 'd'], ['cj', 'g'], ['nn', 'm']];

// Most-installed / most-imitated packages. Typosquats live one or two edits away
// from these names, so they form the comparison corpus.
export const NPM_POPULAR = [
  // frameworks & view
  'react', 'react-dom', 'react-router', 'react-query', 'preact', 'vue', 'vue-router',
  'angular', 'svelte', 'solid-js', 'lit', 'alpinejs', 'next', 'nuxt', 'gatsby', 'remix',
  'jquery', 'jquery-ui', 'bootstrap', 'tailwindcss', 'styled-components', 'emotion',
  // language & build
  'typescript', 'tslib', 'webpack', 'webpack-cli', 'vite', 'rollup', 'esbuild', 'gulp',
  'grunt', 'babel-core', 'babel-loader', 'eslint', 'stylelint', 'prettier', 'postcss',
  'sass', 'less', 'autoprefixer', 'esbuild', 'swc',
  // testing
  'jest', 'mocha', 'chai', 'vitest', 'ava', 'tape', 'karma', 'sinon', 'nock', 'supertest',
  'nyc', 'c8', 'playwright', 'puppeteer', 'cypress',
  // utilities
  'lodash', 'lodash-es', 'underscore', 'ramda', 'rxjs', 'async', 'bluebird', 'classnames',
  'clsx', 'deepmerge', 'deep-equal', 'uuid', 'nanoid', 'chalk', 'colors', 'kleur',
  'picocolors', 'debug', 'ms', 'moment', 'moment-timezone', 'dayjs', 'date-fns',
  'commander', 'yargs', 'minimist', 'inquirer', 'prompts', 'fuse.js', 'marked',
  'markdown-it', 'highlight.js', 'prismjs',
  // network & server
  'express', 'fastify', 'koa', 'connect', 'compression', 'cors', 'helmet', 'morgan',
  'body-parser', 'multer', 'busboy', 'serve-static', 'http-proxy', 'http-proxy-middleware',
  'axios', 'node-fetch', 'got', 'superagent', 'request', 'request-promise', 'ws',
  'socket.io', 'socket.io-client', 'express-session', 'form-data', 'qs', 'query-string',
  // data & databases
  'mongoose', 'sequelize', 'typeorm', 'prisma', 'knex', 'mysql', 'mysql2', 'pg',
  'mongodb', 'redis', 'ioredis', 'elasticsearch', 'graphql', 'apollo-server',
  // auth & crypto
  'jsonwebtoken', 'bcrypt', 'bcryptjs', 'passport', 'passport-local', 'passport-oauth2',
  'crypto-js', 'elliptic', 'md5', 'sha.js', 'cookie-parser', 'oauth',
  // python-bridge & ai sdk
  'openai', 'langchain', 'xml2js',
  // scraping & dom
  'cheerio', 'jsdom', 'xhr2', 'd3',
  // linting of content
  'xss', 'sanitize-html', 'dompurify', 'validator', 'ajv', 'zod', 'yup',
  // process & env
  'nodemon', 'pm2', 'concurrently', 'cross-env', 'rimraf', 'glob', 'mkdirp', 'fs-extra',
  'dotenv', 'config', 'serve', 'http-server', 'live-server', 'ngrok', 'node-cron', 'cron',
  // mail & misc services
  'nodemailer', 'stripe', 'twilio', 'aws-sdk',
  // historically imitated (famous supply-chain incidents)
  'left-pad', 'ua-parser-js', 'node-ipc', 'coa', 'rc', 'event-stream', 'colors'
];

export const PYPI_POPULAR = [
  // http & networking
  'requests', 'urllib3', 'httpx', 'aiohttp', 'httplib2', 'certifi', 'idna', 'chardet',
  'requests-oauthlib', 'oauthlib', 'google-auth', 'websockets',
  // data science
  'numpy', 'pandas', 'scipy', 'matplotlib', 'seaborn', 'plotly', 'bokeh', 'statsmodels',
  'networkx', 'sympy', 'xgboost', 'lightgbm', 'joblib', 'dask', 'optuna',
  // ml & ai
  'scikit-learn', 'tensorflow', 'torch', 'keras', 'transformers', 'datasets',
  'accelerate', 'openai', 'anthropic', 'langchain', 'sentence-transformers',
  'opencv-python', 'pillow', 'pytesseract', 'easyocr',
  // web frameworks
  'django', 'djangorestframework', 'flask', 'flask-cors', 'flask-sqlalchemy', 'fastapi',
  'starlette', 'uvicorn', 'gunicorn', 'tornado', 'bottle', 'werkzeug', 'jinja2',
  'markupsafe', 'itsdangerous',
  // databases & queues
  'sqlalchemy', 'alembic', 'psycopg2-binary', 'pymongo', 'redis', 'celery', 'rq',
  'dramatiq', 'kombu', 'pyodbc', 'neo4j', 'elasticsearch', 'pyamqp',
  // dev tooling
  'pytest', 'pytest-cov', 'pytest-mock', 'black', 'tox', 'ruff', 'mypy', 'isort',
  'coverage', 'virtualenv', 'pipenv', 'poetry', 'autopep8', 'flake8', 'pre-commit',
  'typing-extensions',
  // cli & ui
  'click', 'typer', 'rich', 'textual', 'tqdm', 'prompt-toolkit',
  // parsing & formats
  'beautifulsoup4', 'lxml', 'pyyaml', 'toml', 'tomli', 'orjson', 'ujson', 'msgpack',
  'openpyxl', 'xlrd', 'pypdf', 'reportlab', 'fpdf', 'python-docx', 'python-pptx',
  'protobuf', 'grpcio',
  // security & crypto
  'cryptography', 'paramiko', 'pyjwt', 'pynacl', 'pycryptodome', 'certbot',
  'sentry-sdk', 'prometheus-client',
  // date & misc
  'pytz', 'arrow', 'pendulum', 'python-dateutil', 'six', 'python-dotenv', 'attrs',
  'pydantic', 'marshmallow', 'structlog', 'loguru', 'anyio', 'trio', 'greenlet',
  'uvloop', 'gevent', 'watchdog', 'supervisor', 'httpie', 'stripe', 'twilio',
  'sendgrid', 'boto3', 'firebase-admin', 'google-api-python-client',
  'google-cloud-storage', 'selenium', 'playwright', 'scrapy',
  // games & media
  'pygame', 'kivy', 'pyaudio', 'numpy', 'moviepy',
  // packaging legacy
  'pip', 'setuptools', 'wheel'
];


export const RUST_POPULAR = [
  'serde', 'serde_json', 'serde_yaml', 'tokio', 'tokio-util', 'futures', 'async-std',
  'clap', 'structopt', 'anyhow', 'thiserror', 'eyre', 'log', 'env_logger', 'tracing',
  'reqwest', 'hyper', 'axum', 'actix-web', 'actix-rt', 'rocket', 'warp',
  'sqlx', 'diesel', 'sea-orm', 'rusqlite', 'mongodb', 'redis',
  'rand', 'rand_core', 'uuid', 'chrono', 'time', 'regex', 'itertools',
  'rayon', 'crossbeam', 'parking_lot', 'once_cell', 'lazy_static', 'bitflags',
  'bytes', 'byteorder', 'num', 'num-traits', 'num-bigint',
  'base64', 'hex', 'sha2', 'sha1', 'md5', 'hmac', 'ring', 'rustls', 'openssl',
  'native-tls', 'webpki', 'jsonwebtoken', 'argon2', 'bcrypt', 'scrypt',
  'url', 'percent-encoding', 'mime', 'http', 'cookie',
  'indicatif', 'dialoguer', 'crossterm', 'ratatui', 'termion',
  'egui', 'eframe', 'iced', 'bevy', 'winit', 'wgpu', 'image', 'ndarray', 'polars',
  'pyo3', 'neon', 'napi', 'wasm-bindgen', 'web-sys', 'js-sys', 'console_error_panic_hook',
  'cargo_metadata', 'semver', 'glob', 'walkdir', 'tempfile', 'fs_extra', 'dirs',
  'tar', 'zip', 'flate2', 'csv', 'ron', 'toml', 'config', 'dotenvy'
];

export const MAVEN_POPULAR = [
  'com.squareup.okhttp3:okhttp', 'com.squareup.retrofit2:retrofit', 'com.google.code.gson:gson',
  'org.jetbrains.kotlinx:kotlinx-coroutines-core', 'org.jetbrains.kotlinx:kotlinx-serialization-json',
  'androidx.core:core-ktx', 'androidx.compose.ui:ui', 'androidx.compose.material3:material3',
  'androidx.activity:activity-compose', 'androidx.lifecycle:lifecycle-runtime-ktx',
  'com.fasterxml.jackson.core:jackson-databind', 'com.google.guava:guava',
  'org.slf4j:slf4j-api', 'ch.qos.logback:logback-classic',
  'org.springframework.boot:spring-boot-starter', 'io.ktor:ktor-client-core',
  'org.junit.jupiter:junit-jupiter', 'org.mockito:mockito-core', 'io.mockk:mockk',
  'io.reactivex.rxjava3:rxjava', 'org.apache.commons:commons-lang3',
  'com.android.tools.build:gradle', 'io.getstream:stream-webrtc-android'
];

const CORPUS = {
  cargo: [...new Set(RUST_POPULAR)].map(canonical => ({ canonical, normalized: normalizeName(canonical) })),
  npm: [...new Set(NPM_POPULAR)].map(canonical => ({ canonical, normalized: normalizeName(canonical) })),
  pypi: [...new Set(PYPI_POPULAR)].map(canonical => ({ canonical, normalized: normalizeName(canonical) })),
  maven: [...new Set(MAVEN_POPULAR)].map(canonical => ({ canonical, normalized: normalizeName(canonical) }))
};

const CORPUS_EXACT = {
  npm: new Set(NPM_POPULAR),
  pypi: new Set(PYPI_POPULAR),
  cargo: new Set(RUST_POPULAR),
  maven: new Set(MAVEN_POPULAR)
};

// PEP 503 and crates.io treat `-`, `_` and `.` as equal, and Rust source must
// spell underscores while crates.io names use dashes (tokio_util -> tokio-util).
// npm names keep their exact spelling.
function sepCanonical(name) {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

const CORPUS_CANON = {};
for (const eco of Object.keys(CORPUS_EXACT)) {
  CORPUS_CANON[eco] = new Set();
  for (const n of CORPUS_EXACT[eco]) CORPUS_CANON[eco].add(sepCanonical(n));
}

function normalizeName(name) {
  let s = name.toLowerCase().replace(/[-_.\s]/g, '');
  s = s.replace(/[013457$]/g, ch => CONFUSABLES[ch]);
  for (const [from, to] of DIGRAPHS) {
    s = s.split(from).join(to);
  }
  return s;
}

function editDistance(a, b) {
  // Damerau-Levenshtein (optimal string alignment): substitutions, insertions,
  // deletions and adjacent transpositions ('reqeusts' -> 'requests' costs 1).
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev2 = null;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    // fresh row each iteration: reusing buffers makes prev2 alias curr and
    // curr[0] would corrupt the transposition source two rows back
    const curr = new Array(n + 1);
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        const twoBack = (prev2 ?? prev)[j - 2] + 1;
        if (twoBack < curr[j]) curr[j] = twoBack;
      }
    }
    prev2 = prev;
    prev = curr;
  }
  return prev[n];
}

function isCloseVariant(distance, nameLength) {
  if (distance === 0) return false;
  if (distance === 1) return nameLength >= 4;
  if (distance === 2) return nameLength >= 8;
  return false;
}

// Runtime corpus extension for .slopdepsrc.json (private registries, team stacks)
export function addPopularEntries(ecosystem, names) {
  if (!CORPUS_EXACT[ecosystem] || !Array.isArray(names)) return;
  for (const name of names) {
    if (typeof name !== 'string') continue;
    const canonical = name.trim().toLowerCase();
    if (!canonical) continue;
    if (!CORPUS_EXACT[ecosystem].has(canonical)) {
      CORPUS_EXACT[ecosystem].add(canonical);
      CORPUS[ecosystem].push({ canonical, normalized: normalizeName(canonical) });
      // Keep the separator-canonical index in step, or the same package
      // spelled with the other separator reads as a zero-distance squat.
      CORPUS_CANON[ecosystem].add(sepCanonical(canonical));
    }
  }
}

// Merge auto-generated corpus (src/corpus.generated.js) if present and intact
try {
  const { verifyCorpusIntegrity } = await import('./corpus-integrity.js');
  await verifyCorpusIntegrity();
  // eslint-disable-next-line no-undef
  const generated = await import('./corpus.generated.js');
  addPopularEntries('npm', generated.NPM_GENERATED || []);
  addPopularEntries('pypi', generated.PYPI_GENERATED || []);
} catch (err) {
  if (err.code === 'ECORPUS_TAMPERED') {
    throw err;
  }
  // generated corpus not built yet — curated corpus still active
}

export function corpusSize(ecosystem) {
  return CORPUS[ecosystem] ? CORPUS[ecosystem].length : 0;
}

// Membership check without scoring — offline/privacy mode uses this to verify
// popular packages straight from the bundled corpus with zero network calls.
export function isPopularPackage(name, ecosystem, externalCorpus = null) {
  if (!name) return false;
  const lower = name.toLowerCase();
  if (externalCorpus && Array.isArray(externalCorpus[ecosystem])) {
    return externalCorpus[ecosystem].some(x => (typeof x === 'string' ? x.toLowerCase() : x.canonical.toLowerCase()) === lower);
  }
  if (!CORPUS_EXACT[ecosystem]) return false;
  // Scoped packages must match their exact scoped name; stripping scopes allows
  // malicious packages like @evil/lodash to masquerade as popular packages offline.
  if (CORPUS_EXACT[ecosystem].has(lower)) return true;
  if (ecosystem === 'pypi' || ecosystem === 'cargo') {
    return CORPUS_CANON[ecosystem].has(sepCanonical(lower));
  }
  return false;
}

export function findTyposquatCandidate(name, ecosystem, ageDays = null, externalCorpus = null) {
  if (typeof ageDays === 'object' && ageDays !== null) {
    externalCorpus = ageDays;
    ageDays = null;
  }
  const corpus = (externalCorpus && Array.isArray(externalCorpus[ecosystem]))
    ? externalCorpus[ecosystem].map(item => (typeof item === 'string' ? { canonical: item, normalized: normalizeName(item.startsWith('@') ? item.slice(item.indexOf('/') + 1) : item) } : item))
    : CORPUS[ecosystem];
  if (!corpus || !name) return null;

  const isExactPopular = isPopularPackage(name, ecosystem, externalCorpus);
  if (isExactPopular) return null;

  // The same package spelled the other way (tokio_util / tokio-util) is not a
  // squat: only the separator convention differs, the identity is identical.
  if ((ecosystem === 'pypi' || ecosystem === 'cargo') && !externalCorpus) {
    const canon = sepCanonical(name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name);
    if (CORPUS_CANON[ecosystem].has(canon)) return null;
  }

  // A scoped name is only ever compared to scoped corpus entries, and an unscoped
  // name only to unscoped ones. Comparing the bare package part across that boundary
  // flagged `@vueuse/core` as a lookalike of `cors`: the scope is part of the
  // identity, so stripping it manufactures squats that do not exist.
  const isScoped = ecosystem === 'npm' && name.startsWith('@') && name.includes('/');
  const scopePart = isScoped ? name.slice(0, name.indexOf('/')) : '';
  const pkgPart = isScoped ? name.slice(name.indexOf('/') + 1) : name;
  const normalizedPkg = normalizeName(pkgPart);
  const normalizedScope = isScoped ? normalizeName(scopePart) : '';

  let best = null;
  for (const entry of corpus) {
    // Never compare across the scope boundary.
    const entryScoped = entry.canonical.startsWith('@');
    if (isScoped !== entryScoped) continue;

    let entryPkgRaw = entry.canonical;
    let entryScope = '';
    if (entryScoped) {
      const slash = entry.canonical.indexOf('/');
      entryScope = entry.canonical.slice(0, slash);
      entryPkgRaw = entry.canonical.slice(slash + 1);
    }
    if (!entryPkgRaw) continue;
    // Corpus `normalized` is built inconsistently (curated/generated keep the scope,
    // external corpora strip it), so derive the package-part form from `canonical`.
    if (entry._pkgNorm === undefined) entry._pkgNorm = normalizeName(entryPkgRaw);
    const pkgDist = editDistance(normalizedPkg, entry._pkgNorm);

    if (!isScoped) {
      if (pkgPart === entryPkgRaw) continue;
      const variant = pkgDist === 0 || isCloseVariant(pkgDist, entry._pkgNorm.length);
      if (!variant) continue;
      if (!best || pkgDist < best.distance) best = { canonical: entry.canonical, distance: pkgDist };
      continue;
    }

    // Scoped: same scope -> package-part similarity decides. Different scope ->
    // only a lookalike scope carrying the identical package part is impersonation;
    // a shared generic package part under an unrelated scope is not a squat.
    const scopeDist = editDistance(normalizedScope, normalizeName(entryScope));
    if (scopeDist === 0) {
      if (pkgPart === entryPkgRaw) continue;
      const variant = pkgDist === 0 || isCloseVariant(pkgDist, entry._pkgNorm.length);
      if (!variant) continue;
      if (!best || pkgDist < best.distance) best = { canonical: entry.canonical, distance: pkgDist };
    } else if (pkgDist === 0 && (scopeDist === 1 || (scopeDist === 2 && normalizedScope.length >= 8))) {
      if (!best || scopeDist < best.distance) best = { canonical: entry.canonical, distance: scopeDist };
    }
  }
  if (!best) return null;

  const established = Number.isFinite(ageDays) && ageDays >= 365;
  return {
    ...best,
    target: best.canonical,
    severity: established ? 'suggestion' : 'suspect'
  };
}

// "Did you mean" text for names that turned out not to exist.
export function typosquatSuggestion(name, ecosystem) {
  const candidate = findTyposquatCandidate(name, ecosystem);
  if (!candidate || candidate.distance > 1) return null;
  return candidate.canonical;
}
