import { createHash } from 'node:crypto';
import { GcpCoreError, type GitOpsChangeRequestRef, type PipelineStatus } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { planMutations } from './mutations';
import type { GcpGitOpsProvider, GitOpsChangeRequestInput } from './types';
import { assertNotMoved, blobVersion, branchExists, builtIn, expectedVersions, UNVERSIONED, versioned } from './versions';
import { repoPath } from './real';

/** Seed files and shadow mode of the simulated GitOps provider. */
export interface SimulatedGitOpsOptions {
  /** Initial files: repository → path → content (default branch). */
  files?: Record<string, Record<string, string>>;
  shadowMode?: boolean;
  baseUrl?: string;
}

/**
 * In-memory GitOps provider: change requests are numbered 1, 2…; their pipeline is `success` and they stay `open`
 * until `merge(ref)` applies them to the default branch as one commit (fake SHA `sha1("<repo>:<n>")`), or refuses with
 * CONFLICT when one of its files changed since the change request was opened. Deterministic, no network.
 */
export function createSimulatedGitOpsProvider(options: SimulatedGitOpsOptions = {}) {
  const baseUrl = options.baseUrl ?? 'https://git.example.com';
  const repos = new Map<string, Map<string, string>>();
  for (const [repo, files] of Object.entries(options.files ?? {})) repos.set(repo, new Map(Object.entries(files)));
  const changes = new Map<string, { state: 'open' | 'merged' | 'closed'; repo: string; files: Array<{ path: string; before?: string; after: string | null }> }>();
  const branches = new Set<string>();
  let counter = 0;
  // Deterministic fake commit SHAs: sha1("<repo>:<n>"), commit 0 = the seed files.
  const commitSha = (repo: string, n: number) => createHash('sha1').update(`${repo}:${n}`).digest('hex');
  const commits = new Map<string, number>();
  const lastCommit = new Map<string, string>();
  for (const [repo, files] of repos) for (const path of files.keys()) lastCommit.set(`${repo}#${path}`, commitSha(repo, 0));

  const provider: GcpGitOpsProvider & {
    merge(ref: GitOpsChangeRequestRef): void;
    close(ref: GitOpsChangeRequestRef): void;
    requests: GitOpsChangeRequestInput[];
  } = {
    id: 'simulated',
    requests: [],
    async readFile(repository, path) {
      return repos.get(repository)?.get(path);
    },
    async readFileVersion(repository, path) {
      const content = repos.get(repository)?.get(path);
      if (content === undefined) return undefined;
      return { content, commitSha: lastCommit.get(`${repository}#${path}`) ?? commitSha(repository, 0), version: blobVersion(content) };
    },
    async openChangeRequest(input) {
      await assertNotMoved(expectedVersions(input, repoPath), async p => (await provider.readFileVersion(input.repository, p))?.version ?? null);
      const files = await planMutations(input.mutations, p => provider.readFile(input.repository, p));
      if (files.length === 0) return { status: 'no_change', files };
      if ((options.shadowMode ?? false) !== false) return { status: 'shadow_skip', files };
      const autoMerge = versioned(input)
        ? { autoMerge: 'enabled' as const }
        : { autoMerge: 'unsupported_or_blocked' as const, warnings: [UNVERSIONED] };
      const branchKey = `${input.repository}#${input.branch}`;
      if (branches.has(branchKey)) throw branchExists(input.branch, input.repository);
      branches.add(branchKey);
      provider.requests.push(input);
      const id = String(++counter);
      changes.set(`${input.repository}#${id}`, { state: 'open', repo: input.repository, files });
      return {
        status: 'opened',
        files,
        ...(input.autoMerge === true ? autoMerge : {}),
        changeRequest: {
          repository: input.repository,
          id,
          url: `${baseUrl}/${input.repository}/-/merge_requests/${id}`,
          branch: input.branch,
        },
      };
    },
    async getChangeRequestState(ref) {
      return changes.get(`${ref.repository}#${ref.id}`)?.state ?? 'closed';
    },
    async getPipelineStatus(ref): Promise<PipelineStatus> {
      return changes.has(`${ref.repository}#${ref.id}`) ? { state: 'success', raw: 'success' } : { state: 'unknown' };
    },
    merge(ref) {
      const change = changes.get(`${ref.repository}#${ref.id}`);
      if (!change || change.state !== 'open') throw new Error(`Change request ${ref.id} is not open`);
      const repo = repos.get(change.repo) ?? new Map<string, string>();
      repos.set(change.repo, repo);
      // A forge would report a conflict: the change was built on contents that are no longer there.
      const moved = change.files.filter(f => repo.get(f.path) !== f.before).map(f => f.path);
      if (moved.length > 0) {
        throw new GcpCoreError('CONFLICT', `Change request ${ref.id} conflicts with what was merged since: ${moved.join(', ')}`, { reason: 'file_moved', paths: moved });
      }
      const n = (commits.get(change.repo) ?? 0) + 1;
      commits.set(change.repo, n);
      for (const f of change.files) {
        lastCommit.set(`${change.repo}#${f.path}`, commitSha(change.repo, n));
        if (f.after === null) repo.delete(f.path);
        else repo.set(f.path, f.after);
      }
      change.state = 'merged';
    },
    close(ref) {
      const change = changes.get(`${ref.repository}#${ref.id}`);
      if (change) change.state = 'closed';
    },
  };
  return builtIn(provider);
}
