/**
 * Shared contract suite: every provider of a kind, simulated twin and real implementations (against a fake server),
 * keeps the same promises, so a plugin tested against the simulator behaves the same in production.
 */
import { mockServices } from '@backstage/backend-test-utils';
import type { ItsmRecordInput } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { FetchLike } from '../auth/http';
import { fakeLdap, FakeLdap, testCertificate } from '../__testUtils__/fakeLdap';
import { fakeWorkspace } from '../__testUtils__/fakeWorkspace';
import { createSimulatedAuth } from '../auth/adc';
import { createCatalogDirectoryProvider, createGoogleWorkspaceDirectoryProvider, createHttpDirectoryProvider, createLdapDirectoryProvider, createSimulatedDirectoryProvider, DirectoryProvider } from '../directory';
import { createGithubGitOpsProvider, createGitlabGitOpsProvider, createSimulatedGitOpsProvider, GcpGitOpsProvider } from '../gitops';
import { replaceFileMutation } from '../gitops/mutations';
import {
  createGithubIssueItsmHook,
  createGitlabIssueItsmHook,
  createJiraItsmHook,
  createLogItsmHook,
  createSimulatedItsmHook,
  createWebhookItsmHook,
  GcpItsmHook,
} from '../itsm';
import { createBackstageNotificationProvider, createLogNotificationProvider, createSimulatedNotificationProvider, createSmtpNotificationProvider, NotificationProvider } from '../notify';

type Reply = { status: number; json?: unknown };
const fakeFetch = (reply: (method: string, url: URL) => Reply | undefined): FetchLike => async (u, init) => {
  const r = reply(init.method, new URL(u)) ?? { status: 404 };
  const text = r.json === undefined ? '' : JSON.stringify(r.json);
  return { status: r.status, ok: r.status < 300, text: async () => text };
};
const ok = (json: unknown = {}) => () => ({ status: 201, json });
const down = () => ({ status: 503 });
const b64 = (s: string) => Buffer.from(s).toString('base64');
const sleep = async () => undefined;

const itsmInput: ItsmRecordInput = { plugin: 'p', action: 'a', actorEmail: 'dev@example.com', projectId: 'demo-a', summary: 's', details: { k: 'v' } };

describe('contract: ITSM hooks never throw and report a known status', () => {
  const hooks: Array<[string, (f: FetchLike) => GcpItsmHook]> = [
    ['simulated', () => createSimulatedItsmHook()],
    ['log', () => createLogItsmHook(mockServices.logger.mock())],
    ['jira-dc', fetch => createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'K', authType: 'bearer', token: 't', fetch, sleep })],
    ['jira-cloud', fetch => createJiraItsmHook({ flavor: 'cloud', baseUrl: 'https://jira.example.com', projectKey: 'K', authType: 'basic', email: 'b@example.com', token: 't', fetch, sleep })],
    ['gitlab-issue', fetch => createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't', fetch, sleep })],
    ['github-issue', fetch => createGithubIssueItsmHook({ repository: 'o/r', token: 't', fetch, sleep })],
    ['webhook', fetch => createWebhookItsmHook({ url: 'https://hooks.example.com/x', fetch, sleep })],
  ];
  it.each(hooks)('%s', async (_name, build) => {
    const good = await build(fakeFetch(ok({ key: 'K-1', iid: 1, number: 1, web_url: 'https://x.example.com', html_url: 'https://x.example.com' }))).recordEvent(itsmInput);
    expect(['recorded', 'skipped']).toContain(good.status);
    const bad = await build(fakeFetch(down)).recordEvent(itsmInput);
    expect(['recorded', 'skipped', 'failed']).toContain(bad.status);
    expect(JSON.stringify(bad)).not.toMatch(/dev@example.com|"k"/);
  });
});

describe('contract: notification providers never throw and name themselves', () => {
  const providers: Array<[string, (fail: boolean) => NotificationProvider]> = [
    ['simulated', () => createSimulatedNotificationProvider()],
    ['log', () => createLogNotificationProvider(mockServices.logger.mock())],
    ['smtp', fail => createSmtpNotificationProvider({ from: 'b@example.com', transport: { sendMail: async () => (fail ? Promise.reject(new Error('x')) : undefined) } })],
    [
      'backstage-notifications',
      fail =>
        createBackstageNotificationProvider({
          sink: () => ({ send: async () => (fail ? Promise.reject(new Error('x')) : undefined) }),
          users: { findUsersByEmail: async () => [{ metadata: { name: 'a' }, spec: { profile: { email: 'a@example.com' } } }] },
        }),
    ],
  ];
  it.each(providers)('%s', async (_name, build) => {
    const msg = { to: ['a@example.com'], subject: 's', text: 't' };
    const p = build(false);
    const r = await p.send(msg);
    expect(r.provider).toBe(p.id);
    expect(['sent', 'skipped']).toContain(r.status);
    expect(['sent', 'skipped', 'failed']).toContain((await build(true).send(msg)).status);
  });
  it.each(providers)('%s: a skip always says why; nobody to reach is no-recipient (log mode: log-only)', async (name, build) => {
    const r = await build(false).send({ to: [], subject: 's', text: 't' });
    expect(r).toMatchObject({ status: 'skipped', reason: name === 'log' ? 'log-only' : 'no-recipient' });
  });
});

