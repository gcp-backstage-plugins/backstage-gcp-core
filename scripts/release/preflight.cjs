'use strict';
// Checks made before a real release, with the read-only token of the build job: the approval gate exists and CI
// passed on the commit. GitHub creates an environment that a workflow names and that does not exist, without any
// protection (https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments),
// so the workflow must not trust the name alone.
async function preflight({ env, environment, workflow = 'ci.yml', fetchImpl = fetch }) {
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  const get = async route => {
    const response = await fetchImpl(`${api}/repos/${env.GITHUB_REPOSITORY}/${route}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${env.GITHUB_TOKEN}` },
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`GitHub API ${route}: HTTP ${response.status}`);
    return response.json();
  };
  const problems = [];
  const found = await get(`environments/${environment}`);
  if (!found) problems.push(`the environment "${environment}" does not exist (docs/RELEASING.md §Settings)`);
  else {
    const reviewers = found.protection_rules?.find(rule => rule.type === 'required_reviewers')?.reviewers ?? [];
    if (reviewers.length === 0) problems.push(`the environment "${environment}" has no required reviewer`);
    if (!found.deployment_branch_policy) problems.push(`the environment "${environment}" accepts every branch`);
  }
  const runs = await get(`actions/workflows/${workflow}/runs?head_sha=${env.GITHUB_SHA}&status=success&per_page=1`);
  if (!runs || !(runs.total_count > 0)) problems.push(`no successful run of ${workflow} on ${env.GITHUB_SHA}`);
  return problems;
}

module.exports = { preflight };
