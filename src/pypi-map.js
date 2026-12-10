// Mapping of common Python top-level import names to their canonical PyPI distribution names.
// Only real import≠dist mismatches belong here — PyPI normalizes case on its own.
export const PYPI_IMPORT_TO_DIST = new Map([
  ['pil', 'Pillow'],
  ['yaml', 'PyYAML'],
  ['cv2', 'opencv-python'],
  ['sklearn', 'scikit-learn'],
  ['bs4', 'beautifulsoup4'],
  // Sphinx ecosystem: the dist uses a dash where the import uses none.
  ['sphinxlint', 'sphinx-lint'],
  // pyannotate ships its importable package as `pyannotate_runtime`.
  ['pyannotate_runtime', 'pyannotate'],
  ['dateutil', 'python-dateutil'],
  ['openssl', 'pyOpenSSL'],
  ['dotenv', 'python-dotenv'],
  ['jwt', 'PyJWT'],
  ['serial', 'pyserial'],
  ['git', 'GitPython'],
  ['bio', 'biopython'],
  ['magic', 'python-magic'],
  ['fitz', 'PyMuPDF'],
  ['crypto', 'pycryptodome'],
  ['cryptodome', 'pycryptodomex'],
  ['discord', 'discord.py'],
  ['telegram', 'python-telegram-bot'],
  ['slack_sdk', 'slack-sdk'],
  ['docx', 'python-docx'],
  ['pptx', 'python-pptx'],
  ['jose', 'python-jose'],
  ['dns', 'dnspython'],
  ['usb', 'pyusb'],
  ['win32api', 'pywin32'],
  ['win32con', 'pywin32'],
  ['win32gui', 'pywin32'],
  ['win32com', 'pywin32'],
  ['pythoncom', 'pywin32'],
  ['pkg_resources', 'setuptools'],
  ['tortoise', 'tortoise-orm'],
  ['opengl', 'PyOpenGL'],
  ['websocket', 'websocket-client'],
  ['attr', 'attrs'],
  ['multipart', 'python-multipart'],
  ['levenshtein', 'Levenshtein'],
  ['psycopg2', 'psycopg2-binary'],
  ['pydantic_core', 'pydantic-core'],
  ['pydantic_settings', 'pydantic-settings'],
  ['grpc', 'grpcio'],
  ['mysqldb', 'mysqlclient'],
  ['wx', 'wxPython'],
  ['llama_cpp', 'llama-cpp-python'],
  ['appium', 'Appium-Python-Client'],
  ['uuid_extensions', 'uuid7'],
  ['traceloop', 'traceloop-sdk'],
  ['pinecone', 'pinecone-client'],
  ['qdrant_client', 'qdrant-client'],
  ['sentence_transformers', 'sentence-transformers'],
  ['huggingface_hub', 'huggingface-hub'],
  ['playwright', 'playwright'],
  ['googleapiclient', 'google-api-python-client']
]);

const EXTRA_MAP = new Map();

// Runtime extension for .slopdepsrc.json (private distributions, internal forks)
export function extendImportMap(entries) {
  if (!entries || typeof entries !== 'object') return;
  for (const [importName, distName] of Object.entries(entries)) {
    if (typeof importName === 'string' && typeof distName === 'string' && distName.trim()) {
      EXTRA_MAP.set(importName.toLowerCase(), distName.trim());
    }
  }
}

// google.cloud.vision_v1 ships in google-cloud-vision: the _v<N> client-version
// suffix is a module rename, not part of the dist name (google-cloud-vision-v1 404s).
function googleServiceSegment(segment) {
  return segment.replace(/_v\d+(?:alpha|beta)?$/i, '').replace(/_/g, '-');
}

