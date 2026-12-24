'use strict';
// Shared helpers of the release tooling (docs/RELEASING.md). No dependency: the job that holds the publish permission
// runs these files with Node alone, without installing anything. Nothing here names this repository, so that the
// sibling repositories of the suite can copy scripts/release/ as it is.
const fs = require('node:fs');
const path = require('node:path');

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The publishable workspaces (plugins/*, not private), dependencies before dependents. */
function workspaces(root) {
  const dir = path.join(root, 'plugins');
  const all = fs
    .readdirSync(dir)
    .sort()
    .filter(name => fs.existsSync(path.join(dir, name, 'package.json')))
    .map(name => ({ dir: path.join(dir, name), manifest: readJson(path.join(dir, name, 'package.json')) }))
    .filter(ws => !ws.manifest.private)
    .map(ws => ({ ...ws, name: ws.manifest.name, version: ws.manifest.version }));
  return inDependencyOrder(all);
}

function inDependencyOrder(packages) {
  const byName = new Map(packages.map(p => [p.name, p]));
  const done = new Set();
  const visiting = new Set();
  const ordered = [];
  const visit = pkg => {
    if (done.has(pkg.name)) return;
    if (visiting.has(pkg.name)) throw new Error(`dependency cycle through ${pkg.name}`);
    visiting.add(pkg.name);
    const deps = { ...pkg.manifest.dependencies, ...pkg.manifest.peerDependencies };
    for (const name of Object.keys(deps).sort()) if (byName.has(name)) visit(byName.get(name));
    done.add(pkg.name);
    ordered.push(pkg);
  };
  packages.forEach(visit);
  return ordered;
}

/** The one version of all the packages (they are released together). */
function commonVersion(packages) {
  if (packages.length === 0) throw new Error('no publishable package under plugins/');
  const versions = [...new Set(packages.map(p => p.version))];
  if (versions.length !== 1) {
    throw new Error(`the packages must share one version, found: ${packages.map(p => `${p.name} ${p.version}`).join(', ')}`);
  }
  return versions[0];
}

module.exports = { readJson, workspaces, inDependencyOrder, commonVersion };
