import type { FetchLike } from '../auth/http';
import { deleteFileMutation, jsonFileMutation, replaceFileMutation } from './mutations';
import { createGithubGitOpsProvider, createGitlabGitOpsProvider } from './real';
import { expectInert, HOSTILE, parsedTrailers, SKIP_DIRECTIVE, TRAILER_LINE } from '../helpers/inertText.testUtils';

// A script URL a hostile provider could return (built so linters do not flag the test itself).
const SCRIPT_URL = ['java', 'script:alert(1)'].join('');
// A project id with digits (they used to be broken by the inert-text rules).
const PID = 'demo-project-001';
// A requester-chosen title shaped like a git trailer, and the zero-width space that breaks it.
const FORGED = 'Co-authored-by: Mallory <victim@example.com>';
const ZW = '\u200B';

type Route = (method: string, url: URL, body: any) => { status?: number; json?: unknown } | undefined;
function host(route: Route) {
  const seen: Array<{ method: string; url: URL; body: any; headers: Record<string, string> }> = [];
  const fetch: FetchLike = async (u, init) => {
    const url = new URL(u);
    const body = init.body ? JSON.parse(init.body) : undefined;
    seen.push({ method: init.method, url, body, headers: init.headers });
    const r = route(init.method, url, body);
    const status = r?.status ?? (r ? 200 : 404);
    const text = r?.json === undefined ? '' : JSON.stringify(r.json);
    return { status, ok: status < 300, text: async () => text };
  };
  return { fetch, seen };
}
const b64 = (s: string) => Buffer.from(s).toString('base64');
/** The commit message without the mark of the call, which must be its last paragraph. */
const unmarked = (message: string) => {
  expect(message).toMatch(/\n\nGcp-Core-Request: [0-9a-f-]{36}$/);
  return message.slice(0, message.lastIndexOf('\n\n'));
};
const input = {
  repository: 'grp/iac',
  branch: 'gcp-core/change-1',
  title: 'Allow bigquery',
  description: 'Adds bigquery to the allowlist',
  actorEmail: 'dev@example.com',
  labels: ['gcp', 'allowlist'],
};

