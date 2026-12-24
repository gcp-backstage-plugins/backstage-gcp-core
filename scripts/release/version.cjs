'use strict';
// Versions and changelog (docs/RELEASING.md §Versions). A change that an adopter sees adds one file in changelog.d/;
// the release pull request turns those files into one section of CHANGELOG.md and one version for all the packages.
const fs = require('node:fs');
const path = require('node:path');
const { workspaces, commonVersion } = require('./lib.cjs');

const BUMPS = { breaking: 'Breaking changes', feature: 'Added and changed', fix: 'Fixed' };
const FRAGMENTS = 'changelog.d';

function readFragments(root) {
  const dir = path.join(root, FRAGMENTS);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(name => name.endsWith('.md') && name !== 'README.md')
    .sort()
    .map(name => {
      const text = fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');
      const match = /^bump:[ \t]*(\S+)[ \t]*\n\n*([\s\S]*\S)\s*$/.exec(text);
      if (!match || !Object.hasOwn(BUMPS, match[1])) {
        throw new Error(
          `${FRAGMENTS}/${name}: the first line must be "bump: ${Object.keys(BUMPS).join('|')}", then a blank line and the text`,
        );
      }
      return { file: path.join(dir, name), bump: match[1], text: match[2] };
    });
}

/** Semantic versioning; before 1.0.0 a breaking change moves the minor and everything else the patch. */
function nextVersion(current, bumps) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
  if (!match) throw new Error(`current version ${current} is not a release version (X.Y.Z)`);
  const [major, minor, patch] = match.slice(1).map(Number);
  const breaking = bumps.includes('breaking');
  if (major === 0) return breaking ? `0.${minor + 1}.0` : `0.${minor}.${patch + 1}`;
  if (breaking) return `${major + 1}.0.0`;
  if (bumps.includes('feature')) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function changelogSection(version, date, fragments) {
  const groups = Object.entries(BUMPS)
    .map(([bump, title]) => {
      const texts = fragments.filter(f => f.bump === bump).map(f => f.text);
      return texts.length ? `### ${title}\n\n${texts.join('\n')}\n` : '';
    })
    .filter(Boolean);
  return `## ${version} - ${date}\n\n${groups.join('\n')}`;
}

function hasSection(root, version) {
  const file = path.join(root, 'CHANGELOG.md');
  if (!fs.existsSync(file)) return false;
  return fs.readFileSync(file, 'utf8').split('\n').some(line => line.startsWith(`## ${version} - `));
}

function setVersion(manifestFile, version) {
  const text = fs.readFileSync(manifestFile, 'utf8');
  const next = text.replace(/^(  "version": ")[^"]*(")/m, `$1${version}$2`);
  if (next === text && !text.includes(`  "version": "${version}"`)) throw new Error(`no version line in ${manifestFile}`);
  fs.writeFileSync(manifestFile, next);
}

/** Applies the pending changelog files: new version in every package, new section in CHANGELOG.md, files removed. */
function applyVersion(root, date) {
  const packages = workspaces(root);
  const current = commonVersion(packages);
  const fragments = readFragments(root);
  if (fragments.length === 0) throw new Error(`nothing to release: no file in ${FRAGMENTS}/`);
  const version = nextVersion(current, fragments.map(f => f.bump));
  if (hasSection(root, version)) throw new Error(`CHANGELOG.md already has a section for ${version}`);

  const file = path.join(root, 'CHANGELOG.md');
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '# Changelog\n';
  const at = before.search(/^## /m);
  const head = (at === -1 ? before : before.slice(0, at)).trimEnd();
  const tail = at === -1 ? '' : `\n${before.slice(at)}`;
  fs.writeFileSync(file, `${head}\n\n${changelogSection(version, date, fragments)}${tail}`);
  for (const pkg of packages) setVersion(path.join(pkg.dir, 'package.json'), version);
  for (const fragment of fragments) fs.rmSync(fragment.file);
  return { current, version, packages: packages.map(p => p.name) };
}

module.exports = { readFragments, nextVersion, changelogSection, hasSection, setVersion, applyVersion };
