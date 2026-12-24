import { mockServices } from '@backstage/backend-test-utils';
import { shadowGitOpsProvider } from '../service/shadowProviders';
import { createGitRepo, fakeGithub, fakeGitlab, GITHUB_REPO, GITLAB_PROJECT, GitRepo } from './forge.testUtils';
import { replaceFileMutation } from './mutations';
import { createGithubGitOpsProvider, createGitlabGitOpsProvider } from './real';
import { createSimulatedGitOpsProvider } from './simulated';
import type { FileMutation, GcpGitOpsProvider, GitOpsChangeRequestInput } from './types';

const BRANCH = 'gcp-core/change-1';
const APIS = 'env/apis.txt';
const OTHER = 'env/other.txt';
const SEED = { [APIS]: 'compute\n# 1\n# 2\n# 3\n# 4\n# 5\n# 6\nend\n', [OTHER]: 'a\n' };

/** Adds a line after the first one: it keeps whatever else the file holds. */
const addApi = (name: string, path = APIS): FileMutation => ({
  path,
  apply: current => (current ?? '').replace('compute\n', `compute\n${name}\n`),
});
const withLine = (text: string, line: string) => text.replace('end\n', `${line}\nend\n`);

const sleep = async () => undefined;
const FORGES = [
  {
    name: 'GitLab',
    repository: 'grp/iac',
    fake: fakeGitlab,
    create: (fetch: any, shadowMode = false) => createGitlabGitOpsProvider({ baseUrl: 'https://git.example.com', token: 't', shadowMode, fetch, sleep }),
    mainHead: `GET ${GITLAB_PROJECT}/repository/branches/main`,
    write: `POST ${GITLAB_PROJECT}/repository/commits`,
    open: `POST ${GITLAB_PROJECT}/merge_requests`,
  },
  {
    name: 'GitHub',
    repository: 'o/iac',
    fake: fakeGithub,
    create: (fetch: any, shadowMode = false) => createGithubGitOpsProvider({ apiBaseUrl: 'https://git.example.com', token: 't', shadowMode, fetch, sleep }),
    mainHead: `GET ${GITHUB_REPO}/git/ref/heads/main`,
    write: `POST ${GITHUB_REPO}/git/refs`,
    open: `POST ${GITHUB_REPO}/pulls`,
  },
];

