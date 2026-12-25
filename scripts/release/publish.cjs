'use strict';
// Publication of the packed tarballs with the npm CLI, which does trusted publishing (OIDC) and provenance
// (https://docs.npmjs.com/trusted-publishers). Resumable: what the registry already holds is never sent again.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { checkRelease, tarEntries } = require('./pack.cjs');
const { readFragments, hasSection } = require('./version.cjs');

const NPM_REGISTRY = 'https://registry.npmjs.org/';
const MIN_NPM = '11.5.1'; // first version with trusted publishing (docs.npmjs.com/trusted-publishers)

const atLeast = (version, minimum) => {
  const [a, b] = [version, minimum].map(v => v.split('-')[0].split('.').map(Number));
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

const repositorySlug = url => /github\.com\/([^/]+\/[^/.]+)/.exec(url ?? '')?.[1];

/**
 * Why this process may not publish: only a manual run of the release workflow, on master of the repository the
 * packages name, holding an OIDC token and no npm token, may. An empty list when it may.
 */
function refusals({ env, root, manifest, tarballRepository, tag, npmVersion }) {
  const why = [];
  if (env.GITHUB_ACTIONS !== 'true') why.push('not running in GitHub Actions');
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch') why.push('not a manual run of the release workflow');
  if (env.GITHUB_REF !== 'refs/heads/master') why.push(`not on master (${env.GITHUB_REF ?? 'no ref'})`);
  if (!env.GITHUB_REPOSITORY || env.GITHUB_REPOSITORY !== tarballRepository) {
    why.push(`the workflow runs in ${env.GITHUB_REPOSITORY ?? 'no repository'}, the packages name ${tarballRepository}`);
  }
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL) why.push('no OIDC token available (permission id-token: write)');
  if (env.NODE_AUTH_TOKEN || env.NPM_TOKEN) why.push('an npm token is set; only trusted publishing is allowed');
  if (!env.GITHUB_SHA || manifest.commit !== env.GITHUB_SHA) why.push('the tarballs were not built from this commit');
  if (!atLeast(npmVersion, MIN_NPM)) why.push(`npm ${npmVersion} is older than ${MIN_NPM}`);
  if (!/^[a-z][a-z-]*$/.test(tag ?? '')) why.push(`invalid dist-tag "${tag}"`);
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) why.push(`${manifest.version} is not a release version`);
  if (readFragments(root).length > 0) why.push('changelog.d/ still holds files: merge the release pull request first');
  if (!hasSection(root, manifest.version)) why.push(`CHANGELOG.md has no section for ${manifest.version}`);
  return why;
}

/** Precedence of two semantic versions (semver 2.0.0, item 11): negative, zero or positive. */
function compareVersions(a, b) {
  const [x, y] = [a, b].map(v => {
    const [, core, pre] = /^([^-+]*)(?:-([^+]*))?/.exec(v);
    return { core: core.split('.').map(Number), pre: pre === undefined ? [] : pre.split('.') };
  });
  for (let i = 0; i < 3; i += 1) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i += 1) {
    const [l, r] = [x.pre[i], y.pre[i]];
    if (l === r) continue;
    const [ln, rn] = [/^\d+$/.test(l), /^\d+$/.test(r)];
    if (ln && rn) return Number(l) - Number(r);
    if (ln !== rn) return ln ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return x.pre.length - y.pre.length;
}

/** The registry's document of a package, or undefined when absent. Any other answer than 200 or 404 throws. */
async function lookup(registry, name, fetchImpl = fetch) {
  const url = new URL(name.replace('/', '%2f'), registry);
  // registry.npmjs.org serves a document from its cache for 300 seconds, whatever the request headers say; with
  // `write=true`, which `npm deprecate` reads with, it does not.
  url.searchParams.set('write', 'true');
  const response = await fetchImpl(url, { headers: { accept: 'application/json', 'cache-control': 'no-cache' } });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`cannot read ${name} on the registry: HTTP ${response.status}`);
  return response.json();
}

const integrityOf = (document, version) => {
  const dist = document?.versions?.[version]?.dist;
  return dist ? dist.integrity ?? 'unknown' : undefined;
};

/** Integrity of name@version on the registry, or undefined when absent. */
const published = async (registry, name, version, fetchImpl) => integrityOf(await lookup(registry, name, fetchImpl), version);

const runNpm = (args, options, bin = 'npm') =>
  new Promise(resolve => {
    const child = spawn(bin, args, { ...options, stdio: 'inherit' });
    child.on('error', () => resolve(1));
    child.on('close', code => resolve(code ?? 1));
  });

/**
 * Publishes the packages of `dir`, dependencies first. Stops at the first failure. Returns one status per package:
 * published, already-published, failed or not-attempted. Publishes nothing when a version on the registry holds other
 * content than ours, or when `tag` already names a higher version of a package still to send (a dist-tag never moves
 * down, whichever run asks).
 */
async function publishAll({ dir, manifest, tag, registry = NPM_REGISTRY, provenance = true, npm = runNpm, env }) {
  const results = manifest.packages.map(p => ({ ...p, status: 'not-attempted' }));
  const conflicts = [];
  const lower = [];
  for (const result of results) {
    const document = await lookup(registry, result.name);
    const found = integrityOf(document, result.version);
    const tagged = document?.['dist-tags']?.[tag];
    if (found === result.integrity) {
      result.status = 'already-published';
      if (tagged !== result.version) result.note = `dist-tag "${tag}" not moved, it names ${tagged ?? 'no version'}`;
    } else if (found !== undefined) conflicts.push([result.name, result.version].join('@'));
    else if (tagged && compareVersions(result.version, tagged) < 0) lower.push(`${result.name} (${tag} is ${tagged})`);
  }
  if (conflicts.length > 0) {
    const error = new Error(
      `already on the registry with other content: ${conflicts.join(', ')}. Nothing was published: release a new version.`,
    );
    error.results = results;
    throw error;
  }
  if (lower.length > 0) {
    const error = new Error(
      `the dist-tag "${tag}" would move to a lower version: ${lower.join(', ')}. Nothing was published: use another dist-tag, or release a higher version.`,
    );
    error.results = results;
    throw error;
  }
  for (const result of results) {
    if (result.status === 'already-published') continue;
    const args = ['publish', path.resolve(dir, result.file), '--access', 'public', '--tag', tag, '--registry', registry];
    if (provenance) args.push('--provenance');
    const code = await npm(args, { cwd: dir, env });
    if (code !== 0) {
      // npm may fail after the registry accepted the package: the registry says which it was.
      const found = await published(registry, result.name, result.version).catch(() => undefined);
      result.status = found === result.integrity ? 'published' : 'failed';
      if (result.status === 'failed') break;
      continue;
    }
    result.status = 'published';
  }
  return results;
}

/** Checks everything, then publishes. `npmVersion` is the version of the npm CLI that will run. */
async function release({ root, dir, tag, env, npmVersion, ...options }) {
  const { manifest, problems } = checkRelease({ root, dir });
  const first = manifest.packages[0];
  const tarballRepository = repositorySlug(
    JSON.parse(tarEntries(path.join(dir, first.file)).get('package.json').toString('utf8')).repository?.url,
  );
  const why = [...problems, ...refusals({ env, root, manifest, tarballRepository, tag, npmVersion })];
  if (why.length > 0) throw new Error(`refusing to publish:\n- ${why.join('\n- ')}`);
  return publishAll({ dir, manifest, tag, env, ...options });
}

module.exports = { NPM_REGISTRY, MIN_NPM, atLeast, repositorySlug, refusals, compareVersions, lookup, published, publishAll, runNpm, release };