export function resolvePyPiDistributionName(importName) {
  const lower = importName.toLowerCase();
  const extra = EXTRA_MAP.get(lower);
  if (extra) return extra;
  if (PYPI_IMPORT_TO_DIST.has(lower)) {
    return PYPI_IMPORT_TO_DIST.get(lower);
  }

  // Windows pywin32 modules (win32api, win32evtlog, win32gui, pythoncom, etc.)
  if (lower.startsWith('win32') || lower === 'pythoncom') {
    return 'pywin32';
  }

  const parts = lower.split('.');
  if (parts.length > 1) {
    const [root, second, third, fourth, fifth] = parts;

    // PEP 420 namespace packages whose dist granularity is finer than the root:
    // resolve to the real service-level dist, truncating deeper submodule segments
    // (they live inside that dist, they are not dists themselves).
    if (root === 'google') {
      if (lower.startsWith('google.oauth2') || lower.startsWith('google.auth')) {
        return 'google-auth';
      }
      if (second === 'protobuf') {
        return 'protobuf';
      }
      if (second === 'cloud' && third) {
        return `google-cloud-${googleServiceSegment(third)}`;
      }
      if (second === 'ai' && third) {
        return `google-ai-${googleServiceSegment(third)}`;
      }
      // Bare google.ai is a namespace group with no single dist (google-ai 404s);
      // probe the literal root instead of inventing a service dist.
      if (second === 'ai') {
        return 'google';
      }
      return `google-${second.replace(/_/g, '-')}`;
    }
    if (root === 'azure') {
      // Azure dists are at most azure-<group>-<service> (azure-storage-blob, azure-mgmt-compute).
      return parts.slice(0, 3).join('-').replace(/_/g, '-');
    }
    if (root === 'opentelemetry') {
      if (second === 'sdk') {
        return 'opentelemetry-sdk';
      }
      if (second === 'exporter') {
        if (!third) {
          // The extractor yields bare opentelemetry.exporter for exporter.otlp.proto.*
          // imports; the otlp umbrella is the real dist shipping that namespace base.
          return 'opentelemetry-exporter-otlp';
        }
        if (third === 'otlp') {
          if (fourth === 'proto' && fifth === 'grpc') return 'opentelemetry-exporter-otlp-proto-grpc';
          if (fourth === 'proto' && fifth === 'http') return 'opentelemetry-exporter-otlp-proto-http';
          return 'opentelemetry-exporter-otlp';
        }
        return `opentelemetry-exporter-${third.replace(/_/g, '-')}`;
      }
      if (second === 'instrumentation') {
        return third
          ? `opentelemetry-instrumentation-${third.replace(/_/g, '-')}`
          : 'opentelemetry-instrumentation';
      }
      if (second === 'semconv') {
        return 'opentelemetry-semantic-conventions';
      }
      // trace/metrics/context/_logs/logs/baggage/... all ship in opentelemetry-api.
      // Probing that real dist verifies the family; inventing opentelemetry-<submodule>
      // names (opentelemetry-_logs, opentelemetry-logs) 404s and became a false CRITICAL.
      return 'opentelemetry-api';
    }
    if (root === 'zope' || root === 'backports') {
      // These namespace dists keep the dot in their real PyPI name (zope.interface,
      // backports.zoneinfo); deeper segments are submodules of that dist.
      return `${root}.${second}`;
    }
    if (root === 'paho') {
      return 'paho-mqtt';
    }

    // Unknown dotted import: probe the literal root, mapped through the table when
    // known (PIL.Image -> Pillow, grpc.* -> grpcio). Never synthesise a-b-c from a.b.c —
    // a 404 on a name we invented must not become a hallucination verdict; with the
    // root literal a 404 corresponds to a name actually present in source.
    const rootExtra = EXTRA_MAP.get(root);
    if (rootExtra) return rootExtra;
    if (PYPI_IMPORT_TO_DIST.has(root)) return PYPI_IMPORT_TO_DIST.get(root);
    return importName.split('.')[0];
  }

  // Bare namespace roots that are not themselves dists but ship via one real dist.
  if (lower === 'opentelemetry') return 'opentelemetry-api';
  if (lower === 'paho') return 'paho-mqtt';

  return importName;
}

export const normalizePypiName = resolvePyPiDistributionName;