describe('GitLab GitOps provider', () => {
  const P = '/api/v4/projects/grp%2Fiac';
  const route: Route = (method, url) => {
    if (method === 'GET' && url.pathname === P) return { json: { default_branch: 'main' } };
    if (method === 'GET' && url.pathname === `${P}/repository/branches/main`) return { json: { commit: { id: 'head1' } } };
    if (method === 'GET' && url.pathname === `${P}/repository/files/env%2Fa.json`) {
      return { json: { content: b64('{"a":1}\n'), encoding: 'base64', last_commit_id: 'c0ffee' } };
    }
    if (method === 'GET' && url.pathname === `${P}/repository/files/env%2Fold.txt`) return { json: { content: b64('x'), encoding: 'base64', last_commit_id: 'c1' } };
    // `env` is a directory: a new file below it needs no more than that.
    if (method === 'GET' && url.pathname === `${P}/repository/tree` && url.searchParams.get('path') === 'env') return { json: [{ name: 'a.json', mode: '100644' }] };
    if (method === 'POST' && url.pathname === `${P}/repository/commits`) return { status: 201, json: { id: 'abc' } };
    if (method === 'POST' && url.pathname === `${P}/merge_requests`) return { status: 201, json: { iid: 9, web_url: 'https://gitlab.example.com/grp/iac/-/merge_requests/9' } };
    if (method === 'GET' && url.pathname === `${P}/merge_requests/9`) return { json: { state: 'merged', head_pipeline: { status: 'waiting_for_resource', web_url: 'https://gitlab.example.com/p/1' } } };
    return undefined;
  };

  it('reads a file with its last commit id on the default branch; a missing file is undefined', async () => {
    const { fetch, seen } = host(route);
    const g = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com/', token: 'glpat-x', shadowMode: false, fetch });
    expect(await g.readFileVersion('grp/iac', 'env/a.json')).toEqual({ content: '{"a":1}\n', commitSha: 'c0ffee' });
    expect(await g.readFile('grp/iac', 'env/missing.json')).toBeUndefined();
    expect(seen[1].url.searchParams.get('ref')).toBe('main');
    expect(seen[1].headers['private-token']).toBe('glpat-x');
  });

  it('opens one commit with create, update and delete actions, then an MR with labels and the requester', async () => {
    const { fetch, seen } = host(route);
    const g = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, fetch });
    const r = await g.openChangeRequest({
      ...input,
      mutations: [jsonFileMutation('env/a.json', (c: any) => ({ ...c, b: 2 })), replaceFileMutation('env/new.txt', 'n'), deleteFileMutation('env/old.txt')],
    });
    expect(r.status).toBe('opened');
    expect(r.changeRequest).toEqual({ repository: 'grp/iac', id: '9', url: 'https://gitlab.example.com/grp/iac/-/merge_requests/9', branch: 'gcp-core/change-1' });
    const commit = seen.find(s => s.method === 'POST' && s.url.pathname.endsWith('/repository/commits'))!.body;
    // The branch starts from the commit the files were read at, never from whatever the branch name points to by now.
    expect(commit).toMatchObject({ branch: 'gcp-core/change-1', start_sha: 'head1' });
    expect(unmarked(commit.commit_message)).toBe('Allow bigquery');
    expect(seen.filter(s => s.url.pathname.includes('/repository/files/')).map(s => s.url.searchParams.get('ref'))).toEqual(['head1', 'head1', 'head1']);
    expect(commit.actions.map((a: any) => [a.action, a.file_path])).toEqual([
      ['update', 'env/a.json'],
      ['create', 'env/new.txt'],
      ['delete', 'env/old.txt'],
    ]);
    const mr = seen.find(s => s.url.pathname.endsWith('/merge_requests') && s.method === 'POST')!.body;
    expect(mr).toMatchObject({ source_branch: 'gcp-core/change-1', target_branch: 'main', labels: 'gcp,allowlist', remove_source_branch: true });
    expect(mr.description).toContain('Requested by: dev@example.com');
  });

  it('writes nothing in shadow mode or when nothing changes, and refuses an existing branch', async () => {
    const { fetch, seen } = host((m, url) =>
      url.pathname.endsWith('/repository/branches/gcp-core%2Fchange-1') ? { json: { name: 'x' } } : route(m, url, undefined),
    );
    const shadow = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: true, fetch });
    // Shadow mode says what live would refuse, the branch that exists included.
    await expect(shadow.openChangeRequest({ ...input, mutations: [replaceFileMutation('env/new.txt', 'n')] })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'branch_exists' },
    });
    expect((await shadow.openChangeRequest({ ...input, branch: 'gcp-core/change-2', mutations: [replaceFileMutation('env/new.txt', 'n')] })).status).toBe('shadow_skip');
    const live = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, fetch });
    expect((await live.openChangeRequest({ ...input, mutations: [replaceFileMutation('env/old.txt', 'x')] })).status).toBe('no_change');
    expect(seen.every(s => s.method === 'GET')).toBe(true);
    await expect(live.openChangeRequest({ ...input, mutations: [replaceFileMutation('env/new.txt', 'n')] })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('user text in the MR title, description and commit message cannot act on GitLab', async () => {
    const { fetch, seen } = host(route);
    const g = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, fetch });
    await g.openChangeRequest({ ...input, title: '/merge @org/admins closes #1', description: HOSTILE, mutations: [replaceFileMutation('env/new.txt', 'n')] });
    const mr = seen.find(s => s.url.pathname.endsWith('/merge_requests') && s.method === 'POST')!.body;
    expectInert(mr.title, 255);
    expectInert(mr.description, 10_000);
    expect(mr.description).toContain('Requested by: dev@example.com');
    expectInert(seen.find(s => s.method === 'POST' && s.url.pathname.endsWith('/repository/commits'))!.body.commit_message, 10_000);
  });

  it('git trailers: none in the title, the commit message nor the description (a merge commit can carry each)', async () => {
    const { fetch, seen } = host(route);
    const g = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, fetch });
    await g.openChangeRequest({
      ...input,
      title: FORGED,
      description: 'Why\n\nCo-authored-by: Someone <someone@example.com>\nChangelog: added',
      commitMessage: `${FORGED}\nChangelog: added\n\nBody\n\nCo-authored-by: Someone <someone@example.com>`,
      mutations: [replaceFileMutation('env/new.txt', 'n')],
    });
    const mr = seen.find(s => s.url.pathname.endsWith('/merge_requests') && s.method === 'POST')!.body;
    expect(mr.title.replace(ZW, '')).toBe(FORGED);
    const message = unmarked(seen.find(s => s.method === 'POST' && s.url.pathname.endsWith('/repository/commits'))!.body.commit_message);
    for (const text of [mr.title, mr.description, message]) expect(text).not.toMatch(TRAILER_LINE);
    // A custom merge commit template that ends with the title (`%{title}`).
    expect(parsedTrailers(`Merge branch 'b' into 'main'\n\n${mr.title}\n`)).toBe('');
  });

  it('a title used as the commit message is no git trailer either', async () => {
    const { fetch, seen } = host(route);
    const g = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, fetch });
    await g.openChangeRequest({ ...input, title: FORGED, mutations: [replaceFileMutation('env/new.txt', 'n')] });
    expect(unmarked(seen.find(s => s.method === 'POST' && s.url.pathname.endsWith('/repository/commits'))!.body.commit_message)).not.toMatch(TRAILER_LINE);
  });

  it('maps MR state and the head pipeline', async () => {
    const { fetch } = host(route);
    const g = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, fetch });
    const ref = { repository: 'grp/iac', id: '9', url: '', branch: 'b' };
    expect(await g.getChangeRequestState(ref)).toBe('merged');
    expect(await g.getPipelineStatus(ref)).toEqual({ state: 'pending', url: 'https://gitlab.example.com/p/1', raw: 'waiting_for_resource' });
  });

  it('refuses path traversal and bad branch names before any write', async () => {
    const { fetch, seen } = host(route);
    const g = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, defaultBranch: 'main', fetch });
    await expect(g.readFile('grp/iac', '../secrets')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(g.openChangeRequest({ ...input, branch: 'a..b', mutations: [replaceFileMutation('env/new.txt', 'n')] })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    expect(seen.filter(s => s.method !== 'GET')).toHaveLength(0);
  });

  it('deletes the new branch when the merge request cannot be opened', async () => {
    let written: string | undefined;
    const { fetch, seen } = host((m, url, b) => {
      if (m === 'POST' && url.pathname === `${P}/repository/commits`) written = b.commit_message;
      if (m === 'GET' && url.pathname === `${P}/repository/branches/gcp-core%2Fchange-1` && written) return { json: { commit: { parent_ids: ['head1'], message: written } } };
      if (m === 'GET' && url.pathname === `${P}/merge_requests`) return { json: [] };
      return m === 'POST' && url.pathname === `${P}/merge_requests` ? { status: 422, json: {} } : route(m, url, b);
    });
    const g = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, defaultBranch: 'main', fetch });
    await expect(g.openChangeRequest({ ...input, mutations: [replaceFileMutation('env/a.json', '{}\n')] })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect(seen.find(x => x.method === 'DELETE')?.url.pathname).toBe(`${P}/repository/branches/gcp-core%2Fchange-1`);
  });

  it('refuses a file the API does not return base64-encoded', async () => {
    const { fetch } = host((m, url, b) =>
      url.pathname === `${P}/repository/files/env%2Fa.json` ? { json: { content: 'x', encoding: 'text', last_commit_id: 'c' } } : route(m, url, b),
    );
    const g = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, defaultBranch: 'main', fetch });
    await expect(g.readFile('grp/iac', 'env/a.json')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });
});

