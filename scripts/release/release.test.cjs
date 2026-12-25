'use strict';
// Run: node --test scripts/release/release.test.cjs (needs npm and tar; no network outside 127.0.0.1).
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const { workspaces, commonVersion } = require('./lib.cjs');
const { nextVersion, applyVersion } = require('./version.cjs');
const { checkTarball, checkRelease, packAll } = require('./pack.cjs');
const { refusals, publishAll, release, atLeast } = require('./publish.cjs');
const { preflight } = require('./preflight.cjs');
const first = require('./first.cjs');
const t = require('./testing.cjs');

const ROOT = path.resolve(__dirname, '..', '..');

describe('versions and changelog', () => {
  it('before 1.0.0 only a breaking change moves the minor', () => {
    assert.equal(nextVersion('0.2.0', ['breaking', 'fix']), '0.3.0');
    assert.equal(nextVersion('0.2.0', ['feature']), '0.2.1');
    assert.equal(nextVersion('1.2.3', ['fix']), '1.2.4');
    assert.equal(nextVersion('1.2.3', ['fix', 'feature']), '1.3.0');
    assert.equal(nextVersion('1.2.3', ['feature', 'breaking']), '2.0.0');
    assert.throws(() => nextVersion('1.0.0-rc.1', ['fix']), /not a release version/);
  });

  it('gives all the packages one version and folds the files into one changelog section', () => {
    const root = t.repository('0.2.0');
    t.write(path.join(root, 'changelog.d/README.md'), 'kept\n');
    t.write(path.join(root, 'changelog.d/2-x.md'), 'bump: fix\n\n- a fix (#2).\n');
    t.write(path.join(root, 'changelog.d/1-y.md'), 'bump: breaking\n\n- a break (#1).\n');
    assert.equal(applyVersion(root, '2026-02-01').version, '0.3.0');
    assert.deepEqual(workspaces(root).map(p => p.version), ['0.3.0', '0.3.0']);
    assert.equal(
      fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'),
      '# Changelog\n\n## 0.3.0 - 2026-02-01\n\n### Breaking changes\n\n- a break (#1).\n\n### Fixed\n\n- a fix (#2).\n' +
        '\n## 0.2.0 - 2026-01-01\n\n- first\n',
    );
    assert.deepEqual(fs.readdirSync(path.join(root, 'changelog.d')), ['README.md']);
    assert.throws(() => applyVersion(root, '2026-02-02'), /nothing to release/);
  });

  it('refuses a malformed entry and packages that do not share a version, without writing', () => {
    const root = t.repository('0.2.0');
    t.write(path.join(root, 'changelog.d/1-x.md'), '- no bump line\n');
    assert.throws(() => applyVersion(root, '2026-02-01'), /first line must be/);
    t.write(path.join(root, 'changelog.d/1-x.md'), 'bump: fix\n\n- ok\n');
    t.write(path.join(root, 'plugins/b/package.json'), t.manifestOf('@demo/b', '0.2.1'));
    assert.throws(() => applyVersion(root, '2026-02-01'), /share one version/);
    assert.ok(fs.existsSync(path.join(root, 'changelog.d/1-x.md')));
  });

  it('orders dependencies before dependents', () => {
    const root = t.repository();
    t.write(path.join(root, 'plugins/a/package.json'), t.manifestOf('@demo/z', '1.0.0'));
    t.write(path.join(root, 'plugins/b/package.json'), t.manifestOf('@demo/a', '1.0.0', { dependencies: { '@demo/z': 'workspace:^' } }));
    assert.deepEqual(workspaces(root).map(p => p.name), ['@demo/z', '@demo/a']);
  });
});

