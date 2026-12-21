import fs from 'node:fs';
import { execSync } from 'node:child_process';

const rawTag = (process.argv[2] || '').trim();
const outPath = process.argv[3] || '';
if (!rawTag) {
  console.error('Usage: node scripts/extract-release-notes.mjs <tag> [outFile]');
  process.exit(1);
}

const version = rawTag.replace(/^v/, '');
const changelog = fs.readFileSync('CHANGELOG.md', 'utf-8').replace(/\r\n/g, '\n');
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const headingRe = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n`, 'm');
const match = headingRe.exec(changelog);

if (!match) {
  console.error(`No CHANGELOG.md entry found for version ${version}`);
  process.exit(2);
}

const start = match.index + match[0].length;
const rest = changelog.slice(start);
const nextHeading = rest.search(/^## \[/m);
let body = (nextHeading === -1 ? rest : rest.slice(0, nextHeading)).trim();

let prevTag = '';
try {
  prevTag = execSync(`git describe --tags --abbrev=0 "${rawTag}^"`, {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore']
  }).trim();
} catch {
  prevTag = '';
}

if (prevTag && prevTag !== rawTag) {
  body += `\n\n**Compare:** [\`${prevTag}...${rawTag}\`](https://github.com/viditx/slop-deps/compare/${prevTag}...${rawTag})`;
}

const output = body + '\n';
if (outPath) {
  fs.writeFileSync(outPath, output, 'utf-8');
} else {
  process.stdout.write(output);
}
