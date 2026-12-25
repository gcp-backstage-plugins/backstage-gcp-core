#!/usr/bin/env node
'use strict';
// The first publication, by hand and with 2FA (docs/RELEASING.md §First publication). A command that stopped halfway is
// run again: what is done is read from the registry and asked of npm. <state>/trusted.txt notes the packages whose
// trusted publisher was configured, and is compared with `npm trust list` before anything is decided on it.
// Before anything that cannot be undone, the command shows what it will do and waits for a typed `yes`.
//
//   stage <package>      stage the bootstrap tarball, which creates the package with a placeholder
//   reject <package>     reject what is staged, and check that the package is still there
//   trust [package...]   give the trusted publisher to these packages, or to all that lack it
//   trusted <package>    note a trusted publisher configured on npmjs.com
//   forget <package>     remove that note
//   bootstrap [package...]  publish the bootstrap pre-release of these packages, or of all that need one
//   retire               deprecate every bootstrap version, after the real one is published
//   show                 what the registry holds and what npm says of the trusted publishers
//
// Options: --state <dir> (default: the parent of the clone), --registry <url>, and for stage and bootstrap
// --dir <packed> (default: <state>/packed). Any other word is refused.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { parseArgs, promisify } = require('node:util');
const { workspaces } = require('./lib.cjs');
const { checkRelease } = require('./pack.cjs');
const { NPM_REGISTRY, atLeast, publishAll, lookup, repositorySlug, runNpm } = require('./publish.cjs');

// How many packages each command takes; `dir` marks those that read the packed directory.
const SYNTAX = {
  stage: { words: [1, 1], dir: true },
  reject: { words: [1, 1] },
  trust: { words: [0, Infinity] },
  trusted: { words: [1, 1] },
  forget: { words: [1, 1] },
  bootstrap: { words: [0, Infinity], dir: true },
  retire: { words: [0, 0] },
  show: { words: [0, 0] },
};
const COMMANDS = Object.keys(SYNTAX);
const MIN_NPM = '11.15.0'; // `npm stage` and `npm trust`
const WORKFLOW = 'release.yml';
const ENVIRONMENT = 'npm-publish';
// A publisher that npm lists may have expired (2 days without a publication): only a publication proves it works.
const UNPROVEN = 'listed is not proof that it is still valid';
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

function unrecord(context, name) {
  const names = trustedNames(context);
  if (names.includes(name)) fs.writeFileSync(trustedFile(context), names.filter(n => n !== name).map(n => `${n}\n`).join(''));
}

const npm = (context, args) => context.npm([...args, '--registry', context.registry]);
const read = (context, args) => context.capture([...args, '--registry', context.registry]);
const npmName = context => (context.npmBin && context.npmBin !== 'npm' ? `"${context.npmBin}"` : 'npm');
const document = (context, name) => lookup(context.registry, name);
const bootstraps = doc => Object.keys(doc?.versions ?? {}).filter(v => BOOTSTRAP.test(v));
const describe = doc => {
  if (!doc) return 'not on the registry';
  const versions = Object.entries(doc.versions ?? {}).map(([v, entry]) => (entry.deprecated ? `${v} (deprecated)` : v));
  return `versions: ${versions.join(', ')}; dist-tags: ${JSON.stringify(doc['dist-tags'])}`;
};

const short = pkg => path.basename(pkg.dir);
const expected = pkg => ({ repository: repositorySlug(pkg.manifest.repository?.url), file: WORKFLOW, environment: ENVIRONMENT });
const settings = pkg => {
  const { file, repository, environment } = expected(pkg);
  return `file ${file}, repository ${repository}, environment ${environment}, permission publish`;
};

/** The configurations in the output of `npm trust list --json` (none, one object, or several); undefined if unreadable. */
function parseTrustList(output) {
  const text = output.trim();
  if (!text) return [];
  try {
    const found = text.split(/(?<=^\})\s*(?=^\{)/m).flatMap(part => JSON.parse(part));
    return found.every(c => c && typeof c.file === 'string') ? found : undefined;
  } catch {
    return undefined;
  }
}

/** What npm answers about the trusted publisher of a package: ok, none, differs, or unknown when it cannot say here. */
async function listed(context, pkg) {
  let found;
  try {
    found = parseTrustList(await read(context, ['trust', 'list', pkg.name, '--json']));
  } catch {
    found = undefined; // For example 2FA, which npm only asks for on a terminal that it holds.
  }
  if (!found) return { state: 'unknown' };
  const good = c =>
    Object.entries(expected(pkg)).every(([key, value]) => c[key] === value) && c.permissions?.includes('createPackage');
  if (found.some(good)) return { state: 'ok' };
  return found.length ? { state: 'differs', ids: found.map(c => c.id) } : { state: 'none' };
}

