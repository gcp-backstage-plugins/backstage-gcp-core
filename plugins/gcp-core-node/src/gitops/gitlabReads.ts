/** The reads of the GitLab provider: what `openChangeRequest` checks before it writes, and nothing that writes. */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  assertBranchFree,
  branchName,
  linkedDirectory,
  modeUnknown,
  notADirectory,
  notAFile,
  orUndefined,
  planAt,
  type ReadOnlyGet,
  repoPath,
  symlinkRefused,
  trusted,
} from './plan';
import { refusal, withReason } from './refusals';
import type { GitOpsChangeRequestInput, GitOpsFileVersion } from './types';
import { expectedVersions } from './versions';

type Branch = { commit?: { id?: string; parent_ids?: string[]; message?: string } };

export function createGitlabReads(options: { get: ReadOnlyGet; api: string; defaultBranch?: string; prefixes: readonly string[] }) {
  const { get, api, prefixes } = options;
  const project = (repo: string) => `${api}/projects/${encodeURIComponent(repo)}`;
  // https://docs.gitlab.com/api/branches/#retrieve-a-repository-branch
  const branchUrl = (repo: string, name: string) => `${project(repo)}/repository/branches/${encodeURIComponent(name)}`;
  const defaults = new Map<string, Promise<string>>();
  const defaultBranch = (repo: string) => {
    if (options.defaultBranch) return Promise.resolve(options.defaultBranch);
    let hit = defaults.get(repo);
    if (!hit) {
      hit = get<{ default_branch?: string }>(project(repo), 'projects.get').then(p => p.default_branch ?? 'main');
      defaults.set(repo, hit);
      hit.catch(() => defaults.delete(repo));
    }
    return hit;
  };

  const readFileVersion = async (repo: string, path: string, ref?: string): Promise<GitOpsFileVersion | undefined> => {
    const f = await orUndefined(
      get<{ content?: string; encoding?: string; last_commit_id?: string; blob_id?: string }>(
        `${project(repo)}/repository/files/${encodeURIComponent(repoPath(path))}`,
        'files.get',
        { ref: ref ?? (await defaultBranch(repo)) },
      ),
    );
    if (!f) return undefined;
    if (f.encoding !== 'base64') throw refusal('UPSTREAM_ERROR', `${path}: unexpected file encoding from GitLab`, 'unreadable', [path]);
    return {
      content: Buffer.from(f.content ?? '', 'base64').toString('utf8'),
      commitSha: f.last_commit_id ?? '',
      ...(f.blob_id ? { version: f.blob_id } : {}),
    };
  };

  /**
   * The listings of one commit, read once per call. `ref` takes a commit id (lib/api/repositories.rb,
   * app/finders/repositories/tree_finder.rb, `commit`).
   * https://docs.gitlab.com/api/repositories/#list-all-repository-trees-in-a-project
   */
  const treeOf = (repo: string, ref: string) => {
    type Entry = { name?: string; mode?: string };
    const read = new Map<string, Promise<Entry[]>>();
    const listed = (dir: string, perPage: number, page: number) => {
      const key = `${perPage}/${page}/${dir}`;
      let hit = read.get(key);
      if (!hit) {
        const query = { ref, ...(dir ? { path: dir } : {}), per_page: perPage, page };
        read.set(key, (hit = get<Entry[]>(`${project(repo)}/repository/tree`, 'repository.tree', query)));
      }
      return hit.then(entries => {
        if (!Array.isArray(entries)) throw refusal('UPSTREAM_ERROR', `${dir || '/'}: GitLab did not answer a directory listing`, 'unreadable', [dir]);
        return entries;
      });
    };
    return {
      /** The entry of a path, from the listing of its directory, page by page. */
      async entryOf(path: string, maxPages = 100) {
        const slash = path.lastIndexOf('/');
        for (let page = 1; page <= maxPages; page++) {
          const entries = await listed(path.slice(0, Math.max(slash, 0)), 100, page);
          const found = entries.find(e => e.name === path.slice(slash + 1));
          if (found || entries.length < 100) return found;
        }
        throw modeUnknown(path, `GitLab lists more than ${maxPages * 100} entries in its directory`, 'listing_too_large');
      },
      /** One entry is enough to know: only a directory has any (404 for anything else since GitLab 17.7). */
      isDirectory: async (path: string) => ((await orUndefined(listed(path, 1, 1)))?.length ?? 0) > 0,
    };
  };

  /**
   * Refuses a change of a path where the files API found no file and none can be made: a directory, a submodule, a
   * path below a link, a file or a submodule. GitLab would overwrite a directory or a submodule with the new file.
   * One call per level and one entry per listing, whatever the size of the directories (#130). A submodule shows in the
   * listing of its parent only: that is paged through only for a path the history knows
   * (https://docs.gitlab.com/api/commits/#list-repository-commits, `path`), as a new path cannot be one.
   */
  const refuseAbsent = (repo: string, ref: string, tree: ReturnType<typeof treeOf>) => async (path: string) => {
    const known = async (at: string) => {
      const commits = await orUndefined(get<unknown[]>(`${project(repo)}/repository/commits`, 'commits.list', { ref_name: ref, path: at, per_page: 1 }));
      return Array.isArray(commits) && commits.length > 0;
    };
    const isSubmodule = async (at: string) => {
      if (!(await known(at))) return false;
      // Its directory can be gone too.
      const mode = (await orUndefined(tree.entryOf(at, 1000)))?.mode;
      if (mode === '120000') throw symlinkRefused(at, repo);
      return mode === '160000';
    };
    const names = path.split('/');
    const prefix = (n: number) => names.slice(0, n).join('/');
    // The deepest directory on the way; all above it are directories too.
    let depth = names.length - 1;
    while (depth > 0 && !(await tree.isDirectory(prefix(depth)))) depth--;
    if (depth < names.length - 1) {
      const first = prefix(depth + 1);
      if (await readFileVersion(repo, first, ref)) {
        if ((await tree.entryOf(first))?.mode === '120000') throw linkedDirectory(first, repo);
        throw notADirectory(first, path);
      }
      if (await isSubmodule(first)) throw notADirectory(first, path);
      return;
    }
    if (await tree.isDirectory(path)) throw notAFile(path);
    if (await isSubmodule(path)) throw notAFile(path);
  };

  /**
   * An `update` action keeps the mode of the entry (Gitaly, internal/gitaly/service/operations/commit_files.go,
   * `applyAction`): on a symbolic link, the new content would become the path it points to. The files API serves a link
   * as that path, which ends with no newline: only such a content has its directory listed. A deletion removes what it
   * names.
   */
  const refuseLinkUpdates = async (repo: string, tree: ReturnType<typeof treeOf>, files: Array<{ path: string; before?: string; after: string | null }>) => {
    for (const f of files) {
      if (f.after === null || f.before === undefined || f.before.endsWith('\n') || f.before.length > 4096) continue;
      const entry = await tree.entryOf(f.path);
      if (!entry?.mode) throw modeUnknown(f.path, 'GitLab did not list it in its directory', 'listing_truncated');
      if (entry.mode === '120000') throw symlinkRefused(f.path, repo);
    }
  };

  /**
   * Everything read before a write: the commit of the target branch, the files planned on it and every refusal that
   * reading can tell. Shared by `openChangeRequest` and `previewChangeRequest`.
   */
  const check = async (input: GitOpsChangeRequestInput) => {
    try {
      const keep = trusted(input, prefixes);
      expectedVersions(input, repoPath);
      const base = input.baseBranch ?? (await defaultBranch(input.repository));
      if (base === '.' || base === '..') branchName(base);
      const head = (await get<Branch>(branchUrl(input.repository, base), 'branches.get')).commit?.id;
      if (!head) throw new GcpCoreError('UPSTREAM_ERROR', `GitLab did not say which commit ${base} is on`);
      const tree = treeOf(input.repository, head);
      const files = await planAt(input, p => readFileVersion(input.repository, p, head), refuseAbsent(input.repository, head, tree));
      await refuseLinkUpdates(input.repository, tree, files);
      // Only a change that would be written needs a branch.
      const branch = files.length > 0 ? branchName(input.branch) : input.branch;
      if (files.length > 0) {
        await assertBranchFree(
          branch,
          input.repository,
          name => get(branchUrl(input.repository, name), 'branches.get'),
          // https://docs.gitlab.com/api/branches/#list-repository-branches, `search` with `^`.
          under => get(`${project(input.repository)}/repository/branches`, 'branches.list', { search: `^${under}`, per_page: 1 }),
        );
      }
      return { keep, base, head, branch, files };
    } catch (error) {
      throw withReason(error);
    }
  };

  return { project, branchUrl, readFileVersion, check };
}
