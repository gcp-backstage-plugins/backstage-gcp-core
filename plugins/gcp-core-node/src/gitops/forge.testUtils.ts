/**
 * A fake GitLab and GitHub backed by one real git repository, so that what a merge does is what git does (a three-way
 * merge, a conflict), not what the test says. Only the calls the providers make are served.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { FetchLike } from '../auth/http';

export type FileChanges = Record<string, string | null>;

export function createGitRepo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'gcp-core-forge-'));
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'a',
    GIT_AUTHOR_EMAIL: 'a@example.com',
    GIT_COMMITTER_NAME: 'a',
    GIT_COMMITTER_EMAIL: 'a@example.com',
  };
  const git = (args: string[], input?: string, index?: string) =>
    execFileSync('git', args, { cwd: dir, input, env: { ...env, ...(index ? { GIT_INDEX_FILE: index } : {}) }, encoding: 'utf8' });
  git(['init', '--quiet', '--bare', '--initial-branch=main']);
  let indexes = 0;

  /** The tree of `base` (a tree-ish, or undefined) with the changes applied. */
  const writeTree = (base: string | undefined, changes: FileChanges, modes: Record<string, string> = {}) => {
    const index = join(dir, `index-${++indexes}`);
    git(['read-tree', ...(base ? [base] : ['--empty'])], undefined, index);
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) git(['update-index', '--index-info'], `0 ${'0'.repeat(40)}\t${path}\n`, index);
      else {
        const blob = git(['hash-object', '-w', '--stdin'], content).trim();
        const mode = modes[path] ?? (git(['ls-files', '-s', '--', path], undefined, index).split(' ')[0] || '100644');
        git(['update-index', '--add', '--cacheinfo', `${mode},${blob},${path}`], undefined, index);
      }
    }
    return git(['write-tree'], undefined, index).trim();
  };
  const commitTree = (tree: string, parents: string[], message: string) =>
    git(['commit-tree', tree, ...parents.flatMap(p => ['-p', p])], message).trim();
  const resolve = (ref: string) => {
    const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${/^[0-9a-f]{40}$/.test(ref) ? ref : `refs/heads/${ref}`}^{commit}`], { cwd: dir, env, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : undefined;
  };
  const setBranch = (branch: string, sha: string) => git(['update-ref', `refs/heads/${branch}`, sha]);
  const blobOf = (ref: string, path: string) => {
    const sha = resolve(ref);
    if (!sha) return undefined;
    return git(['ls-tree', sha, '--', path]).split(/\s+/)[2] || undefined;
  };

  setBranch('main', commitTree(writeTree(undefined, files), [], 'seed'));

  /** Source branches that have an open change request. */
  const requests = new Set<string>();

  const repo = {
    requests,
    git,
    writeTree,
    commitTree,
    resolve,
    setBranch,
    blobOf,
    modeOf: (ref: string, path: string) => git(['ls-tree', resolve(ref) ?? ref, '--', path]).split(' ')[0],
    /** Somebody else's merge that makes a file executable. */
    makeExecutable(branch: string, path: string) {
      const head = resolve(branch)!;
      setBranch(branch, commitTree(writeTree(head, { [path]: repo.read(head, path)! }, { [path]: '100755' }), [head], 'mode'));
    },
    /** Somebody else's merge that makes `path` a symbolic link to `target` (git mode 120000). */
    symlink(branch: string, path: string, target: string) {
      const head = resolve(branch)!;
      setBranch(branch, commitTree(writeTree(head, { [path]: target }, { [path]: '120000' }), [head], 'link'));
    },
    /** Somebody else's merge that adds a submodule (git mode 160000) at `path`. */
    submodule(branch: string, path: string) {
      const head = resolve(branch)!;
      const index = join(dir, `index-${++indexes}`);
      git(['read-tree', head], undefined, index);
      git(['update-index', '--add', '--cacheinfo', `160000,${head},${path}`], undefined, index);
      setBranch(branch, commitTree(git(['write-tree'], undefined, index).trim(), [head], 'submodule'));
    },
    /** `count` entries in `directory` at once: files, or directories of one file. */
    fill(branch: string, directory: string, count: number, kind: 'files' | 'directories') {
      const head = resolve(branch)!;
      const index = join(dir, `index-${++indexes}`);
      git(['read-tree', head], undefined, index);
      const blob = git(['hash-object', '-w', '--stdin'], 'x\n').trim();
      const names = Array.from({ length: count }, (_, i) => `${directory}/p${String(i).padStart(5, '0')}${kind === 'files' ? '' : '/f'}`);
      git(['update-index', '--index-info'], names.map(n => `100644 ${blob}\t${n}\n`).join(''), index);
      setBranch(branch, commitTree(git(['write-tree'], undefined, index).trim(), [head], 'fill'));
    },
    deleteBranch: (branch: string) => void git(['update-ref', '-d', `refs/heads/${branch}`]),
    branches: () => git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).trim().split('\n').sort(),
    read: (ref: string, path: string) => {
      const blob = blobOf(ref, path);
      return blob ? git(['cat-file', 'blob', blob]) : undefined;
    },
    parents: (sha: string) => git(['rev-list', '--parents', '-n', '1', sha]).trim().split(' ').slice(1),
    message: (sha: string) => git(['log', '-n', '1', '--format=%B', sha]).replace(/\n+$/, ''),
    /** Somebody else's merge into a branch. */
    push(branch: string, changes: FileChanges) {
      const head = resolve(branch)!;
      setBranch(branch, commitTree(writeTree(head, changes), [head], 'by somebody else'));
    },
    /** What the forge's merge button does: git's three-way merge, or a conflict that changes nothing. */
    merge(source: string, target = 'main'): 'merged' | 'conflict' {
      const [t, s] = [resolve(target)!, resolve(source)!];
      const r = spawnSync('git', ['merge-tree', '--write-tree', t, s], { cwd: dir, env, encoding: 'utf8' });
      if (r.status === 1) return 'conflict';
      if (r.status !== 0) throw new Error(r.stderr);
      setBranch(target, commitTree(r.stdout.split('\n')[0], [t, s], 'merge'));
      return 'merged';
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
  return repo;
}
export type GitRepo = ReturnType<typeof createGitRepo>;

type Hooked = 'lose' | { status: number; json?: unknown; headers?: Record<string, string> } | undefined | void;
/** Runs before a request is served; `lose`: the request is served, then its answer never arrives. */
export type Hook = (call: string) => Hooked | Promise<Hooked>;

export interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
}

type Answer = { status?: number; json?: unknown; headers?: Record<string, string> };

function fakeHost(serve: (method: string, path: string, url: URL, body: any) => Answer) {
  const seen: Seen[] = [];
  const state: { hook?: Hook } = {};
  const fetch: FetchLike = async (u, init) => {
    const url = new URL(u);
    const body = init.body ? JSON.parse(init.body) : undefined;
    seen.push({ method: init.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    const hooked = await state.hook?.(`${init.method} ${url.pathname}`);
    const r: Answer = typeof hooked === 'object' ? hooked : serve(init.method, url.pathname, url, body);
    if (hooked === 'lose') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    const status = r.status ?? 200;
    const text = r.json === undefined ? '' : JSON.stringify(r.json);
    return { status, ok: status < 300, text: async () => text, headers: { get: (name: string) => r.headers?.[name] ?? null } };
  };
  return { fetch, seen, state };
}

const b64 = (s: string) => Buffer.from(s).toString('base64');
const lastCommit = (repo: GitRepo, ref: string, path: string) => repo.git(['log', '-n', '1', '--format=%H', repo.resolve(ref)!, '--', path]).trim();

export const GITLAB_PROJECT = '/api/v4/projects/grp%2Fiac';

/**
 * GitLab REST v4 (repository files, tree, branches, commits with `start_sha` or `start_branch`, merge requests).
 *
 * What the reads answer was seen on gitlab.com on 2026-12-25, on public projects, without credentials:
 * - files API: a submodule is 200 with `size: 0`, `content: ""` and the commit it points to as `blob_id`; a symbolic
 *   link is 200 with the path it points to as content, no final newline; a directory, nothing, and a path below a file,
 *   a link or a submodule are 404 `File Not Found`;
 * - tree of a path: a directory is listed (a submodule in it as `type: commit`, `mode: 160000`; a link as `120000`);
 *   a file, a link, a submodule, nothing and a path below a file are 404;
 * - commits by path: `[]` for nothing and for a path below a file;
 * - branches: `search=^x` ignores case (`^MASTER` answers `master`), `branches/Master` does not (404).
 */
export function fakeGitlab(repo: GitRepo) {
  const P = GITLAB_PROJECT;
  return fakeHost((method, path, url, body) => {
    const call = `${method} ${path}`;
    if (call === `GET ${P}`) return { json: { default_branch: 'main' } };
    if (method === 'GET' && path.startsWith(`${P}/repository/files/`)) {
      const file = decodeURIComponent(path.slice(`${P}/repository/files/`.length));
      const ref = url.searchParams.get('ref')!;
      // A directory is no file of this API; a submodule is an empty one.
      if (repo.modeOf(ref, file) === '040000') return { status: 404 };
      if (repo.modeOf(ref, file) === '160000') {
        return { json: { content: '', encoding: 'base64', size: 0, blob_id: repo.blobOf(ref, file), last_commit_id: lastCommit(repo, ref, file) } };
      }
      // A symbolic link is served as its own blob: the path it points to.
      const content = repo.read(ref, file);
      if (content === undefined) return { status: 404 };
      return { json: { content: b64(content), encoding: 'base64', blob_id: repo.blobOf(ref, file), last_commit_id: lastCommit(repo, ref, file) } };
    }
    // https://docs.gitlab.com/api/repositories/#list-all-repository-trees-in-a-project, one level, paged.
    if (call === `GET ${P}/repository/tree`) {
      const dir = url.searchParams.get('path');
      const sha = repo.resolve(url.searchParams.get('ref')!)!;
      // Only a directory has a listing (404 since GitLab 17.7).
      if (dir && repo.modeOf(sha, dir) !== '040000') return { status: 404 };
      const size = Number(url.searchParams.get('per_page') ?? 20);
      const from = (Number(url.searchParams.get('page') ?? 1) - 1) * size;
      const entries = repo.git(['ls-tree', dir ? `${sha}:${dir}` : sha]).trim().split('\n').map(line => {
        const [mode, type, id, name] = line.split(/\s+/);
        return { id, name, type, mode, path: dir ? `${dir}/${name}` : name };
      });
      return { json: entries.slice(from, from + size) };
    }
    // https://docs.gitlab.com/api/branches/#list-repository-branches, `search=^prefix`.
    if (call === `GET ${P}/repository/branches`) {
      // The search ignores case.
      const prefix = url.searchParams.get('search')!.replace(/^\^/, '').toLowerCase();
      const size = Number(url.searchParams.get('per_page') ?? 20);
      const from = (Number(url.searchParams.get('page') ?? 1) - 1) * size;
      return { json: repo.branches().filter(b => b.toLowerCase().startsWith(prefix)).slice(from, from + size).map(name => ({ name })) };
    }
    if (path.startsWith(`${P}/repository/branches/`)) {
      const branch = decodeURIComponent(path.slice(`${P}/repository/branches/`.length));
      const sha = repo.resolve(branch);
      if (!sha) return { status: 404 };
      if (method === 'DELETE') {
        repo.deleteBranch(branch);
        return { status: 204 };
      }
      return { json: { name: branch, commit: { id: sha, parent_ids: repo.parents(sha), message: `${repo.message(sha)}\n` } } };
    }
    if (call === `POST ${P}/repository/commits`) {
      if (repo.resolve(body.branch)) return { status: 400, json: { message: 'A branch already exists' } };
      const parent = repo.resolve(body.start_sha ?? body.start_branch)!;
      const changes: FileChanges = {};
      for (const a of body.actions) {
        if ((a.action === 'create') === (repo.blobOf(parent, a.file_path) !== undefined)) return { status: 400, json: { message: 'bad action' } };
        changes[a.file_path] = a.action === 'delete' ? null : a.content;
      }
      const sha = repo.commitTree(repo.writeTree(parent, changes), [parent], body.commit_message);
      repo.setBranch(body.branch, sha);
      return { status: 201, json: { id: sha } };
    }
    if (call === `GET ${P}/merge_requests`) return { json: repo.requests.has(url.searchParams.get('source_branch')!) ? [{ iid: 9 }] : [] };
    if (call === `POST ${P}/merge_requests`) repo.requests.add(body.source_branch);
    if (call === `POST ${P}/merge_requests`) return { status: 201, json: { iid: 9, web_url: 'https://git.example.com/grp/iac/-/merge_requests/9' } };
    if (call === 'GET /api/v4/version') return { json: { version: '17.11.0' } };
    if (call === `GET ${P}/merge_requests/9`) return { json: { state: 'opened', merge_when_pipeline_succeeds: false, head_pipeline: {}, detailed_merge_status: 'mergeable' } };
    if (call === `PUT ${P}/merge_requests/9/merge`) return { json: { state: 'opened', merge_when_pipeline_succeeds: true } };
    return { status: 404 };
  });
}

export const GITHUB_REPO = '/repos/o/iac';

/** GitHub REST (contents, git refs / commits / trees, pulls), and no rule that would hold an auto-merge. */
export function fakeGithub(repo: GitRepo) {
  const R = GITHUB_REPO;
  return fakeHost((method, path, url, body) => {
    const call = `${method} ${path}`;
    if (call === `GET ${R}`) return { json: { default_branch: 'main' } };
    if (method === 'GET' && path.startsWith(`${R}/contents/`)) {
      const file = decodeURIComponent(path.slice(`${R}/contents/`.length));
      const ref = url.searchParams.get('ref')!;
      if (repo.modeOf(ref, file) === '040000') return { json: [] };
      if (repo.modeOf(ref, file) === '160000') return { json: { type: 'submodule', sha: repo.blobOf(ref, file) } };
      let content = repo.read(ref, file);
      if (content === undefined) return { status: 404 };
      // A symbolic link to a file is answered with that file, any other link with the link itself
      // (https://docs.github.com/en/rest/repos/contents#get-repository-content).
      if (repo.modeOf(ref, file) === '120000') {
        const target = posix.join(posix.dirname(file), content);
        if (!repo.modeOf(ref, target).startsWith('100')) return { json: { type: 'symlink', target: content, sha: repo.blobOf(ref, file) } };
        content = repo.read(ref, target)!;
      }
      return { json: { type: 'file', content: b64(content), encoding: 'base64', sha: repo.blobOf(ref, file) } };
    }
    if (call === `GET ${R}/commits`) return { json: [{ sha: lastCommit(repo, url.searchParams.get('sha')!, url.searchParams.get('path')!) }] };
    // https://docs.github.com/en/rest/git/refs#list-matching-references
    const matching = /\/git\/matching-refs\/heads\/(.+)$/.exec(path)?.[1];
    if (matching) return { json: repo.branches().filter(b => b.startsWith(matching)).map(b => ({ ref: `refs/heads/${b}` })) };
    const ref = /\/git\/refs?\/heads\/(.+)$/.exec(path)?.[1];
    if (ref) {
      const sha = repo.resolve(ref);
      if (!sha) return { status: 404 };
      if (method === 'DELETE') {
        repo.deleteBranch(ref);
        return { status: 204 };
      }
      return { json: { object: { sha } } };
    }
    const commit = /\/git\/commits\/([0-9a-f]{40})$/.exec(path)?.[1];
    if (method === 'GET' && commit) return { json: { sha: commit, tree: { sha: repo.git(['rev-parse', `${commit}^{tree}`]).trim() } } };
    // https://docs.github.com/en/rest/git/trees#get-a-tree, one level (no `recursive`).
    const listed = /\/git\/trees\/([0-9a-f]{40})$/.exec(path)?.[1];
    if (method === 'GET' && listed) {
      const tree = repo.git(['ls-tree', listed]).trim().split('\n').map(line => {
        const [mode, type, sha, name] = line.split(/\s+/);
        return { path: name, mode, type, sha };
      });
      return { json: { sha: listed, tree, truncated: false } };
    }
    if (call === `POST ${R}/git/trees`) {
      const changes: FileChanges = {};
      // GitHub writes the mode each entry says.
      const modes: Record<string, string> = {};
      for (const e of body.tree) {
        changes[e.path] = e.sha === null ? null : e.content;
        modes[e.path] = e.mode;
      }
      return { status: 201, json: { sha: repo.writeTree(body.base_tree, changes, modes) } };
    }
    if (call === `POST ${R}/git/commits`) return { status: 201, json: { sha: repo.commitTree(body.tree, body.parents, body.message) } };
    if (call === `POST ${R}/git/refs`) {
      const branch = body.ref.replace('refs/heads/', '');
      if (repo.resolve(branch)) return { status: 422, json: { message: 'Reference already exists' } };
      repo.setBranch(branch, body.sha);
      return { status: 201, json: { ref: body.ref, object: { sha: body.sha } } };
    }
    if (call === `GET ${R}/pulls`) return { json: repo.requests.has(url.searchParams.get('head')!.replace('o:', '')) ? [{ number: 9 }] : [] };
    if (call === `POST ${R}/pulls`) repo.requests.add(body.head);
    if (call === `POST ${R}/pulls`) return { status: 201, json: { number: 9, node_id: 'PR_9', html_url: 'https://git.example.com/o/iac/pull/9' } };
    if (call === `GET ${R}/pulls/9`) return { json: { state: 'open', merged: false, auto_merge: null } };
    if (call === `GET ${R}/rules/branches/main`) {
      return { json: [{ type: 'pull_request', parameters: { dismiss_stale_reviews_on_push: true, required_approving_review_count: 1 } }] };
    }
    if (call === 'POST /graphql') return { json: { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: {} } } } } };
    return { status: 404 };
  });
}