/** As `listed`; when npm cannot answer unseen, its list is shown and the operator says what it holds. */
async function publisher(context, pkg) {
  const answer = await listed(context, pkg);
  if (answer.state !== 'unknown') return answer;
  if ((await npm(context, ['trust', 'list', pkg.name])) !== 0) {
    throw new Error(`STOP: npm cannot list the trusted publisher of ${pkg.name}. Fix what it said and run the same command again.`);
  }
  const reply = await context.ask(`Does the list above show ${settings(pkg)}? Type yes, or no: `);
  return { state: reply.trim() === 'yes' ? 'ok' : 'none' };
}

function differs(context, pkg, ids) {
  unrecord(context, pkg.name);
  return new Error(
    `STOP: the trusted publisher of ${pkg.name} is not ${settings(pkg)}. Revoke it, then run the same command again:\n` +
      ids.map(id => `  ${npmName(context)} trust revoke ${pkg.name} --id ${id}`).join('\n'),
  );
}

/** Shows what cannot be undone and waits for a typed yes. */
async function confirm(context, what, lines) {
  let account;
  try {
    account = (await read(context, ['whoami'])).trim();
  } catch {
    throw new Error(
      'STOP: npm does not say who is signed in (the login may have lapsed): run `npm login`, then the same command ' +
        'again. Nothing was done.',
    );
  }
  context.log(`About to ${what}:`);
  for (const line of lines) context.log(`  ${line}`);
  context.log(`  registry: ${context.registry}`);
  context.log(`  npm account: ${account}`);
  if ((await context.ask('Type yes to go on: ')).trim() !== 'yes') throw new Error('STOP: not confirmed, nothing was done');
}

async function staged(context, name) {
  try {
    return JSON.parse(await read(context, ['stage', 'list', name, '--json']));
  } catch {
    throw new Error(
      `STOP: npm could not list what is staged for ${name}. Run \`node scripts/release/first.cjs show\`: if the package ` +
        'is not on the registry, nothing is staged under it. Otherwise check `npm whoami`, wait five minutes and run ' +
        'the same command again.',
    );
  }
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
  let doc = await document(context, name);
  if (doc && trustedNames(context).includes(name)) {
    return context.log(`${name}: on the registry with its trusted publisher noted, nothing to stage (trust checks it)`);
  }
  // A package that is not on the registry holds nothing staged, and npm may refuse to list it.
  let items = doc ? await staged(context, name) : [];
  if (!doc) {
    unrecord(context, name);
    const manifest = bootstrapRelease(context);
    const entry = manifest.packages.find(p => p.name === name);
    await confirm(context, 'create a public package', [`stage ${[name, manifest.version].join('@')} (public), dist-tag: bootstrap`]);
    const file = path.resolve(context.dir, entry.file);
    if ((await npm(context, ['stage', 'publish', file, '--access', 'public', '--tag', 'bootstrap'])) !== 0) {
      throw new Error(`STOP: npm did not stage ${name}. Run the same command again; if npm refuses again, take the bootstrap way.`);
    }
    items = await staged(context, name);
    doc = await document(context, name);
  }
  context.log(`${name}: ${describe(doc)}`);
  for (const item of items) context.log(`  staged: ${item.version}, id ${item.id}`);
  if (!doc) throw new Error(`${name} does not show on the registry yet: wait five minutes and run the same command again`);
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
  if (!doc) {
    throw new Error(
      `STOP: ${name} does not show on the registry. Wait five minutes and run \`node scripts/release/first.cjs show\`; ` +
        'only if it is still not there, take the bootstrap way.',
    );
  }
}

function trusted(context, word) {
  const { name } = find(context.root, word);
  record(context, name);
  context.log(`${name}: trusted publisher noted in ${trustedFile(context)}; trust compares it with what npm lists`);
}

function forget(context, word) {
  const { name } = find(context.root, word);
  unrecord(context, name);
  context.log(`${name}: no longer noted in ${trustedFile(context)}`);
}

