import { ConfigReader } from '@backstage/config';
import { mockServices } from '@backstage/backend-test-utils';
import type { AuditEntry } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createGcpCoreService } from './index';
import type { FetchLike } from '../auth/http';
import type { AuditLog } from '../helpers/audit';
import { createInMemoryTelemetryRecorder } from '../helpers/telemetry';
import { createSimulatedCloudAssetClient } from '../clients';
import { replaceFileMutation } from '../gitops/mutations';

// Wiring of the default service: what a mutation of createGcpCoreService would silently break.
const b64 = (s: string) => Buffer.from(s).toString('base64');
const fetch: FetchLike = async (u, init) => {
  const url = new URL(u);
  const json = (v: unknown) => ({ status: 200, ok: true, text: async () => JSON.stringify(v) });
  if (url.pathname.endsWith('/repository/branches/main')) return json({ commit: { id: 'head1' } });
  if (url.pathname.includes('/repository/files/')) return json({ content: b64('a = 1\n'), encoding: 'base64', last_commit_id: 'c1' });
  if (url.pathname.endsWith('/git/ref/heads/main')) return json({ object: { sha: 'head1' } });
  if (url.pathname.endsWith('/git/commits/head1')) return json({ tree: { sha: 't0' } });
  if (url.pathname.endsWith('/git/trees/t0')) return json({ tree: [] });
  if (url.pathname.endsWith('/contents/x.tf')) return json({ type: 'file', content: b64('a = 1\n'), encoding: 'base64' });
  if (url.pathname.startsWith('/people/')) return json({ status: 'active' });
  if (init.method === 'POST' && url.pathname.endsWith('/merge_requests')) return json({ iid: 3, web_url: 'https://gitlab.example.com/g/r/-/merge_requests/3' });
  if (init.method === 'POST') return json({});
  return { status: 404, ok: false, text: async () => '' };
};
const memoryAudit = () => {
  const rows: AuditEntry[] = [];
  return { rows, audit: { append: async (e: AuditEntry) => void rows.push(e) } as unknown as AuditLog };
};
const build = (gcpCore: object, overrides: object = {}) =>
  createGcpCoreService({ config: new ConfigReader({ gcpCore }), logger: mockServices.logger.mock(), overrides: overrides as any, fetch });
const change = { repository: 'g/r', branch: 'b', title: 't', description: 'd', actorEmail: 'u@example.com', mutations: [replaceFileMutation('x.tf', 'a = 2\n')] };

describe('gcp-iam: catalog groups are not trusted unless configured', () => {
  // Number of demo-payments-dev in the simulated inventory.
  const PAYMENTS_DEV = String(100000000001);
  const policies = [
    {
      resource: `//cloudresourcemanager.googleapis.com/projects/${PAYMENTS_DEV}`,
      assetType: 'cloudresourcemanager.googleapis.com/Project',
      project: `projects/${PAYMENTS_DEV}`,
      bindings: [{ role: 'roles/editor', members: ['group:team@example.com'] }],
    },
  ];
  const resolver = (trust?: boolean) =>
    build(
      { accessResolver: { mode: 'gcp-iam', gcpIam: { searchScope: 'organizations/ORG_ID', expandGroups: false }, ...(trust === undefined ? {} : { trustCatalogGroups: trust }) } },
      { clients: { cloudAsset: createSimulatedCloudAssetClient({ policies }) } },
    ).projects;

  it('by default a group e-mail from the caller gives nothing', async () => {
    expect(await resolver().listUserProjects('dev@example.com', ['team@example.com'])).toEqual([]);
    expect(await resolver(false).listUserProjects('dev@example.com', ['team@example.com'])).toEqual([]);
  });

  it('trustCatalogGroups: true counts it', async () => {
    expect((await resolver(true).listUserProjects('dev@example.com', ['team@example.com'])).map(p => p.projectId)).toEqual(['demo-payments-dev']);
  });
});

describe('built-in GitOps providers go through the audited boundary', () => {
  it.each([
    ['gitlab', { provider: 'gitlab', baseUrl: 'https://gitlab.example.com', token: 't', defaultBranch: 'main' }],
    ['github', { provider: 'github', token: 't', defaultBranch: 'main' }],
  ])('%s: the shadow skip is audited', async (_id, gitops) => {
    const { rows, audit } = memoryAudit();
    const core = build({ gitops }, { audit });
    expect((await core.gitops.openChangeRequest(change)).status).toBe('shadow_skip');
    expect(rows).toEqual([expect.objectContaining({ action: 'gcpcore.gitops.change_request.open', dryRun: true })]);
  });

  it('gitlab: an opened merge request is audited as executed', async () => {
    const { rows, audit } = memoryAudit();
    const core = build({ shadowMode: false, gitops: { provider: 'gitlab', baseUrl: 'https://gitlab.example.com', token: 't', defaultBranch: 'main' } }, { audit });
    expect((await core.gitops.openChangeRequest(change)).status).toBe('opened');
    expect(rows).toEqual([expect.objectContaining({ dryRun: false, details: expect.objectContaining({ outcome: 'executed' }) })]);
  });
});

