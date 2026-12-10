// Kotlin / Gradle / Maven dependency extraction:
// - build.gradle.kts / build.gradle / settings.gradle.kts / settings.gradle
// - gradle/libs.versions.toml (Version Catalogs)
// - pom.xml (Maven POM)
// - .kt / .kts files (@file:DependsOn script dependencies)

// (No core-plugin name list: a plugin id without a dot is by construction a Gradle
// core plugin or a local script plugin — portal plugin ids are reverse-DNS
// namespaced — so the dot check in makePluginRef() covers it generally.)

const CONFIG_PREFIX = /^\s*(?:[a-zA-Z0-9_]+\.)?(implementation|api|compileOnly|runtimeOnly|testImplementation|testCompileOnly|testRuntimeOnly|androidTestImplementation|androidTestCompileOnly|kapt|ksp|annotationProcessor|classpath|debugImplementation|releaseImplementation|compile|runtime)\b/i;

// Version segments may be Gradle interpolations ("$ver", "${versions.foo}")
// or carry classifiers ("g:a:1.0:sources") — both must still yield g:a (#31).
const STRING_DEP_REGEX = /(?:platform|enforcedPlatform)?\s*\(?\s*['"]([a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+(?::[a-zA-Z0-9_.${}-]+)?)['"]/g;
const NAMED_DEP_REGEX = /group\s*[:=]\s*['"]([a-zA-Z0-9_.-]+)['"]\s*,\s*name\s*[:=]\s*['"]([a-zA-Z0-9_.-]+)['"]/g;
const PLUGIN_REGEX = /id\s*(?:\(\s*|\s+)['"]([a-zA-Z0-9_.-]+)['"]/g;
const PLUGINS_BLOCK_OPEN = /(?:^|[^\w.])plugins\s*\{/;
const PLUGIN_VERSION_ON_LINE = /\bversion\s*(?:\(\s*)?['"]([^'"]+)['"]/;
const KOTLIN_PLUGIN_REGEX = /kotlin\s*\(\s*['"]([a-zA-Z0-9_.-]+)['"]\s*\)/g;

// kotlin("jvm") in a plugins block is Kotlin-DSL sugar for `org.jetbrains.kotlin.<shorthand>`:
// the Gradle Kotlin plugin group publishes every shorthand under that prefix, so
// the mapping is a rule, not a list. A shorthand already qualified with the group
// (kotlin("org.jetbrains.kotlin.jvm")) is passed through unchanged.
const KOTLIN_PLUGIN_GROUP = 'org.jetbrains.kotlin';
function kotlinShorthandToId(shorthand) {
  const s = String(shorthand || '').trim();
  if (!s) return '';
  if (s === KOTLIN_PLUGIN_GROUP || s.startsWith(`${KOTLIN_PLUGIN_GROUP}.`)) return s;
  return `${KOTLIN_PLUGIN_GROUP}.${s}`;
}

// Net { minus } outside string literals, so braces in quoted coordinates and
// interpolations do not corrupt plugins-block tracking.
function braceDelta(text) {
  let delta = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{') delta++;
    else if (ch === '}') delta--;
  }
  return delta;
}

// A plugins-block id() is a plugin id, never a group:artifact coordinate.
// Only a versioned declaration must be fetched from a plugin repository, so
// only then is the `<id>:<id>.gradle.plugin` marker coordinate emitted (the
// Maven check probes plugins.gradle.org first for markers). A bare id() is
// resolved by Gradle from core plugins, an included build
// (build-logic/buildSrc script plugins), or a parent-managed version; the
// extractor cannot tell those apart without the tree, so it emits an honest
// UNKNOWN the scanner buckets as a warning instead of probing Maven Central
// with a fabricated coordinate (FP-1).
function makePluginRef(pluginId, version, hasVersion, filePath, line, raw) {
  if (!pluginId || !pluginId.includes('.')) return null;
  if (hasVersion) {
    return {
      name: `${pluginId}:${pluginId}.gradle.plugin`,
      pluginId,
      isPlugin: true,
      ecosystem: 'maven',
      version: version || '',
      file: filePath,
      line,
      raw
    };
  }
  return {
    name: pluginId,
    pluginId,
    isPlugin: true,
    ecosystem: 'gradle-plugin',
    version: '',
    status: 'UNKNOWN',
    risk: 'WARN',
    exists: null,
    localPluginPaths: [
      `build-logic/src/main/kotlin/${pluginId}.gradle.kts`,
      `buildSrc/src/main/kotlin/${pluginId}.gradle.kts`
    ],
    file: filePath,
    line,
    raw,
    message: `Gradle plugin '${pluginId}' declared without a version; resolved from core, an included build (e.g. build-logic/src/main/kotlin/${pluginId}.gradle.kts), or a parent-managed version — not probed as a Maven coordinate.`
  };
}

export function extractGradleDependencies(source, filePath = 'build.gradle.kts') {
  const packages = new Map();
  const lines = source.split(/\r?\n/);

  let inBlockComment = false;
  let pluginsDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    if (inBlockComment) {
      const endIdx = line.indexOf('*/');
      if (endIdx !== -1) {
        inBlockComment = false;
        line = line.slice(endIdx + 2);
      } else {
        continue;
      }
    }

    const startIdx = line.indexOf('/*');
    if (startIdx !== -1) {
      const endIdx = line.indexOf('*/', startIdx + 2);
      if (endIdx !== -1) {
        line = line.slice(0, startIdx) + line.slice(endIdx + 2);
      } else {
        inBlockComment = true;
        line = line.slice(0, startIdx);
      }
    }

    const commentIdx = line.indexOf('//');
    if (commentIdx !== -1) {
      line = line.slice(0, commentIdx);
    }

    const trimmed = line.trim();
    if (!trimmed) continue;

    // 1. Plugins: id("com.example.plugin") — only inside a plugins { } block
    // (or as a bare statement line in a fragment), never mixed with the
    // dependencies { } extraction below.
    const delta = braceDelta(line);
    const openMatch = line.match(PLUGINS_BLOCK_OPEN);
    const wasInPlugins = pluginsDepth > 0;
    const inPlugins = wasInPlugins || openMatch !== null;
    const pluginStatement = /^id\s*(?:\(|\s+['"])/.test(trimmed) || /^kotlin\s*\(/.test(trimmed);
    if (inPlugins || pluginStatement) {
      const collect = (regex, mapId) => {
        regex.lastIndex = 0;
        const found = [];
        let m;
        while ((m = regex.exec(line)) !== null) {
          found.push({ id: mapId(m[1].trim()), index: m.index, end: m.index + m[0].length });
        }
        for (let k = 0; k < found.length; k++) {
          const segment = line.slice(found[k].end, k + 1 < found.length ? found[k + 1].index : line.length);
          const versionMatch = segment.match(PLUGIN_VERSION_ON_LINE);
          const ref = makePluginRef(found[k].id, versionMatch ? versionMatch[1].trim() : '', !!versionMatch, filePath, i + 1, trimmed);
          if (ref) packages.set(packages.size, ref);
        }
      };
      collect(PLUGIN_REGEX, id => id);
      collect(KOTLIN_PLUGIN_REGEX, shorthand => kotlinShorthandToId(shorthand));
    }
    if (wasInPlugins) {
      pluginsDepth = Math.max(0, pluginsDepth + delta);
    } else if (openMatch) {
      pluginsDepth = Math.max(0, braceDelta(line.slice(openMatch.index)));
    }

    // 2. Dependencies
    if (CONFIG_PREFIX.test(trimmed)) {
      NAMED_DEP_REGEX.lastIndex = 0;
      let namedMatch;
      let matchedNamed = false;
      while ((namedMatch = NAMED_DEP_REGEX.exec(line)) !== null) {
        matchedNamed = true;
        const group = namedMatch[1].trim();
        const artifact = namedMatch[2].trim();
        const coord = `${group}:${artifact}`;
        if (coord) {
          packages.set(packages.size, {
            name: coord,
            groupId: group,
            artifactId: artifact,
            ecosystem: 'maven',
            file: filePath,
            line: i + 1,
            raw: trimmed
          });
        }
      }

      if (!matchedNamed) {
        STRING_DEP_REGEX.lastIndex = 0;
        let strMatch;
        while ((strMatch = STRING_DEP_REGEX.exec(line)) !== null) {
          const rawCoord = strMatch[1].trim();
          const parts = rawCoord.split(':');
          if (parts.length >= 2) {
            const group = parts[0].trim();
            const artifact = parts[1].trim();
            const version = parts[2] ? parts[2].trim() : '';
            if (group === 'project' || group === 'file' || group === 'files') continue;

            const coord = `${group}:${artifact}`;
            if (coord) {
              packages.set(packages.size, {
                name: coord,
                groupId: group,
                artifactId: artifact,
                version,
                ecosystem: 'maven',
                file: filePath,
                line: i + 1,
                raw: trimmed
              });
            }
          }
        }
      }
    }
  }

  return Array.from(packages.values());
}

export function extractLibsVersionsToml(source, filePath = 'gradle/libs.versions.toml') {
  const packages = new Map();
  const cleanSource = (source || '').replace(/^\uFEFF/, '');
  const lines = cleanSource.replace(/\r\n/g, '\n').split('\n');
  let currentSection = '';

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const hashIdx = line.indexOf('#');
    if (hashIdx !== -1) line = line.slice(0, hashIdx);
    const trimmed = line.trim();
    if (!trimmed) continue;

    const sectionMatch = trimmed.match(/^\[([a-zA-Z0-9_.-]+)\]/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].toLowerCase();
      continue;
    }

    if (currentSection === 'libraries') {
      const strMatch = trimmed.match(/^[a-zA-Z0-9_.-]+\s*=\s*['"]([a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+(?::[a-zA-Z0-9_.-]+)?)['"]/);
      if (strMatch) {
        const parts = strMatch[1].split(':');
        const coord = `${parts[0]}:${parts[1]}`;
        if (coord) {
          packages.set(packages.size, {
            name: coord,
            groupId: parts[0],
            artifactId: parts[1],
            version: parts[2] || '',
            raw: trimmed,
            ecosystem: 'maven',
            file: filePath,
            line: i + 1
          });
        }
        continue;
      }

      const moduleMatch = trimmed.match(/module\s*=\s*['"]([a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+)['"]/);
      if (moduleMatch) {
        const parts = moduleMatch[1].split(':');
        const coord = `${parts[0]}:${parts[1]}`;
        if (coord) {
          packages.set(packages.size, {
            name: coord,
            groupId: parts[0],
            artifactId: parts[1],
            raw: trimmed,
            ecosystem: 'maven',
            file: filePath,
            line: i + 1
          });
        }
        continue;
      }

      const groupMatch = trimmed.match(/group\s*=\s*['"]([a-zA-Z0-9_.-]+)['"]/);
      const nameMatch = trimmed.match(/name\s*=\s*['"]([a-zA-Z0-9_.-]+)['"]/);
      if (groupMatch && nameMatch) {
        const coord = `${groupMatch[1]}:${nameMatch[1]}`;
        if (coord) {
          packages.set(packages.size, {
            name: coord,
            groupId: groupMatch[1],
            artifactId: nameMatch[1],
            raw: trimmed,
            ecosystem: 'maven',
            file: filePath,
            line: i + 1
          });
        }
        continue;
      }
    } else if (currentSection === 'plugins') {
      const idMatch = trimmed.match(/id\s*=\s*['"]([a-zA-Z0-9_.-]+)['"]/);
      if (idMatch && idMatch[1].includes('.')) {
        // version / version.ref on the same entry means the portal must be
        // consulted; without either, makePluginRef keeps it off Maven.
        const versionMatch = trimmed.match(/\bversion\s*=\s*['"]([^'"]+)['"]/);
        const hasVersion = !!versionMatch || /\bversion\.ref\s*=/.test(trimmed);
        const ref = makePluginRef(idMatch[1], versionMatch ? versionMatch[1] : '', hasVersion, filePath, i + 1, trimmed);
        if (ref) packages.set(packages.size, ref);
        continue;
      }
      const strPlugin = trimmed.match(/^[a-zA-Z0-9_.-]+\s*=\s*['"]([a-zA-Z0-9_.-]+)(?::([a-zA-Z0-9_.-]+))?['"]/);
      if (strPlugin && strPlugin[1].includes('.')) {
        const ref = makePluginRef(strPlugin[1], strPlugin[2] || '', !!strPlugin[2], filePath, i + 1, trimmed);
        if (ref) packages.set(packages.size, ref);
      }
    }
  }

  return Array.from(packages.values());
}

export function extractPomXml(source, filePath = 'pom.xml') {
  const packages = new Map();
  const depBlockRegex = /<dependency>([\s\S]*?)<\/dependency>/g;
  let match;

  while ((match = depBlockRegex.exec(source)) !== null) {
    const block = match[1];
    const groupMatch = block.match(/<groupId>\s*([a-zA-Z0-9_.-]+)\s*<\/groupId>/);
    const artifactMatch = block.match(/<artifactId>\s*([a-zA-Z0-9_.-]+)\s*<\/artifactId>/);
    const versionMatch = block.match(/<version>\s*([a-zA-Z0-9_.-]+)\s*<\/version>/);

    if (groupMatch && artifactMatch) {
      const group = groupMatch[1].trim();
      const artifact = artifactMatch[1].trim();
      if (group.startsWith('$') || artifact.startsWith('$')) continue;

      const coord = `${group}:${artifact}`;
      if (coord) {
        const line = source.slice(0, match.index).split('\n').length;
        packages.set(packages.size, {
          name: coord,
          groupId: group,
          artifactId: artifact,
          version: versionMatch ? versionMatch[1].trim() : '',
          raw: match[0].replace(/\s+/g, ' ').trim(),
          ecosystem: 'maven',
          file: filePath,
          line
        });
      }
    }
  }

  return Array.from(packages.values());
}

export function extractKotlinScriptDependsOn(source, filePath = '') {
  const packages = new Map();
  const lines = source.split(/\r?\n/);
  const DEPENDS_ON_REGEX = /@(?:file:)?DependsOn\s*\(\s*['"]([a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+(?::[a-zA-Z0-9_.-]+)?)['"]\s*\)/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let match;
    DEPENDS_ON_REGEX.lastIndex = 0;
    while ((match = DEPENDS_ON_REGEX.exec(line)) !== null) {
      const rawCoord = match[1].trim();
      const parts = rawCoord.split(':');
      if (parts.length >= 2) {
        const group = parts[0].trim();
        const artifact = parts[1].trim();
        const coord = `${group}:${artifact}`;
        if (coord) {
          packages.set(packages.size, {
            name: coord,
            groupId: group,
            artifactId: artifact,
            version: parts[2] || '',
            raw: match[0].trim(),
            ecosystem: 'maven',
            file: filePath,
            line: i + 1
          });
        }
      }
    }
  }

  return Array.from(packages.values());
}
