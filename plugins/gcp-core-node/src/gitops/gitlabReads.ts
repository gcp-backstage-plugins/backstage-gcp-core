/** The reads of the GitLab provider: what `openChangeRequest` checks before it writes, and nothing that writes. */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  branchExists,
  branchName,
  linkedDirectory,
  modeUnknown,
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
   * Refuses what would replace or go through a symbolic link. An `update` action keeps the mode of the entry (Gitaly,
   * internal/gitaly/service/operations/commit_files.go, `applyAction`): on a link, the new content would become the path
   * it points to. The files API serves a link as that path, which ends with no newline: only such a content has its
   * directory listed. A new file has its directory and every one on the way looked at. A deletion removes what it names.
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
        pages.set(key, (hit = get<Entry[]>(`${project(repo)}/repository/tree`, 'repository.tree', query)));
      }
      return hit;
    };
    const entryOf = async (path: string) => {
      const slash = path.lastIndexOf('/');
      for (let page = 1; page <= 100; page++) {
        const entries = await listed(path.slice(0, Math.max(slash, 0)), page);
        if (!Array.isArray(entries)) throw refusal('UPSTREAM_ERROR', `${path}: GitLab did not answer a directory listing`, 'unreadable', [path]);
        const found = entries.find(e => e.name === path.slice(slash + 1));
        if (found || entries.length < 100) return found;
      }
      throw modeUnknown(path, 'GitLab lists more than 10000 entries in its directory', 'listing_too_large');
    };
    for (const f of files) {
      if (f.after === null) continue;
      if (f.before === undefined) {
        const names = f.path.split('/').slice(0, -1);
        let there = true;
        for (let depth = 1; depth <= names.length; depth++) {
          const dir = names.slice(0, depth).join('/');
          // 404: there is no such directory (GitLab 17.7 and later), so nothing to go through.
          const entry = await orUndefined(entryOf(dir));
          if (entry?.mode === '120000') throw linkedDirectory(dir, repo);
          there = entry?.mode === '040000';
          if (!there) break;
        }
        if (!there) continue;
        // The files API has no file at a directory: what is taken for new may be one, or a link to one.
        const itself = await orUndefined(entryOf(f.path));
        if (itself?.mode === '040000') throw notAFile(f.path);
        if (itself?.mode === '120000') throw symlinkRefused(f.path, repo);
      } else if (!f.before.endsWith('\n') && f.before.length <= 4096) {
        const entry = await entryOf(f.path);
        if (!entry?.mode) throw modeUnknown(f.path, 'GitLab did not list it in its directory', 'listing_truncated');
        if (entry.mode === '120000') throw symlinkRefused(f.path, repo);
      }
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
      const files = await planAt(input, p => readFileVersion(input.repository, p, head));
      await refuseGitlabLinks(input.repository, head, files);
      // Only a change that would be written needs a branch.
      const branch = files.length > 0 ? branchName(input.branch) : input.branch;
      if (files.length > 0 && (await orUndefined(get(branchUrl(input.repository, branch), 'branches.get')))) {
        throw branchExists(branch, input.repository);
      }
      return { keep, base, head, branch, files };
    } catch (error) {
      throw withReason(error);
    }
  };

  return { project, branchUrl, readFileVersion, check };
}
