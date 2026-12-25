/** The reads of the GitHub provider: what `openChangeRequest` checks before it writes, and nothing that writes. */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  above,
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
  writeOrder,
} from './plan';
import { refusal, withReason } from './refusals';
import type { GitOpsChangeRequestInput } from './types';
import { expectedVersions } from './versions';

export function createGithubReads(options: {
  get: ReadOnlyGet;
  repoUrl: (repo: string) => string;
  defaultBranch?: string;
  prefixes: readonly string[];
}) {
  const { get, repoUrl, prefixes } = options;
  const encPath = (p: string) => repoPath(p).split('/').map(encodeURIComponent).join('/');
  const defaults = new Map<string, Promise<string>>();
  const defaultBranch = (repo: string) => {
    if (options.defaultBranch) return Promise.resolve(options.defaultBranch);
    let hit = defaults.get(repo);
    if (!hit) {
      hit = get<{ default_branch?: string }>(repoUrl(repo), 'repos.get').then(r => r.default_branch ?? 'main');
      defaults.set(repo, hit);
      hit.catch(() => defaults.delete(repo));
    }
    return hit;
  };

  /** `links`: a symbolic link the API does not follow is read as the path it holds, for a change to plan on it. */
  const readContent = async (repo: string, path: string, ref?: string, links = false) => {
    const f = await orUndefined(
      get<{ type?: string; content?: string; encoding?: string; sha?: string; target?: string } | unknown[]>(`${repoUrl(repo)}/contents/${encPath(path)}`, 'contents.get', {
        ref: ref ?? (await defaultBranch(repo)),
      }),
    );
    if (!f) return undefined;
    // A link to a directory or to nothing (https://docs.github.com/en/rest/repos/contents#get-repository-content).
    const link = f as { type?: string; target?: string; sha?: string };
    if (links && link.type === 'symlink' && typeof link.target === 'string') return { content: link.target, ...(link.sha ? { version: link.sha } : {}) };
    if (Array.isArray(f) || (f as { type?: string }).type !== 'file') {
      throw notAFile(path);
    }
    const file = f as { content?: string; encoding?: string; sha?: string };
    // Files of 1 to 100 MB come back with `encoding: "none"` and empty content
    // (https://docs.github.com/en/rest/repos/contents#get-repository-content): never read them as empty.
    if (file.encoding !== 'base64') throw refusal('UPSTREAM_ERROR', `${path}: file too large for the GitHub contents API`, 'file_too_large', [path]);
    return { content: Buffer.from(file.content ?? '', 'base64').toString('utf8'), ...(file.sha ? { version: file.sha } : {}) };
  };

  const gitRef = (repo: string, name: string) => `${repoUrl(repo)}/git/ref/heads/${name}`;
  // https://docs.github.com/en/rest/git/refs#get-a-reference
  const headOf = async (repo: string, name: string) => (await get<{ object?: { sha?: string } }>(gitRef(repo, name), 'git.refs.get')).object?.sha;

  /**
   * Everything read before a write: the commit of the target branch, the files planned on it and their tree entries.
   *
   * A tree entry says its mode, and the contents API gives none (it even answers a symbolic link to a file with that
   * file): it is read from the trees of the base commit, one level at a time
   * (https://docs.github.com/en/rest/git/trees#get-a-tree). The executable bit is kept, and nothing is written over or
   * through a link.
   */
  const plan = async (input: GitOpsChangeRequestInput) => {
    expectedVersions(input, repoPath);
    const repo = repoUrl(input.repository);
    const base = input.baseBranch ?? (await defaultBranch(input.repository));
    const baseSha = await headOf(input.repository, branchName(base));
    if (!baseSha) throw new GcpCoreError('UPSTREAM_ERROR', `GitHub did not say which commit ${base} is on`);
    // Read at the commit the branch is built on (https://docs.github.com/en/rest/repos/contents, `ref`).
    const entries: Array<Record<string, unknown>> = [];
    // Read only when a mode is to be looked at.
    let commit: Promise<{ tree?: { sha?: string } }> | undefined;
    const treeOfBase = async () => (await (commit ??= get(`${repo}/git/commits/${baseSha}`, 'git.commits.get'))).tree?.sha;
    type Entries = { tree?: Array<{ path?: string; mode?: string; sha?: string }>; truncated?: boolean };
    const listings = new Map<string, Promise<Entries>>();
    const listing = (sha: string) => {
      let hit = listings.get(sha);
      if (!hit) listings.set(sha, (hit = get<Entries>(`${repo}/git/trees/${sha}`, 'git.trees.get')));
      return hit;
    };
    /**
     * Where the contents API found no file and none can be made: a path below a link, a file or a submodule
     * (the API answers 404 there). A directory or a submodule itself is answered as such, and refused by `readContent`.
     */
    const refuseAbsent = async (path: string) => {
      const names = path.split('/');
      let sha = await treeOfBase();
      for (let i = 0; i < names.length && sha; i++) {
        const read: Entries = await listing(sha);
        const entry = read.tree?.find(e => e.path === names[i]);
        const at = names.slice(0, i + 1).join('/');
        const itself = at === path;
        if (!entry) {
          // The entry of the path itself is not needed: the contents API answers for a directory or a submodule.
          if (read.truncated && !itself) throw modeUnknown(path, 'GitHub truncated the listing of its directory', 'listing_truncated');
          return;
        }
        if (entry.mode === '120000') throw itself ? symlinkRefused(at, input.repository) : linkedDirectory(at, input.repository);
        if (itself && (entry.mode === '040000' || entry.mode === '160000')) throw notAFile(path);
        if (!itself && entry.mode !== '040000') throw notADirectory(at, path);
        sha = entry.sha;
      }
    };
    const files = await planAt(input, p => readContent(input.repository, p, baseSha, true), { absent: refuseAbsent });
    const deleted = new Set(files.filter(f => f.after === null).map(f => f.path));
    /** `itself`: the entry of the file is looked at too, not only the directories on its way. */
    const modeOf = async (path: string, itself: boolean) => {
      const names = path.split('/');
      const depth = names.length - (itself ? 0 : 1);
      let entry: { mode?: string; sha?: string } | undefined = depth ? { sha: await treeOfBase() } : undefined;
      for (let i = 0; i < depth && entry?.sha; i++) {
        const read: Entries = await listing(entry.sha);
        entry = read.tree?.find(e => e.path === names[i]);
        if (!entry && read.truncated) throw modeUnknown(path, 'GitHub truncated the listing of its directory', 'listing_truncated');
        if (entry?.mode === '120000') {
          const link = names.slice(0, i + 1).join('/');
          throw link === path ? symlinkRefused(link, input.repository) : linkedDirectory(link, input.repository);
        }
        if (i < names.length - 1 && entry?.mode !== '040000') break;
      }
      return entry?.mode === '100755' ? '100755' : '100644';
    };
    for (const f of files) {
      if (f.after === null) {
        await modeOf(f.path, false);
        entries.push({ path: f.path, mode: '100644', type: 'blob', sha: null });
      } else if (f.before === undefined) {
        // What this request deletes on the way is not there any more.
        if (!above(f.path, deleted)) await modeOf(f.path, false);
        entries.push({ path: f.path, mode: '100644', type: 'blob', content: f.after });
      } else {
        entries.push({ path: f.path, mode: await modeOf(f.path, true), type: 'blob', content: f.after });
      }
    }
    return { base, baseSha, treeOfBase, files, entries: writeOrder(files.map((f, i) => ({ ...f, entry: entries[i] }))).map(f => f.entry) };
  };

  /**
   * Every refusal that reading can tell, and what a write starts from. Shared by `openChangeRequest` and
   * `previewChangeRequest`.
   */
  const check = async (input: GitOpsChangeRequestInput) => {
    try {
      const keep = trusted(input, prefixes);
      const planned = await plan(input);
      // Only a change that would be written needs a branch.
      const branch = planned.files.length > 0 ? branchName(input.branch) : input.branch;
      if (planned.files.length > 0) {
        await assertBranchFree(
          branch,
          input.repository,
          name => get(gitRef(input.repository, name), 'git.refs.get'),
          // https://docs.github.com/en/rest/git/refs#list-matching-references
          async under => {
            const refs = await get<Array<{ ref?: string }>>(`${repoUrl(input.repository)}/git/matching-refs/heads/${under}`, 'git.refs.matching');
            return Array.isArray(refs) ? refs.map(r => (r.ref ?? '').replace(/^refs\/heads\//, '')) : [];
          },
        );
      }
      return { ...planned, keep, branch };
    } catch (error) {
      throw withReason(error);
    }
  };

  return { defaultBranch, readContent, headOf, check };
}