async function trust(context, words) {
  // Every word and every package is checked before the first change.
  const targets = words.length ? [...new Set(words.map(w => find(context.root, w).name))] : [];
  const packages = workspaces(context.root).filter(p => !words.length || targets.includes(p.name));
  for (const { name } of packages) {
    if (!(await document(context, name))) {
      throw new Error(
        `STOP: ${name} is not on the registry, or does not show there yet: publish or stage it first; if you just did, ` +
          'wait five minutes and run the same command again.',
      );
    }
  }
  const todo = [];
  for (const pkg of packages) {
    const { state, ids } = await publisher(context, pkg);
    if (state === 'differs') throw differs(context, pkg, ids);
    if (state === 'ok') {
      record(context, pkg.name);
      context.log(`${pkg.name}: skipped, its trusted publisher is listed (${UNPROVEN})`);
      continue;
    }
    if (trustedNames(context).includes(pkg.name)) {
      unrecord(context, pkg.name);
      context.log(`${pkg.name}: recorded, but npm lists no trusted publisher (expired or revoked): configuring it again`);
    }
    todo.push(pkg);
  }
  if (todo.length) {
    await confirm(context, 'let the release workflow publish', todo.map(p => `configure ${p.name}: ${settings(p)}`));
  }
  for (const [index, pkg] of todo.entries()) {
    // npm asks to wait between calls when several packages are configured.
    if (index) await new Promise(resolve => setTimeout(resolve, context.delay));
    const code = await npm(context, [
      'trust', 'github', pkg.name, '--file', WORKFLOW, '--repository', expected(pkg).repository,
      '--environment', ENVIRONMENT, '--allow-publish',
    ]);
    if (code !== 0) {
      throw new Error(
        `STOP: npm did not configure ${pkg.name}. Run \`${npmName(context)} trust list ${pkg.name}\` to see what it holds, ` +
          'then run the same command again: it asks npm before it configures anything.',
      );
    }
    record(context, pkg.name);
  }
  context.log(`Trusted publisher recorded for: ${trustedNames(context).join(', ') || 'none'}`);
}

async function bootstrap(context, words = []) {
  const targets = words.map(w => find(context.root, w).name);
  const manifest = bootstrapRelease(context);
  const packages = workspaces(context.root);
  const todo = [];
  for (const entry of manifest.packages.filter(p => !targets.length || targets.includes(p.name))) {
    const pkg = packages.find(p => p.name === entry.name);
    const doc = await document(context, entry.name);
    const noted = trustedNames(context).includes(entry.name);
    if (bootstraps(doc).length) {
      context.log(`${entry.name}: skipped, already holds ${bootstraps(doc).join(', ')}`);
      continue;
    }
    if (doc) {
      const { state, ids } = await publisher(context, pkg);
      if (state === 'ok') {
        record(context, entry.name);
        context.log(`${entry.name}: skipped, its trusted publisher is listed (${UNPROVEN})`);
        continue;
      }
      if (state === 'differs') throw differs(context, pkg, ids);
      if (noted) {
        throw new Error(
          `STOP: ${entry.name} is noted as having its trusted publisher, but npm lists none. To configure it again (nothing ` +
            `to publish): \`node scripts/release/first.cjs trust ${short(pkg)}\`. To publish its bootstrap version ` +
            `instead: \`node scripts/release/first.cjs forget ${short(pkg)}\`, then the same command again.`,
        );
      }
    } else unrecord(context, entry.name);
    todo.push(entry);
  }
  if (todo.length === 0) return context.log('Nothing to publish.');
  await confirm(
    context,
    'publish code, for good',
    todo.map(p => `publish ${[p.name, p.version].join('@')} (public), dist-tag: bootstrap`),
  );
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
      'STOP: not everything was published. Fix what npm said and run the same command again (if npm says a version is ' +
        'already there, wait five minutes first). If npm says the version cannot be published because it was staged ' +
        'before, pack bootstrap.1 (docs/RELEASING.md).',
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
      throw new Error(
        `STOP: ${name} has no real version under "latest": publish the real version first; if you just did, wait five ` +
          `minutes and run the same command again. ${describe(doc)}`,
      );
    }
    found.push([name, doc]);
  }
  const left = (name, doc) => [
    ...bootstraps(doc)
      .filter(v => !doc.versions[v].deprecated)
      .map(v => ({
        line: `deprecate ${[name, v].join('@')}`,
        args: ['deprecate', [name, v].join('@'), 'Bootstrap publication, do not use'],
      })),
    ...(doc['dist-tags'].bootstrap
      ? [{ line: `remove the dist-tag bootstrap of ${name}`, args: ['dist-tag', 'rm', name, 'bootstrap'] }]
      : []),
  ];
  const plan = found.flatMap(([name, doc]) => left(name, doc));
  if (plan.length) {
    await confirm(context, 'retire the bootstrap versions', plan.map(p => p.line));
    for (const { args } of plan) {
      if ((await npm(context, args)) !== 0) throw new Error(`STOP: npm ${args[0]} failed. Fix it and run the same command again.`);
    }
  }
  const unseen = [];
  for (const { name } of workspaces(context.root)) {
    const doc = await document(context, name);
    context.log(`${name}: ${describe(doc)}`);
    if (!doc || left(name, doc).length) unseen.push(name);
  }
  if (unseen.length) {
    throw new Error(
      `STOP: the registry does not show it yet for ${unseen.join(', ')}. Wait five minutes and run the same command again.`,
    );
  }
}

