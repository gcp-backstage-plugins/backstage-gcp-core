import { GcpCoreError, safeErrorSummary, GitOpsChangeRequestRef, PipelineState, PipelineStatus, GitOpsChangeResult } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createHeaderAuth } from '../auth/headerAuth';
import { createGcpHttpClient, GcpHttpClient } from '../auth/http';
import { githubHeaders, githubRepo, gitlabHeaders, HttpSeams, ReferenceOptions } from '../itsm/real';
import { inertBlock, inertLine, inertText } from '../helpers/inertText';
import { safeLink } from '../helpers/safeLink';
import { keepable, referencePrefixes, trustedField, writtenValue } from '../helpers/trustedFields';
import { planMutations } from './mutations';
import type { GcpGitOpsProvider, GitOpsChangeRequestInput, GitOpsFileVersion } from './types';

const trimSlash = (u: string) => u.replace(/\/+$/, '');

/** Runs `create`; when it fails, deletes the branch just pushed (best effort) and rethrows the original error. */
async function withBranchCleanup<T>(deleteBranch: () => Promise<unknown>, create: () => Promise<T>): Promise<T> {
  try {
    return await create();
  } catch (err) {
    await deleteBranch().catch(() => undefined);
    throw err;
  }
}

/** A repository file path: relative, no `..` or empty segment, no control character. */
export function repoPath(path: string): string {
  const segments = path.split('/');
  if (!path || path.startsWith('/') || segments.some(s => s === '' || s === '.' || s === '..') || [...path].some(ch => ch.charCodeAt(0) < 0x20)) {
    throw new GcpCoreError('INVALID_REQUEST', `"${path}" is not a valid repository file path`);
  }
  return path;
}

/** A branch name accepted by both hosts (subset of git check-ref-format). */
export function branchName(name: string): string {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(name) || name.includes('..') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.lock')) {
    throw new GcpCoreError('INVALID_REQUEST', `"${name}" is not a valid branch name`);
  }
  return name;
}

/**
 * The plugin's own fields, checked against their strict format (helpers/trustedFields) and then written byte for
 * byte, except a part a forge reads as a reference (writtenValue); an invalid value is refused (INVALID_REQUEST) before
 * anything is read or written. Returns the values kept intact inside user text (keepable).
 */
function trusted(input: GitOpsChangeRequestInput, prefixes: readonly string[]): string[] {
  const keep = [trustedField('actorEmail', input.actorEmail)];
  if (input.projectId !== undefined) keep.push(trustedField('projectId', input.projectId));
  return keepable(keep, prefixes);
}

/**
 * MR/PR body: the user's description inert (helpers/inertText; no line reads as a git trailer, since a merge commit can
 * carry it), then the requester (writtenValue).
 */
function describe(input: GitOpsChangeRequestInput, keep: string[], prefixes: readonly string[]): string {
  return `${inertBlock(input.description, 8000, keep, { trailers: true })}\n\nRequested by: ${writtenValue(input.actorEmail, prefixes)}`;
}

/**
 * MR/PR title and commit subject: user text, inert, and no git trailer (GitHub's default merge commit message ends with
 * the title; helpers/inertText, InertOptions); the trusted values in it stay intact.
 */
function titleOf(input: GitOpsChangeRequestInput, keep: string[]): string {
  return inertLine(input.title, 255, keep, { trailers: true });
}

/** The commit message: the plugin's multi-line message, or else the title as a one-line subject. */
function commitMessage(input: GitOpsChangeRequestInput, keep: string[]): string {
  return input.commitMessage === undefined ? titleOf(input, keep) : inertText(input.commitMessage, 4000, keep, { trailers: true });
}

const notFound = (err: unknown) => (err as GcpCoreError)?.code === 'NOT_FOUND';

async function orUndefined<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    if (notFound(err)) return undefined;
    throw err;
  }
}

/** GitLab pipeline statuses (https://docs.gitlab.com/api/pipelines/) mapped to the suite's states. */
function gitlabState(status?: string): PipelineState {
  switch (status) {
    case 'success':
      return 'success';
    case 'failed':
      return 'failed';
    case 'canceled':
    case 'canceling':
      return 'canceled';
    case 'running':
      return 'running';
    case 'created':
    case 'waiting_for_resource':
    case 'preparing':
    case 'pending':
    case 'scheduled':
    case 'manual':
      return 'pending';
    default:
      return 'unknown';
  }
}

