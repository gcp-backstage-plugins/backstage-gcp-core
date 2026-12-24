#!/usr/bin/env node
'use strict';
// Release tooling (docs/RELEASING.md). Commands:
//   version [--date YYYY-MM-DD]        apply changelog.d/: new version of all the packages, CHANGELOG.md
//   pack --out <dir> [--prerelease id] build, pack and check the tarballs (the dry run); publishes nothing
//   check <dir>                        check tarballs already packed
//   preflight --environment <name>     before a real release: protected environment, CI green on the commit
//   publish <dir> --tag <dist-tag>     publish; only from the release workflow
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { applyVersion } = require('./version.cjs');
const { packAll, checkRelease } = require('./pack.cjs');
const { release } = require('./publish.cjs');
const { preflight } = require('./preflight.cjs');

const root = path.resolve(__dirname, '..', '..');
const summary = text => {
  process.stdout.write(`${text}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
};

function report(dir) {
  const { manifest, problems, files } = checkRelease({ root, dir });
  summary(`## Packages ${manifest.version} (commit ${manifest.commit})`);
  for (const pkg of manifest.packages) {
    summary(`\n### ${pkg.name}\n\n${pkg.integrity}\n\n\`\`\`text\n${files[pkg.name]?.join('\n')}\n\`\`\``);
  }
  if (problems.length > 0) throw new Error(`pack check failed:\n- ${problems.join('\n- ')}`);
  summary('\nPack check: OK. Nothing was published.');
}

function table(results) {
  summary('| Package | Version | Status |\n|---|---|---|');
  for (const r of results) summary(`| ${r.name} | ${r.version} | ${r.status}${r.note ? ` (${r.note})` : ''} |`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(['date', 'out', 'prerelease', 'environment', 'tag'].map(n => [n, { type: 'string' }])),
  });
  const [command, dir] = positionals;
  if (command === 'version') {
    const done = applyVersion(root, values.date ?? new Date().toISOString().slice(0, 10));
    summary(`${done.current} -> ${done.version}: ${done.packages.join(', ')}. Review CHANGELOG.md and open the pull request.`);
  } else if (command === 'pack' && values.out) {
    const commit = process.env.GITHUB_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
    packAll({ root, out: values.out, prerelease: values.prerelease, commit });
    report(values.out);
  } else if (command === 'check' && dir) {
    report(dir);
  } else if (command === 'preflight' && values.environment) {
    const problems = await preflight({ env: process.env, environment: values.environment });
    if (problems.length > 0) throw new Error(`not ready to release:\n- ${problems.join('\n- ')}`);
    summary('Preflight: OK.');
  } else if (command === 'publish' && dir && values.tag) {
    const npmVersion = execFileSync('npm', ['--version']).toString().trim();
    let results;
    try {
      results = await release({ root, dir, tag: values.tag, env: process.env, npmVersion });
    } catch (error) {
      if (error.results) table(error.results);
      throw error;
    }
    table(results);
    if (results.some(r => r.status === 'failed')) {
      throw new Error('publication incomplete: see the table, then docs/RELEASING.md §If a publication fails');
    }
  } else {
    process.stderr.write('usage: cli.cjs version|pack --out <dir>|check <dir>|preflight --environment <n>|publish <dir> --tag <t>\n');
    process.exitCode = 64;
  }
}

main().catch(error => {
  summary(`release: ${error.message}`);
  process.exitCode = 1;
});