describe('contract: directories normalise e-mails and never call an unknown person inactive', () => {
  const alice = { name: 'Alice', status: 'ACTIVE' };
  const certificate = testCertificate();
  let ldap: FakeLdap;
  beforeAll(async () => {
    ldap = await fakeLdap({ certificate, entries: [{ dn: 'uid=alice,dc=example,dc=com', mail: 'alice@example.com' }] });
  });
  afterAll(() => ldap.close());
  const dirs: Array<[string, () => DirectoryProvider]> = [
    [
      'ldap',
      () => createLdapDirectoryProvider({ url: ldap.url, ca: certificate.cert, bindDn: 'cn=r', bindPassword: 'p', baseDn: 'dc=example,dc=com' }),
    ],
    ['simulated', () => createSimulatedDirectoryProvider()],
    [
      'http',
      () =>
        createHttpDirectoryProvider({
          url: 'https://hr.example.com/p/{email}',
          authType: 'bearer',
          token: 't',
          fields: { active: 'status', activeValues: ['ACTIVE'], displayName: 'name' },
          fetch: fakeFetch((_m, url) => (decodeURIComponent(url.pathname) === '/p/alice@example.com' ? { status: 200, json: alice } : undefined)),
        }),
    ],
    [
      'google-workspace',
      () =>
        createGoogleWorkspaceDirectoryProvider({
          customerId: 'C000000',
          domains: ['example.com'],
          auth: createSimulatedAuth(),
          fetch: fakeWorkspace({ users: [{ primaryEmail: 'alice@example.com', suspended: false }] }).fetch,
        }),
    ],
    ['catalog', () => createCatalogDirectoryProvider({ findUsersByEmail: async e => (e.includes('alice@example.com') ? [{ metadata: { name: 'alice' }, spec: { profile: { email: 'Alice@example.com' } } }] : []) })],
  ];
  it.each(dirs)('%s', async (_name, build) => {
    const d = build();
    expect((await d.getAccount('ALICE@example.com'))?.email).toBe('alice@example.com');
    expect(await d.getActivity('Alice@example.com')).toBe('active');
    expect(await d.getAccount('nobody@example.com')).toBeUndefined();
    expect(await d.getActivity('nobody@example.com')).toBe('unknown');
    expect([...(await d.getAccounts(['ALICE@example.com', 'nobody@example.com'])).keys()]).toEqual(['alice@example.com']);
  });
});

describe('contract: GitOps providers read with a version and plan before writing', () => {
  const content = 'a = 1\n';
  const gitlab = (m: string, url: URL): Reply | undefined => {
    if (m === 'GET' && url.pathname === '/api/v4/projects/g%2Fr/repository/branches/main') return { status: 200, json: { commit: { id: 'h1' } } };
    if (m === 'GET' && url.pathname === '/api/v4/projects/g%2Fr/repository/files/main.tf') return { status: 200, json: { content: b64(content), encoding: 'base64', last_commit_id: 'c1' } };
    return undefined;
  };
  const github = (m: string, url: URL): Reply | undefined => {
    if (m === 'GET' && url.pathname === '/repos/g/r/git/ref/heads/main') return { status: 200, json: { object: { sha: 'h1' } } };
    if (m === 'GET' && url.pathname === '/repos/g/r/contents/main.tf') return { status: 200, json: { type: 'file', content: b64(content), encoding: 'base64' } };
    if (m === 'GET' && url.pathname === '/repos/g/r/commits') return { status: 200, json: [{ sha: 'c1' }] };
    // The preview of a change reads the mode of the file it changes, so that it announces a symbolic link.
    if (m === 'GET' && url.pathname === '/repos/g/r/git/commits/h1') return { status: 200, json: { tree: { sha: 't1' } } };
    if (m === 'GET' && url.pathname === '/repos/g/r/git/trees/t1') return { status: 200, json: { tree: [{ path: 'main.tf', mode: '100644' }] } };
    return undefined;
  };
  const providers: Array<[string, () => GcpGitOpsProvider]> = [
    ['simulated', () => createSimulatedGitOpsProvider({ files: { 'g/r': { 'main.tf': content } }, shadowMode: true })],
    ['gitlab', () => createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', defaultBranch: 'main', shadowMode: true, fetch: fakeFetch(gitlab) })],
    ['github', () => createGithubGitOpsProvider({ token: 't', defaultBranch: 'main', shadowMode: true, fetch: fakeFetch(github) })],
  ];
  it.each(providers)('%s', async (_name, build) => {
    const g = build();
    expect(await g.readFile('g/r', 'main.tf')).toBe(content);
    expect((await g.readFileVersion('g/r', 'main.tf'))?.commitSha).toMatch(/\S/);
    expect(await g.readFile('g/r', 'none.tf')).toBeUndefined();
    const base = { repository: 'g/r', branch: 'b', title: 't', description: 'd', actorEmail: 'dev@example.com' };
    expect((await g.openChangeRequest({ ...base, mutations: [replaceFileMutation('main.tf', content)] })).status).toBe('no_change');
    expect(await g.openChangeRequest({ ...base, mutations: [replaceFileMutation('main.tf', 'a = 2\n')] })).toEqual({
      status: 'shadow_skip',
      files: [{ path: 'main.tf', before: content, after: 'a = 2\n' }],
    });
  });
});