type AutoMergeOutcome = Pick<GitOpsChangeResult, 'autoMerge' | 'warnings'>;

/** `reason` is a fixed text or an error code, never a provider's message. */
const notMerged = (reason: string): AutoMergeOutcome => ({ autoMerge: 'unsupported_or_blocked', warnings: [`auto-merge not enabled (${reason})`] });

/**
 * A 4xx answer is a refusal: nothing was set. Anything else (no answer, 5xx, a timeout told as 408, 429, an unreadable
 * body) may hide a request the forge accepted.
 */
const refused = (err: unknown) => {
  const status = (err as GcpCoreError)?.details?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
};

/** What the change request reads as after an unconfirmed request. */
type AutoMergeReading = 'merged' | 'not_set' | 'unclear';

/** What was found done by somebody else: left as it is, and never told as done by this request. */
const alreadySet: AutoMergeOutcome = { autoMerge: 'already_set', warnings: ['auto-merge was already set on the change request, not by this request'] };
const alreadyMerged: AutoMergeOutcome = { autoMerge: 'already_merged', warnings: ['the change request was already merged, not by this request'] };
const merging: AutoMergeOutcome = { autoMerge: 'unknown', warnings: ['auto-merge state unknown (a merge is in progress): check the change request'] };

/**
 * The forge did not confirm: cancel, then read the change request again. `unanswered`: the request got no final answer
 * (the forge may still be working on it), so only a confirmed cancellation allows to say `not enabled`.
 */
async function settleAutoMerge(
  why: string,
  unanswered: boolean,
  cancel: () => Promise<boolean>,
  read: () => Promise<AutoMergeReading>,
  merged: AutoMergeOutcome = { autoMerge: 'enabled', warnings: [`auto-merge: ${why}, and the change request is already merged`] },
): Promise<AutoMergeOutcome> {
  const cancelled = await cancel().catch(() => false);
  const reading = await read().catch(() => 'unclear' as const);
  if (reading === 'merged') return merged;
  if (reading === 'not_set' && (cancelled || !unanswered)) {
    return notMerged(`${why}; ${cancelled ? 'cancelled and ' : ''}read back as not set, check the change request`);
  }
  const unconfirmed = cancelled ? '' : ', the cancellation was not confirmed';
  return { autoMerge: 'unknown', warnings: [`auto-merge state unknown (${why}${unconfirmed}): check the change request`] };
}

/** The change request exists: whatever fails while asking for auto-merge leaves it open and never fails the call. */
async function askAutoMerge(ask: () => Promise<AutoMergeOutcome>): Promise<AutoMergeOutcome> {
  try {
    return await ask();
  } catch (err) {
    return notMerged(safeErrorSummary(err).code);
  }
}

/**
 * GraphQL endpoint of a REST base URL: `/graphql` on github.com and data-residency hosts, `/api/graphql` beside the
 * `/api/v3` of GitHub Enterprise Server (https://docs.github.com/en/enterprise-server/graphql/guides/forming-calls-with-graphql).
 */
const graphqlUrl = (api: string) => (api.endsWith('/api/v3') ? `${api.slice(0, -'/v3'.length)}/graphql` : `${api}/graphql`);

/**
 * GitLab provider (REST API v4, token in `PRIVATE-TOKEN`): repository files
 * (https://docs.gitlab.com/api/repository_files/), one commit with every action that also creates the branch from
 * `start_branch` (https://docs.gitlab.com/api/commits/#create-a-commit-with-multiple-files-and-actions), merge request
 * (https://docs.gitlab.com/api/merge_requests/) and its `head_pipeline`. In shadow mode it reads and plans only.
 */
