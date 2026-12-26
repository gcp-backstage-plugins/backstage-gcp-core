'use strict';
// Test fixtures of the release tooling: a throwaway repository, hand-made tarballs and a local npm registry.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { tarballName, integrity, MANIFEST } = require('./pack.cjs');

const REPOSITORY = 'https://github.com/example/suite';
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'release-test-'));
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
};

function manifestOf(name, version, extra = {}) {
  return {
    name,
    version,
    license: 'Apache-2.0',
    repository: { type: 'git', url: REPOSITORY },
    homepage: `${REPOSITORY}#readme`,
    bugs: { url: `${REPOSITORY}/issues` },
    main: 'dist/index.cjs.js',
    types: 'dist/index.d.ts',
    publishConfig: { access: 'public' },
    ...extra,
  };
}

const packageFiles = manifest => ({
  'package.json': manifest,
  'README.md': '# readme\n',
  LICENSE: 'licence\n',
  NOTICE: 'notice\n',
  'dist/index.cjs.js': 'module.exports = {};\n',
  'dist/index.d.ts': 'export {};\n',
});

function tarball(out, files) {
  const dir = temp();
  for (const [file, content] of Object.entries(files)) write(path.join(dir, 'package', file), content);
  execFileSync('tar', ['-czf', out, '-C', dir, ...Object.keys(files).map(f => `package/${f}`)]);
  return out;
}

/** A repository of two packages, `@demo/b` depending on `@demo/a`, at `version` with a changelog section. */
function repository(version = '1.0.0') {
  const root = temp();
  write(path.join(root, 'plugins/a/package.json'), manifestOf('@demo/a', version));
  write(path.join(root, 'plugins/b/package.json'), manifestOf('@demo/b', version, { dependencies: { '@demo/a': 'workspace:^' } }));
  write(path.join(root, 'CHANGELOG.md'), `# Changelog\n\n## ${version} - 2026-01-01\n\n- first\n`);
  return root;
}

/** The packed directory of `repository()`, as pack would write it. */
function packed({ version = '1.0.0', commit = 'abc123', marker = '' } = {}) {
  const dir = temp();
  const packages = [
    ['@demo/a', {}],
    ['@demo/b', { dependencies: { '@demo/a': `^${version}` } }],
  ].map(([name, extra]) => {
    const file = tarballName(name, version);
    tarball(path.join(dir, file), {
      ...packageFiles(manifestOf(name, version, extra)),
      'dist/index.cjs.js': `module.exports = '${name}${marker}';\n`,
    });
    return { name, version, file, integrity: integrity(path.join(dir, file)) };
  });
  const manifest = { version, commit, packages };
  write(path.join(dir, MANIFEST), manifest);
  return { dir, manifest };
}

/** Enough of an npm registry for `npm publish` and `npm install`. `reject(name)` makes a publication fail. */
async function registry({ reject = () => false } = {}) {
  const store = new Map();
  const tarballs = new Map();
  const puts = [];
  // As registry.npmjs.org does for 300 seconds: an answer is served again from the cache unless `?write=true` is asked.
  const cached = new Map();
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const { pathname, searchParams } = new URL(request.url, 'http://localhost');
      const send = (status, body) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
      };
      if (tarballs.has(pathname)) return send(200, tarballs.get(pathname));
      const name = decodeURIComponent(pathname.slice(1));
      if (request.method === 'GET') {
        const answer = store.has(name) ? [200, JSON.stringify(store.get(name))] : [404, '{"error":"Not found"}'];
        if (searchParams.get('write') !== 'true' && !cached.has(name)) cached.set(name, answer);
        const [status, body] = searchParams.get('write') === 'true' ? answer : cached.get(name);
        return send(status, Buffer.from(body));
      }
      if (request.method !== 'PUT') return send(404, { error: 'Not found' });
      puts.push(name);
      if (reject(name)) return send(500, { error: 'injected failure' });
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const document = store.get(name) ?? { name, versions: {}, 'dist-tags': {} };
      for (const [version, entry] of Object.entries(body.versions)) {
        if (document.versions[version]) return send(403, { error: 'cannot publish over an existing version' });
        const route = `/tarballs/${name.replace('/', '-')}-${version}.tgz`;
        const [attachment] = Object.values(body._attachments);
        tarballs.set(route, Buffer.from(attachment.data, 'base64'));
        entry.dist.tarball = `${url}${route.slice(1)}`;
        document.versions[version] = entry;
      }
      document['dist-tags'] = { ...document['dist-tags'], ...body['dist-tags'] };
      store.set(name, document);
      return send(201, { ok: true });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // An npm configuration of our own: the developer's ~/.npmrc is not read, the token is a dummy for this server.
  const userconfig = path.join(temp(), 'npmrc');
  write(userconfig, `//127.0.0.1:${server.address().port}/:_authToken=${crypto.randomUUID()}\nfetch-retries=0\n`);
  const env = { PATH: process.env.PATH, HOME: path.dirname(userconfig), npm_config_userconfig: userconfig };
  return { url, store, puts, env, userconfig, close: () => server.close() };
}

module.exports = { REPOSITORY, temp, write, manifestOf, packageFiles, tarball, repository, packed, registry };
