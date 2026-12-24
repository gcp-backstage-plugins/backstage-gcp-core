#!/usr/bin/env node
'use strict';
// The first publication, by hand and with 2FA (docs/RELEASING.md §First publication). A command that stopped halfway is
// run again: what is done is read from the registry, and from <state>/trusted.txt (the packages whose trusted publisher
// was configured), so nothing depends on a shell variable or on a list typed again.
//
//   stage <package>      stage the bootstrap tarball, which creates the package with a placeholder
//   reject <package>     reject what is staged, and check that the package is still there
//   trust [package...]   give the trusted publisher to these packages, or to all that have none recorded
//   trusted <package>    record a trusted publisher checked by hand with `npm trust list`
//   bootstrap            publish the bootstrap pre-release of the packages that need one
//   retire               deprecate every bootstrap version, after the real one is published
//   show                 what the registry holds
//
// Options: --state <dir> (default: the parent of the clone), --dir <packed> (default: <state>/packed), --registry <url>.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs, promisify } = require('node:util');
const { workspaces } = require('./lib.cjs');
const { checkRelease } = require('./pack.cjs');
const { NPM_REGISTRY, publishAll, lookup, repositorySlug, runNpm } = require('./publish.cjs');

const COMMANDS = ['stage', 'reject', 'trust', 'trusted', 'bootstrap', 'retire', 'show'];
const WORKFLOW = 'release.yml';
const ENVIRONMENT = 'npm-publish';
const PLACEHOLDER = '0.0.0-stage';
const BOOTSTRAP = /-bootstrap\.\d+$/;

/** The package named by its directory under plugins/, its full name, or the end of its name (`common`). */
function find(root, word) {
  const packages = workspaces(root);
  const exact = packages.filter(p => p.name === word || path.basename(p.dir) === word);
  const found = exact.length ? exact : packages.filter(p => p.name.endsWith(`-${word}`));
  if (found.length !== 1) throw new Error(`no package "${word}": use one of ${packages.map(p => path.basename(p.dir))}`);
  return found[0];
}

const trustedFile = context => path.join(context.state, 'trusted.txt');
const trustedNames = context =>
  fs.existsSync(trustedFile(context)) ? fs.readFileSync(trustedFile(context), 'utf8').split('\n').filter(Boolean) : [];

function record(context, name) {
  if (trustedNames(context).includes(name)) return;
  fs.mkdirSync(context.state, { recursive: true });
  fs.appendFileSync(trustedFile(context), `${name}\n`);
}

const npm = (context, args) => context.npm([...args, '--registry', context.registry]);
const document = (context, name) => lookup(context.registry, name);
const bootstraps = doc => Object.keys(doc?.versions ?? {}).filter(v => BOOTSTRAP.test(v));
const describe = doc => {
  if (!doc) return 'not on the registry';
  const versions = Object.entries(doc.versions ?? {}).map(([v, entry]) => (entry.deprecated ? `${v} (deprecated)` : v));
  return `versions: ${versions.join(', ')}; dist-tags: ${JSON.stringify(doc['dist-tags'])}`;
};

async function staged(context, name) {
  return JSON.parse(await context.capture(['stage', 'list', name, '--json', '--registry', context.registry]));
}

/** The packed directory, checked, holding a bootstrap pre-release and nothing else. */
function bootstrapRelease(context) {
  const { manifest, problems } = checkRelease({ root: context.root, dir: context.dir });
  if (problems.length > 0) throw new Error(`STOP, the pack check fails:\n- ${problems.join('\n- ')}`);
  if (!BOOTSTRAP.test(manifest.version)) {
    throw new Error(`STOP: ${context.dir} holds ${manifest.version}, not a bootstrap version (pack with --prerelease bootstrap.0)`);
  }
  return manifest;
}

async function stage(context, word) {
  const { name } = find(context.root, word);
  if (trustedNames(context).includes(name)) return context.log(`${name}: has its trusted publisher, nothing to stage`);
  let items = await staged(context, name);
  let doc = await document(context, name);
  if (items.length === 0 && !doc) {
    const entry = bootstrapRelease(context).packages.find(p => p.name === name);
    const file = path.resolve(context.dir, entry.file);
    if ((await npm(context, ['stage', 'publish', file, '--access', 'public', '--tag', 'bootstrap'])) !== 0) {
      throw new Error(`STOP: npm did not stage ${name}. Run the same command again; if npm refuses again, take the bootstrap way.`);
    }
    items = await staged(context, name);
    doc = await document(context, name);
  }
  context.log(`${name}: ${describe(doc)}`);
  for (const item of items) context.log(`  staged: ${item.version}, id ${item.id}`);
  if (!doc) throw new Error(`${name} is not visible on the registry yet: wait a minute and run the same command again`);
  const versions = Object.keys(doc.versions ?? {});
  if (versions.join() !== PLACEHOLDER) {
    throw new Error(`STOP: expected ${PLACEHOLDER} only for ${name}, found ${versions}. Reject it, then take the bootstrap way.`);
  }
}

async function reject(context, word) {
  const { name } = find(context.root, word);
  const items = await staged(context, name);
  if (items.length === 0) context.log(`${name}: nothing is staged`);
  for (const item of items) {
    if ((await npm(context, ['stage', 'reject', item.id])) !== 0) {
      throw new Error(`STOP: ${item.id} was not rejected. Run the same command again.`);
    }
  }
  const doc = await document(context, name);
  context.log(`${name}: ${describe(doc)}`);
  if (!doc) throw new Error(`STOP: ${name} is not on the registry any more. Take the bootstrap way.`);
}