describe('pack check', () => {
  const expected = { name: '@demo/b', version: '1.0.0', siblings: ['@demo/a', '@demo/b'], repositoryUrl: t.REPOSITORY, buildRoot: '/srv/build' };
  const problems = (change = () => {}) => {
    const files = t.packageFiles(t.manifestOf('@demo/b', '1.0.0', { dependencies: { '@demo/a': '^1.0.0' } }));
    change(files, files['package.json']);
    const out = path.join(t.temp(), 'x.tgz');
    return checkTarball(t.tarball(out, files), expected).join('\n');
  };

  it('accepts a built package, its declarations, source maps and declared schema', () => {
    assert.equal(problems(), '');
    assert.equal(
      problems((files, manifest) => {
        manifest.configSchema = 'config.schema.json';
        files['config.schema.json'] = '{}';
        files['dist/index.cjs.js.map'] = '{"version":3,"sources":[],"mappings":""}';
      }),
      '',
    );
  });

  for (const [title, change, message] of [
    ['a test file', f => (f['dist/a.test.cjs.js'] = 'x'), /test or fixture file dist\/a\.test\.cjs\.js/],
    ['a fixture', f => (f['dist/__fixtures__/a.js'] = 'x'), /test or fixture file/],
    ['a source file', f => (f['src/index.ts'] = 'x'), /unexpected file src\/index\.ts/],
    ['an undeclared schema', f => (f['config.schema.json'] = '{}'), /unexpected file config\.schema\.json/],
    ['a missing licence', f => delete f.LICENSE, /LICENSE is missing/],
    ['a missing entry point', f => delete f['dist/index.cjs.js'], /"main".*not a built file/],
    ['an unresolved workspace range', (f, m) => (m.dependencies['@demo/a'] = 'workspace:^'), /is "workspace:\^"/],
    ['another sibling range', (f, m) => (m.dependencies['@demo/a'] = '^0.9.0'), /expected \^1\.0\.0/],
    ['a private package', (f, m) => (m.private = true), /marked private/],
    ['an install script', (f, m) => (m.scripts = { postinstall: 'x' }), /postinstall script/],
    ['another repository', (f, m) => (m.repository.url = 'https://github.com/example/fork'), /repository\.url/],
    ['another version', (f, m) => (m.version = '1.0.1'), /version 1\.0\.1/],
    ['the build path in a file', f => (f['dist/index.cjs.js'] = '// /srv/build/plugins/a'), /absolute path/],
    ['a home path in a file', f => (f['dist/index.d.ts'] = '// /home/runner/work/x'), /absolute path/],
    ['an absolute source in a map', f => (f['dist/i.js.map'] = '{"sources":["/opt/src/a.ts"]}'), /absolute source/],
  ]) {
    it(`rejects ${title}`, () => assert.match(problems(change), message));
  }

  const importing = (file, code, fields = {}) =>
    problems((files, manifest) => {
      Object.assign(manifest, fields);
      files[file] = code;
    });

  for (const [title, file, code] of [
    ['a type import', 'dist/index.d.ts', "import * as _f from '@backstage/frontend-plugin-api';"],
    ['a type written in place', 'dist/index.d.ts', 'declare const a: import("left-pad").A;'],
    ['a re-export', 'dist/index.d.ts', "export { a } from 'left-pad/deep';"],
    ['a types reference', 'dist/index.d.ts', '/// <reference types="left-pad" />'],
    ['a require', 'dist/index.cjs.js', "var a = require('left-pad');"],
    ['a resolve', 'dist/index.cjs.js', "require.resolve('left-pad');"],
    ['an ES import', 'dist/index.cjs.js', "import a from 'left-pad';"],
    ['a side-effect import', 'dist/index.cjs.js', "import 'left-pad/style.css';"],
    ['a dynamic import', 'dist/index.cjs.js', 'const a = () => import(`left-pad`);'],
    ['an import after a regex that holds quotes', 'dist/index.cjs.js', `const q = /['"\/*]/; require('left-pad');`],
    ['an import inside a template expression', 'dist/index.cjs.js', "const a = `x ${require('left-pad')} y`;"],
  ]) {
    it(`rejects ${title} of an undeclared package`, () =>
      assert.match(importing(file, code), /imports left-pad|imports @backstage\/frontend-plugin-api/));
  }

  it('does not count a development dependency as declared', () => {
    assert.match(importing('dist/index.cjs.js', "require('left-pad')", { devDependencies: { 'left-pad': '^1.0.0' } }), /left-pad/);
  });

  it('accepts declared packages, itself, built-ins, relative paths and what only looks like an import', () => {
    const fields = {
      peerDependencies: { react: '^18.0.0' },
      optionalDependencies: { '@scope/opt': '^1.0.0' },
    };
    for (const [file, code] of [
      ['dist/index.cjs.js', "require('@demo/a'); require('@demo/b/sub'); require('react/jsx-runtime'); require('@scope/opt');"],
      ['dist/index.cjs.js', "require('node:fs'); require('fs/promises'); require('./x.cjs.js'); require('../y'); import('#internal');"],
      ['dist/index.cjs.js', "// require('left-pad')\n/* import a from 'left-pad' */\nconst s = \"import a from 'left-pad'\"; o.require('left-pad'); Array.from('ab');"],
      ['dist/index.cjs.js', "const s = `require('left-pad')`; const n = a / 2; const m = '/'; "],
      ['dist/index.d.ts', "/** @example\n * import { x } from 'left-pad';\n */\n/// <reference types=\"node\" />\nexport {};"],
    ]) {
      assert.equal(importing(file, code, fields), '', code);
    }
  });

  it('accepts in a declaration a package whose types are declared, not in the code', () => {
    const fields = { dependencies: { '@demo/a': '^1.0.0', '@types/left-pad': '^1.0.0', '@types/scope__x': '^1.0.0' } };
    assert.equal(importing('dist/index.d.ts', "import a from 'left-pad'; import b from '@scope/x';", fields), '');
    assert.match(importing('dist/index.cjs.js', "require('left-pad')", fields), /left-pad/);
  });

  const declaring = (entries, files) =>
    problems((all, manifest) => {
      manifest.files = entries;
      Object.assign(all, files);
    });

  it('accepts what `files` declares beside the build, as the migrations of a backend', () => {
    for (const entry of ['migrations', 'migrations/', './migrations', 'migrations/**/*']) {
      assert.equal(declaring(['dist', entry], { 'migrations/001_init.js': 'x', 'migrations/sql/002.sql': 'x' }), '', entry);
    }
    assert.equal(declaring(['dist', 'seeds.json'], { 'seeds.json': '{}' }), '');
  });

  it('keeps refusing the rest, whatever `files` says', () => {
    assert.match(declaring(['dist', 'migrations'], { 'other/a.js': 'x' }), /unexpected file other\/a\.js/);
    assert.match(declaring(['dist'], { 'dist/a.ts.orig': 'x' }), /unexpected file dist\/a\.ts\.orig/);
    assert.match(declaring(['dist/**', 'src'], { 'src/index.ts': 'x' }), /unexpected file src\/index\.ts/);
    assert.match(declaring(['migrations'], { 'migrations/001.test.js': 'x' }), /test or fixture file/);
    assert.match(declaring(['migrations'], { 'migrations-old/1.js': 'x' }), /unexpected file/);
  });

  it('accepts in a declared directory only what a backend ships', () => {
    const fine = ['migrations/001.js', 'migrations/a.cjs', 'migrations/b.mjs', 'migrations/c.sql', 'migrations/d.d.ts', 'migrations/e.json', 'migrations/f.yaml', 'migrations/README.md', 'migrations/20260101_add_credentials.js'];
    for (const file of fine) assert.equal(declaring(['dist', 'migrations'], { [file]: 'x' }), '', file);
  });

  for (const [title, file, content = 'x'] of [
    ['a dotfile', 'migrations/.env'],
    ['a dot directory', 'migrations/.aws/config.json'],
    ['a key file', 'migrations/key.pem'],
    ['another key file', 'migrations/store.p12'],
    ['an env file', 'migrations/prod.env'],
    ['a source', 'migrations/1.ts'],
    ['a tsx source', 'migrations/1.tsx'],
    ['a module source', 'migrations/1.mts'],
    ['a test directory', 'migrations/test/1.js'],
    ['a tests directory', 'migrations/sql/tests/1.sql'],
    ['an unknown kind', 'migrations/dump.bak'],
    ['credentials data', 'migrations/credentials.json'],
    ['a service account file', 'migrations/service-account.yaml'],
    ['a secrets file', 'migrations/secrets.yml'],
    ['a test directory in capitals', 'migrations/__Tests__/1.js'],
    ['a test file in capitals', 'migrations/a.Test.js'],
    ['a fixtures directory', 'migrations/fixtures/users.sql'],
    ['a fixture directory in capitals', 'migrations/Fixtures/1.js'],
    ['a snapshots directory', 'migrations/__snapshots__/a.js'],
    ['a token file', 'migrations/token.json'],
    ['a tokens file', 'migrations/api-tokens.yaml'],
    ['a private key under a harmless name', 'migrations/a.sql', '-----BEGIN RSA PRIVATE KEY-----\n'],
    ['a key inside JSON', 'migrations/conf.json', '{"private_key": "x"}'],
  ]) {
    it(`rejects in a declared directory ${title}`, () =>
      assert.ok(declaring(['dist', 'migrations'], { [file]: content }).includes(file), file));
  }

  it('keeps a migration that only talks about tokens or fixtures', () => {
    for (const file of ['migrations/002_add_tokens.js', 'migrations/003_drop_fixtures.sql']) {
      assert.equal(declaring(['dist', 'migrations'], { [file]: 'x' }), '', file);
    }
  });

  it('applies the same rules to a single declared file', () => {
    assert.match(declaring(['.env'], { '.env': 'x' }), /\.env/);
    assert.match(declaring(['key.pem'], { 'key.pem': 'x' }), /key\.pem/);
  });

  it('rejects a tarball changed after it was packed', () => {
    const root = t.repository();
    const { dir, manifest } = t.packed();
    assert.deepEqual(checkRelease({ root, dir }).problems, []);
    fs.appendFileSync(path.join(dir, manifest.packages[0].file), 'x');
    assert.match(checkRelease({ root, dir }).problems.join(), /does not match its recorded checksum/);
  });

  it('packs a bootstrap prerelease without leaving its version in the checkout', () => {
    const root = t.repository('0.3.0');
    t.write(path.join(root, '.yarnrc.yml'), 'yarnPath: .yarn/releases/yarn.cjs\n');
    const before = fs.readFileSync(path.join(root, 'plugins/a/package.json'), 'utf8');
    const seen = [];
    const run = (node, args) => {
      seen.push(...workspaces(root).map(p => p.version));
      fs.writeFileSync(args.at(-1), 'tarball');
    };
    const manifest = packAll({ root, out: path.join(t.temp(), 'o'), prerelease: 'bootstrap.0', commit: 'c', run });
    assert.equal(manifest.version, '0.3.0-bootstrap.0');
    assert.ok(seen.every(v => v === '0.3.0-bootstrap.0'));
    assert.equal(fs.readFileSync(path.join(root, 'plugins/a/package.json'), 'utf8'), before);
  });
});