export function createGitlabGitOpsProvider(
  options: { baseUrl: string; token: string; defaultBranch?: string; shadowMode: boolean } & HttpSeams & ReferenceOptions,
): GcpGitOpsProvider {
  const prefixes = referencePrefixes(options.referencePrefixes);
  const http: GcpHttpClient = createGcpHttpClient({ auth: createHeaderAuth(gitlabHeaders(options.token)), fetch: options.fetch, sleep: options.sleep, telemetry: options.telemetry });
  const api = `${trimSlash(options.baseUrl)}/api/v4`;
  const project = (repo: string) => `${api}/projects/${encodeURIComponent(repo)}`;
  const req = <T>(url: string, operation: string, extra: Partial<Parameters<GcpHttpClient['request']>[0]> = {}) =>
    http.request<T>({ url, target: 'gitlab', operation, ...extra });
  const defaults = new Map<string, Promise<string>>();
  const defaultBranch = (repo: string) => {
    if (options.defaultBranch) return Promise.resolve(options.defaultBranch);
    let hit = defaults.get(repo);
    if (!hit) {
      hit = req<{ default_branch?: string }>(project(repo), 'projects.get').then(p => p.default_branch ?? 'main');
      defaults.set(repo, hit);
      hit.catch(() => defaults.delete(repo));
    }
    return hit;
  };

  const readFileVersion = async (repo: string, path: string, ref?: string): Promise<GitOpsFileVersion | undefined> => {
    const f = await orUndefined(
      req<{ content?: string; encoding?: string; last_commit_id?: string }>(
        `${project(repo)}/repository/files/${encodeURIComponent(repoPath(path))}`,
        'files.get',
        { query: { ref: ref ?? (await defaultBranch(repo)) } },
      ),
    );
    if (!f) return undefined;
    if (f.encoding !== 'base64') throw new GcpCoreError('UPSTREAM_ERROR', `${path}: unexpected file encoding from GitLab`);
    return { content: Buffer.from(f.content ?? '', 'base64').toString('utf8'), commitSha: f.last_commit_id ?? '' };
  };

  const mr = (ref: GitOpsChangeRequestRef) =>
    req<{ state?: string; head_pipeline?: { status?: string; web_url?: string } | null }>(
      `${project(ref.repository)}/merge_requests/${encodeURIComponent(ref.id)}`,
      'merge_requests.get',
    );

  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));

  /**
   * `PUT …/merge_requests/:iid/merge` with `auto_merge` and `sha`
   * (https://docs.gitlab.com/api/merge_requests/#merge-a-merge-request): GitLab applies its merge checks, cancels the
   * request when a new commit reaches the branch (https://docs.gitlab.com/user/project/merge_requests/auto_merge/) and
   * refuses a `sha` that is no longer the head. With nothing to wait for, it merges at once; so it is asked only once
   * the merge request has a pipeline and GitLab has finished checking it, or a pipeline created a moment later would
   * not be waited for. `auto_merge` replaces `merge_when_pipeline_succeeds` since GitLab 17.11
   * (https://docs.gitlab.com/api/version/): an older instance would ignore it and merge at once, so it is not asked.
   */
  const gitlabAutoMerge = async (repo: string, iid: string, sha: string): Promise<AutoMergeOutcome> => {
    const { version } = await req<{ version?: string }>(`${api}/version`, 'version.get');
    const [major, minor] = (version ?? '').split('.').map(Number);
    if (!(major > 17 || (major === 17 && minor >= 11))) return notMerged('GitLab 17.11 or later is required');
    const url = `${project(repo)}/merge_requests/${encodeURIComponent(iid)}`;
    type Mr = { state?: string; merge_when_pipeline_succeeds?: boolean };
    for (let attempt = 1; ; attempt++) {
      const state = await req<Mr & { head_pipeline?: object | null; detailed_merge_status?: string }>(url, 'merge_requests.get');
      if (state.state === 'locked') return merging;
      if (state.state === 'merged') return alreadyMerged;
      if (state.state === 'closed') return notMerged('the change request is closed');
      if (state.merge_when_pipeline_succeeds === true) return alreadySet;
      const checking = ['unchecked', 'checking', 'preparing'].includes(state.detailed_merge_status ?? 'unchecked');
      if (state.head_pipeline && !checking) break;
      if (attempt === 6) return notMerged(state.head_pipeline ? 'GitLab is still checking the merge request' : 'no pipeline to wait for');
      await sleep(2000);
    }
    // `locked`: a merge in progress, which can still fail.
    const reading = (m: Mr): AutoMergeReading => {
      if (m.state === 'merged') return 'merged';
      return (m.state === 'opened' || m.state === 'closed') && m.merge_when_pipeline_succeeds === false ? 'not_set' : 'unclear';
    };
    // The endpoint every supported version has (deprecated in 19.5, still served):
    // https://docs.gitlab.com/api/merge_requests/#cancel-merge-when-pipeline-succeeds-deprecated
    // It answers 201 with `status: error` when there was nothing to cancel.
    const settle = (why: string, unanswered = false) =>
      settleAutoMerge(
        why,
        unanswered,
        async () => (await req<{ status?: string }>(`${url}/cancel_merge_when_pipeline_succeeds`, 'merge_requests.cancel_auto_merge', { method: 'POST' }))?.status === 'success',
        async () => reading(await req<Mr>(url, 'merge_requests.get')),
      );
    let answer: Mr | null;
    try {
      // One attempt: a refusal leaves the decision to a person.
      answer = await req<Mr>(`${url}/merge`, 'merge_requests.merge', { method: 'PUT', body: { auto_merge: true, sha }, retry: false });
    } catch (err) {
      if (refused(err)) throw err;
      return settle(safeErrorSummary(err).code, true);
    }
    if (answer?.state === 'locked') return merging;
    if (answer?.state === 'closed') return notMerged('the change request is closed');
    if (answer?.merge_when_pipeline_succeeds === true || answer?.state === 'merged') return { autoMerge: 'enabled' };
    if (!answer) return settle('GitLab did not say');
    return reading(answer) === 'not_set' ? notMerged('GitLab did not set it') : settle('GitLab did not say');
  };

  return {
    id: 'gitlab',
    readFileVersion,
    async readFile(repo, path, ref) {
      return (await readFileVersion(repo, path, ref))?.content;
    },
    async openChangeRequest(input) {
      const keep = trusted(input, prefixes);
      const base = input.baseBranch ?? (await defaultBranch(input.repository));
      const files = await planMutations(input.mutations, p => readFileVersion(input.repository, p, base).then(v => v?.content));
      if (files.length === 0) return { status: 'no_change', files };
      if (options.shadowMode !== false) return { status: 'shadow_skip', files };
      const branch = branchName(input.branch);
      const existing = await orUndefined(req(`${project(input.repository)}/repository/branches/${encodeURIComponent(branch)}`, 'branches.get'));
      if (existing) throw new GcpCoreError('CONFLICT', `Branch ${branch} already exists in ${input.repository}`);
      const commit = await req<{ id?: string }>(`${project(input.repository)}/repository/commits`, 'commits.create', {
        method: 'POST',
        body: {
          branch,
          start_branch: base,
          commit_message: commitMessage(input, keep),
          actions: files.map(f => {
            if (f.after === null) return { action: 'delete', file_path: f.path };
            return { action: f.before === undefined ? 'create' : 'update', file_path: f.path, content: f.after };
          }),
        },
      });
      const created = await withBranchCleanup(
        () => req(`${project(input.repository)}/repository/branches/${encodeURIComponent(branch)}`, 'branches.delete', { method: 'DELETE', responseType: 'none' }),
        () => req<{ iid?: number; web_url?: string }>(`${project(input.repository)}/merge_requests`, 'merge_requests.create', {
        method: 'POST',
        body: {
          source_branch: branch,
          target_branch: base,
          title: titleOf(input, keep),
          description: describe(input, keep, prefixes),
          remove_source_branch: true,
          ...(input.labels?.length ? { labels: input.labels.join(',') } : {}),
        },
        }),
      );
      const merge = input.autoMerge === true
        ? await askAutoMerge(async () => (commit.id ? gitlabAutoMerge(input.repository, String(created.iid), commit.id) : notMerged('commit SHA unknown')))
        : {};
      return {
        status: 'opened',
        files,
        ...merge,
        changeRequest: { repository: input.repository, id: String(created.iid), url: safeLink(created.web_url, options.baseUrl) ?? '', branch },
      };
    },
    async getChangeRequestState(ref) {
      const state = (await mr(ref)).state;
      if (state === 'merged') return 'merged';
      if (state === 'closed') return 'closed';
      return 'open';
    },
    async getPipelineStatus(ref): Promise<PipelineStatus> {
      const p = (await mr(ref)).head_pipeline;
      if (!p) return { state: 'unknown' };
      const url = safeLink(p.web_url, options.baseUrl);
      return { state: gitlabState(p.status), ...(url ? { url } : {}), raw: p.status };
    },
  };
}