describe('GitHub GitOps provider', () => {
  const R = '/repos/o/iac';
  const route: Route = (method, url) => {
    if (method === 'GET' && url.pathname === R) return { json: { default_branch: 'trunk' } };
    if (method === 'GET' && url.pathname === `${R}/contents/env/a.json`) return { json: { type: 'file', content: b64('{"a":1}\n'), encoding: 'base64' } };
    if (method === 'GET' && url.pathname === `${R}/contents/env/old.txt`) return { json: { type: 'file', content: b64('x'), encoding: 'base64' } };
    if (method === 'GET' && url.pathname === `${R}/contents/env`) return { json: [] };
    if (method === 'GET' && url.pathname === `${R}/commits` && url.searchParams.get('path') === 'env/a.json') return { json: [{ sha: 'deadbeef' }] };
    if (method === 'GET' && url.pathname === `${R}/git/ref/heads/trunk`) return { json: { object: { sha: 'base1' } } };
    if (method === 'GET' && url.pathname === `${R}/git/commits/base1`) return { json: { tree: { sha: 'tree0' } } };
    if (method === 'GET' && url.pathname === `${R}/git/trees/tree0`) return { json: { tree: [{ path: 'env', mode: '040000', sha: 'tree-env' }] } };
    if (method === 'GET' && url.pathname === `${R}/git/trees/tree-env`) return { json: { tree: [{ path: 'a.json', mode: '100644', sha: 'blob-a' }] } };
    if (method === 'POST' && url.pathname === `${R}/git/trees`) return { status: 201, json: { sha: 'tree1' } };
    if (method === 'POST' && url.pathname === `${R}/git/commits`) return { status: 201, json: { sha: 'commit1' } };
    if (method === 'POST' && url.pathname === `${R}/git/refs`) return { status: 201, json: {} };
    if (method === 'POST' && url.pathname === `${R}/pulls`) return { status: 201, json: { number: 4, html_url: 'https://git.example.com/o/iac/pull/4' } };
    if (method === 'POST' && url.pathname === `${R}/issues/4/labels`) return { json: [] };
    if (method === 'GET' && url.pathname === `${R}/pulls/4`) return { json: { state: 'closed', merged: false, html_url: 'https://git.example.com/o/iac/pull/4', head: { sha: 'h1' } } };
    if (method === 'GET' && url.pathname === `${R}/commits/h1/check-runs`) {
      return { json: { check_runs: [{ status: 'completed', conclusion: 'success' }, { status: 'in_progress', conclusion: null }] } };
    }
    return undefined;
  };

  it('reads a file and the SHA of the last commit that touched it', async () => {
    const { fetch, seen } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    expect(await g.readFileVersion('o/iac', 'env/a.json')).toEqual({ content: '{"a":1}\n', commitSha: 'deadbeef' });
    expect(seen.find(s => s.url.pathname === `${R}/commits`)!.url.searchParams.get('sha')).toBe('trunk');
    expect(await g.readFile('o/iac', 'env/none.json')).toBeUndefined();
    await expect(g.readFile('o/iac', 'env')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('builds tree, commit, ref, pull request and labels from the base branch', async () => {
    const { fetch, seen } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    const r = await g.openChangeRequest({
      ...input,
      repository: 'o/iac',
      mutations: [replaceFileMutation('env/a.json', '{}\n'), deleteFileMutation('env/old.txt')],
    });
    expect(r.changeRequest).toEqual({ repository: 'o/iac', id: '4', url: 'https://git.example.com/o/iac/pull/4', branch: 'gcp-core/change-1' });
    const post = (p: string) => seen.find(s => s.method === 'POST' && s.url.pathname === `${R}${p}`)!.body;
    expect(post('/git/trees')).toEqual({
      base_tree: 'tree0',
      tree: [
        { path: 'env/a.json', mode: '100644', type: 'blob', content: '{}\n' },
        { path: 'env/old.txt', mode: '100644', type: 'blob', sha: null },
      ],
    });
    expect(post('/git/commits')).toEqual({ message: expect.any(String), tree: 'tree1', parents: ['base1'] });
    expect(unmarked(post('/git/commits').message)).toBe('Allow bigquery');
    expect(post('/git/refs')).toEqual({ ref: 'refs/heads/gcp-core/change-1', sha: 'commit1' });
    expect(post('/pulls')).toMatchObject({ head: 'gcp-core/change-1', base: 'trunk', title: 'Allow bigquery' });
    expect(post('/issues/4/labels')).toEqual({ labels: ['gcp', 'allowlist'] });
  });

  it('user text in the PR title, body and commit message cannot mention or close on GitHub', async () => {
    const { fetch, seen } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    await g.openChangeRequest({ ...input, repository: 'o/iac', title: '/merge @org/admins closes #1', description: HOSTILE, mutations: [replaceFileMutation('env/a.json', '{}\n')] });
    const post = (p: string) => seen.find(s => s.method === 'POST' && s.url.pathname === `${R}${p}`)!.body;
    expectInert(post('/pulls').title, 255);
    expectInert(post('/pulls').body, 10_000);
    expect(post('/pulls').body).toMatch(/^`{3,}text\n/);
    expectInert(post('/git/commits').message, 10_000);
  });

  it('maps a closed unmerged PR and aggregates check runs', async () => {
    const { fetch } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    const ref = { repository: 'o/iac', id: '4', url: '', branch: 'b' };
    expect(await g.getChangeRequestState(ref)).toBe('closed');
    expect(await g.getPipelineStatus(ref)).toEqual({ state: 'running', url: 'https://git.example.com/o/iac/pull/4/checks', raw: 'success,in_progress' });
  });

  it('a file over 1 MB (encoding none) is an explicit error, never empty content', async () => {
    const { fetch } = host((m, url, b) =>
      url.pathname === `${R}/contents/env/a.json` ? { json: { type: 'file', content: '', encoding: 'none', size: 2_000_000 } } : route(m, url, b),
    );
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    await expect(g.readFile('o/iac', 'env/a.json')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    await expect(g.openChangeRequest({ ...input, repository: 'o/iac', mutations: [replaceFileMutation('env/a.json', '{}\n')] })).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
    });
  });

  it('reads every page of check runs', async () => {
    const pageOf = (url: URL) => Number(url.searchParams.get('page') ?? '1');
    const { fetch } = host((m, url, b) => {
      if (url.pathname === `${R}/commits/h1/check-runs`) {
        const runs = pageOf(url) === 1 ? Array.from({ length: 100 }, () => ({ status: 'completed', conclusion: 'success' })) : Array.from({ length: 50 }, (_, i) => ({ status: 'completed', conclusion: i === 7 ? 'failure' : 'success' }));
        return { json: { total_count: 150, check_runs: runs } };
      }
      return route(m, url, b);
    });
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    expect((await g.getPipelineStatus({ repository: 'o/iac', id: '4', url: '', branch: 'b' })).state).toBe('failed');
  });

  it('stops after 10 pages of check runs and says the state is unknown', async () => {
    let pages = 0;
    const { fetch } = host((m, url, b) => {
      if (url.pathname === `${R}/commits/h1/check-runs`) {
        pages++;
        return { json: { total_count: 5000, check_runs: Array.from({ length: 100 }, () => ({ status: 'completed', conclusion: 'success' })) } };
      }
      return route(m, url, b);
    });
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    expect(await g.getPipelineStatus({ repository: 'o/iac', id: '4', url: '', branch: 'b' })).toEqual({
      state: 'unknown',
      url: 'https://git.example.com/o/iac/pull/4/checks',
      raw: 'too many check runs',
    });
    expect(pages).toBe(10);
  });

  it('a requester or project id outside its strict format is refused before any write, never rewritten', async () => {
    for (const field of [{ actorEmail: '@org/admins closes #1' }, { actorEmail: '[x](//evil.example)' }, { projectId: 'Closes #9' }]) {
      const { fetch, seen } = host(route);
      const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
      await expect(g.openChangeRequest({ ...input, ...field, repository: 'o/iac', mutations: [replaceFileMutation('env/a.json', '{}\n')] })).rejects.toMatchObject({
        code: 'INVALID_REQUEST',
      });
      expect(seen).toHaveLength(0);
    }
  });

  it('a title used as the commit message is one line, without trailers', async () => {
    const { fetch, seen } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    await g.openChangeRequest({ ...input, repository: 'o/iac', title: 'Allow x\n\n\nskip-checks: true\nCo-authored-by: A <a@example.com>', mutations: [replaceFileMutation('env/a.json', '{}\n')] });
    const message = unmarked(seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/git/commits`)!.body.message);
    expect(message).not.toContain('\n');
    expect(message).not.toMatch(SKIP_DIRECTIVE);
  });

  it('a pull request title is no git trailer: GitHub\'s default merge commit message ends with it', async () => {
    const { fetch, seen } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    await g.openChangeRequest({ ...input, repository: 'o/iac', title: FORGED, commitMessage: `${FORGED}\nChangelog: added`, mutations: [replaceFileMutation('env/a.json', '{}\n')] });
    const pr = seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/pulls`)!.body;
    const message = unmarked(seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/git/commits`)!.body.message);
    expect(pr.title.replace(ZW, '')).toBe(FORGED);
    for (const text of [pr.title, message]) expect(text).not.toMatch(TRAILER_LINE);
    // "The default message includes the pull request number and title" (github/docs,
    // configuring-commit-merging-for-pull-requests.md): the title is the last paragraph of the merge commit.
    expect(parsedTrailers(`Merge pull request #12 from o/b\n\n${pr.title}\n`)).toBe('');
  });

  it('plugin fields stay intact in the title, commit message and requester line', async () => {
    const { fetch, seen } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    const title = 'Budget of demo-project-001: 500 EUR from 2026-12-06';
    await g.openChangeRequest({ ...input, repository: 'o/iac', title, projectId: PID, actorEmail: 'dev2@example.com', mutations: [replaceFileMutation('env/a.json', '{}\n')] });
    const pr = seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/pulls`)!.body;
    expect(pr.title).toBe(title);
    expect(pr.body.split('\n')).toContain('Requested by: dev2@example.com');
    expect(unmarked(seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/git/commits`)!.body.message)).toBe(title);
  });

  it('a project id shaped like an issue reference (gl-123) is not kept as it is', async () => {
    const { fetch, seen } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    await g.openChangeRequest({ ...input, repository: 'o/iac', title: 'Budget of gl-123456', projectId: 'gl-123456', mutations: [replaceFileMutation('env/a.json', '{}\n')] });
    const pr = seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/pulls`)!.body;
    expect(pr.title).not.toMatch(/\b[a-z]+-\d/i);
  });

  it('a requester e-mail is written as it is by default, broken with a matching reference prefix', async () => {
    for (const [prefixes, broken] of [[undefined, false], [['ops'], true], [['*'], true]] as const) {
      const { fetch, seen } = host(route);
      const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch, referencePrefixes: prefixes });
      await g.openChangeRequest({ ...input, repository: 'o/iac', actorEmail: 'ops-12@example.com', mutations: [replaceFileMutation('env/a.json', '{}\n')] });
      const pr = seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/pulls`)!.body;
      expect([prefixes, /ops-\d/.test(pr.body)]).toEqual([prefixes, !broken]);
      expect(pr.body.replace(/\u200B/g, '')).toContain('Requested by: ops-12@example.com');
    }
  });

  it('a project id that holds a configured reference prefix is not kept as it is inside user text', async () => {
    for (const [prefixes, kept] of [[undefined, true], [['PROJ'], false]] as const) {
      const { fetch, seen } = host(route);
      const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch, referencePrefixes: prefixes });
      const text = 'Budget of my-proj-123';
      await g.openChangeRequest({ ...input, repository: 'o/iac', title: text, description: text, commitMessage: text, projectId: 'my-proj-123', mutations: [replaceFileMutation('env/a.json', '{}\n')] });
      const pr = seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/pulls`)!.body;
      const message = unmarked(seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/git/commits`)!.body.message);
      for (const written of [pr.title, pr.body, message]) expect([prefixes, /proj-\d/i.test(written)]).toEqual([prefixes, kept]);
    }
  });

  it('a gh-<digits> word in the requester e-mail is broken by default', async () => {
    const { fetch, seen } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    await g.openChangeRequest({ ...input, repository: 'o/iac', actorEmail: 'gh-12@example.com', mutations: [replaceFileMutation('env/a.json', '{}\n')] });
    const pr = seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/pulls`)!.body;
    expect(pr.body).not.toMatch(/gh-\d/);
  });

  it('plugin fields stay intact in the description and in an explicit commit message', async () => {
    const { fetch, seen } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    const text = 'Budget of demo-project-001 for dev2@example.com';
    await g.openChangeRequest({
      ...input,
      repository: 'o/iac',
      description: text,
      commitMessage: `Subject\n\n${text}`,
      projectId: PID,
      actorEmail: 'dev2@example.com',
      mutations: [replaceFileMutation('env/a.json', '{}\n')],
    });
    const pr = seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/pulls`)!.body;
    expect(pr.body.split('\n')).toContain(text);
    expect(unmarked(seen.find(s => s.method === 'POST' && s.url.pathname === `${R}/git/commits`)!.body.message)).toBe(`Subject\n\n${text}`);
  });

  it('refuses a branch that already exists', async () => {
    const { fetch, seen } = host((m, url, b) => (url.pathname === `${R}/git/ref/heads/gcp-core/change-1` ? { json: { object: { sha: 'x' } } } : route(m, url, b)));
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    await expect(g.openChangeRequest({ ...input, repository: 'o/iac', mutations: [replaceFileMutation('env/a.json', '{}\n')] })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(seen.filter(x => x.method !== 'GET')).toHaveLength(0);
  });

  it('deletes the new branch when the pull request cannot be opened', async () => {
    let written = false;
    const { fetch, seen } = host((m, url, b) => {
      if (m === 'POST' && url.pathname === `${R}/git/refs`) written = true;
      if (m === 'GET' && url.pathname === `${R}/git/ref/heads/gcp-core/change-1` && written) return { json: { object: { sha: 'commit1' } } };
      if (m === 'GET' && url.pathname === `${R}/pulls`) return { json: [] };
      return m === 'POST' && url.pathname === `${R}/pulls` ? { status: 422, json: {} } : route(m, url, b);
    });
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    await expect(g.openChangeRequest({ ...input, repository: 'o/iac', mutations: [replaceFileMutation('env/a.json', '{}\n')] })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect(seen.find(x => x.method === 'DELETE')?.url.pathname).toBe(`${R}/git/refs/heads/gcp-core/change-1`);
  });

  it('a label error after the pull request is open is a warning, not a failure', async () => {
    const { fetch } = host((m, url, b) => (m === 'POST' && url.pathname === `${R}/issues/4/labels` ? { status: 422, json: {} } : route(m, url, b)));
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: false, fetch });
    const r = await g.openChangeRequest({ ...input, repository: 'o/iac', mutations: [replaceFileMutation('env/a.json', '{}\n')] });
    expect(r.status).toBe('opened');
    expect(r.warnings).toEqual(['labels not applied (UPSTREAM_ERROR)']);
  });

  it('shadow mode plans without writing', async () => {
    const { fetch, seen } = host(route);
    const g = createGithubGitOpsProvider({ token: 'ghp', shadowMode: true, fetch });
    const r = await g.openChangeRequest({ ...input, repository: 'o/iac', mutations: [replaceFileMutation('env/a.json', '{}\n')] });
    expect(r).toEqual({ status: 'shadow_skip', files: [{ path: 'env/a.json', before: '{"a":1}\n', after: '{}\n' }] });
    expect(seen.every(s => s.method === 'GET')).toBe(true);
  });
});