const ciEnv = {
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF: 'refs/heads/master',
  GITHUB_REPOSITORY: 'example/suite',
  GITHUB_SHA: 'abc123',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.invalid',
};

describe('who may publish', () => {
  const check = (env = {}, rest = {}) => {
    const root = rest.root ?? t.repository();
    return refusals({
      env: { ...ciEnv, ...env },
      root,
      manifest: { version: '1.0.0', commit: 'abc123', ...rest.manifest },
      tarballRepository: 'example/suite',
      tag: 'latest',
      npmVersion: '11.5.1',
      ...rest,
      ...(rest.manifest ? { manifest: { version: '1.0.0', commit: 'abc123', ...rest.manifest } } : {}),
    });
  };

  it('accepts the manual run of the release workflow on master', () => assert.deepEqual(check(), []));

  for (const [title, env, rest, message] of [
    ['a developer machine', { GITHUB_ACTIONS: undefined }, {}, /not running in GitHub Actions/],
    ['a pull request', { GITHUB_EVENT_NAME: 'pull_request' }, {}, /not a manual run/],
    ['a branch', { GITHUB_REF: 'refs/heads/feat/x' }, {}, /not on master/],
    ['a fork', { GITHUB_REPOSITORY: 'someone/suite' }, {}, /the packages name example\/suite/],
    ['a job without OIDC', { ACTIONS_ID_TOKEN_REQUEST_URL: undefined }, {}, /id-token/],
    ['a stored token', { NODE_AUTH_TOKEN: 'dummy' }, {}, /npm token is set/],
    ['tarballs of another commit', { GITHUB_SHA: 'def456' }, {}, /not built from this commit/],
    ['an old npm', {}, { npmVersion: '11.4.2' }, /older than 11\.5\.1/],
    ['a version as dist-tag', {}, { tag: '1.0.0' }, /invalid dist-tag/],
    ['a bootstrap prerelease', {}, { manifest: { version: '1.0.0-bootstrap.0' } }, /not a release version/],
    ['a version without changelog', {}, { manifest: { version: '1.0.1' } }, /no section for 1\.0\.1/],
  ]) {
    it(`refuses ${title}`, () => assert.match(check(env, rest).join(), message));
  }

  it('refuses while changelog files wait for the release pull request', () => {
    const root = t.repository();
    t.write(path.join(root, 'changelog.d/1-x.md'), 'bump: fix\n\n- x\n');
    assert.match(check({}, { root }).join(), /release pull request first/);
  });

  it('compares npm versions as numbers', () => {
    assert.ok(atLeast('11.19.1', '11.5.1'));
    assert.ok(!atLeast('10.9.9', '11.5.1'));
  });

  it('release() sends nothing when refused', async () => {
    const server = await t.registry();
    try {
      const root = t.repository();
      const { dir } = t.packed();
      await assert.rejects(
        release({ root, dir, tag: 'latest', env: { ...ciEnv, ...server.env, GITHUB_REF: 'refs/heads/x' }, npmVersion: '11.19.1', registry: server.url, provenance: false }),
        /refusing to publish[\s\S]*not on master/,
      );
      assert.deepEqual(server.puts, []);
    } finally {
      server.close();
    }
  });
});

