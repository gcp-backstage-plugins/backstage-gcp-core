import { randomUUID } from 'node:crypto';
import { GcpCoreError, safeErrorSummary, GitOpsChangeRequestRef, PipelineState, PipelineStatus, GitOpsChangeResult } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createHeaderAuth } from '../auth/headerAuth';
import { createGcpHttpClient, GcpHttpClient } from '../auth/http';
import { githubHeaders, githubRepo, gitlabHeaders, HttpSeams, ReferenceOptions } from '../itsm/real';
import { inertBlock, inertLine, inertText } from '../helpers/inertText';
import { safeLink } from '../helpers/safeLink';
import { keepable, referencePrefixes, trustedField, writtenValue } from '../helpers/trustedFields';
import { planMutations } from './mutations';
import type { GcpGitOpsProvider, GitOpsChangeRequestInput, GitOpsFileVersion } from './types';
import { assertNotMoved, branchExists, builtIn, expectedVersions, UNVERSIONED, versioned } from './versions';

const trimSlash = (u: string) => u.replace(/\/+$/, '');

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

/**
 * Plans the change on the files of one commit, after checking that those the caller read are unchanged there. The
 * branch is then created from that same commit, so what is written is never older than what it is written on.
 */
async function planAt(input: GitOpsChangeRequestInput, read: (path: string) => Promise<{ content: string; version?: string } | undefined>) {
  const expected = expectedVersions(input, repoPath);
  const cache = new Map<string, ReturnType<typeof read>>();
  const cached = (path: string) => {
    let hit = cache.get(path);
    if (!hit) cache.set(path, (hit = read(path)));
    return hit;
  };
  await assertNotMoved(expected, async path => {
    const file = await cached(path);
    return file ? file.version : null;
  });
  return planMutations(input.mutations, async path => (await cached(path))?.content);
}

/** A change never replaces a symbolic link (git mode 120000): the link would be lost, or point to nowhere. */
const symlinkRefused = (path: string, repository: string) =>
  new GcpCoreError(
    'INVALID_REQUEST',
    `${path} is a symbolic link in ${repository}: it is not changed, nothing was written; change the file it points to`,
    { reason: 'symlink', paths: [path] },
  );

/** The mode of a changed file cannot be checked, so it may be a symbolic link or an executable: nothing is written. */
const modeUnknown = (path: string, why: string) => new GcpCoreError('UPSTREAM_ERROR', `${path}: ${why}, so its mode cannot be checked; nothing was written`);

/** The branch this call tried to create, and what can be learnt about it after a failure. */
interface NewBranch {
  name: string;
  repository: string;
  /** `ours`: its head is the very commit this call made (it carries the call's mark). Throws NOT_FOUND when absent. */
  look: () => Promise<'ours' | 'other'>;
  /** Reads the target branch: what tells an absent branch from a lost access, both answered 404. */
  readBase: () => Promise<unknown>;
  hasChangeRequest: () => Promise<boolean>;
  delete: () => Promise<unknown>;
}

/** `absent` only when the target branch can still be read: a forge also answers 404 once the access is lost. */
const lookAt = (branch: NewBranch) =>
  branch.look().catch(async err => {
    if (!notFound(err)) return 'unknown' as const;
    return branch.readBase().then(
      () => 'absent' as const,
      () => 'unknown' as const,
    );
  });

/** The original error, saying that the branch stays (`details.branchLeft`). */
function leftBehind(err: unknown, branch: NewBranch): GcpCoreError {
  const { code, message, details } = err as Partial<GcpCoreError>;
  return new GcpCoreError(
    code ?? 'UPSTREAM_ERROR',
    `${message}; branch ${branch.name} was left in ${branch.repository} if it was created: check it and its change request`,
    { ...(details as object | undefined), branchLeft: branch.name },
  );
}

/**
 * Deletes the branch only with proof that nothing but this call's commit is on it and that no change request is open on
 * it; otherwise it stays and the error says so. Always throws.
 */
async function abandon(err: unknown, branch: NewBranch, reading: 'ours' | 'other' | 'absent' | 'unknown'): Promise<never> {
  if (reading === 'absent') throw err;
  if (reading === 'ours' && !(await branch.hasChangeRequest().catch(() => true))) {
    // A deletion may be done and its answer lost (a retry then finds nothing to delete): look before saying it stays.
    const deleted = await branch.delete().then(
      () => true,
      async () => (await lookAt(branch)) === 'absent',
    );
    if (deleted) throw err;
  }
  throw leftBehind(err, branch);
}

