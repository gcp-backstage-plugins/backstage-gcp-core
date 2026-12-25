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
   * Refuses a change of a path where the files API found no file and none can be made: a directory (GitLab would
   * overwrite it with the new file), or a path below a link, a file or a submodule. The files API has every blob and
   * every submodule, so a path it does not have is a directory or nothing. One call per level and one entry per listing,
   * whatever the size of the directories (#130); a directory is paged through only to say what stands on the way.
   */
  const refuseAbsent = (repo: string, ref: string, tree: ReturnType<typeof treeOf>) => async (path: string) => {
    const names = path.split('/');
    const prefix = (n: number) => names.slice(0, n).join('/');
    // The deepest directory on the way; all above it are directories too.
    let depth = names.length - 1;
    while (depth > 0 && !(await tree.isDirectory(prefix(depth)))) depth--;
    if (depth < names.length - 1) {
      const first = prefix(depth + 1);
      if (!(await readFileVersion(repo, first, ref))) return;
      if ((await tree.entryOf(first, 1000))?.mode === '120000') throw linkedDirectory(first, repo);
      throw notADirectory(first, path);
    }
    if (await tree.isDirectory(path)) throw notAFile(path);
  };

  /**
   * The files API serves a submodule as an empty file: 200, `size: 0`, `content: ""` (seen on gitlab.com; lib/gitlab/git/blob.rb,
   * `when :COMMIT`). An empty content is a file only if the listing of its directory says so: a change would put a file
   * in the place of the submodule, a deletion would remove it.
   */
  const refuseSubmodule = (tree: ReturnType<typeof treeOf>) => async (path: string) => {
    const entry = await tree.entryOf(path, 1000);
    if (!entry?.mode) throw modeUnknown(path, 'GitLab did not list it in its directory', 'listing_truncated');
    if (entry.mode === '160000') throw notAFile(path);
  };

  /**
   * An `update` action keeps the mode of the entry (Gitaly, internal/gitaly/service/operations/commit_files.go,
   * `applyAction`): on a symbolic link, the new content would become the path it points to. The files API serves a link
   * as that path, which ends with no newline: only such a content has its directory listed. A deletion removes what it
   * names.
   */
  const refuseLinkUpdates = async (repo: string, tree: ReturnType<typeof treeOf>, files: Array<{ path: string; before?: string; after: string | null }>) => {
    for (const f of files) {
      // No link has an empty target: an empty content has had its mode looked at.
      if (f.after === null || !f.before || f.before.endsWith('\n') || f.before.length > 4096) continue;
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
      const files = await planAt(input, p => readFileVersion(input.repository, p, head), {
        absent: refuseAbsent(input.repository, head, tree),
        empty: refuseSubmodule(tree),
      });
      await refuseLinkUpdates(input.repository, tree, files);
      // Only a change that would be written needs a branch.
      const branch = files.length > 0 ? branchName(input.branch) : input.branch;
      if (files.length > 0) {
        await assertBranchFree(
          branch,
          input.repository,
          name => get(branchUrl(input.repository, name), 'branches.get'),
          // https://docs.gitlab.com/api/branches/#list-repository-branches, `search` with `^`.
          async under => {
            const names: string[] = [];
            // The search ignores case: every page, until one holds the exact prefix.
            for (let page = 1; page <= 100; page++) {
              const found = await get<Array<{ name?: string }>>(`${project(input.repository)}/repository/branches`, 'branches.list', {
                search: `^${under}`,
                per_page: 100,
                page,
              });
              if (!Array.isArray(found)) break;
              names.push(...found.map(b => b.name ?? ''));
              if (found.length < 100 || names.some(name => name.startsWith(under))) break;
            }
            return names;
          },
        );
      }
      return { keep, base, head, branch, files };
    } catch (error) {
      throw withReason(error);
    }
  };

  return { project, branchUrl, readFileVersion, check };
}