describe('publication against a local registry, with the real npm', () => {
  const publish = (server, { dir, manifest }) =>
    publishAll({ dir, manifest, tag: 'next', registry: server.url, provenance: false, env: server.env });
  const statuses = results => results.map(r => `${r.name}:${r.status}`);

  it('stops at a failure, reports it, and resumes without publishing a version twice', async () => {
    let failing = true;
    const server = await t.registry({ reject: name => failing && name === '@demo/b' });
    try {
      const release1 = t.packed();
      assert.deepEqual(statuses(await publish(server, release1)), ['@demo/a:published', '@demo/b:failed']);
      failing = false;
      const before = server.puts.length;
      assert.deepEqual(statuses(await publish(server, release1)), ['@demo/a:already-published', '@demo/b:published']);
      assert.deepEqual(server.puts.slice(before), ['@demo/b']);
      assert.deepEqual(statuses(await publish(server, release1)), ['@demo/a:already-published', '@demo/b:already-published']);
      assert.equal(server.store.get('@demo/a')['dist-tags'].next, '1.0.0');
      assert.equal(server.store.get('@demo/b').versions['1.0.0'].dependencies['@demo/a'], '^1.0.0');
    } finally {
      server.close();
    }
  });

  it('leaves the next package untouched after a failure', async () => {
    const server = await t.registry({ reject: name => name === '@demo/a' });
    try {
      assert.deepEqual(statuses(await publish(server, t.packed())), ['@demo/a:failed', '@demo/b:not-attempted']);
      assert.ok(!server.puts.includes('@demo/b'));
    } finally {
      server.close();
    }
  });

  it('publishes nothing when a version already holds other content', async () => {
    const server = await t.registry();
    try {
      await publish(server, t.packed());
      const before = server.puts.length;
      await assert.rejects(publish(server, t.packed({ marker: ' changed' })), /other content.*Nothing was published/);
      assert.equal(server.puts.length, before);
    } finally {
      server.close();
    }
  });

  const release_ = (server, version, tag = 'next') =>
    publishAll({ ...t.packed({ version }), tag, registry: server.url, provenance: false, env: server.env });
  const tagOf = (server, name, tag = 'next') => server.store.get(name)['dist-tags'][tag];

  it('never moves a dist-tag to a lower version', async () => {
    const server = await t.registry();
    try {
      await release_(server, '1.10.0');
      const before = server.puts.length;
      await assert.rejects(release_(server, '1.9.0'), /lower version[\s\S]*@demo\/a[\s\S]*1\.10\.0[\s\S]*Nothing was published/);
      assert.equal(server.puts.length, before);
      assert.equal(tagOf(server, '@demo/a'), '1.10.0');
      assert.deepEqual(statuses(await release_(server, '1.9.0', 'maintenance')), ['@demo/a:published', '@demo/b:published']);
      assert.equal(tagOf(server, '@demo/a'), '1.10.0');
    } finally {
      server.close();
    }
  });

  it('refuses the late re-run of a publication that failed halfway', async () => {
    let failing = true;
    const server = await t.registry({ reject: name => failing && name === '@demo/b' });
    try {
      const old = t.packed({ version: '1.0.0' });
      assert.deepEqual(statuses(await publish(server, old)), ['@demo/a:published', '@demo/b:failed']);
      failing = false;
      await release_(server, '1.0.1');
      const before = server.puts.length;
      await assert.rejects(publish(server, old), /lower version[\s\S]*@demo\/b/);
      assert.equal(server.puts.length, before);
      assert.equal(tagOf(server, '@demo/b'), '1.0.1');
    } finally {
      server.close();
    }
  });

  it('a pre-release ranks below its release', async () => {
    const server = await t.registry();
    try {
      await release_(server, '1.0.0-stage');
      await release_(server, '1.0.0');
      await assert.rejects(release_(server, '1.0.0-bootstrap.0'), /lower version/);
    } finally {
      server.close();
    }
  });

  it('says when a version already published does not move the dist-tag asked for', async () => {
    const server = await t.registry();
    try {
      const release1 = t.packed();
      await publish(server, release1);
      const again = await publishAll({ ...release1, tag: 'latest', registry: server.url, provenance: false, env: server.env });
      assert.deepEqual(statuses(again), ['@demo/a:already-published', '@demo/b:already-published']);
      assert.match(again[0].note, /"latest" not moved/);
      assert.equal((await publish(server, release1))[0].note, undefined);
    } finally {
      server.close();
    }
  });

  it('does not take an unreadable registry for an empty one', async () => {
    await assert.rejects(
      publishAll({ ...t.packed(), tag: 'next', registry: 'http://127.0.0.1:1/', env: {}, npm: () => assert.fail('npm ran') }),
    );
  });
});