function trusted(context, word) {
  const { name } = find(context.root, word);
  record(context, name);
  context.log(`${name}: trusted publisher recorded in ${trustedFile(context)}`);
}

async function trust(context, words) {
  const targets = words.length ? words.map(w => find(context.root, w)) : workspaces(context.root);
  let called = false;
  for (const { name, manifest, dir } of targets) {
    if (trustedNames(context).includes(name)) {
      context.log(`${name}: skipped, its trusted publisher is recorded`);
      continue;
    }
    if (!(await document(context, name))) throw new Error(`STOP: ${name} is not on the registry: publish or stage it first`);
    // npm asks to wait between calls when several packages are configured.
    if (called) await new Promise(resolve => setTimeout(resolve, context.delay));
    called = true;
    const code = await npm(context, [
      'trust', 'github', name, '--file', WORKFLOW, '--repository', repositorySlug(manifest.repository?.url),
      '--environment', ENVIRONMENT, '--allow-publish',
    ]);
    if (code !== 0) {
      throw new Error(
        `STOP: npm did not configure ${name}. Run \`npm trust list ${name}\`: if it shows the file ${WORKFLOW}, this ` +
          `repository, the environment ${ENVIRONMENT} and the permission "publish", run ` +
          `\`node scripts/release/first.cjs trusted ${path.basename(dir)}\`; if it shows nothing, run the same command again.`,
      );
    }
    record(context, name);
  }
  context.log(`Trusted publisher recorded for: ${trustedNames(context).join(', ') || 'none'}`);
}

async function bootstrap(context) {
  const manifest = bootstrapRelease(context);
  const todo = [];
  for (const entry of manifest.packages) {
    const held = bootstraps(await document(context, entry.name));
    if (trustedNames(context).includes(entry.name)) context.log(`${entry.name}: skipped, has its trusted publisher`);
    else if (held.length) context.log(`${entry.name}: skipped, already holds ${held.join(', ')}`);
    else todo.push(entry);
  }
  const results = await publishAll({
    dir: context.dir,
    manifest: { ...manifest, packages: todo },
    tag: 'bootstrap',
    registry: context.registry,
    provenance: false,
    npm: context.npm,
    env: process.env,
  });
  for (const r of results) context.log(`${[r.name, r.version].join('@')}: ${r.status}`);
  if (results.some(r => r.status !== 'published' && r.status !== 'already-published')) {
    throw new Error(
      'STOP: not everything was published. Fix what npm said and run the same command again. If npm says the version ' +
        'cannot be published (it was staged before), pack bootstrap.1 (docs/RELEASING.md).',
    );
  }
}

async function retire(context) {
  const found = [];
  // Every package is checked before the first one is touched.
  for (const { name } of workspaces(context.root)) {
    const doc = await document(context, name);
    const real = Object.keys(doc?.versions ?? {}).some(v => !v.includes('-'));
    if (!real || doc['dist-tags'].latest?.includes('-')) {
      throw new Error(`STOP: ${name} has no real version under "latest": publish the real version first. ${describe(doc)}`);
    }
    found.push([name, doc]);
  }
  const call = async args => {
    if ((await npm(context, args)) !== 0) throw new Error(`STOP: npm ${args[0]} failed. Fix it and run the same command again.`);
  };
  for (const [name, doc] of found) {
    for (const v of bootstraps(doc)) {
      if (!doc.versions[v].deprecated) await call(['deprecate', [name, v].join('@'), 'Bootstrap publication, do not use']);
    }
    if (doc['dist-tags'].bootstrap) await call(['dist-tag', 'rm', name, 'bootstrap']);
  }
  await show(context);
}

async function show(context) {
  const recorded = trustedNames(context);
  for (const { name } of workspaces(context.root)) {
    const publisher = recorded.includes(name) ? 'recorded' : 'not recorded';
    context.log(`${name}: ${describe(await document(context, name))}; trusted publisher: ${publisher}`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(['state', 'dir', 'registry'].map(n => [n, { type: 'string' }])),
  });
  const [command, ...words] = positionals;
  if (!COMMANDS.includes(command) || (['stage', 'reject', 'trusted'].includes(command) && words.length !== 1)) {
    process.stderr.write(`usage: first.cjs ${COMMANDS.join('|')} [package] [--state dir] [--dir dir]\n`);
    process.exitCode = 64;
    return;
  }
  const root = path.resolve(__dirname, '..', '..');
  const state = path.resolve(values.state ?? path.dirname(root));
  const context = {
    root,
    state,
    dir: path.resolve(values.dir ?? path.join(state, 'packed')),
    registry: values.registry ?? NPM_REGISTRY,
    // npm keeps the terminal: without one it cannot ask for 2FA.
    npm: (args, options = {}) => runNpm(args, options),
    capture: async args => (await promisify(execFile)('npm', args)).stdout,
    log: line => process.stdout.write(`${line}\n`),
    delay: 2000,
  };
  const actions = {
    stage: () => stage(context, words[0]),
    reject: () => reject(context, words[0]),
    trust: () => trust(context, words),
    trusted: () => trusted(context, words[0]),
    bootstrap: () => bootstrap(context),
    retire: () => retire(context),
    show: () => show(context),
  };
  await actions[command]();
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`first publication: ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { COMMANDS, find, stage, reject, trust, trusted, bootstrap, retire, show };