describe('links returned by the Git host are kept only when they are https', () => {
  it('GitLab merge request and pipeline URLs', async () => {
    const P = '/api/v4/projects/grp%2Fiac';
    const { fetch } = host((method, url) => {
      if (method === 'GET' && url.pathname === `${P}/repository/branches/main`) return { json: { commit: { id: 'head1' } } };
      if (method === 'GET' && url.pathname === `${P}/repository/files/env%2Fa.json`) return { json: { content: b64('{"a":1}\n'), encoding: 'base64', last_commit_id: 'c' } };
      if (method === 'POST' && url.pathname === `${P}/repository/commits`) return { status: 201, json: {} };
      if (method === 'POST' && url.pathname === `${P}/merge_requests`) return { status: 201, json: { iid: 9, web_url: SCRIPT_URL } };
      if (method === 'GET' && url.pathname === `${P}/merge_requests/9`) return { json: { head_pipeline: { status: 'success', web_url: 'data:text/html,x' } } };
      return undefined;
    });
    const g = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', defaultBranch: 'main', shadowMode: false, fetch });
    const r = await g.openChangeRequest({ ...input, mutations: [replaceFileMutation('env/a.json', '{}\n')] });
    expect(r.changeRequest!.url).toBe('');
    expect(await g.getPipelineStatus({ repository: 'grp/iac', id: '9', url: '', branch: 'b' })).toEqual({ state: 'success', raw: 'success' });
  });

  it('GitHub pull request and checks URLs', async () => {
    const R = '/repos/o/iac';
    const { fetch } = host((method, url) => {
      if (method === 'GET' && url.pathname === `${R}/contents/env/a.json`) return { json: { type: 'file', content: b64('{"a":1}\n'), encoding: 'base64' } };
      if (method === 'GET' && url.pathname === `${R}/git/ref/heads/main`) return { json: { object: { sha: 'b' } } };
      if (method === 'GET' && url.pathname === `${R}/git/commits/b`) return { json: { tree: { sha: 't' } } };
      if (method === 'GET' && url.pathname === `${R}/git/trees/t`) return { json: { tree: [] } };
      if (method === 'POST') return { status: 201, json: { sha: 's', number: 4, html_url: SCRIPT_URL } };
      if (method === 'GET' && url.pathname === `${R}/pulls/4`) return { json: { state: 'open', html_url: SCRIPT_URL, head: { sha: 'h' } } };
      if (method === 'GET' && url.pathname === `${R}/commits/h/check-runs`) return { json: { total_count: 0, check_runs: [] } };
      return undefined;
    });
    const g = createGithubGitOpsProvider({ token: 't', defaultBranch: 'main', shadowMode: false, fetch });
    const r = await g.openChangeRequest({ ...input, repository: 'o/iac', labels: [], mutations: [replaceFileMutation('env/a.json', '{}\n')] });
    expect(r.changeRequest!.url).toBe('');
    expect((await g.getPipelineStatus({ repository: 'o/iac', id: '4', url: '', branch: 'b' })).url).toBeUndefined();
  });
});