describe('preflight', () => {
  const env = { GITHUB_REPOSITORY: 'example/suite', GITHUB_SHA: 'abc123', GITHUB_TOKEN: 'dummy' };
  const run = (environment, runs = 1) =>
    preflight({
      env,
      environment: 'npm-publish',
      fetchImpl: async url => {
        const body = String(url).includes('/environments/') ? environment : { total_count: runs };
        return { status: body ? 200 : 404, ok: Boolean(body), json: async () => body };
      },
    });
  const gate = { protection_rules: [{ type: 'required_reviewers', reviewers: [{}] }], deployment_branch_policy: {} };

  it('passes with a protected environment and green CI', async () => assert.deepEqual(await run(gate), []));
  it('fails without the environment', async () => assert.match((await run(undefined)).join(), /does not exist/));
  it('fails without a reviewer', async () =>
    assert.match((await run({ ...gate, protection_rules: [] })).join(), /no required reviewer/));
  it('fails when every branch may deploy', async () =>
    assert.match((await run({ ...gate, deployment_branch_policy: null })).join(), /every branch/));
  it('fails without a successful CI run', async () => assert.match((await run(gate, 0)).join(), /no successful run/));
});

describe('first publication', () => {
  const BOOT = '1.0.0-bootstrap.0';
  const PUBLISHER = { type: 'github', file: 'release.yml', repository: 'example/suite', environment: 'npm-publish', permissions: ['createPackage'] };
  const setup = async ({ version = BOOT, reject, fail = () => false, staged = [] } = {}) => {
    const server = await t.registry({ reject });
    const root = t.repository();
    const state = t.temp();
    const { dir } = t.packed({ version });
    const calls = [];
    const said = [];
    const asked = [];
    const answers = [];
    const trusts = new Map();
    // Stands for the npm commands that only the real registry knows: stage, trust, deprecate, dist-tag.
    const npm = async args => {
      calls.push(args.filter(a => a !== '--registry' && a !== server.url).join(' '));
      if (fail(args)) return 1;
      if (args[0] === 'publish') return runReal(args);
      if (args[0] === 'stage' && args[1] === 'publish') {
        const name = args[2].includes('demo-a') ? '@demo/a' : '@demo/b';
        server.store.set(name, { name, versions: { '0.0.0-stage': {} }, 'dist-tags': { latest: '0.0.0-stage' } });
        staged.push({ id: `id-${name.at(-1)}`, packageName: name, version });
      }
      if (args[0] === 'stage' && args[1] === 'reject') staged.splice(staged.findIndex(i => i.id === args[2]), 1);
      if (args[0] === 'deprecate') {
        const [, name, v] = /^(.*)@([^@]+)$/.exec(args[1]);
        server.store.get(name).versions[v].deprecated = args[2];
      }
      if (args[0] === 'dist-tag') delete server.store.get(args[2])['dist-tags'][args[3]];
      if (args[0] === 'trust' && args[1] === 'github') trusts.set(args[2], [{ ...PUBLISHER }]);
      return 0;
    };
    const runReal = args =>
      new Promise(resolve => spawn('npm', args, { env: server.env, stdio: 'ignore' }).on('close', resolve));
    // What the npm commands that only read answer.
    const capture = async args => {
      if (args[0] === 'whoami') return 'operator\n';
      if (args[0] === 'trust') return (trusts.get(args[2]) ?? []).map(c => JSON.stringify(c, null, 2)).join('\n');
      return JSON.stringify(staged.filter(i => i.packageName === args[2]));
    };
    const ask = async question => {
      asked.push(question);
      return answers.shift() ?? 'yes';
    };
    const context = { root, state, dir, registry: server.url, npm, capture, ask, log: line => said.push(line), delay: 0 };
    return { server, context, calls, said, staged, asked, answers, trusts, output: () => said.join('\n') };
  };
  const run = async (options, body) => {
    const s = await setup(options);
    try {
      await body(s);
    } finally {
      s.server.close();
    }
  };

  it('takes a package by its directory or the end of its name, and refuses another word', () => {
    const root = t.repository();
    assert.equal(first.find(root, 'a').name, '@demo/a');
    assert.throws(() => first.find(root, 'c'), /no package "c"/);
  });

  it('bootstrap publishes what is left, and a second run after a failure sends only that', () => {
    let failing = true;
    return run({ reject: name => failing && name === '@demo/b' }, async ({ server, context, output }) => {
      await assert.rejects(first.bootstrap(context), /run the same command again/);
      failing = false;
      const before = server.puts.length;
      await first.bootstrap(context);
      assert.deepEqual(server.puts.slice(before), ['@demo/b']);
      assert.equal(server.store.get('@demo/b')['dist-tags'].bootstrap, BOOT);
      assert.match(output(), /@demo\/a: skipped, already holds 1\.0\.0-bootstrap\.0/);
    });
  });

  it('bootstrap leaves out a package that has a trusted publisher, and takes a new bootstrap number', () =>
    run({}, async ({ server, context, trusts }) => {
      server.store.set('@demo/a', { name: '@demo/a', versions: { '0.0.0-stage': {} }, 'dist-tags': {} });
      trusts.set('@demo/a', [PUBLISHER]);
      await first.bootstrap(context);
      assert.deepEqual(server.puts, ['@demo/b']);
      const next = { ...context, dir: t.packed({ version: '1.0.0-bootstrap.1' }).dir };
      await first.bootstrap(next);
      assert.deepEqual(server.puts, ['@demo/b']);
    }));

  // npm can keep listing a publisher that has expired (#118): the tool says "listed", never that it works.
  it('says that a listed trusted publisher is not proven to be still valid', () =>
    run({}, async ({ server, context, trusts, output }) => {
      server.store.set('@demo/a', { name: '@demo/a', versions: { '0.0.0-stage': {} }, 'dist-tags': {} });
      trusts.set('@demo/a', [PUBLISHER]);
      const said = async command => {
        const lines = [];
        await command({ ...context, log: line => lines.push(line) });
        return lines.find(line => line.startsWith('@demo/a'));
      };
      const unproven = /listed.*not proof that it is still valid/;
      assert.match(await said(c => first.show(c)), unproven);
      assert.match(await said(c => first.trust(c, ['a'])), unproven);
      assert.match(await said(c => first.bootstrap(c, ['a'])), unproven);
      assert.doesNotMatch(output(), /configured \(npm\)/);
    }));

  it('bootstrap never publishes a release version by hand', () =>
    run({ version: '1.0.0' }, async ({ server, context }) => {
      await assert.rejects(first.bootstrap(context), /not a bootstrap version/);
      assert.deepEqual(server.puts, []);
    }));

  it('trust records each success, stops at a failure and resumes there', () => {
    let failing = true;
    return run({ fail: args => failing && args[0] === 'trust' && args[2] === '@demo/b' }, async ({ context, calls }) => {
      await first.bootstrap(context);
      calls.length = 0;
      await assert.rejects(first.trust(context, []), /npm trust list @demo\/b[\s\S]*same command again/);
      failing = false;
      calls.length = 0;
      await first.trust(context, []);
      assert.deepEqual(calls, [
        'trust github @demo/b --file release.yml --repository example/suite --environment npm-publish --allow-publish',
      ]);
    });
  });

  it('trust refuses a package that is not on the registry', () =>
    run({}, async ({ context, calls }) => {
      await assert.rejects(first.trust(context, ['a']), /not on the registry/);
      assert.deepEqual(calls, []);
    }));

  it('stage creates the placeholder once, shows it, and reject keeps the package', () =>
    run({}, async ({ context, calls, output }) => {
      await first.stage(context, 'a');
      await first.stage(context, 'a');
      assert.equal(calls.filter(c => c.startsWith('stage publish')).length, 1);
      assert.match(output(), /0\.0\.0-stage[\s\S]*id-a/);
      await first.reject(context, 'a');
      assert.ok(calls.includes('stage reject id-a'));
      await first.stage(context, 'a');
      assert.equal(calls.filter(c => c.startsWith('stage publish')).length, 1);
    }));

  it('stage and reject say STOP when the registry shows something else', () =>
    run({}, async ({ server, context }) => {
      await first.stage(context, 'a');
      server.store.get('@demo/a').versions['1.0.0'] = {};
      await assert.rejects(first.stage(context, 'a'), /STOP/);
      server.store.delete('@demo/a');
      await assert.rejects(first.reject(context, 'a'), /STOP/);
    }));

  it('retire waits for the real version of every package, then deprecates every bootstrap version once', () => {
    let failing = false;
    return run({ fail: args => failing && args[0] === 'deprecate' && args[1].startsWith('@demo/b@') }, async ({ server, context, calls }) => {
      await first.bootstrap(context);
      calls.length = 0;
      await assert.rejects(first.retire(context), /real version first/);
      assert.deepEqual(calls, []);
      for (const name of ['@demo/a', '@demo/b']) {
        const document = server.store.get(name);
        document.versions['1.0.0'] = {};
        document.versions['1.0.0-bootstrap.1'] = {};
        document['dist-tags'].latest = '1.0.0';
      }
      failing = true;
      await assert.rejects(first.retire(context), /run the same command again/);
      failing = false;
      calls.length = 0;
      await first.retire(context);
      assert.deepEqual(
        calls.map(c => c.split(' Bootstrap')[0]),
        ['deprecate @demo/b@1.0.0-bootstrap.0', 'deprecate @demo/b@1.0.0-bootstrap.1', 'dist-tag rm @demo/b bootstrap'],
      );
      calls.length = 0;
      await first.retire(context);
      assert.deepEqual(calls, []);
    });
  });
  it('refuses every word a command does not know', () => {
    const valid = { stage: ['a'], reject: ['a'], trust: ['a', 'b'], trusted: ['a'], forget: ['a'], bootstrap: ['a'], retire: [], show: [] };
    assert.deepEqual(Object.keys(valid).sort(), [...first.COMMANDS].sort());
    for (const command of first.COMMANDS) {
      const words = valid[command];
      assert.deepEqual(first.parse([command, ...words]).words, words, command);
      assert.equal(first.parse([command, ...words, '--state', '/s', '--registry', 'r']).options.state, '/s');
      const refused = [['--yes'], ['-y'], ['--dry-run'], ['--state', 'a', '--state', 'b']];
      if (!['stage', 'bootstrap'].includes(command)) refused.push(['--dir', 'd']);
      // One package only, or none: a further word is refused.
      if (!['trust', 'bootstrap'].includes(command)) refused.push(['b']);
      else refused.push([words[0]]);
      for (const extra of refused) {
        assert.throws(() => first.parse([command, ...words, ...extra]), /usage/, `${command} ${extra.join(' ')}`);
      }
      if (words.length === 1 && command !== 'trust' && command !== 'bootstrap') assert.throws(() => first.parse([command]), /usage/);
    }
    assert.throws(() => first.parse([]), /usage/);
    assert.throws(() => first.parse(['publish']), /usage/);
  });

  it('knows no unknown package, and acts on none of the others', () =>
    run({}, async ({ server, context, calls }) => {
      for (const command of ['bootstrap', 'trust']) {
        await assert.rejects(first[command](context, ['a', 'c']), /no package "c"/);
      }
      assert.deepEqual([calls, server.puts], [[], []]);
    }));

  it('bootstrap publishes only the package named', () =>
    run({}, async ({ server, context }) => {
      await first.bootstrap(context, ['a']);
      assert.deepEqual(server.puts, ['@demo/a']);
    }));

  // Everything that cannot be undone: the command, what it must show, and what has to be there first.
  const published = async (context, server) => {
    await first.bootstrap(context);
    for (const name of ['@demo/a', '@demo/b']) {
      const document = server.store.get(name);
      document.versions['1.0.0'] = {};
      document['dist-tags'].latest = '1.0.0';
    }
  };
  for (const [title, prepare, act, shown] of [
    ['stage', async () => {}, context => first.stage(context, 'a'), [/@demo\/a@1\.0\.0-bootstrap\.0/, /dist-tag: bootstrap/]],
    ['bootstrap', async () => {}, context => first.bootstrap(context), [/@demo\/a@1\.0\.0-bootstrap\.0[\s\S]*@demo\/b@/, /dist-tag: bootstrap/]],
    ['trust', published, context => first.trust(context, []), [/@demo\/a[\s\S]*@demo\/b/, /release\.yml[\s\S]*npm-publish/]],
    ['retire', published, context => first.retire(context), [/deprecate @demo\/a@1\.0\.0-bootstrap\.0/, /remove the dist-tag bootstrap of @demo\/a/]],
  ]) {
    it(`${title} shows what it is about to do and does nothing without a yes`, () =>
      run({}, async ({ server, context, calls, asked, answers, output, said }) => {
        await prepare(context, server);
        for (const answer of ['', 'y', 'no', 'YES please']) {
          const puts = server.puts.length;
          calls.length = 0;
          said.length = 0;
          asked.length = 0;
          answers.push(answer);
          await assert.rejects(act(context), /not confirmed, nothing was done/, answer);
          assert.deepEqual([calls, server.puts.length, asked.length], [[], puts, 1]);
          for (const line of [...shown, /npm account: operator/, /registry: http:\/\/127/]) assert.match(output(), line);
        }
        await act(context);
        assert.ok(calls.length > 0);
      }));

    it(`${title} stops when npm is not signed in`, () =>
      run({}, async ({ server, context, calls, asked }) => {
        await prepare(context, server);
        const puts = server.puts.length;
        calls.length = 0;
        asked.length = 0;
        const capture = async args => {
          if (args[0] === 'whoami') throw new Error('E401');
          return context.capture(args);
        };
        await assert.rejects(act({ ...context, capture }), /npm login/);
        assert.deepEqual([calls, server.puts.length, asked.length], [[], puts, 0]);
      }));
  }

  it('gives no yes without a terminal', () => {
    const run = spawnSync(
      process.execPath,
      ['-e', "require('./first.cjs').askTerminal('?').then(() => process.exit(0), e => { console.error(e.message); process.exit(3); })"],
      { cwd: __dirname, input: 'yes\n', encoding: 'utf8' },
    );
    assert.equal(run.status, 3);
    assert.match(run.stderr, /no terminal/);
  });

  it('trust configures again a recorded publisher that npm no longer lists', () =>
    run({}, async ({ server, context, calls, trusts, output }) => {
      await published(context, server);
      await first.trust(context, []);
      trusts.delete('@demo/a');
      calls.length = 0;
      await first.trust(context, []);
      assert.deepEqual(calls.map(c => c.split(' --')[0]), ['trust github @demo/a']);
      assert.match(output(), /@demo\/a: recorded, but npm lists no trusted publisher/);
    }));

  it('a publisher that differs stops with the command that revokes it, and is forgotten', () =>
    run({}, async ({ server, context, calls, trusts }) => {
      await published(context, server);
      for (const wrong of [{ environment: 'other' }, { repository: 'x/y' }, { file: 'ci.yml' }, { permissions: ['createStagedPackage'] }]) {
        first.trusted(context, 'a');
        trusts.set('@demo/a', [{ ...PUBLISHER, ...wrong, id: 'ID-7' }]);
        calls.length = 0;
        await assert.rejects(first.trust(context, ['a']), /trust revoke @demo\/a --id ID-7/);
        assert.deepEqual(calls, []);
        assert.ok(!fs.readFileSync(path.join(context.state, 'trusted.txt'), 'utf8').includes('@demo/a'));
      }
    }));

  it('when npm cannot list without 2FA, shows the list and asks', () =>
    run({}, async ({ server, context, calls, asked, answers }) => {
      await published(context, server);
      const capture = async args => {
        if (args[0] === 'trust') throw new Error('EOTP');
        return context.capture(args);
      };
      calls.length = 0;
      asked.length = 0;
      answers.push('yes');
      await first.trust({ ...context, capture }, ['a']);
      assert.deepEqual(calls, ['trust list @demo/a']);
      assert.match(asked[0], /release\.yml/);
      answers.push('no');
      calls.length = 0;
      await first.trust({ ...context, capture }, ['a']);
      assert.deepEqual(calls.map(c => c.split(' --')[0]), ['trust list @demo/a', 'trust github @demo/a']);
    }));

  it('bootstrap does not decide on a record that npm contradicts', () =>
    run({}, async ({ server, context }) => {
      server.store.set('@demo/a', { name: '@demo/a', versions: { '0.0.0-stage': {} }, 'dist-tags': {} });
      first.trusted(context, 'a');
      await assert.rejects(first.bootstrap(context), /trust a[\s\S]*forget a/);
      assert.deepEqual(server.puts, []);
      first.forget(context, 'a');
      await first.bootstrap(context);
      assert.deepEqual(server.puts, ['@demo/a', '@demo/b']);
    }));

  it('says what to do when npm cannot list the staged versions', () =>
    run({}, async ({ context, calls }) => {
      const capture = async args => {
        if (args[0] === 'stage') throw new Error('E404');
        return context.capture(args);
      };
      await assert.rejects(first.reject({ ...context, capture }, 'a'), /first\.cjs show[\s\S]*five minutes/);
      // Not on the registry: nothing can be staged yet, so the list is not needed.
      await first.stage({ ...context, capture }, 'a').catch(error => assert.match(error.message, /five minutes/));
      assert.ok(calls.some(c => c.startsWith('stage publish')));
    }));

  it('retire does not say done while the registry does not show it', () =>
    run({}, async ({ server, context }) => {
      await published(context, server);
      await assert.rejects(first.retire({ ...context, npm: async () => 0 }), /five minutes[\s\S]*same command again/);
    }));

  it('reads the registry past its cache', () =>
    run({}, async ({ server, context }) => {
      await first.show(context);
      server.store.set('@demo/a', { name: '@demo/a', versions: { '1.0.0': {} }, 'dist-tags': { latest: '1.0.0' } });
      const said = [];
      await first.show({ ...context, log: line => said.push(line) });
      assert.match(said.join('\n'), /@demo\/a: versions: 1\.0\.0/);
    }));

  it('refuses an npm too old for stage and trust', async () => {
    await assert.rejects(first.checkNpm({ state: '/s', capture: async () => '11.12.1\n' }), /older than 11\.15\.0[\s\S]*--prefix/);
    await first.checkNpm({ state: '/s', capture: async () => '11.19.1\n' });
  });

  it('uses the npm installed beside the clone, when there is one', () => {
    const state = t.temp();
    assert.equal(first.npmBin(state), 'npm');
    const local = path.join(state, 'npm/node_modules/.bin/npm');
    t.write(local, '#!/bin/sh\n');
    assert.equal(first.npmBin(state), local);
  });
});