async function show(context) {
  const recorded = trustedNames(context);
  const answers = { ok: 'listed by npm (not proof that it is still valid)', none: 'none (npm)', differs: 'WRONG (npm): run trust' };
  for (const pkg of workspaces(context.root)) {
    const doc = await document(context, pkg.name);
    let publisherSays = 'none (not on the registry)';
    if (doc) {
      const { state } = await listed(context, pkg);
      publisherSays = answers[state];
      if (state === 'unknown') {
        await npm(context, ['trust', 'list', pkg.name]);
        publisherSays = `${recorded.includes(pkg.name) ? 'noted' : 'not noted'}; read npm's list above (${settings(pkg)})`;
      }
    }
    context.log(`${pkg.name}: ${describe(doc)}; trusted publisher: ${publisherSays}`);
  }
}

/** The npm installed beside the clone (runbook, step 1), otherwise the one of the PATH. */
function npmBin(state) {
  const local = path.join(state, 'npm', 'node_modules', '.bin', 'npm');
  return fs.existsSync(local) ? local : 'npm';
}

async function checkNpm(context) {
  const version = (await context.capture(['--version'])).trim();
  if (!atLeast(version, MIN_NPM)) {
    throw new Error(
      `STOP: npm ${version} is older than ${MIN_NPM}. Install it beside the clone: ` +
        `npm install --prefix "${context.state}/npm" 'npm@^${MIN_NPM}'`,
    );
  }
}

/** A line typed at the terminal. Without one there is nobody to ask, and the answer is never yes. */
async function askTerminal(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('STOP: there is no terminal, so nobody can confirm: nothing was done');
  }
  // `terminal: false`: the terminal stays in its normal mode for npm, which asks its own questions afterwards.
  const lines = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    return await Promise.race([lines.question(question), new Promise(resolve => lines.once('close', () => resolve('')))]);
  } finally {
    lines.close();
    process.stdin.pause();
  }
}

/** The command, the packages and the options; any other word is refused. */
function parse(argv) {
  const usage = reason =>
    new Error(`usage: first.cjs ${COMMANDS.join('|')} [package] [--state dir] [--dir dir] [--registry url]\n${reason}`);
  let parsed;
  try {
    const options = Object.fromEntries(['state', 'dir', 'registry'].map(n => [n, { type: 'string' }]));
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, tokens: true, options });
  } catch (error) {
    throw usage(error.message);
  }
  const [command, ...words] = parsed.positionals;
  if (!Object.hasOwn(SYNTAX, command)) throw usage(`unknown command "${command ?? ''}"`);
  const { words: [min, max], dir } = SYNTAX[command];
  const given = parsed.tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (new Set(given).size !== given.length) throw usage('an option is given twice');
  if (given.includes('dir') && !dir) throw usage(`${command} takes no --dir`);
  if (words.length < min || words.length > max) throw usage(`${command} does not take ${words.length} package(s)`);
  if (new Set(words).size !== words.length) throw usage('a package is named twice');
  return { command, words, options: parsed.values };
}

async function main() {
  let parsed;
  try {
    parsed = parse(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 64;
    return;
  }
  const { command, words, options } = parsed;
  const root = path.resolve(__dirname, '..', '..');
  const state = path.resolve(options.state ?? path.dirname(root));
  const bin = npmBin(state);
  const context = {
    root,
    state,
    dir: path.resolve(options.dir ?? path.join(state, 'packed')),
    registry: options.registry ?? NPM_REGISTRY,
    npmBin: bin,
    // npm keeps the terminal: without one it cannot ask for 2FA.
    npm: (args, spawnOptions = {}) => runNpm(args, spawnOptions, bin),
    capture: async args => (await promisify(execFile)(bin, args)).stdout,
    ask: askTerminal,
    log: line => process.stdout.write(`${line}\n`),
    delay: 2000,
  };
  const actions = {
    stage: () => stage(context, words[0]),
    reject: () => reject(context, words[0]),
    trust: () => trust(context, words),
    trusted: () => trusted(context, words[0]),
    forget: () => forget(context, words[0]),
    bootstrap: () => bootstrap(context, words),
    retire: () => retire(context),
    show: () => show(context),
  };
  if (!['trusted', 'forget'].includes(command)) await checkNpm(context);
  await actions[command]();
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`first publication: ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  COMMANDS, find, parse, stage, reject, trust, trusted, forget, bootstrap, retire, show, npmBin, checkNpm, askTerminal,
};
