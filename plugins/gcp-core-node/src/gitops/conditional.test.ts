import { mockServices } from '@backstage/backend-test-utils';
import { shadowGitOpsProvider } from '../service/shadowProviders';
import { createGitRepo, fakeGithub, fakeGitlab, GITHUB_REPO, GITLAB_PROJECT, GitRepo } from './forge.testUtils';
import { deleteFileMutation, replaceFileMutation } from './mutations';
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
    await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', details: { branchLeft: BRANCH } });
    expect(repo.branches()).toContain(BRANCH);
  });

  it('an opening that failed without a change request leaves no branch, and the retry opens it', async () => {
    const g = setup();
    g.state.hook = call => (call === forge.open ? { status: 503 } : undefined);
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

  describe('a branch is deleted only with proof that this call created it and that nothing else holds on it', () => {
    const left = { details: { branchLeft: BRANCH }, message: expect.stringContaining(`branch ${BRANCH} was left`) };
    const list = () => forge.open.replace('POST', 'GET');

    it.each([
      ['with its change request open', false],
      ['before its change request is open', true],
    ])('an identical request made at the same time keeps its branch, %s', async (_name, forgetRequest) => {
      const first = setup();
      const second = setup();
      let head: string | undefined;
      second.state.hook = async call => {
        if (call !== forge.write) return undefined;
        expect((await first.provider.openChangeRequest(input([addApi('y')]))).status).toBe('opened');
        if (forgetRequest) repo.requests.clear();
        head = repo.resolve(BRANCH);
        return { status: 504 };
      };
      await expect(second.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(head).toBeDefined();
      expect(repo.resolve(BRANCH)).toBe(head);
    });

    it('a lost answer to the opening: the change request is there, so the branch stays and the error says so', async () => {
      const g = setup();
      g.state.hook = call => (call === forge.open ? 'lose' : undefined);
      await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', ...left });
      expect(repo.branches()).toContain(BRANCH);
    });

    it.each([
      ['lost', 503],
      ['refused', 422],
    ])('an opening %s on a branch somebody else has committed to: it stays', async (_name, status) => {
      const g = setup();
      g.state.hook = call => {
        if (call !== forge.open) return undefined;
        repo.push(BRANCH, { [OTHER]: 'theirs\n' });
        return { status };
      };
      await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject(left);
      expect(repo.read(BRANCH, OTHER)).toBe('theirs\n');
    });

    it.each([
      ['the change requests cannot be listed', () => list()],
      ['the branch cannot be read', () => undefined],
      ['the branch cannot be deleted', () => undefined],
    ])('when %s, the branch stays and the error says so', async (name, failing) => {
      const g = setup();
      let opening = false;
      g.state.hook = call => {
        if (call === forge.open) opening = true;
        const broken =
          call === forge.open ||
          (opening && call === failing()) ||
          (opening && name.endsWith('read') && /^GET .*(branches|ref\/heads)\/gcp-core/.test(call)) ||
          (name.endsWith('deleted') && call.startsWith('DELETE'));
        return broken ? { status: 503 } : undefined;
      };
      await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject(left);
      expect(repo.branches()).toContain(BRANCH);
    });

    it.each([
      ['the opening was refused', () => forge.open, 422, 'UPSTREAM_ERROR'],
      ['the answer to the branch write was lost', () => forge.write, 'lose', 'UPSTREAM_UNAVAILABLE'],
    ] as const)('a lost answer to the deletion, after %s: the branch is gone and is not said to be left', async (_name, failing, how, code) => {
      const g = setup();
      g.state.hook = call => {
        if (call === failing()) return how === 'lose' ? how : { status: how };
        return call.startsWith('DELETE') ? 'lose' : undefined;
      };
      const err = await g.provider.openChangeRequest(input([addApi('y')])).catch(e => e);
      expect(repo.branches()).toEqual(['main']);
      expect(err).toMatchObject({ code });
      expect(err.details?.branchLeft).toBeUndefined();
      expect(err.message).not.toContain('was left');
    });

    it('a deletion with no answer that cannot be looked into afterwards says the branch may be there', async () => {
      const g = setup();
      let deleting = false;
      g.state.hook = call => {
        if (call === forge.open) return { status: 422 };
        if (call.startsWith('DELETE')) {
          deleting = true;
          return 'lose';
        }
        return deleting && call.startsWith('GET') ? { status: 503 } : undefined;
      };
      await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject(left);
    });

    it('a lost answer to the branch write that cannot be looked into says the branch may be there', async () => {
      const g = setup();
      let writing = false;
      g.state.hook = call => {
        if (call === forge.write) {
          writing = true;
          return 'lose';
        }
        return writing && call.startsWith('GET') ? { status: 503 } : undefined;
      };
      await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject(left);
      expect(repo.branches()).toContain(BRANCH);
    });
  });

  it.each([1, 2])('a merge landing just before file %i is read is not part of what is written', async nth => {
    const g = setup();
    let reads = 0;
    g.state.hook = call => {
      if (/^GET .*(repository\/files|contents)\//.test(call) && ++reads === nth) repo.push('main', { [APIS]: withLine(SEED[APIS], 'storage'), [OTHER]: 'theirs\n' });
    };
    await g.provider.openChangeRequest(input([addApi('bigquery'), replaceFileMutation(OTHER, 'mine\n')]));
    const tip = repo.resolve(BRANCH)!;
    const [parent] = repo.parents(tip);
    // The commit holds its parent's content plus the mutation: every file was read at that parent.
    expect(repo.read(tip, APIS)).toBe(repo.read(parent, APIS)!.replace('compute\n', 'compute\nbigquery\n'));
  });

  describe('a symbolic link', () => {
    const LINK = 'env/link.txt';
    beforeEach(() => repo.symlink('main', LINK, 'apis.txt'));

    it('is never changed: nothing is written and the error names it', async () => {
      const g = setup();
      await expect(g.provider.openChangeRequest(input([addApi('y'), replaceFileMutation(LINK, 'mine\n')]))).rejects.toMatchObject({
        code: 'INVALID_REQUEST',
        message: expect.stringContaining(`${LINK} is a symbolic link`),
        details: { reason: 'symlink', paths: [LINK] },
      });
      expect(writes(g.seen)).toEqual([]);
      expect(repo.modeOf('main', LINK)).toBe('120000');
    });

    it('can be deleted: the file it points to stays', async () => {
      const g = setup();
      await g.provider.openChangeRequest(input([deleteFileMutation(LINK)]));
      expect(repo.read(BRANCH, LINK)).toBeUndefined();
      expect(repo.read(BRANCH, APIS)).toBe(SEED[APIS]);
    });
  });

  describe('under a symbolic link to a directory', () => {
    const DIR_LINK = 'linked';
    beforeEach(() => repo.symlink('main', DIR_LINK, 'env'));
    const refusal = { code: 'INVALID_REQUEST', details: { reason: 'linked_directory', paths: [DIR_LINK] } };

    it.each(['linked/new.txt', 'linked/deeper/new.txt'])('a new file (%s) is refused, nothing written', async path => {
      const g = setup();
      await expect(g.provider.openChangeRequest(input([replaceFileMutation(path, 'x\n')]))).rejects.toMatchObject(refusal);
      expect(writes(g.seen)).toEqual([]);
    });

    it('a new file under a real directory, deep or not, is written', async () => {
      const g = setup();
      await g.provider.openChangeRequest(input([replaceFileMutation('env/a/b/new.txt', 'x\n'), replaceFileMutation('top.txt', 'y\n')]));
      expect(repo.read(BRANCH, 'env/a/b/new.txt')).toBe('x\n');
    });
  });

  it('a file without a final newline is changed: it is no link', async () => {
    repo.push('main', { 'env/deep/plain.txt': 'one' });
    const g = setup();
    await g.provider.openChangeRequest(input([replaceFileMutation('env/deep/plain.txt', 'two')]));
    expect(repo.read(BRANCH, 'env/deep/plain.txt')).toBe('two');
    expect(repo.modeOf(BRANCH, 'env/deep/plain.txt')).toBe('100644');
  });

  it('a listing that cannot be read: nothing is written', async () => {
    repo.push('main', { 'env/plain.txt': 'one' });
    const g = setup();
    let listed = 0;
    g.state.hook = call => (/^GET .*(repository\/tree|git\/trees\/)/.test(call) && ++listed ? { status: 503 } : undefined);
    await expect(g.provider.openChangeRequest(input([replaceFileMutation('env/plain.txt', 'two')]))).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(listed).toBeGreaterThan(0);
    expect(writes(g.seen)).toEqual([]);
  });

  describe('once access to the repository is lost, a branch is not said to be gone', () => {
    const left = { details: { branchLeft: BRANCH }, message: expect.stringContaining(`branch ${BRANCH} was left`) };
    /** From `from` on, every read answers 404, as a forge does to a token that lost its access. */
    const losing = (from: (call: string) => boolean, broken: (call: string) => 'lose' | { status: number }) => {
      let lost = false;
      return (call: string) => {
        if (from(call)) {
          lost = true;
          return broken(call);
        }
        return lost ? { status: 404 } : undefined;
      };
    };

    it.each([
      ['the deletion', (call: string) => call.startsWith('DELETE')],
      ['the branch write', (call: string) => call === forge.write],
    ])('lost at %s', async (_name, at) => {
      const g = setup();
      const then = losing(at, () => 'lose');
      g.state.hook = call => (call === forge.open ? { status: 422 } : then(call));
      await expect(g.provider.openChangeRequest(input([addApi('y')]))).rejects.toMatchObject(left);
    });
  });

  describe.each([
    ['nothing (broken)', 'gone.txt'],
    ['a directory', '.'],
  ])('a symbolic link to %s', (_name, target) => {
    const LINK = 'env/dangling';
    beforeEach(() => repo.symlink('main', LINK, target));

    it('can be deleted', async () => {
      const g = setup();
      await g.provider.openChangeRequest(input([deleteFileMutation(LINK)]));
      expect(repo.modeOf(BRANCH, LINK)).toBe('');
      expect(repo.read(BRANCH, APIS)).toBe(SEED[APIS]);
    });

    it('is not changed', async () => {
      const g = setup();
      await expect(g.provider.openChangeRequest(input([replaceFileMutation(LINK, 'x')]))).rejects.toMatchObject({ details: { reason: 'symlink' } });
      expect(writes(g.seen)).toEqual([]);
    });
  });

  describe('the preview of shadow mode announces the refusals', () => {
    const preview = (shadowOfProvider: boolean) => {
      const host = forge.fake(repo);
      // The service builds the provider with its own shadow mode and wraps it: both ask.
      const provider = forge.create(host.fetch, true);
      return { ...host, provider: shadowOfProvider ? provider : shadowGitOpsProvider(provider, { shadowMode: true, logger: mockServices.logger.mock() }) };
    };

    it.each([
      ['the built-in provider', true],
      ['the service', false],
    ])('a change of a link (%s)', async (_name, direct) => {
      repo.symlink('main', 'env/link.txt', 'apis.txt');
      const g = preview(direct);
      await expect(g.provider.openChangeRequest(input([replaceFileMutation('env/link.txt', 'mine\n')]))).rejects.toMatchObject({ details: { reason: 'symlink' } });
      expect(writes(g.seen)).toEqual([]);
    });

    it('an ordinary change is still previewed with its files, and a moved file still refused', async () => {
      const g = preview(false);
      await expect(g.provider.openChangeRequest(input([addApi('y')]))).resolves.toMatchObject({ status: 'shadow_skip', files: [{ path: APIS }] });
      await expect(g.provider.openChangeRequest(input([addApi('y')], { expectedVersions: { [APIS]: null } }))).rejects.toMatchObject({
        details: { reason: 'file_moved' },
      });
      expect(writes(g.seen)).toEqual([]);
    });
  });

  if (forge.name === 'GitLab') {
    const listings = (seen: Array<{ path: string; query: Record<string, string> }>) =>
      seen.filter(s => s.path.endsWith('/repository/tree')).map(s => `${s.query.path ?? ''}#${s.query.page}`);

    it('lists a directory once, however many of its files are checked', async () => {
      repo.push('main', { 'env/one.txt': '1', 'env/two.txt': '2' });
      const g = setup();
      await g.provider.openChangeRequest(input([replaceFileMutation('env/one.txt', 'a'), replaceFileMutation('env/two.txt', 'b'), replaceFileMutation('env/three.txt', 'c')]));
      expect(listings(g.seen).sort()).toEqual(['#1', 'env#1']);
    });

    it('a listing that answers 404 holds no link for a new file, and stops the change of an existing one', async () => {
      repo.push('main', { 'env/one.txt': '1' });
      const g = setup();
      g.state.hook = call => (call.endsWith('/repository/tree') ? { status: 404 } : undefined);
      await expect(g.provider.openChangeRequest(input([replaceFileMutation('env/one.txt', 'a')]))).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(writes(g.seen)).toEqual([]);
      await expect(g.provider.openChangeRequest(input([replaceFileMutation('env/new.txt', 'a')]))).resolves.toMatchObject({ status: 'opened' });
    });
  }

  if (forge.name === 'GitHub') {
    it('a deletion through a linked directory is refused', async () => {
      repo.symlink('main', 'linked', 'env');
      const g = setup();
      // The contents API follows the linked directory here.
      g.state.hook = call =>
        call.endsWith('/contents/linked/apis.txt') ? { status: 200, json: { type: 'file', encoding: 'base64', content: 'eA==', sha: 'a'.repeat(40) } } : undefined;
      await expect(g.provider.openChangeRequest(input([deleteFileMutation('linked/apis.txt')]))).rejects.toMatchObject({ details: { reason: 'linked_directory' } });
      expect(writes(g.seen)).toEqual([]);
    });
  }

  if (forge.name === 'GitHub') {
    const truncating = (g: ReturnType<typeof setup>, keep: string[]) => {
      g.state.hook = call => {
        const sha = /^GET .*\/git\/trees\/([0-9a-f]{40})$/.exec(call)?.[1];
        if (!sha) return undefined;
        const tree = repo.git(['ls-tree', sha]).trim().split('\n').map(line => {
          const [mode, type, id, name] = line.split(/\s+/);
          return { path: name, mode, type, sha: id };
        });
        return { status: 200, json: { sha, tree: tree.filter(e => keep.includes(e.path)), truncated: true } };
      };
    };

    it('a truncated listing that lacks the file: refused, its mode is not guessed', async () => {
      repo.push('main', { 'bin/run.sh': 'echo a\n' });
      repo.makeExecutable('main', 'bin/run.sh');
      const g = setup();
      truncating(g, ['bin']);
      await expect(g.provider.openChangeRequest(input([replaceFileMutation('bin/run.sh', 'echo b\n')]))).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
        message: expect.stringContaining('truncated'),
      });
      expect(writes(g.seen)).toEqual([]);
    });

    it('a truncated listing that holds the file is used; a new file needs none', async () => {
      repo.push('main', { 'bin/run.sh': 'echo a\n' });
      repo.makeExecutable('main', 'bin/run.sh');
      const g = setup();
      truncating(g, ['bin', 'run.sh']);
      await g.provider.openChangeRequest(input([replaceFileMutation('bin/run.sh', 'echo b\n'), replaceFileMutation('bin/new.sh', 'echo\n')]));
      expect(repo.modeOf(BRANCH, 'bin/run.sh')).toBe('100755');
    });
  }

  if (forge.name === 'GitLab') {
    it('a link listed after the first page of its directory is found', async () => {
      repo.push('main', Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`env/many/${String(i).padStart(3, '0')}.txt`, 'x\n'])));
      repo.symlink('main', 'env/many/zzz.txt', '000.txt');
      const g = setup();
      await expect(g.provider.openChangeRequest(input([replaceFileMutation('env/many/zzz.txt', 'mine\n')]))).rejects.toMatchObject({
        details: { reason: 'symlink' },
      });
      expect(writes(g.seen)).toEqual([]);
    });

    // A new file has its directory listed: the files API has no file at a directory either.
    it('files that end with a newline ask for no listing, a new one asks for that of its directory', async () => {
      const g = setup();
      await g.provider.openChangeRequest(input([addApi('y')]));
      expect(g.seen.filter(s => s.path.endsWith('/repository/tree'))).toEqual([]);
      await g.provider.openChangeRequest(input([replaceFileMutation('new.txt', 'n')], { branch: 'gcp-core/change-2' }));
      expect(g.seen.filter(s => s.path.endsWith('/repository/tree')).map(s => s.query.path)).toEqual([undefined]);
    });
  }

  // GitHub only: each tree entry this provider writes says its mode; GitLab's commit actions take none from it.
  if (forge.name === 'GitHub') {
    it('a file keeps its executable bit, others and new files are not executable', async () => {
      repo.push('main', { 'bin/tools/run.sh': 'echo a\n', 'bin/tools/plain.sh': 'echo a\n' });
      repo.makeExecutable('main', 'bin/tools/run.sh');
      const g = setup();
      const written = ['bin/tools/run.sh', 'bin/tools/plain.sh', 'bin/tools/new.sh', APIS];
      await g.provider.openChangeRequest(input(written.map(path => replaceFileMutation(path, 'echo b\n'))));
      expect(written.map(path => repo.modeOf(BRANCH, path))).toEqual(['100755', '100644', '100644', '100644']);
      expect(repo.merge(BRANCH)).toBe('merged');
      expect(repo.modeOf('main', 'bin/tools/run.sh')).toBe('100755');
    });
  }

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

  // A plugin or an adopter that copies the service's provider and replaces its write must not take the flag with it.
  it('a copy of the wrapped provider does not carry honoursExpectedVersions', async () => {
    const wrapped = wrap(seeded(), false);
    expect(wrapped.honoursExpectedVersions).toBe(true);
    const own = jest.fn(async () => ({ status: 'no_change' as const, files: [] }));
    const copy: GcpGitOpsProvider = { ...wrapped, openChangeRequest: own };
    expect(copy.honoursExpectedVersions).toBeUndefined();
    expect(wrap(copy, false).honoursExpectedVersions).toBe(false);
  });

  it('refuses a value that names no version before a provider of the adopter sees it', async () => {
    const openChangeRequest = jest.fn();
    const own: GcpGitOpsProvider = { ...seeded(), openChangeRequest };
    await expect(
      wrap(own, false).openChangeRequest({ ...input, autoMerge: true, environment: 'dev', expectedVersions: { [APIS]: undefined as never } }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(openChangeRequest).not.toHaveBeenCalled();
  });

  describe('a provider of the adopter that does not say it honours expectedVersions', () => {
    const UNCHECKED = expect.stringContaining('does not say it honours expectedVersions');
    /** Ignores `expectedVersions`, and gives no version of its own when `versions` is false. */
    function adopter(versions = true) {
      const simulated = seeded();
      const asked: unknown[] = [];
      const own: GcpGitOpsProvider = {
        ...simulated,
        readFileVersion: async (repository, path) => {
          const file = await simulated.readFileVersion(repository, path);
          return file && !versions ? { content: file.content, commitSha: file.commitSha } : file;
        },
        openChangeRequest: jest.fn(async ({ expectedVersions: _ignored, ...i }) => {
          asked.push(i.autoMerge);
          const { warnings: _none, ...r } = await simulated.openChangeRequest(i);
          return i.autoMerge ? { ...r, autoMerge: 'enabled' as const } : r;
        }),
      };
      return { own, asked, simulated };
    }
    const current = async (p: GcpGitOpsProvider) => (await p.readFileVersion('o/iac', APIS))!.version!;
    const auto = { autoMerge: true, environment: 'dev' };

    it.each([
      ['stale', 'old'],
      ['absent', null],
    ])('is not called with a %s version: the boundary checks it first', async (_name, version) => {
      for (const versions of version === null ? [true, false] : [true]) {
        const { own } = adopter(versions);
        await expect(wrap(own, false).openChangeRequest({ ...input, ...auto, expectedVersions: { [APIS]: version } })).rejects.toMatchObject({
          code: 'CONFLICT',
          details: { reason: 'file_moved' },
        });
        expect(own.openChangeRequest).not.toHaveBeenCalled();
      }
    });

    it('is never asked for auto-merge, and the caller is told', async () => {
      const { own, asked, simulated } = adopter();
      const r = await wrap(own, false).openChangeRequest({ ...input, ...auto, expectedVersions: { [APIS]: await current(simulated) } });
      expect(asked).toEqual([false]);
      expect(r).toMatchObject({ status: 'opened', autoMerge: 'unsupported_or_blocked', warnings: [UNCHECKED] });
    });

    it('that gives no version: opened, without auto-merge, and the caller is told', async () => {
      const { own, asked } = adopter(false);
      const r = await wrap(own, false).openChangeRequest({ ...input, ...auto, expectedVersions: { [APIS]: 'whatever' } });
      expect(asked).toEqual([false]);
      expect(r).toMatchObject({ status: 'opened', autoMerge: 'unsupported_or_blocked', warnings: [UNCHECKED] });
    });

    it('is told so without auto-merge too', async () => {
      const { own, simulated } = adopter();
      const r = await wrap(own, false).openChangeRequest({ ...input, expectedVersions: { [APIS]: await current(simulated) } });
      expect(r).toMatchObject({ status: 'opened', warnings: [UNCHECKED] });
      expect(r.autoMerge).toBeUndefined();
    });

    it('that says it honours them is asked', async () => {
      const { own, asked, simulated } = adopter();
      const r = await wrap({ ...own, honoursExpectedVersions: true }, false).openChangeRequest({ ...input, ...auto, expectedVersions: { [APIS]: await current(simulated) } });
      expect(asked).toEqual([true]);
      expect(r.autoMerge).toBe('enabled');
    });

    it('the built-in provider needs no declaration', async () => {
      const simulated = seeded();
      const r = await wrap(simulated, false).openChangeRequest({ ...input, ...auto, expectedVersions: { [APIS]: await current(simulated) } });
      expect(r).toMatchObject({ autoMerge: 'enabled' });
      expect(r.warnings).toBeUndefined();
    });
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