describe('the commands of the runbook', () => {
  const file = path.join(ROOT, 'docs/RELEASING.md');
  const blocks = fs.existsSync(file)
    ? [...fs.readFileSync(file, 'utf8').matchAll(/^( *)```bash\n([\s\S]*?)^\1```$/gm)].map(([, indent, body]) =>
        body.replace(new RegExp(`^${indent}`, 'gm'), ''),
      )
    : [];
  const zsh = spawnSync('zsh', ['--version']).status === 0;

  it('run as they are in bash and in zsh', () => {
    for (const block of blocks) {
      // An interactive zsh takes `#` as a word, and `<name>` is a redirection in both shells.
      assert.doesNotMatch(block, /(^|\s)#/m, block);
      assert.doesNotMatch(block, /<[a-z][a-z -]*>/i, block);
      // zsh does not split an unquoted variable into words.
      assert.doesNotMatch(block, /\bfor \w+ in [^;\n]*\$[A-Za-z{]/, block);
      for (const shell of zsh ? ['bash', 'zsh'] : ['bash']) {
        const run = spawnSync(shell, ['-n'], { input: block, encoding: 'utf8' });
        assert.equal(run.status, 0, `${shell}: ${run.stderr}\n${block}`);
      }
    }
  });

  it('says at steps 10 and 12 that "listed" does not mean "still valid"', () => {
    if (!fs.existsSync(file)) return;
    const text = fs.readFileSync(file, 'utf8');
    for (const [number, next] of [[10, '### Then, either way'], [12, '\n13. ']]) {
      const from = text.indexOf(`\n${number}. `);
      const step = text.slice(from, text.indexOf(next, from + 1)).replace(/\s+/g, ' ');
      assert.ok(from > 0 && step.length > 1, `step ${number} not found`);
      assert.match(step, /listed.{0,40}does not mean.{0,10}still valid/i, `step ${number}`);
      assert.match(step, /#a-trusted-publisher-that-is-wrong-or-expired/, `step ${number}`);
    }
  });

  it('installs nothing globally, and can revoke a trusted publisher and configure it again', () => {
    const text = blocks.join('\n');
    if (!text) return;
    assert.doesNotMatch(text, /npm install -g/);
    for (const needed of [/npm" trust list/, /npm" trust revoke "\$n" --id/, /first\.cjs forget/]) assert.match(text, needed);
  });

  it('only name commands of the first publication tool that exist', () => {
    for (const block of blocks) {
      for (const [, command] of block.matchAll(/first\.cjs (\S+)/g)) assert.ok(first.COMMANDS.includes(command), command);
    }
  });
});

describe('this repository', () => {
  const packages = workspaces(ROOT);
  const root = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  it('has one version and the metadata npm asks for in every package', () => {
    commonVersion(packages);
    for (const { dir, manifest } of packages) {
      const at = path.relative(ROOT, dir).split(path.sep).join('/');
      assert.equal(manifest.repository.directory, at);
      assert.equal(manifest.license, root.license);
      assert.equal(manifest.publishConfig.access, 'public');
      assert.ok(manifest.homepage && manifest.bugs.url && manifest.files.includes('NOTICE'), at);
      for (const file of ['README.md', 'NOTICE']) assert.ok(fs.existsSync(path.join(dir, file)), `${at}/${file}`);
      assert.equal(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8'), fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8'));
    }
  });

  it('refuses npm publish from a package directory', () => {
    for (const { dir, manifest } of packages) {
      assert.equal(manifest.scripts.prepublishOnly, 'node ../../scripts/release/refuse-publish.cjs', manifest.name);
      assert.equal(manifest.scripts.prepublish, manifest.scripts.prepublishOnly, manifest.name);
    }
    const run = spawnSync('npm', ['publish', '--dry-run'], { cwd: packages[0].dir, encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Publishing from a package directory is disabled/);
  });

  it('gives the publishing right to one job only, behind the environment, with pinned actions and no secret', () => {
    const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
    const [head, publishJob] = workflow.split(/^ {2}publish:$/m);
    assert.ok(!/id-token/.test(head.replace(/^#.*$/gm, '')));
    assert.match(publishJob, /id-token: write/);
    assert.match(publishJob, /environment: npm-publish/);
    assert.ok(!/yarn|npm (ci|install)/.test(publishJob.replace(/^\s*#.*$/gm, '')));
    assert.ok(!/secrets\./.test(workflow));
    assert.match(workflow, /dry_run:[\s\S]*?default: true/);
    assert.ok(!/^\s+(push|pull_request|pull_request_target|schedule|release|workflow_call):/m.test(workflow));
    for (const [, use] of workflow.matchAll(/uses: (\S+)/g)) assert.match(use, /@[0-9a-f]{40}$/);
  });
});