/** Aggregates check runs (https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference). */
function githubState(runs: Array<{ status?: string; conclusion?: string | null }>): PipelineState {
  if (runs.length === 0) return 'unknown';
  if (runs.some(r => ['failure', 'timed_out', 'action_required', 'startup_failure', 'stale'].includes(r.conclusion ?? ''))) return 'failed';
  if (runs.some(r => r.conclusion === 'cancelled')) return 'canceled';
  if (runs.some(r => r.status === 'in_progress')) return 'running';
  if (runs.some(r => r.status !== 'completed')) return 'pending';
  return 'success';
}

/**
 * GitHub provider (REST API, bearer token): contents (https://docs.github.com/en/rest/repos/contents), list commits by
 * path for the file version (https://docs.github.com/en/rest/commits/commits#list-commits), git data to build one
 * commit on a new branch — ref, commit, tree, refs (https://docs.github.com/en/rest/git) —, pull request
 * (https://docs.github.com/en/rest/pulls/pulls), labels (https://docs.github.com/en/rest/issues/labels) and check runs
 * for the pipeline status. In shadow mode it reads and plans only.
 */
export function createGithubGitOpsProvider(
  options: { apiBaseUrl?: string; token: string; defaultBranch?: string; shadowMode: boolean } & HttpSeams & ReferenceOptions,
): GcpGitOpsProvider {
  const prefixes = referencePrefixes(options.referencePrefixes);
  const http = createGcpHttpClient({ auth: createHeaderAuth(githubHeaders(options.token)), fetch: options.fetch, sleep: options.sleep, telemetry: options.telemetry });
  const api = trimSlash(options.apiBaseUrl ?? 'https://api.github.com');
  const repoUrl = (repo: string) => `${api}/repos/${githubRepo(repo)}`;
  const req = <T>(url: string, operation: string, extra: Partial<Parameters<GcpHttpClient['request']>[0]> = {}) =>
    http.request<T>({ url, target: 'github', operation, ...extra });
  const encPath = (p: string) => repoPath(p).split('/').map(encodeURIComponent).join('/');
  const defaults = new Map<string, Promise<string>>();
  const defaultBranch = (repo: string) => {
    if (options.defaultBranch) return Promise.resolve(options.defaultBranch);
    let hit = defaults.get(repo);
    if (!hit) {
      hit = req<{ default_branch?: string }>(repoUrl(repo), 'repos.get').then(r => r.default_branch ?? 'main');
      defaults.set(repo, hit);
      hit.catch(() => defaults.delete(repo));
    }
    return hit;
  };

  const readFile = async (repo: string, path: string, ref?: string) => {
    const f = await orUndefined(
      req<{ type?: string; content?: string; encoding?: string } | unknown[]>(`${repoUrl(repo)}/contents/${encPath(path)}`, 'contents.get', {
        query: { ref: ref ?? (await defaultBranch(repo)) },
      }),
    );
    if (!f) return undefined;
    if (Array.isArray(f) || (f as { type?: string }).type !== 'file') {
      throw new GcpCoreError('INVALID_REQUEST', `${path} is not a file`);
    }
    const file = f as { content?: string; encoding?: string };
    // Files of 1 to 100 MB come back with `encoding: "none"` and empty content
    // (https://docs.github.com/en/rest/repos/contents#get-repository-content): never read them as empty.
    if (file.encoding !== 'base64') throw new GcpCoreError('UPSTREAM_ERROR', `${path}: file too large for the GitHub contents API`);
    return Buffer.from(file.content ?? '', 'base64').toString('utf8');
  };

  const pull = (ref: GitOpsChangeRequestRef) =>
    req<{ state?: string; merged?: boolean; html_url?: string; head?: { sha?: string } }>(
      `${repoUrl(ref.repository)}/pulls/${encodeURIComponent(ref.id)}`,
      'pulls.get',
    );

  /**
   * GraphQL `enablePullRequestAutoMerge` with `expectedHeadOid`
   * (https://docs.github.com/en/graphql/reference/mutations#enablepullrequestautomerge). The head is checked only when
   * it is enabled, and a later push by a writer keeps it enabled
   * (https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/automatically-merging-a-pull-request),
   * so it is enabled only when a ruleset of the base branch requires an approval and dismisses it on push
   * (https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch). GitHub refuses it when the pull request can
   * already be merged, and when the repository does not allow auto-merge.
   */
  const githubAutoMerge = async (repo: string, base: string, number: number | undefined, pullRequestId: string, expectedHeadOid: string): Promise<AutoMergeOutcome> => {
    const readPull = () => req<{ state?: string; merged?: boolean; auto_merge?: object | null }>(`${repoUrl(repo)}/pulls/${number}`, 'pulls.get');
    // Unreadable here: ask anyway, the answer is checked.
    const before = await readPull().catch(() => undefined);
    if (before?.merged) return alreadyMerged;
    if (before?.state === 'closed') return notMerged('the change request is closed');
    if (before?.auto_merge) return alreadySet;
    const rules = await req<Array<{ type?: string; parameters?: { dismiss_stale_reviews_on_push?: boolean; required_approving_review_count?: number } }>>(
      `${repoUrl(repo)}/rules/branches/${branchName(base)}`,
      'rules.list',
      { query: { per_page: 100 } },
    );
    const held = rules.some(
      r => r.type === 'pull_request' && r.parameters?.dismiss_stale_reviews_on_push === true && (r.parameters.required_approving_review_count ?? 0) >= 1,
    );
    if (!held) return notMerged('no rule of the base branch requires an approval and dismisses it on push');
    const graphql = <T>(operation: string, query: string, input: object) =>
      req<T>(graphqlUrl(api), `graphql.${operation}`, { method: 'POST', body: { query, variables: { input } } });
    // https://docs.github.com/en/graphql/reference/mutations#disablepullrequestautomerge, then
    // https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request (`merged`, `auto_merge`).
    // `rejected`: GitHub answered with errors, so a merge found then is not the doing of this request.
    const settle = (why: string, { unanswered = false, rejected = false } = {}) =>
      settleAutoMerge(
        why,
        unanswered,
        async () => {
          const done = await graphql<{ data?: { disablePullRequestAutoMerge?: { pullRequest?: object | null } | null }; errors?: unknown[] }>(
            'disable_auto_merge',
            'mutation($input: DisablePullRequestAutoMergeInput!) { disablePullRequestAutoMerge(input: $input) { pullRequest { number } } }',
            { pullRequestId },
          );
          return !done?.errors?.length && !!done?.data?.disablePullRequestAutoMerge?.pullRequest;
        },
        async () => {
          const p = await readPull();
          if (p.merged) return 'merged';
          return p.state && p.auto_merge === null ? 'not_set' : 'unclear';
        },
        rejected ? alreadyMerged : undefined,
      );
    let answer: { data?: { enablePullRequestAutoMerge?: { pullRequest?: { autoMergeRequest?: object | null } } | null }; errors?: unknown[] } | null;
    try {
      answer = await graphql(
        'enable_auto_merge',
        'mutation($input: EnablePullRequestAutoMergeInput!) { enablePullRequestAutoMerge(input: $input) { pullRequest { autoMergeRequest { enabledAt } } } }',
        { pullRequestId, expectedHeadOid },
      );
    } catch (err) {
      if (refused(err)) throw err;
      return settle(safeErrorSummary(err).code, { unanswered: true });
    }
    // A GraphQL error comes with HTTP 200.
    if (answer?.errors?.length || !answer?.data?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest) return settle('not confirmed by GitHub', { rejected: !!answer?.errors?.length });
    return { autoMerge: 'enabled' };
  };

  return {
    id: 'github',
    readFile,
    async readFileVersion(repo, path, ref) {
      const at = ref ?? (await defaultBranch(repo));
      const content = await readFile(repo, path, at);
      if (content === undefined) return undefined;
      const commits = await req<Array<{ sha?: string }>>(`${repoUrl(repo)}/commits`, 'commits.list', {
        query: { path: repoPath(path), sha: at, per_page: 1 },
      });
      return { content, commitSha: commits[0]?.sha ?? '' };
    },
    async openChangeRequest(input) {
      const keep = trusted(input, prefixes);
      const repo = repoUrl(input.repository);
      const base = input.baseBranch ?? (await defaultBranch(input.repository));
      const files = await planMutations(input.mutations, p => readFile(input.repository, p, base));
      if (files.length === 0) return { status: 'no_change', files };
      if (options.shadowMode !== false) return { status: 'shadow_skip', files };
      const branch = branchName(input.branch);
      const existing = await orUndefined(req(`${repo}/git/ref/heads/${branch}`, 'git.refs.get'));
      if (existing) throw new GcpCoreError('CONFLICT', `Branch ${branch} already exists in ${input.repository}`);
      const baseRef = await req<{ object?: { sha?: string } }>(`${repo}/git/ref/heads/${branchName(base)}`, 'git.refs.get');
      const baseSha = baseRef.object?.sha ?? '';
      const baseCommit = await req<{ tree?: { sha?: string } }>(`${repo}/git/commits/${baseSha}`, 'git.commits.get');
      const tree = await req<{ sha?: string }>(`${repo}/git/trees`, 'git.trees.create', {
        method: 'POST',
        body: {
          base_tree: baseCommit.tree?.sha,
          tree: files.map(f =>
            f.after === null
              ? { path: f.path, mode: '100644', type: 'blob', sha: null }
              : { path: f.path, mode: '100644', type: 'blob', content: f.after },
          ),
        },
      });
      const commit = await req<{ sha?: string }>(`${repo}/git/commits`, 'git.commits.create', {
        method: 'POST',
        body: { message: commitMessage(input, keep), tree: tree.sha, parents: [baseSha] },
      });
      await req(`${repo}/git/refs`, 'git.refs.create', { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: commit.sha } });
      const pr = await withBranchCleanup(
        // https://docs.github.com/en/rest/git/refs#delete-a-reference
        () => req(`${repo}/git/refs/heads/${branch}`, 'git.refs.delete', { method: 'DELETE', responseType: 'none' }),
        () =>
          req<{ number?: number; node_id?: string; html_url?: string }>(`${repo}/pulls`, 'pulls.create', {
            method: 'POST',
            body: { title: titleOf(input, keep), head: branch, base, body: describe(input, keep, prefixes) },
          }),
      );
      const warnings: string[] = [];
      if (input.labels?.length) {
        // The pull request exists: a label problem (unknown label, permission) must not hide it from the caller.
        try {
          await req(`${repo}/issues/${pr.number}/labels`, 'issues.labels.add', { method: 'POST', body: { labels: input.labels } });
        } catch (err) {
          warnings.push(`labels not applied (${safeErrorSummary(err).code})`);
        }
      }
      let autoMerge: GitOpsChangeResult['autoMerge'];
      if (input.autoMerge === true) {
        const merge = await askAutoMerge(async () =>
          pr.node_id && commit.sha ? githubAutoMerge(input.repository, base, pr.number, pr.node_id, commit.sha) : notMerged('pull request identity unknown'),
        );
        autoMerge = merge.autoMerge;
        warnings.push(...(merge.warnings ?? []));
      }
      return {
        status: 'opened',
        files,
        ...(autoMerge ? { autoMerge } : {}),
        ...(warnings.length ? { warnings } : {}),
        changeRequest: { repository: input.repository, id: String(pr.number), url: safeLink(pr.html_url) ?? '', branch },
      };
    },
    async getChangeRequestState(ref) {
      const p = await pull(ref);
      if (p.merged) return 'merged';
      return p.state === 'closed' ? 'closed' : 'open';
    },
    async getPipelineStatus(ref): Promise<PipelineStatus> {
      const p = await pull(ref);
      if (!p.head?.sha) return { state: 'unknown' };
      const prUrl = safeLink(p.html_url);
      // Every page (`per_page` at most 100, `page` from 1, `total_count`), bounded to 10 pages.
      const list: Array<{ status?: string; conclusion?: string | null }> = [];
      for (let page = 1; page <= 10; page++) {
        const runs = await req<{ total_count?: number; check_runs?: Array<{ status?: string; conclusion?: string | null }> }>(
          `${repoUrl(ref.repository)}/commits/${p.head.sha}/check-runs`,
          'checks.list',
          { query: { per_page: 100, page } },
        );
        const batch = runs.check_runs ?? [];
        list.push(...batch);
        if (batch.length < 100 || list.length >= (runs.total_count ?? 0)) break;
        if (page === 10) return { state: 'unknown', url: prUrl ? `${prUrl}/checks` : undefined, raw: 'too many check runs' };
      }
      return { state: githubState(list), url: prUrl ? `${prUrl}/checks` : undefined, raw: list.map(r => r.conclusion ?? r.status).join(',') };
    },
  };
}