/** The write of the branch failed: refused, or its answer lost. A branch that is not ours is somebody else's. */
async function abandonWrite(err: unknown, branch: NewBranch): Promise<never> {
  const reading = await lookAt(branch);
  if (reading === 'other') throw branchExists(branch.name, branch.repository);
  if (reading === 'unknown' && refused(err)) throw err;
  return abandon(err, branch, reading);
}

/** A line of the commit message that no other call writes: the proof that a branch is this call's. */
const callMark = () => `Gcp-Core-Request: ${randomUUID()}`;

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
 * the commit the files were read at (`start_sha`) (https://docs.gitlab.com/api/commits/#create-a-commit-with-multiple-files-and-actions), merge request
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
      req<{ content?: string; encoding?: string; last_commit_id?: string; blob_id?: string }>(
        `${project(repo)}/repository/files/${encodeURIComponent(repoPath(path))}`,
        'files.get',
        { query: { ref: ref ?? (await defaultBranch(repo)) } },
      ),
    );
    if (!f) return undefined;
    if (f.encoding !== 'base64') throw new GcpCoreError('UPSTREAM_ERROR', `${path}: unexpected file encoding from GitLab`);
    return {
      content: Buffer.from(f.content ?? '', 'base64').toString('utf8'),
      commitSha: f.last_commit_id ?? '',
      ...(f.blob_id ? { version: f.blob_id } : {}),
    };
  };

  /**
   * Refuses what would replace or go through a symbolic link. An `update` action keeps the mode of the entry (Gitaly,
   * internal/gitaly/service/operations/commit_files.go, `applyAction`): on a link, the new content would become the path
   * it points to. The files API serves a link as that path, which ends with no newline: only such a content has its
   * directory listed. A new file has every directory on its way looked at. A deletion removes what it names.
   * Listings (https://docs.gitlab.com/api/repositories/#list-all-repository-trees-in-a-project, `mode`) are read once
   * per call; `ref` takes a commit id (lib/api/repositories.rb, app/finders/repositories/tree_finder.rb, `commit`).
   */
  const refuseGitlabLinks = async (repo: string, ref: string, files: Array<{ path: string; before?: string; after: string | null }>) => {
    type Entry = { name?: string; mode?: string };
    const pages = new Map<string, Promise<Entry[]>>();
    const listed = (dir: string, page: number) => {
      const key = `${page}/${dir}`;
      let hit = pages.get(key);
      if (!hit) {
        const query = { ref, ...(dir ? { path: dir } : {}), per_page: 100, page };
        pages.set(key, (hit = req<Entry[]>(`${project(repo)}/repository/tree`, 'repository.tree', { query })));
      }
      return hit;
    };
    const entryOf = async (path: string) => {
      const slash = path.lastIndexOf('/');
      for (let page = 1; page <= 100; page++) {
        const entries = await listed(path.slice(0, Math.max(slash, 0)), page);
        const found = entries.find(e => e.name === path.slice(slash + 1));
        if (found || entries.length < 100) return found;
      }
      throw modeUnknown(path, 'GitLab lists more than 10000 entries in its directory');
    };
    for (const f of files) {
      if (f.after === null) continue;
      if (f.before === undefined) {
        const names = f.path.split('/').slice(0, -1);
        for (let depth = 1; depth <= names.length; depth++) {
          const dir = names.slice(0, depth).join('/');
          // 404: there is no such directory (GitLab 17.7 and later), so nothing to go through.
          const entry = await orUndefined(entryOf(dir));
          if (entry?.mode === '120000') throw symlinkRefused(dir, repo);
          if (entry?.mode !== '040000') break;
        }
      } else if (!f.before.endsWith('\n') && f.before.length <= 4096) {
        const entry = await entryOf(f.path);
        if (!entry?.mode) throw modeUnknown(f.path, 'GitLab did not list it in its directory');
        if (entry.mode === '120000') throw symlinkRefused(f.path, repo);
      }
    }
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

  type Branch = { commit?: { id?: string; parent_ids?: string[]; message?: string } };
  const gitlabBranchUrl = (repo: string, name: string) => `${project(repo)}/repository/branches/${encodeURIComponent(name)}`;

  /** Everything read before a write: the commit of the target branch, the files planned on it, the refusals. */
  const prepare = async (input: GitOpsChangeRequestInput) => {
    expectedVersions(input, repoPath);
    const base = input.baseBranch ?? (await defaultBranch(input.repository));
    // https://docs.gitlab.com/api/branches/#retrieve-a-repository-branch
    if (base === '.' || base === '..') branchName(base);
    const head = (await req<Branch>(gitlabBranchUrl(input.repository, base), 'branches.get')).commit?.id;
    if (!head) throw new GcpCoreError('UPSTREAM_ERROR', `GitLab did not say which commit ${base} is on`);
    const files = await planAt(input, p => readFileVersion(input.repository, p, head));
    await refuseGitlabLinks(input.repository, head, files);
    return { base, head, files };
  };

  const provider: GcpGitOpsProvider = {
    id: 'gitlab',
    readFileVersion,
    async readFile(repo, path, ref) {
      return (await readFileVersion(repo, path, ref))?.content;
    },
    async openChangeRequest(input) {
      const keep = trusted(input, prefixes);
      const { base, head, files } = await prepare(input);
      const branchUrl = (name: string) => gitlabBranchUrl(input.repository, name);
      if (files.length === 0) return { status: 'no_change', files };
      if (options.shadowMode !== false) return { status: 'shadow_skip', files };
      const branch = branchName(input.branch);
      if (await orUndefined(req(branchUrl(branch), 'branches.get'))) throw branchExists(branch, input.repository);
      const mark = callMark();
      const newBranch: NewBranch = {
        name: branch,
        repository: input.repository,
        readBase: () => req(branchUrl(base), 'branches.get'),
        look: async () => {
          const c = (await req<Branch>(branchUrl(branch), 'branches.get')).commit;
          return c?.parent_ids?.length === 1 && c.parent_ids[0] === head && c.message?.includes(mark) ? 'ours' : 'other';
        },
        // https://docs.gitlab.com/api/merge_requests/#list-project-merge-requests
        hasChangeRequest: async () => {
          const open = await req<unknown[]>(`${project(input.repository)}/merge_requests`, 'merge_requests.list', {
            query: { source_branch: branch, state: 'opened' },
          });
          return !Array.isArray(open) || open.length > 0;
        },
        delete: () => req(branchUrl(branch), 'branches.delete', { method: 'DELETE', responseType: 'none' }),
      };
      // `start_sha`: the commit the files were read at (https://docs.gitlab.com/api/commits/#create-a-commit). No
      // `last_commit_id` in the actions: GitLab compares it with `start_branch`, which `start_sha` replaces
      // (app/services/files/base_service.rb, `file_has_changed?`), so it would not check the commit read.
      let commit: { id?: string };
      try {
        commit = await req<{ id?: string }>(`${project(input.repository)}/repository/commits`, 'commits.create', {
          method: 'POST',
          body: {
            branch,
            start_sha: head,
            commit_message: `${commitMessage(input, keep)}\n\n${mark}`,
            actions: files.map(f => {
              if (f.after === null) return { action: 'delete', file_path: f.path };
              return { action: f.before === undefined ? 'create' : 'update', file_path: f.path, content: f.after };
            }),
          },
        });
      } catch (err) {
        return abandonWrite(err, newBranch);
      }
      let created: { iid?: number; web_url?: string };
      try {
        created = await req<{ iid?: number; web_url?: string }>(`${project(input.repository)}/merge_requests`, 'merge_requests.create', {
          method: 'POST',
          body: {
            source_branch: branch,
            target_branch: base,
            title: titleOf(input, keep),
            description: describe(input, keep, prefixes),
            remove_source_branch: true,
            ...(input.labels?.length ? { labels: input.labels.join(',') } : {}),
          },
        });
      } catch (err) {
        return abandon(err, newBranch, await lookAt(newBranch));
      }
      let merge: AutoMergeOutcome = {};
      if (input.autoMerge === true) {
        merge = versioned(input)
          ? await askAutoMerge(async () => (commit.id ? gitlabAutoMerge(input.repository, String(created.iid), commit.id) : notMerged('commit SHA unknown')))
          : { autoMerge: 'unsupported_or_blocked', warnings: [UNVERSIONED] };
      }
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
  return builtIn(provider, async input => (await prepare(input)).files);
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

  /** `links`: a symbolic link the API does not follow is read as the path it holds, for a change to plan on it. */
  const readContent = async (repo: string, path: string, ref?: string, links = false) => {
    const f = await orUndefined(
      req<{ type?: string; content?: string; encoding?: string; sha?: string; target?: string } | unknown[]>(`${repoUrl(repo)}/contents/${encPath(path)}`, 'contents.get', {
        query: { ref: ref ?? (await defaultBranch(repo)) },
      }),
    );
    if (!f) return undefined;
    // A link to a directory or to nothing (https://docs.github.com/en/rest/repos/contents#get-repository-content).
    const link = f as { type?: string; target?: string; sha?: string };
    if (links && link.type === 'symlink' && typeof link.target === 'string') return { content: link.target, ...(link.sha ? { version: link.sha } : {}) };
    if (Array.isArray(f) || (f as { type?: string }).type !== 'file') {
      throw new GcpCoreError('INVALID_REQUEST', `${path} is not a file`);
    }
    const file = f as { content?: string; encoding?: string; sha?: string };
    // Files of 1 to 100 MB come back with `encoding: "none"` and empty content
    // (https://docs.github.com/en/rest/repos/contents#get-repository-content): never read them as empty.
    if (file.encoding !== 'base64') throw new GcpCoreError('UPSTREAM_ERROR', `${path}: file too large for the GitHub contents API`);
    return { content: Buffer.from(file.content ?? '', 'base64').toString('utf8'), ...(file.sha ? { version: file.sha } : {}) };
  };
  const readFile = async (repo: string, path: string, ref?: string) => (await readContent(repo, path, ref))?.content;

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

  const gitRef = (repo: string, name: string) => `${repoUrl(repo)}/git/ref/heads/${name}`;
  // https://docs.github.com/en/rest/git/refs#get-a-reference
  const headOf = async (repo: string, name: string) => (await req<{ object?: { sha?: string } }>(gitRef(repo, name), 'git.refs.get')).object?.sha;

  /**
   * Everything read before a write: the commit of the target branch, the files planned on it and their tree entries.
   *
   * A tree entry says its mode, and the contents API gives none (it even answers a symbolic link to a file with that
   * file): it is read from the trees of the base commit, one level at a time
   * (https://docs.github.com/en/rest/git/trees#get-a-tree). The executable bit is kept, and nothing is written over or
   * through a link.
   */
  const prepare = async (input: GitOpsChangeRequestInput) => {
    expectedVersions(input, repoPath);
    const repo = repoUrl(input.repository);
    const base = input.baseBranch ?? (await defaultBranch(input.repository));
    const baseSha = await headOf(input.repository, branchName(base));
    if (!baseSha) throw new GcpCoreError('UPSTREAM_ERROR', `GitHub did not say which commit ${base} is on`);
    // Read at the commit the branch is built on (https://docs.github.com/en/rest/repos/contents, `ref`).
    const files = await planAt(input, p => readContent(input.repository, p, baseSha, true));
    const entries: Array<Record<string, unknown>> = [];
    // Read only when a mode is to be looked at.
    let commit: Promise<{ tree?: { sha?: string } }> | undefined;
    const treeOfBase = async () => (await (commit ??= req(`${repo}/git/commits/${baseSha}`, 'git.commits.get'))).tree?.sha;
    type Entries = { tree?: Array<{ path?: string; mode?: string; sha?: string }>; truncated?: boolean };
    const listings = new Map<string, Promise<Entries>>();
    const listing = (sha: string) => {
      let hit = listings.get(sha);
      if (!hit) listings.set(sha, (hit = req<Entries>(`${repo}/git/trees/${sha}`, 'git.trees.get')));
      return hit;
    };
    /** `itself`: the entry of the file is looked at too, not only the directories on its way. */
    const modeOf = async (path: string, itself: boolean) => {
      const names = path.split('/');
      const depth = names.length - (itself ? 0 : 1);
      let entry: { mode?: string; sha?: string } | undefined = depth ? { sha: await treeOfBase() } : undefined;
      for (let i = 0; i < depth && entry?.sha; i++) {
        const read: Entries = await listing(entry.sha);
        entry = read.tree?.find(e => e.path === names[i]);
        if (!entry && read.truncated) throw modeUnknown(path, 'GitHub truncated the listing of its directory');
        if (entry?.mode === '120000') throw symlinkRefused(names.slice(0, i + 1).join('/'), input.repository);
        if (i < names.length - 1 && entry?.mode !== '040000') break;
      }
      return entry?.mode === '100755' ? '100755' : '100644';
    };
    for (const f of files) {
      if (f.after === null) {
        await modeOf(f.path, false);
        entries.push({ path: f.path, mode: '100644', type: 'blob', sha: null });
      } else if (f.before === undefined) {
        await modeOf(f.path, false);
        entries.push({ path: f.path, mode: '100644', type: 'blob', content: f.after });
      } else {
        entries.push({ path: f.path, mode: await modeOf(f.path, true), type: 'blob', content: f.after });
      }
    }
    return { base, baseSha, treeOfBase, files, entries };
  };

  const provider: GcpGitOpsProvider = {
    id: 'github',
    readFile,
    async readFileVersion(repo, path, ref) {
      const at = ref ?? (await defaultBranch(repo));
      const file = await readContent(repo, path, at);
      if (file === undefined) return undefined;
      const commits = await req<Array<{ sha?: string }>>(`${repoUrl(repo)}/commits`, 'commits.list', {
        query: { path: repoPath(path), sha: at, per_page: 1 },
      });
      return { ...file, commitSha: commits[0]?.sha ?? '' };
    },
    async openChangeRequest(input) {
      const keep = trusted(input, prefixes);
      const repo = repoUrl(input.repository);
      const { base, baseSha, treeOfBase, files, entries } = await prepare(input);
      if (files.length === 0) return { status: 'no_change', files };
      if (options.shadowMode !== false) return { status: 'shadow_skip', files };
      const branch = branchName(input.branch);
      if (await orUndefined(req(`${repo}/git/ref/heads/${branch}`, 'git.refs.get'))) throw branchExists(branch, input.repository);
      const tree = await req<{ sha?: string }>(`${repo}/git/trees`, 'git.trees.create', {
        method: 'POST',
        body: {
          base_tree: await treeOfBase!(),
          tree: entries,
        },
      });
      const commit = await req<{ sha?: string }>(`${repo}/git/commits`, 'git.commits.create', {
        method: 'POST',
        body: { message: `${commitMessage(input, keep)}\n\n${callMark()}`, tree: tree.sha, parents: [baseSha] },
      });
      const newBranch: NewBranch = {
        name: branch,
        repository: input.repository,
        readBase: () => headOf(input.repository, base),
        // The mark is part of the commit, so no other call makes a commit of the same id.
        look: async () => ((await headOf(input.repository, branch)) === commit.sha && commit.sha ? 'ours' : 'other'),
        // https://docs.github.com/en/rest/pulls/pulls#list-pull-requests (`head` is `owner:branch`).
        hasChangeRequest: async () => {
          const open = await req<unknown[]>(`${repo}/pulls`, 'pulls.list', { query: { head: `${input.repository.split('/')[0]}:${branch}`, state: 'open' } });
          return !Array.isArray(open) || open.length > 0;
        },
        // https://docs.github.com/en/rest/git/refs#delete-a-reference
        delete: () => req(`${repo}/git/refs/heads/${branch}`, 'git.refs.delete', { method: 'DELETE', responseType: 'none' }),
      };
      try {
        await req(`${repo}/git/refs`, 'git.refs.create', { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: commit.sha } });
      } catch (err) {
        await abandonWrite(err, newBranch);
      }
      let pr: { number?: number; node_id?: string; html_url?: string };
      try {
        pr = await req<{ number?: number; node_id?: string; html_url?: string }>(`${repo}/pulls`, 'pulls.create', {
          method: 'POST',
          body: { title: titleOf(input, keep), head: branch, base, body: describe(input, keep, prefixes) },
        });
      } catch (err) {
        return abandon(err, newBranch, await lookAt(newBranch));
      }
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
        const merge: AutoMergeOutcome = versioned(input)
          ? await askAutoMerge(async () =>
              pr.node_id && commit.sha ? githubAutoMerge(input.repository, base, pr.number, pr.node_id, commit.sha) : notMerged('pull request identity unknown'),
            )
          : { autoMerge: 'unsupported_or_blocked', warnings: [UNVERSIONED] };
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
  return builtIn(provider, async input => (await prepare(input)).files);
}