describe.each(FORGES)('$name: a change request is opened only on the files as they were read', forge => {
  let repo: GitRepo;
  beforeEach(() => {
    repo = createGitRepo(SEED);
  });
  afterEach(() => repo.remove());

  function setup(shadowMode = false) {
    const host = forge.fake(repo);
    return { ...host, provider: forge.create(host.fetch, shadowMode) };
  }
  const input = (mutations: FileMutation[], extra: Partial<GitOpsChangeRequestInput> = {}): GitOpsChangeRequestInput => ({
    repository: forge.repository,
    branch: BRANCH,
    title: 'Allow bigquery',
    description: 'Adds bigquery',
    actorEmail: 'dev@example.com',
    mutations,
    ...extra,
  });
  const versionOf = async (provider: GcpGitOpsProvider, path: string) => {
    const file = await provider.readFileVersion(forge.repository, path);
    return file ? file.version! : null;
  };
  const writes = (seen: Array<{ method: string }>) => seen.filter(s => s.method !== 'GET');

  it('a merge landing while the request is built is never undone (no version given)', async () => {
    const g = setup();
    let landed = false;
    g.state.hook = call => {
      // After the file was read, before the branch is created.
      if (!landed && g.seen.some(s => s.path.endsWith('apis.txt')) && /(branches|ref\/heads)\/gcp-core/.test(call)) {
        landed = true;
        repo.push('main', { [APIS]: SEED[APIS].replace('compute\n', 'compute\nstorage\n') });
      }
    };
    await g.provider.openChangeRequest(input([addApi('bigquery')]));
    expect(landed).toBe(true);
    repo.merge(BRANCH);
    expect(repo.read('main', APIS)).toContain('storage\n');
  });

  it('a file that moved since the caller read it is refused and nothing is written', async () => {
    const g = setup();
    const read = await versionOf(g.provider, APIS);
    repo.push('main', { [APIS]: withLine(SEED[APIS], 'storage') });
    await expect(g.provider.openChangeRequest(input([addApi('bigquery')], { expectedVersions: { [APIS]: read } }))).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'file_moved', paths: [APIS] },
    });
    expect(writes(g.seen)).toEqual([]);
    expect(repo.branches()).toEqual(['main']);
  });

  it('a target branch that moved without touching the file still works, and both changes stay', async () => {
    const g = setup();
    const read = await versionOf(g.provider, APIS);
    repo.push('main', { [OTHER]: 'b\n' });
    const head = repo.resolve('main')!;
    expect((await g.provider.openChangeRequest(input([addApi('bigquery')], { expectedVersions: { [APIS]: read } }))).status).toBe('opened');
    expect(repo.parents(repo.resolve(BRANCH)!)).toEqual([head]);
    repo.push('main', { [OTHER]: 'c\n' });
    expect(repo.merge(BRANCH)).toBe('merged');
    expect([repo.read('main', OTHER), repo.read('main', APIS)!.includes('bigquery')]).toEqual(['c\n', true]);
  });

  it('after the opening, a merge that touches the same lines is a conflict on the forge, never a silent undo', async () => {
    const g = setup();
    const read = await versionOf(g.provider, APIS);
    await g.provider.openChangeRequest(input([addApi('bigquery')], { expectedVersions: { [APIS]: read } }));
    const theirs = SEED[APIS].replace('compute\n', 'compute\nstorage\n');
    repo.push('main', { [APIS]: theirs });
    expect(repo.merge(BRANCH)).toBe('conflict');
    expect(repo.read('main', APIS)).toBe(theirs);
  });

  it('after the opening, a merge that touches other lines of the file keeps both', async () => {
    const g = setup();
    await g.provider.openChangeRequest(input([addApi('bigquery')]));
    repo.push('main', { [APIS]: withLine(SEED[APIS], 'storage') });
    expect(repo.merge(BRANCH)).toBe('merged');
    expect(repo.read('main', APIS)).toBe(withLine(SEED[APIS], 'storage').replace('compute\n', 'compute\nbigquery\n'));
  });

  it.each([
    ['one of several files moved', { [OTHER]: 'moved\n' }, OTHER],
    ['deleted meanwhile', { [OTHER]: null }, OTHER],
    ['renamed meanwhile', { [OTHER]: null, 'env/renamed.txt': 'a\n' }, OTHER],
    ['created meanwhile', { 'env/new.txt': 'theirs\n' }, 'env/new.txt'],
  ])('%s: the whole request is refused', async (_name, theirs, moved) => {
    const g = setup();
    const expectedVersions = {
      [APIS]: await versionOf(g.provider, APIS),
      [OTHER]: await versionOf(g.provider, OTHER),
      'env/new.txt': await versionOf(g.provider, 'env/new.txt'),
    };
    repo.push('main', theirs);
    const mutations = [addApi('bigquery'), replaceFileMutation(OTHER, 'mine\n'), replaceFileMutation('env/new.txt', 'mine\n')];
    await expect(g.provider.openChangeRequest(input(mutations, { expectedVersions }))).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'file_moved', paths: [moved] },
    });
    expect(writes(g.seen)).toEqual([]);
  });

  it('a version of a file that is only read, not written, is checked too', async () => {
    const g = setup();
    const expectedVersions = { [OTHER]: await versionOf(g.provider, OTHER) };
    repo.push('main', { [OTHER]: 'changed\n' });
    await expect(g.provider.openChangeRequest(input([addApi('bigquery')], { expectedVersions }))).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('a moved file is refused even when the mutation would now change nothing', async () => {
    const g = setup();
    const read = await versionOf(g.provider, APIS);
    repo.push('main', { [APIS]: 'bigquery\n' });
    await expect(
      g.provider.openChangeRequest(input([replaceFileMutation(APIS, 'bigquery\n')], { expectedVersions: { [APIS]: read } })),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('line endings are part of the version and are written as they were read', async () => {
    const g = setup();
    const lf = await versionOf(g.provider, APIS);
    const crlf = SEED[APIS].replace(/\n/g, '\r\n');
    repo.push('main', { [APIS]: crlf });
    await expect(g.provider.openChangeRequest(input([addApi('x')], { expectedVersions: { [APIS]: lf } }))).rejects.toMatchObject({ code: 'CONFLICT' });
    const append: FileMutation = { path: APIS, apply: c => `${c}bigquery\r\n` };
    await g.provider.openChangeRequest(input([append], { expectedVersions: { [APIS]: await versionOf(g.provider, APIS) } }));
    expect(repo.read(BRANCH, APIS)).toBe(`${crlf}bigquery\r\n`);
  });

  it('shadow mode reports the conflict too', async () => {
    const g = setup(true);
    const read = await versionOf(g.provider, APIS);
    repo.push('main', { [APIS]: 'x\n' });
    await expect(g.provider.openChangeRequest(input([addApi('y')], { expectedVersions: { [APIS]: read } }))).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it.each([
    ['an undefined version (a provider that returned none)', { [APIS]: undefined }],
    ['an empty version', { [APIS]: '' }],
    ['a number', { [APIS]: 1 }],
    ['a path out of the repository', { '../x': null }],
    ['a list', []],
  ])('%s is an invalid request, before any call', async (_name, expectedVersions) => {
    const g = setup();
    await expect(g.provider.openChangeRequest(input([addApi('y')], { expectedVersions: expectedVersions as never }))).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    expect(g.seen).toEqual([]);
  });

  it('a branch that already exists is a conflict and is left as it is', async () => {
    repo.setBranch(BRANCH, repo.resolve('main')!);
    repo.push(BRANCH, { [OTHER]: 'theirs\n' });
    const head = repo.resolve(BRANCH);
    const g = setup();
    await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'branch_exists' } });
    expect(repo.resolve(BRANCH)).toBe(head);
  });

  it('a branch created between the check and the write is a conflict, not deleted', async () => {
    const g = setup();
    let head: string | undefined;
    g.state.hook = call => {
      if (call === forge.write) {
        repo.setBranch(BRANCH, repo.resolve('main')!);
        repo.push(BRANCH, { [OTHER]: 'theirs\n' });
        head = repo.resolve(BRANCH);
      }
    };
    await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'branch_exists' } });
    expect(repo.resolve(BRANCH)).toBe(head);
  });

  it('a lost answer while the branch is written leaves no branch, and the retry opens the request', async () => {
    const g = setup();
    g.state.hook = call => (call === forge.write ? 'lose' : undefined);
    await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(repo.branches()).toEqual(['main']);
    g.state.hook = undefined;
    expect((await g.provider.openChangeRequest(input([addApi('y')]))).status).toBe('opened');
  });

  it('a lost answer never deletes a branch that holds another commit', async () => {
    const g = setup();
    let head: string | undefined;
    g.state.hook = call => {
      if (call !== forge.write) return undefined;
      repo.setBranch(BRANCH, repo.resolve('main')!);
      repo.push(BRANCH, { [OTHER]: 'theirs\n' });
      head = repo.resolve(BRANCH);
      return { status: 503 };
    };
    await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'branch_exists' } });
    expect(repo.resolve(BRANCH)).toBe(head);
  });

  it('a lost answer never deletes a branch somebody has a change request on', async () => {
    const g = setup();
    let lost = false;
    g.state.hook = call => {
      if (call === forge.write && !lost) {
        lost = true;
        return 'lose';
      }
      return call.startsWith('GET') && call === forge.open.replace('POST', 'GET') ? { status: 200, json: [{}] } : undefined;
    };
    await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(repo.branches()).toContain(BRANCH);
  });

  it('a lost answer while the change request is opened leaves no branch, and the retry opens it', async () => {
    const g = setup();
    g.state.hook = call => (call === forge.open ? 'lose' : undefined);
    await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(repo.branches()).toEqual(['main']);
    g.state.hook = undefined;
    expect((await g.provider.openChangeRequest(input([addApi('y')]))).status).toBe('opened');
  });

  it('a change request that cannot be opened leaves no branch', async () => {
    const g = setup();
    g.state.hook = call => (call === forge.open ? { status: 422 } : undefined);
    await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect(repo.branches()).toEqual(['main']);
  });

  const auto = { autoMerge: true, environment: 'dev' };
  const askedForge = (seen: Array<{ method: string; path: string }>) => seen.filter(s => /\/merge$|^\/graphql$/.test(s.path));

  it.each([
    ['no version', undefined],
    ['the version of one file out of two', 'partial'],
  ])('auto-merge is not asked with %s: the request stays open for a person', async (_name, partial) => {
    const g = setup();
    const expectedVersions = partial ? { [APIS]: await versionOf(g.provider, APIS) } : undefined;
    const r = await g.provider.openChangeRequest(input([addApi('y'), replaceFileMutation(OTHER, 'z\n')], { ...auto, expectedVersions }));
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'unsupported_or_blocked' });
    expect(r.warnings).toEqual(['auto-merge not enabled (expectedVersions does not name every file written)']);
    expect(askedForge(g.seen)).toEqual([]);
  });

  it('auto-merge is asked when every file written has its version', async () => {
    const g = setup();
    const expectedVersions = { [APIS]: await versionOf(g.provider, APIS), 'env/new.txt': null };
    const r = await g.provider.openChangeRequest(input([addApi('y'), replaceFileMutation('env/new.txt', 'z\n')], { ...auto, expectedVersions }));
    expect(r.autoMerge).toBe('enabled');
    expect(askedForge(g.seen)).toHaveLength(1);
  });
});

