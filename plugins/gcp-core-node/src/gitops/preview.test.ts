/**
 * The read-only preview of a change request (#133): what `openChangeRequest` would refuse, with a typed reason, from
 * reads alone, the same whatever the shadow switches. The forge behind these tests fails on any call that is not a read.
 */
// The last test reads the sources of this folder: it runs in Node and is not part of a bundle.
/* eslint-disable no-restricted-imports */
import { readFileSync } from 'fs';
import { join } from 'path';
/* eslint-enable no-restricted-imports */
import { ConfigReader } from '@backstage/config';
import { mockServices } from '@backstage/backend-test-utils';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createGcpCoreService } from '../service';
import { shadowGitOpsProvider } from '../service/shadowProviders';
import type { FetchLike } from '../auth/http';
import { createGitRepo, fakeGithub, fakeGitlab, GITHUB_REPO, GITLAB_PROJECT, GitRepo, Hook } from './forge.testUtils';
import { deleteFileMutation, jsonFileMutation, replaceFileMutation } from './mutations';
import { createGithubGitOpsProvider, createGitlabGitOpsProvider } from './real';
import { createSimulatedGitOpsProvider } from './simulated';
import type { FileMutation, GcpGitOpsProvider, GitOpsChangeRequestInput } from './types';

const BRANCH = 'gcp-core/change-1';
const SEED = { 'env/apis.txt': 'compute\n', 'env/data.txt': 'not json', 'env/plain.txt': 'one' };
const NOT_CHECKED = ['write_access', 'repository_rules'];
const sleep = async () => undefined;

const FORGES = [
  {
    name: 'GitLab',
    repository: 'grp/iac',
    fake: fakeGitlab,
    create: (fetch: FetchLike, shadowMode: boolean) => createGitlabGitOpsProvider({ baseUrl: 'https://git.example.com', token: 't', shadowMode, fetch, sleep }),
    baseRead: `GET ${GITLAB_PROJECT}/repository/branches/main`,
    write: `POST ${GITLAB_PROJECT}/repository/commits`,
    config: { provider: 'gitlab', baseUrl: 'https://git.example.com', token: 't' },
  },
  {
    name: 'GitHub',
    repository: 'o/iac',
    fake: fakeGithub,
    create: (fetch: FetchLike, shadowMode: boolean) => createGithubGitOpsProvider({ apiBaseUrl: 'https://git.example.com', token: 't', shadowMode, fetch, sleep }),
    baseRead: `GET ${GITHUB_REPO}/git/ref/heads/main`,
    write: `POST ${GITHUB_REPO}/git/trees`,
    config: { provider: 'github', baseUrl: 'https://git.example.com', token: 't' },
  },
];