describe('the exposed GitOps provider says whether it honours expectedVersions (#117)', () => {
  const own = (extra: object) => ({ id: 'own', readFile: jest.fn(), openChangeRequest: jest.fn(), ...extra });
  it.each<[string, object, object, boolean]>([
    ['the simulated provider', {}, {}, true],
    ['the built-in GitLab provider', { gitops: { provider: 'gitlab', baseUrl: 'https://gitlab.example.com', token: 't' } }, {}, true],
    ['the built-in GitHub provider', { gitops: { provider: 'github', token: 't' } }, {}, true],
    ["an adopter's provider that declares it", {}, { gitops: own({ honoursExpectedVersions: true }) }, true],
    ["an adopter's provider that does not", {}, { gitops: own({}) }, false],
    ["an adopter's provider that says no", {}, { gitops: own({ honoursExpectedVersions: false }) }, false],
  ])('%s', (_name, gcpCore, overrides, honours) => {
    expect(build(gcpCore, overrides).gitops.honoursExpectedVersions).toBe(honours);
  });
});

describe('every built-in outbound client records telemetry', () => {
  it('GitLab, GitHub and the http directory', async () => {
    for (const [gcpCore, call, target] of [
      [{ gitops: { provider: 'gitlab', baseUrl: 'https://gitlab.example.com', token: 't', defaultBranch: 'main' } }, (c: any) => c.gitops.readFile('g/r', 'x.tf'), 'gitlab'],
      [{ gitops: { provider: 'github', token: 't', defaultBranch: 'main' } }, (c: any) => c.gitops.readFile('o/r', 'x.tf'), 'github'],
      [{ directory: { mode: 'http', http: { url: 'https://hr.example.com/people/{email}', token: 't', fields: { active: 'status' } } } }, (c: any) => c.directory.getAccount('a@example.com'), 'directory'],
    ] as const) {
      const telemetry = createInMemoryTelemetryRecorder();
      const core = build(gcpCore, { telemetry });
      await call(core);
      expect(telemetry.events.map(e => e.target)).toEqual([target]);
    }
  });
});

describe('telemetry of the OAuth2 token call and of SMTP sends', () => {
  it('the directory token request and the lookup are both recorded', async () => {
    const telemetry = createInMemoryTelemetryRecorder();
    const tokenFetch: FetchLike = async u =>
      u.includes('/token') ? { status: 200, ok: true, text: async () => '{"access_token":"a","expires_in":3600}' } : fetch(u, { method: 'GET', headers: {} });
    const core = createGcpCoreService({
      config: new ConfigReader({
        gcpCore: { directory: { mode: 'http', http: { url: 'https://hr.example.com/people/{email}', authType: 'oauth2-client-credentials', tokenUrl: 'https://idp.example.com/token', clientId: 'c', clientSecret: 's', fields: { active: 'status' } } } },
      }),
      logger: mockServices.logger.mock(),
      overrides: { telemetry },
      fetch: tokenFetch,
    });
    await core.directory.getAccount('a@example.com');
    expect(telemetry.events.map(e => [e.target, e.operation])).toEqual([
      ['directory', 'oauth2.token'],
      ['directory', 'people.get'],
    ]);
  });

  it('an SMTP send is recorded, ok or error', async () => {
    const telemetry = createInMemoryTelemetryRecorder();
    let fail = false;
    const sendMail = async () => (fail ? Promise.reject(new Error('550')) : undefined);
    const core = build({ shadowMode: false, notifications: { mode: 'smtp', smtp: { from: 'b@example.com' } } }, { telemetry, smtpTransport: { sendMail } });
    await core.notifications.send({ to: ['a@example.com'], subject: 's', text: 't' });
    fail = true;
    await core.notifications.send({ to: ['a@example.com'], subject: 's', text: 't' });
    expect(telemetry.events.map(e => [e.target, e.operation, e.outcome])).toEqual([
      ['smtp', 'mail.send', 'ok'],
      ['smtp', 'mail.send', 'error'],
    ]);
  });
});

describe('telemetry retention', () => {
  afterEach(() => jest.useRealTimers());

  it('the service purges the recorder every 6 hours', () => {
    jest.useFakeTimers();
    const telemetry = { ...createInMemoryTelemetryRecorder(), purge: jest.fn(async () => 0) };
    build({}, { telemetry });
    jest.advanceTimersByTime(6 * 3600_000 - 1);
    expect(telemetry.purge).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(telemetry.purge).toHaveBeenCalledTimes(1);
  });
});