describe('the simulated provider', () => {
  const input = (extra: Partial<GitOpsChangeRequestInput> = {}): GitOpsChangeRequestInput => ({
    repository: 'o/iac',
    branch: BRANCH,
    title: 't',
    description: 'd',
    actorEmail: 'dev@example.com',
    mutations: [addApi('bigquery')],
    ...extra,
  });
  const seeded = () => createSimulatedGitOpsProvider({ files: { 'o/iac': { ...SEED } } });

  it('gives the version git would give the content', async () => {
    // `printf 'a\n' | git hash-object --stdin`
    expect((await seeded().readFileVersion('o/iac', OTHER))!.version).toBe('78981922613b2afb6025042ff6bd878ac1994e85');
  });

  it('refuses a file that moved, and refuses to merge over one', async () => {
    const g = seeded();
    const read = (await g.readFileVersion('o/iac', APIS))!.version!;
    const stale = await g.openChangeRequest(input({ branch: 'b1' }));
    const first = await g.openChangeRequest(input({ branch: 'b2', mutations: [addApi('storage')] }));
    g.merge(first.changeRequest!);
    await expect(g.openChangeRequest(input({ expectedVersions: { [APIS]: read } }))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(() => g.merge(stale.changeRequest!)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(await g.readFile('o/iac', APIS)).toContain('storage');
    expect(await g.getChangeRequestState(stale.changeRequest!)).toBe('open');
  });

  it('a branch that exists is a conflict; auto-merge needs the versions', async () => {
    const g = seeded();
    expect((await g.openChangeRequest(input({ autoMerge: true }))).autoMerge).toBe('unsupported_or_blocked');
    await expect(g.openChangeRequest(input())).rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'branch_exists' } });
    const expectedVersions = { [APIS]: (await g.readFileVersion('o/iac', APIS))!.version! };
    expect((await g.openChangeRequest(input({ branch: 'b2', autoMerge: true, expectedVersions }))).autoMerge).toBe('enabled');
  });
});