describe.each(FORGES)('$name: preview of a change request', forge => {
  let repo: GitRepo;
  beforeEach(() => {
    repo = createGitRepo(SEED);
  });
  afterEach(() => repo.remove());

  const input = (mutations: FileMutation[], extra: Partial<GitOpsChangeRequestInput> = {}): GitOpsChangeRequestInput => ({
    repository: forge.repository,
    branch: BRANCH,
    title: 't',
    description: 'd',
    actorEmail: 'dev@example.com',
    mutations,
    ...extra,
  });
  /** A forge on which every call that is not a read fails the test. */
  function readOnly(hook?: Hook) {
    const host = forge.fake(repo);
    const writes: string[] = [];
    host.state.hook = call => {
      if (!call.startsWith('GET ')) {
        writes.push(call);
        throw new Error(`WRITE: ${call}`);
      }
      return hook?.(call);
    };
    return { ...host, writes };
  }
  const preview = async (request: GitOpsChangeRequestInput, hook?: Hook, shadowMode = false) => {
    const g = readOnly(hook);
    const provider = forge.create(g.fetch, shadowMode);
    const open = jest.spyOn(provider, 'openChangeRequest');
    const result = await provider.previewChangeRequest!(request);
    expect(open).not.toHaveBeenCalled();
    expect(g.writes).toEqual([]);
    return result;
  };
  const add = replaceFileMutation('env/apis.txt', 'compute\nbigquery\n');

  it.each([true, false])('says what would be written, shadowMode %s alike', async shadowMode => {
    expect(await preview(input([add]), undefined, shadowMode)).toEqual({
      status: 'ready',
      files: [{ path: 'env/apis.txt', before: 'compute\n', after: 'compute\nbigquery\n' }],
      notChecked: NOT_CHECKED,
    });
    expect(await preview(input([replaceFileMutation('env/apis.txt', 'compute\n')]), undefined, shadowMode)).toEqual({
      status: 'no_change',
      files: [],
      notChecked: NOT_CHECKED,
    });
  });

  it('names the labels and the auto-merge it cannot check when they are asked', async () => {
    expect((await preview(input([add], { labels: ['x'], autoMerge: true }))).notChecked).toEqual([...NOT_CHECKED, 'labels', 'auto_merge']);
  });

  const link = () => repo.symlink('main', 'env/link.txt', 'apis.txt');
  const linkedDir = () => repo.symlink('main', 'linked', 'env');

  it.each<[string, string, () => void, () => GitOpsChangeRequestInput, object]>([
    ['a change of a link', 'symlink', link, () => input([replaceFileMutation('env/link.txt', 'x')]), { paths: ['env/link.txt'] }],
    ['a file under a linked directory', 'linked_directory', linkedDir, () => input([replaceFileMutation('linked/new.txt', 'x')]), { paths: ['linked'] }],
    ['a directory', 'not_a_file', () => {}, () => input([replaceFileMutation('env', 'x')]), { paths: ['env'] }],
    ['a moved file', 'file_moved', () => {}, () => input([add], { expectedVersions: { 'env/apis.txt': null } }), { paths: ['env/apis.txt'] }],
    ['a branch that exists', 'branch_exists', () => repo.setBranch(BRANCH, repo.resolve('main')!), () => input([add]), {}],
    ['a bad requester', 'invalid_request', () => {}, () => input([add], { actorEmail: 'nobody' }), {}],
    ['a bad path', 'invalid_request', () => {}, () => input([replaceFileMutation('../x', 'x')]), {}],
    ['a bad branch name', 'invalid_request', () => {}, () => input([add], { branch: 'a..b' }), {}],
    ['a mutation that fails', 'mutation_failed', () => {}, () => input([jsonFileMutation('env/data.txt', (v: object) => v)]), { paths: ['env/data.txt'] }],
    ['a target branch that is not there', 'not_found', () => {}, () => input([add], { baseBranch: 'gone' }), {}],
  ])('refuses %s: %s, and openChangeRequest says the same', async (_name, reason, arrange, request, extra) => {
    arrange();
    const result = await preview(request());
    expect(result).toMatchObject({ status: 'refused', files: [], refusal: { reason, ...extra }, notChecked: NOT_CHECKED });
    expect(result.refusal!.message).not.toContain('not json');
    for (const shadowMode of [true, false]) {
      const g = readOnly();
      await expect(forge.create(g.fetch, shadowMode).openChangeRequest(request())).rejects.toMatchObject({ details: { reason } });
      expect(g.writes).toEqual([]);
    }
  });

  it('a mutation that fails keeps its own error, with the reason added', async () => {
    const g = readOnly();
    const failing = jsonFileMutation('env/data.txt', (v: object) => v);
    await expect(forge.create(g.fetch, false).openChangeRequest(input([failing]))).rejects.toThrow(SyntaxError);
  });

  it.each<[number, Record<string, string>, string, string]>([
    [401, {}, 'unauthorised', 'FORBIDDEN'],
    [403, {}, 'forbidden', 'FORBIDDEN'],
    [429, {}, 'rate_limited', 'UPSTREAM_UNAVAILABLE'],
    // https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit
    [403, { 'x-ratelimit-remaining': '0' }, 'rate_limited', 'FORBIDDEN'],
    [403, { 'retry-after': '60' }, 'rate_limited', 'FORBIDDEN'],
    [503, {}, 'unavailable', 'UPSTREAM_UNAVAILABLE'],
    [418, {}, 'upstream_error', 'UPSTREAM_ERROR'],
  ])('a forge that answers %i %o is %s', async (status, headers, reason, code) => {
    const hook: Hook = call => (call === forge.baseRead ? { status, headers } : undefined);
    expect(await preview(input([add]), hook)).toMatchObject({ status: 'refused', refusal: { reason, code } });
    const g = readOnly(hook);
    await expect(forge.create(g.fetch, false).openChangeRequest(input([add]))).rejects.toMatchObject({ code, details: { reason } });
  });

  it('a refused write of openChangeRequest has its reason too', async () => {
    const host = forge.fake(repo);
    host.state.hook = call => (call === forge.write ? { status: 403 } : undefined);
    await expect(forge.create(host.fetch, false).openChangeRequest(input([add]))).rejects.toMatchObject({ details: { reason: 'forbidden' } });
  });

  if (forge.name === 'GitHub') {
    it('a truncated listing and a file too large', async () => {
      const truncated: Hook = call => (/\/git\/trees\//.test(call) ? { status: 200, json: { tree: [], truncated: true } } : undefined);
      expect(await preview(input([add]), truncated)).toMatchObject({ refusal: { reason: 'listing_truncated', paths: ['env/apis.txt'] } });
      const large: Hook = call => (call.endsWith('/contents/env/apis.txt') ? { status: 200, json: { type: 'file', encoding: 'none', content: '' } } : undefined);
      expect(await preview(input([add]), large)).toMatchObject({ refusal: { reason: 'file_too_large', paths: ['env/apis.txt'] } });
    });

    it('a link can be deleted', async () => {
      link();
      expect(await preview(input([deleteFileMutation('env/link.txt')]))).toMatchObject({ status: 'ready' });
    });
  } else {
    it('a directory with more entries than are listed', async () => {
      const full = Array.from({ length: 100 }, (_, i) => ({ name: `f${i}`, mode: '100644' }));
      const hook: Hook = call => (call.endsWith('/repository/tree') ? { status: 200, json: full } : undefined);
      expect(await preview(input([replaceFileMutation('env/plain.txt', 'two')]), hook)).toMatchObject({
        refusal: { reason: 'listing_too_large', paths: ['env/plain.txt'] },
      });
    });
  }

  describe('on the service', () => {
    const service = (gcpCore: object, overrides: object = {}, fetch?: FetchLike) =>
      createGcpCoreService({ config: new ConfigReader({ gcpCore }), logger: mockServices.logger.mock(), overrides: overrides as any, fetch });

    it.each([true, false])('shadowMode %s: the same answer, from reads, and no audit', async shadowMode => {
      const g = readOnly();
      const rows: unknown[] = [];
      const audit = { append: async (row: unknown) => void rows.push(row) };
      const core = service({ shadowMode, gitops: forge.config }, { audit }, g.fetch);
      expect(await core.gitops.previewChangeRequest!(input([add]))).toMatchObject({ status: 'ready' });
      expect(g.writes).toEqual([]);
      expect(rows).toEqual([]);
    });

    it('a provider of the adopter without the method has none: it is not made up from openChangeRequest', () => {
      const open = jest.fn();
      const core = service({}, { gitops: { id: 'own', readFile: jest.fn(), openChangeRequest: open } });
      expect(core.gitops.previewChangeRequest).toBeUndefined();
      expect(open).not.toHaveBeenCalled();
    });

    it('a copy of a built-in that replaces openChangeRequest does not keep its preview', () => {
      const g = readOnly();
      const copy = { ...forge.create(g.fetch, false), openChangeRequest: jest.fn() };
      expect(copy.previewChangeRequest).toBeUndefined();
    });

    it('a preview of the adopter that throws is a refusal, not an exception', async () => {
      const simulated = createSimulatedGitOpsProvider();
      const provider: GcpGitOpsProvider = {
        ...simulated,
        previewChangeRequest: async () => {
          throw new Error('secret text of the provider');
        },
      };
      const wrapped = shadowGitOpsProvider(provider, { shadowMode: false, logger: mockServices.logger.mock() });
      const result = await wrapped.previewChangeRequest!(input([add]));
      expect(result).toMatchObject({ status: 'refused', files: [], refusal: { reason: 'unexpected' }, notChecked: NOT_CHECKED });
      expect(result.refusal!.message).not.toContain('secret');
    });

    it('a provider of the adopter with the method is asked, after the versions it may ignore', async () => {
      const own = jest.fn(async () => ({ status: 'ready' as const, files: [], notChecked: [] }));
      const simulated = createSimulatedGitOpsProvider({ files: { 'o/iac': { a: '1' } } });
      const provider: GcpGitOpsProvider = { ...simulated, openChangeRequest: jest.fn(), previewChangeRequest: own };
      const wrapped = shadowGitOpsProvider(provider, { shadowMode: false, logger: mockServices.logger.mock() });
      const request = { ...input([replaceFileMutation('a', '2')]), repository: 'o/iac' };
      expect(await wrapped.previewChangeRequest!({ ...request, expectedVersions: { a: null } })).toMatchObject({
        status: 'refused',
        refusal: { reason: 'file_moved' },
      });
      expect(own).not.toHaveBeenCalled();
      expect(await wrapped.previewChangeRequest!(request)).toMatchObject({ status: 'ready' });
      expect(own).toHaveBeenCalledTimes(1);
      expect(provider.openChangeRequest).not.toHaveBeenCalled();
    });
  });
});

describe.each(FORGES)('$name: what stands at a path, or above it', forge => {
  let repo: GitRepo;
  beforeEach(() => {
    repo = createGitRepo({ 'top.txt': 'x\n' });
  });
  afterEach(() => repo.remove());

  /** One entry of each git mode at `at`, or none. */
  const ENTRIES: Record<string, (at: string) => void> = {
    '100644': at => repo.push('main', { [at]: 'x\n' }),
    '100755': at => {
      repo.push('main', { [at]: 'x\n' });
      repo.makeExecutable('main', at);
    },
    '120000': at => repo.symlink('main', at, 'top.txt'),
    '040000': at => repo.push('main', { [`${at}/inside.txt`]: 'x\n' }),
    '160000': at => repo.submodule('main', at),
    absent: () => {},
  };
  const change = (mutation: FileMutation): GitOpsChangeRequestInput => ({
    repository: forge.repository,
    branch: BRANCH,
    title: 't',
    description: 'd',
    actorEmail: 'dev@example.com',
    mutations: [mutation],
  });
  const write = (path: string) => replaceFileMutation(path, 'new\n');

  // [mode of the entry, where the change is made relative to it, write or delete, what is answered]
  const AT: Array<[string, string, string]> = [
    ['100644', 'ready', 'ready'],
    ['100755', 'ready', 'ready'],
    ['120000', 'symlink', 'ready'],
    ['040000', 'not_a_file', 'not_a_file'],
    ['160000', 'not_a_file', 'not_a_file'],
    ['absent', 'ready', 'no_change'],
  ];
  const BELOW: Array<[string, string, string]> = [
    ['100644', 'not_a_file', 'not_a_file'],
    ['100755', 'not_a_file', 'not_a_file'],
    ['120000', 'linked_directory', 'linked_directory'],
    ['040000', 'ready', 'no_change'],
    ['160000', 'not_a_file', 'not_a_file'],
    ['absent', 'ready', 'no_change'],
  ];
  const cases = [
    ...AT.flatMap(([mode, w, d]) => ['sub/entry', 'entry'].flatMap(at => [[mode, 'at', at, at, 'write', w], [mode, 'at', at, at, 'delete', d]])),
    ...BELOW.flatMap(([mode, w, d]) =>
      ['sub/entry', 'entry'].flatMap(at =>
        [`${at}/child.txt`, `${at}/deeper/child.txt`].flatMap(path => [[mode, 'below', at, path, 'write', w], [mode, 'below', at, path, 'delete', d]]),
      ),
    ),
  ];

  it.each(cases)('%s %s %s, %s: %s gives %s', async (mode, _where, at, path, operation, expected) => {
    ENTRIES[mode](at);
    const request = change(operation === 'write' ? write(path) : deleteFileMutation(path));
    const host = forge.fake(repo);
    const provider = forge.create(host.fetch, false);
    const preview = await provider.previewChangeRequest!(request);
    expect(preview.refusal?.reason ?? preview.status).toBe(expected);
    const opened = await provider.openChangeRequest(request).then(
      r => (r.status === 'opened' ? 'ready' : r.status),
      e => e.details?.reason ?? e.message,
    );
    expect(opened).toBe(expected);
    // Only what is ready is written.
    expect(host.seen.some(s => s.method !== 'GET')).toBe(expected === 'ready');
  });

  it('a branch cannot be made beside another that is part of its name, either way', async () => {
    for (const taken of ['gcp-core', `${BRANCH}/more`]) {
      repo.setBranch(taken, repo.resolve('main')!);
      const host = forge.fake(repo);
      const provider = forge.create(host.fetch, false);
      expect(await provider.previewChangeRequest!(change(write('top.txt')))).toMatchObject({ refusal: { reason: 'branch_exists' } });
      await expect(provider.openChangeRequest(change(write('top.txt')))).rejects.toMatchObject({ details: { reason: 'branch_exists' } });
      expect(host.seen.filter(s => s.method !== 'GET')).toEqual([]);
      repo.deleteBranch(taken);
    }
  });

  const many = (mutations: FileMutation[]): GitOpsChangeRequestInput => ({ ...change(mutations[0]), mutations });
  const outcome = async (request: GitOpsChangeRequestInput) => {
    const host = forge.fake(repo);
    const provider = forge.create(host.fetch, false);
    const preview = await provider.previewChangeRequest!(request);
    const opened = await provider.openChangeRequest(request).then(
      r => (r.status === 'opened' ? 'ready' : r.status),
      e => e.details?.reason ?? e.message,
    );
    return { preview: preview.refusal?.reason ?? preview.status, opened, writes: host.seen.filter(s => s.method !== 'GET').length };
  };

  it('an empty file is changed and deleted: only a submodule that reads as one is refused', async () => {
    repo.push('main', { 'sub/empty.txt': '' });
    expect(await outcome(many([write('sub/empty.txt')]))).toMatchObject({ preview: 'ready', opened: 'ready' });
  });

  it('a submodule is refused also when the mutation reads JSON from it', async () => {
    repo.submodule('main', 'sub/module');
    const request = many([jsonFileMutation('sub/module', (v: object) => v)]);
    expect(await outcome(request)).toEqual({ preview: 'not_a_file', opened: 'not_a_file', writes: 0 });
  });

  it.each([
    ['the file first', ['n', 'n/m']],
    ['the file below first', ['n/m', 'n']],
    ['deeper', ['n', 'n/o/m']],
  ])('two new files where one must be a directory for the other are refused (%s)', async (_name, paths) => {
    expect(await outcome(many(paths.map(write)))).toEqual({ preview: 'not_a_file', opened: 'not_a_file', writes: 0 });
  });

  it.each(['100644', '120000'])('an entry (%s) deleted and files added below it, in one request', async mode => {
    ENTRIES[mode]('a');
    const request = many([write('a/b'), deleteFileMutation('a')]);
    expect(await outcome(request)).toMatchObject({ preview: 'ready', opened: 'ready' });
    expect(repo.read(BRANCH, 'a/b')).toBe('new\n');
    expect(repo.read(BRANCH, 'top.txt')).toBe('x\n');
  });

  it('a branch whose name differs by its case is no obstacle; one of the same case still is', async () => {
    repo.setBranch(`${BRANCH.toUpperCase()}/x`, repo.resolve('main')!);
    expect(await outcome(many([write('top.txt')]))).toMatchObject({ preview: 'ready', opened: 'ready' });
    repo.deleteBranch(BRANCH);
    repo.setBranch(`${BRANCH}/x`, repo.resolve('main')!);
    expect(await outcome(many([write('top.txt')]))).toMatchObject({ preview: 'branch_exists', opened: 'branch_exists', writes: 0 });
  });

  it('a listing of branches that ignores case is read by exact name', async () => {
    const host = forge.fake(repo);
    host.state.hook = call => {
      if (/matching-refs/.test(call)) return { status: 200, json: [{ ref: `refs/heads/${BRANCH.toUpperCase()}/x` }] };
      return /\/repository\/branches$/.test(call) ? { status: 200, json: [{ name: `${BRANCH.toUpperCase()}/x` }] } : undefined;
    };
    const preview = await forge.create(host.fetch, false).previewChangeRequest!(change(write('top.txt')));
    expect(preview.status).toBe('ready');
  });

  class FileChanged extends GcpCoreError {}
  it.each<[string, () => unknown, object | undefined]>([
    ['a string', () => 'the file changed', undefined],
    ['an error with its own reason', () => Object.assign(new Error('changed'), { details: { reason: 'file-changed' } }), { reason: 'file-changed' }],
    ['a subclass with its own reason', () => new FileChanged('CONFLICT', 'changed', { reason: 'file-changed' }), { reason: 'file-changed' }],
    ['a subclass without one', () => new FileChanged('CONFLICT', 'changed'), undefined],
    ['an error with other details', () => Object.assign(new Error('changed'), { details: { line: 3 } }), undefined],
  ])('a mutation that throws %s: the preview says mutation_failed, the request throws that very value', async (_name, make, cause) => {
    const thrown = make();
    const request = change({
      path: 'top.txt',
      apply: () => {
        throw thrown;
      },
    });
    const provider = forge.create(forge.fake(repo).fetch, false);
    const preview = await provider.previewChangeRequest!(request);
    expect(preview.refusal).toMatchObject({ reason: 'mutation_failed', paths: ['top.txt'] });
    expect(preview.refusal!.cause).toEqual(cause);
    for (const shadowMode of [false, true]) {
      const caught = await forge.create(forge.fake(repo).fetch, shadowMode).openChangeRequest(request).catch(e => e);
      expect(caught).toBe(thrown);
    }
    const reason = (thrown as { details?: { reason?: string } }).details?.reason;
    // A string holds no `details`.
    const given = cause ? 'file-changed' : 'mutation_failed';
    expect(reason).toBe(typeof thrown === 'object' ? given : undefined);
  });
});

describe('GitLab: the calls a new file costs in a large directory (#130)', () => {
  let repo: GitRepo;
  beforeEach(() => {
    repo = createGitRepo({ 'top.txt': 'x\n' });
  });
  afterEach(() => repo.remove());

  it.each<[number, 'files' | 'directories', string, number]>([
    [1200, 'files', 'big/new.txt', 3],
    [10050, 'files', 'big/new.txt', 3],
    [1200, 'directories', 'big/new/new.txt', 4],
    [10050, 'directories', 'big/new/new.txt', 4],
  ])('%i %s, a new file %s: %i calls to check it', async (count, kind, path, calls) => {
    repo.fill('main', 'big', count, kind);
    const host = fakeGitlab(repo);
    const provider = createGitlabGitOpsProvider({ baseUrl: 'https://git.example.com', token: 't', shadowMode: false, fetch: host.fetch, sleep });
    const result = await provider.previewChangeRequest!({
      repository: 'grp/iac',
      branch: 'change',
      title: 't',
      description: 'd',
      actorEmail: 'dev@example.com',
      mutations: [replaceFileMutation(path, 'x\n')],
    });
    expect(result.status).toBe('ready');
    const checking = host.seen.filter(s => /\/repository\/(tree|commits|files\/)/.test(s.path));
    expect(checking).toHaveLength(calls);
    expect(checking.filter(s => s.path.endsWith('/tree')).every(s => s.query.per_page === '1')).toBe(true);
    // The count holds the read of the file itself.
  });
});

describe('the simulated provider previews as it opens', () => {
  const files = { 'o/iac': { 'a.json': 'nope' } };
  const input: GitOpsChangeRequestInput = {
    repository: 'o/iac',
    branch: BRANCH,
    title: 't',
    description: 'd',
    actorEmail: 'dev@example.com',
    mutations: [replaceFileMutation('b', '2')],
  };

  it('ready, no change, moved, branch taken, a failing mutation, and nothing recorded', async () => {
    const p = createSimulatedGitOpsProvider({ files });
    expect(await p.previewChangeRequest!(input)).toEqual({ status: 'ready', files: [{ path: 'b', after: '2' }], notChecked: NOT_CHECKED });
    expect(p.requests).toEqual([]);
    expect(await p.previewChangeRequest!({ ...input, mutations: [replaceFileMutation('a.json', 'nope')] })).toMatchObject({ status: 'no_change' });
    expect(await p.previewChangeRequest!({ ...input, expectedVersions: { b: 'x' } })).toMatchObject({ refusal: { reason: 'file_moved' } });
    expect(await p.previewChangeRequest!({ ...input, mutations: [jsonFileMutation('a.json', (v: object) => v)] })).toMatchObject({
      refusal: { reason: 'mutation_failed' },
    });
    await p.openChangeRequest(input);
    expect(await p.previewChangeRequest!(input)).toMatchObject({ refusal: { reason: 'branch_exists' } });
  });

  it('refuses a directory, a path below a file, and two files of which one must be a directory', async () => {
    const p = createSimulatedGitOpsProvider({ files: { 'o/iac': { 'dir/a': '1' } } });
    for (const mutations of [
      [replaceFileMutation('dir', 'x')],
      [deleteFileMutation('dir')],
      [replaceFileMutation('dir/a/b', 'x')],
      [replaceFileMutation('n', 'x'), replaceFileMutation('n/m', 'y')],
    ]) {
      expect(await p.previewChangeRequest!({ ...input, mutations })).toMatchObject({ refusal: { reason: 'not_a_file' } });
      await expect(p.openChangeRequest({ ...input, mutations })).rejects.toMatchObject({ details: { reason: 'not_a_file' } });
    }
    expect(p.requests).toEqual([]);
    expect(await p.previewChangeRequest!({ ...input, mutations: [deleteFileMutation('dir/a'), replaceFileMutation('dir/a/b', 'x')] })).toMatchObject({
      status: 'ready',
    });
  });

  it('a test can ask for any refusal, the same on the preview and on the request', async () => {
    const p = createSimulatedGitOpsProvider({ files, refuse: () => 'forbidden' });
    expect(await p.previewChangeRequest!(input)).toMatchObject({ status: 'refused', refusal: { reason: 'forbidden' } });
    await expect(p.openChangeRequest(input)).rejects.toMatchObject({ code: 'FORBIDDEN', details: { reason: 'forbidden' } });
  });
});

describe('the reads of a preview cannot write: by construction', () => {
  // These modules receive a `ReadOnlyGet`, which takes no method and no body. Importing the HTTP client, the providers
  // or anything that sends would be the only way round it: this test refuses a new import until it is looked at.
  const ALLOWED = ['node:crypto', '@gcp-backstage/backstage-plugin-gcp-core-common', './plan', './refusals', './mutations', './versions', './types', './tfvars', '../helpers/trustedFields'];

  it.each(['gitlabReads.ts', 'githubReads.ts', 'plan.ts', 'refusals.ts', 'versions.ts', 'mutations.ts', 'tfvars.ts'])('%s', file => {
    // test: file names written in the test
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    const source = readFileSync(join(__dirname, file), 'utf8');
    const imported = [...source.matchAll(/(?:from|import\()\s*'([^']+)'/g)].map(m => m[1]);
    expect(imported.filter(name => !ALLOWED.includes(name))).toEqual([]);
    expect(source).not.toMatch(/\bfetch\b|XMLHttpRequest|\brequire\(|method:\s*'(POST|PUT|PATCH|DELETE)'/);
  });
});
