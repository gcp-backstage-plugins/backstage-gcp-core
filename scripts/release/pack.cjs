'use strict';
// Packing and checking the content of the tarballs (docs/RELEASING.md §Dry run). Yarn packs: it runs each package's
// `prepack` (build, publishConfig) and turns `workspace:^` into a version range, which npm does not do. npm later
// publishes exactly these files (publish.cjs).
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { readJson, workspaces, commonVersion } = require('./lib.cjs');
const { setVersion } = require('./version.cjs');
const { undeclared } = require('./imports.cjs');

const MANIFEST = 'release-manifest.json';

/** Files of a .tgz as a Map of path (without the leading `package/`) to content. Reads ustar, pax and GNU names. */
function tarEntries(tarball) {
  const data = zlib.gunzipSync(fs.readFileSync(tarball));
  const field = (header, start, length) => {
    const raw = header.subarray(start, start + length);
    const end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8');
  };
  const entries = new Map();
  let longName;
  for (let offset = 0; offset + 512 <= data.length; ) {
    const header = data.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const size = parseInt(field(header, 124, 12).trim() || '0', 8);
    const type = field(header, 156, 1) || '0';
    const body = data.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1];
      continue;
    }
    if (type === 'L') {
      longName = body.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (type === 'g' || type === '5') continue;
    const prefix = field(header, 345, 155);
    const name = longName ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    longName = undefined;
    if (type !== '0' && type !== '7') throw new Error(`${path.basename(tarball)}: ${name} is not a regular file`);
    entries.set(name.replace(/^package\//, ''), Buffer.from(body));
  }
  return entries;
}

const integrity = file => `sha512-${crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64')}`;

const ALLOWED = [/^package\.json$/, /^README\.md$/, /^LICENSE$/, /^NOTICE$/, /^dist\/[\w./-]+\.(js|d\.ts|css|map)$/];
const TEST_FILE = /(^|\/)(__tests__|__fixtures__|__mocks__|__testUtils__)\/|\.(test|spec|stories)\.|(^|\/)setupTests\./i;
// Directories that only exist on a build machine. The build directory itself is added by the caller.
const MACHINE_PATHS = ['/home/runner/', '/__w/', '/Users/', 'file:///'];
/**
 * Whether `files` declares this file beside the build (`migrations/` of a backend): a file or a directory, never a glob.
 * `dist` stays under ALLOWED, and `src` is never published.
 */
const declaredByFiles = (manifest, file) =>
  (manifest.files ?? [])
    .map(entry => entry.replace(/^\.?\//, '').replace(/(\/\*\*(\/\*)?|\/)$/, ''))
    .filter(entry => entry && !/[!*?{}[\]]/.test(entry) && !['dist', 'src'].includes(entry.split('/')[0]))
    .some(entry => file === entry || file.startsWith(`${entry}/`));

// What a declared file may be: an allow-list, then the names and contents that are never published.
const DECLARED_KINDS = /(\.(c?js|mjs|sql|json|ya?ml|md|map|css|svg|png)|\.d\.ts)$/;
const SECRET_DATA = /(secret|credential|token|service[-_]?account|private[-_]?key|\.env)[^/]*\.(json|ya?ml|md)$/i;
const SECRET_CONTENT = /-----BEGIN [A-Z ]*PRIVATE KEY|"private_key"\s*:/;

/** Why a file that `files` declares must not be published, or undefined. */
function unfit(file, content) {
  const parts = file.split('/');
  if (parts.some(part => part.startsWith('.'))) return 'dotfile';
  if (parts.slice(0, -1).some(part => /^(tests?|fixtures?|__snapshots__)$/i.test(part))) return 'test or fixture file';
  if (!DECLARED_KINDS.test(file)) return 'unexpected file (only code, declarations and data)';
  if (SECRET_DATA.test(file) || SECRET_CONTENT.test(content.toString('utf8'))) return 'secret or key file';
  return undefined;
}

const DEPENDENCY_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'];

/** Every reason this tarball must not be published; an empty list when it is fine. */
function checkTarball(tarball, { name, version, siblings, repositoryUrl, buildRoot }) {
  const problems = [];
  const entries = tarEntries(tarball);
  const bad = message => problems.push(`${name}: ${message}`);
  const manifestRaw = entries.get('package.json');
  if (!manifestRaw) return [`${name}: no package.json`];
  const manifest = JSON.parse(manifestRaw.toString('utf8'));

  for (const [file, content] of entries) {
    // backstage-cli's prepack turns config.d.ts into the file `configSchema` names (config.schema.json).
    const schema = typeof manifest.configSchema === 'string' && (file === manifest.configSchema || file === 'config.d.ts');
    if (TEST_FILE.test(file)) bad(`test or fixture file ${file}`);
    else if (schema || (!file.split('/').includes('..') && ALLOWED.some(rule => rule.test(file)))) continue;
    else if (!file.split('/').includes('..') && declaredByFiles(manifest, file)) {
      const why = unfit(file, content);
      if (why) bad(`${why} ${file}`);
    } else bad(`unexpected file ${file}`);
  }
  for (const required of ['README.md', 'LICENSE', 'NOTICE']) if (!entries.has(required)) bad(`${required} is missing`);
  if (typeof manifest.configSchema === 'string' && !entries.has(manifest.configSchema)) {
    bad(`configSchema ${manifest.configSchema} is missing`);
  }
  for (const key of ['main', 'types', 'module']) {
    const target = manifest[key];
    if (target === undefined && key === 'module') continue;
    if (!target || !target.startsWith('dist/') || !entries.has(target)) bad(`"${key}" (${target}) is not a built file`);
  }

  if (manifest.name !== name) bad(`package.json names ${manifest.name}`);
  if (manifest.version !== version) bad(`version ${manifest.version}, expected ${version}`);
  if (manifest.private) bad('marked private');
  if (manifest.publishConfig?.access !== 'public') bad('publishConfig.access is not "public"');
  if (manifest.license !== 'Apache-2.0') bad('license is not Apache-2.0');
  if (manifest.repository?.url !== repositoryUrl) bad(`repository.url is not ${repositoryUrl}`);
  if (!manifest.homepage) bad('no homepage');
  if (!manifest.bugs?.url) bad('no bugs.url');
  for (const script of ['preinstall', 'install', 'postinstall']) {
    if (manifest.scripts?.[script]) bad(`has a ${script} script`);
  }
  for (const field of DEPENDENCY_FIELDS) {
    for (const [dep, range] of Object.entries(manifest[field] ?? {})) {
      if (/^(workspace|portal|link|file|patch|git)\b|:\/\//.test(range)) bad(`${field}.${dep} is "${range}"`);
      else if (siblings.includes(dep) && range !== `^${version}`) bad(`${field}.${dep} is "${range}", expected ^${version}`);
    }
  }

  // What the built files import must come with the package: an installer that does not hoist finds nothing else.
  const declared = new Set([manifest.name, ...DEPENDENCY_FIELDS.flatMap(field => Object.keys(manifest[field] ?? {}))]);
  for (const [file, content] of entries) {
    if (!/^dist\/.*(\.[cm]?js|\.d\.ts)$/.test(file)) continue;
    const declaration = file.endsWith('.d.ts');
    for (const dep of undeclared(content.toString('utf8'), { declared, declaration })) {
      bad(`${file} imports ${dep}, which package.json does not declare`);
    }
  }

  const paths = [...MACHINE_PATHS, `${path.resolve(buildRoot)}/`];
  for (const [file, content] of entries) {
    const text = content.toString('utf8');
    const found = paths.find(p => text.includes(p));
    if (found) bad(`${file} contains an absolute path (${found})`);
    if (file.endsWith('.map')) {
      const map = JSON.parse(text);
      const sources = [map.sourceRoot ?? '', ...(map.sources ?? [])];
      if (sources.some(source => path.posix.isAbsolute(source) || /^[a-z]+:/i.test(source))) {
        bad(`${file} has an absolute source`);
      }
    }
  }
  return problems;
}

function yarnRelease(root) {
  const line = /^yarnPath:\s*(\S+)/m.exec(fs.readFileSync(path.join(root, '.yarnrc.yml'), 'utf8'));
  if (!line) throw new Error('no yarnPath in .yarnrc.yml');
  return path.join(root, line[1]);
}

const tarballName = (name, version) => `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;

/**
 * Packs every publishable package into `out` from a clean build and writes the release manifest. `prerelease`
 * (for example `bootstrap.0`) packs `X.Y.Z-bootstrap.0` without leaving the version in the checkout.
 */
function packAll({ root, out, prerelease, commit, run = execFileSync }) {
  const packages = workspaces(root);
  const base = commonVersion(packages);
  if (prerelease !== undefined && !/^[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*$/.test(prerelease)) {
    throw new Error(`invalid prerelease "${prerelease}"`);
  }
  const version = prerelease ? `${base}-${prerelease}` : base;
  fs.mkdirSync(out, { recursive: true });
  if (fs.readdirSync(out).length > 0) throw new Error(`${out} is not empty`);

  // A stale declaration or build output would be packed as if it were current.
  fs.rmSync(path.join(root, 'dist-types'), { recursive: true, force: true });
  for (const pkg of packages) fs.rmSync(path.join(pkg.dir, 'dist'), { recursive: true, force: true });

  const originals = packages.map(p => [path.join(p.dir, 'package.json'), fs.readFileSync(path.join(p.dir, 'package.json'))]);
  const packed = [];
  try {
    if (prerelease) for (const [file] of originals) setVersion(file, version);
    for (const pkg of packages) {
      const file = tarballName(pkg.name, version);
      run(process.execPath, [yarnRelease(root), 'workspace', pkg.name, 'pack', '--out', path.resolve(out, file)], {
        cwd: root,
        stdio: 'inherit',
      });
      packed.push({ name: pkg.name, version, file, integrity: integrity(path.join(out, file)) });
    }
  } finally {
    for (const [file, content] of originals) fs.writeFileSync(file, content);
  }
  const manifest = { version, commit, packages: packed };
  fs.writeFileSync(path.join(out, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Checks a directory written by packAll against the repository; returns the manifest, the problems and the files. */
function checkRelease({ root, dir }) {
  const manifest = readJson(path.join(dir, MANIFEST));
  const packages = workspaces(root);
  const siblings = packages.map(p => p.name);
  const problems = [];
  const files = {};
  if (manifest.packages.map(p => p.name).join() !== siblings.join()) {
    problems.push(`the release holds ${manifest.packages.map(p => p.name)}, the repository ${siblings}`);
  }
  for (const entry of manifest.packages) {
    const tarball = path.join(dir, entry.file);
    if (integrity(tarball) !== entry.integrity) {
      problems.push(`${entry.name}: ${entry.file} does not match its recorded checksum`);
      continue;
    }
    const pkg = packages.find(p => p.name === entry.name);
    files[entry.name] = [...tarEntries(tarball).keys()].sort();
    problems.push(
      ...checkTarball(tarball, {
        name: entry.name,
        version: manifest.version,
        siblings,
        repositoryUrl: pkg?.manifest.repository?.url,
        buildRoot: root,
      }),
    );
  }
  return { manifest, problems, files };
}

module.exports = { MANIFEST, tarEntries, integrity, checkTarball, packAll, checkRelease, tarballName };