describe('the shadow boundary', () => {
  const input: GitOpsChangeRequestInput = {
    repository: 'o/iac',
    branch: BRANCH,
    title: 't',
    description: 'd',
    actorEmail: 'dev@example.com',
    mutations: [addApi('bigquery')],
  };
  const wrap = (provider: GcpGitOpsProvider, shadowMode: boolean) =>
    shadowGitOpsProvider(provider, { shadowMode, logger: mockServices.logger.mock(), autoMergeEnvironments: ['dev'] });
  const seeded = () => createSimulatedGitOpsProvider({ files: { 'o/iac': { ...SEED } } });

  it('refuses a value that names no version before a provider of the adopter sees it', async () => {
    const openChangeRequest = jest.fn();
    const own: GcpGitOpsProvider = { ...seeded(), openChangeRequest };
    await expect(
      wrap(own, false).openChangeRequest({ ...input, autoMerge: true, environment: 'dev', expectedVersions: { [APIS]: undefined as never } }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(openChangeRequest).not.toHaveBeenCalled();
  });

  it('checks the versions in shadow mode', async () => {
    await expect(wrap(seeded(), true).openChangeRequest({ ...input, expectedVersions: { [APIS]: 'old' } })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('never asks a provider of the adopter for auto-merge without the versions', async () => {
    const simulated = seeded();
    const asked: unknown[] = [];
    const own: GcpGitOpsProvider = {
      ...simulated,
      openChangeRequest: async i => {
        asked.push(i.autoMerge);
        return { ...(await simulated.openChangeRequest(i)), warnings: ['mine'] };
      },
    };
    const r = await wrap(own, false).openChangeRequest({ ...input, autoMerge: true, environment: 'dev' });
    expect(asked).toEqual([false]);
    expect(r).toMatchObject({ autoMerge: 'unsupported_or_blocked', warnings: ['mine', 'auto-merge not enabled (expectedVersions does not name every file written)'] });
  });
});
