import { ConfigReader } from '@backstage/config';
import { createBackendPlugin, coreServices } from '@backstage/backend-plugin-api';
import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import {
  attachGcpCoreNotificationService,
  createGcpCoreService,
  gcpCoreServiceFactory,
  gcpCoreServiceRef,
  GcpCoreService,
  readGcpCoreSettings,
} from './index';
import { resolverFromLister } from '../projects';
import { replaceFileMutation } from '../gitops';
import { createInMemoryTelemetryRecorder } from '../helpers/telemetry';
import { createSimulatedAuth } from '../auth/adc';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';

describe('readGcpCoreSettings', () => {
  it('defaults to simulators, shadow mode on, 300 s cache', () => {
    const s = readGcpCoreSettings(new ConfigReader({}));
    expect(s).toMatchObject({
      shadowMode: true,
      clientsMode: 'simulated',
      accessResolver: { mode: 'simulated', cacheTtlSeconds: 300, compositeOf: [] },
      itsmMode: 'log',
      gitopsProvider: 'simulated',
      directoryMode: 'simulated',
      notificationsMode: 'log',
    });
    expect(s.defaulted).toHaveLength(6);
  });

  it('refuses defaulted modes in production but accepts explicit simulators', () => {
    expect(() => readGcpCoreSettings(new ConfigReader({}), { nodeEnv: 'production' })).toThrow(/explicitly in production/);
    const explicit = {
      gcpCore: {
        clients: { mode: 'simulated' },
        accessResolver: { mode: 'simulated' },
        itsm: { mode: 'log' },
        gitops: { provider: 'simulated' },
        directory: { mode: 'simulated' },
        notifications: { mode: 'log' },
      },
    };
    expect(readGcpCoreSettings(new ConfigReader(explicit), { nodeEnv: 'production' }).defaulted).toEqual([]);
  });

  it('rejects unknown modes and an empty composite', () => {
    expect(() => readGcpCoreSettings(new ConfigReader({ gcpCore: { itsm: { mode: 'jira' } } }))).toThrow(/itsm.mode/);
    expect(() => readGcpCoreSettings(new ConfigReader({ gcpCore: { accessResolver: { mode: 'composite' } } }))).toThrow(/compositeOf/);
    expect(() =>
      readGcpCoreSettings(new ConfigReader({ gcpCore: { accessResolver: { mode: 'composite', compositeOf: ['composite'] } } })),
    ).toThrow(/compositeOf/);
  });
});

describe('createGcpCoreService', () => {
  it('builds a fully simulated service, scope-guarded and cached', async () => {
    const core = createGcpCoreService({
      config: new ConfigReader({ gcpCore: { scopeFolders: ['folders/1002'], quotaProject: 'QUOTA_PROJECT' } }),
      logger: mockServices.logger.mock(),
    });
    expect(core.auth.mode).toBe('simulated');
    expect(core.auth.quotaProject).toBe('QUOTA_PROJECT');
    const projects = await core.projects.listUserProjects('u@example.com', []);
    expect(projects.map(p => p.projectId)).toEqual(['demo-payments-prd', 'demo-search-prd', 'demo-shared-prd']);
    expect(core.scope.isInScope({ projectId: 'demo-search-dev', folderId: 'folders/1001' })).toBe(false);
    expect((await core.itsm.recordEvent({ plugin: 'p', action: 'a', actorEmail: 'u@example.com', projectId: 'x', summary: 's', details: {} })).status).toBe('skipped');
  });

  it('accepts overrides and still applies scope and cache', async () => {
    let calls = 0;
    const custom = resolverFromLister('internal-cmdb', async () => {
      calls++;
      return [
        { projectId: 'in', folderId: 'folders/9', displayName: 'in', labels: {}, accessLevel: 'configure', accessSource: 'cmdb' },
        { projectId: 'out', folderId: 'folders/8', displayName: 'out', labels: {}, accessLevel: 'configure', accessSource: 'cmdb' },
      ];
    });
    const core = createGcpCoreService({
      config: new ConfigReader({ gcpCore: { scopeFolders: ['9'] } }),
      logger: mockServices.logger.mock(),
      overrides: { projects: custom },
    });
    expect((await core.projects.listUserProjects('u@example.com', [])).map(p => p.projectId)).toEqual(['in']);
    await core.projects.checkProjectAccess('u@example.com', [], 'in', 'configure');
    expect(calls).toBe(1);
  });

  it('Jira Cloud needs the account e-mail of its basic auth', () => {
    expect(() =>
      createGcpCoreService({
        config: new ConfigReader({ gcpCore: { itsm: { mode: 'jira-cloud', jira: { baseUrl: 'https://jira.example.com', projectKey: 'K', token: 't' } } } }),
        logger: mockServices.logger.mock(),
      }),
    ).toThrow(/gcpCore.itsm.jira.email is required/);
  });

  it('warns when the webhook is unsigned', () => {
    const logger = mockServices.logger.mock();
    createGcpCoreService({ config: new ConfigReader({ gcpCore: { itsm: { mode: 'webhook', webhook: { url: 'https://hooks.example.com/x' } } } }), logger });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unsigned'));
  });

  it.each([
    ['catalog.othersLevel', { mode: 'backstage-catalog', catalog: { othersLevel: 'admin' } }],
    ['catalog.ownerLevel', { mode: 'backstage-catalog', catalog: { ownerLevel: 'owner' } }],
    ['groupPattern.mappings[0].level', { mode: 'cloud-identity-group', groupPattern: { mappings: [{ group: 'g@example.com', level: 'Admin', projects: ['p'] }] } }],
  ])('refuses an unknown access level in %s at start', (key, accessResolver) => {
    expect(() => createGcpCoreService({ config: new ConfigReader({ gcpCore: { accessResolver } }), logger: mockServices.logger.mock() })).toThrow(
      // test: key comes from the table of the test, escaped
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
      new RegExp(key.replace(/[.[\]]/g, '\\$&')),
    );
  });

  it('names the missing key of a selected mode', () => {
    expect(() =>
      createGcpCoreService({
        config: new ConfigReader({ gcpCore: { itsm: { mode: 'jira-cloud' } } }),
        logger: mockServices.logger.mock(),
      }),
    ).toThrow(/gcpCore.itsm.jira.baseUrl is required/);
  });
});

describe('gcpCoreServiceRef', () => {
  async function capture(features: any[] = []) {
    const seen: GcpCoreService[] = [];
    const plugin = (pluginId: string) =>
      createBackendPlugin({
        pluginId,
        register(env) {
          env.registerInit({
            deps: { gcpCore: gcpCoreServiceRef, logger: coreServices.logger },
            async init({ gcpCore }) {
              seen.push(gcpCore);
            },
          });
        },
      });
    await startTestBackend({ features: [plugin('one'), plugin('two'), ...features] });
    return seen;
  }

  it('is injectable through its default factory, one shared instance per backend', async () => {
    const seen = await capture();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0].settings.shadowMode).toBe(true);
  });

  it('can be replaced with gcpCoreServiceFactory({ overrides })', async () => {
    const itsm = { id: 'custom', recordEvent: async () => ({ status: 'recorded' as const, ticketKey: 'X-1' }) };
    const seen = await capture([gcpCoreServiceFactory({ overrides: { itsm } })]);
    expect(seen[0].itsm.id).toBe('custom');
  });
});

describe('real modes (LOT-002)', () => {
  const build = (gcpCore: object) => createGcpCoreService({ config: new ConfigReader({ gcpCore }), logger: mockServices.logger.mock() });

  it('google clients mode builds the REST clients and the Resource Manager inventory without any network call', () => {
    const core = build({ clients: { mode: 'google' }, quotaProject: 'QUOTA_PROJECT' });
    expect(core.auth.mode).toBe('adc');
    expect(core.inventory.id).toBe('resource-manager');
    expect(typeof core.clients.bigQuery.query).toBe('function');
  });

  it('gcp-iam needs a search scope', () => {
    expect(() => build({ accessResolver: { mode: 'gcp-iam' } })).toThrow(/searchScope is required/);
    expect(build({ accessResolver: { mode: 'gcp-iam', gcpIam: { searchScope: 'organizations/ORG_ID' } } }).projects.id).toContain('gcp-iam');
  });

  it('cloud-identity-group reads patterns and mappings from config', async () => {
    const untrusted = build({ accessResolver: { mode: 'cloud-identity-group', groupPattern: { configurePattern: 'gcp-{project}-admins@example.com' } } });
    expect(await untrusted.projects.listUserProjects('u@example.com', ['gcp-demo-search-dev-admins@example.com'])).toEqual([]);
    const core = build({
      accessResolver: {
        mode: 'cloud-identity-group',
        trustCatalogGroups: true,
        groupPattern: {
          configurePattern: 'gcp-{project}-admins@example.com',
          mappings: [{ group: 'readers@example.com', level: 'read', folders: ['folders/1000'] }],
        },
      },
    });
    const out = await core.projects.listUserProjects('u@example.com', ['gcp-demo-search-dev-admins@example.com', 'readers@example.com']);
    expect(out).toHaveLength(6);
    expect(out.find(p => p.projectId === 'demo-search-dev')!.accessLevel).toBe('configure');
  });

  it('groupPattern.enabled false switches the patterns off but keeps the mappings', async () => {
    const core = build({
      accessResolver: {
        mode: 'cloud-identity-group',
        trustCatalogGroups: true,
        groupPattern: {
          enabled: false,
          configurePattern: 'gcp-{project}-admins@example.com',
          mappings: [{ group: 'readers@example.com', level: 'read', projects: ['demo-search-dev'] }],
        },
      },
    });
    const out = await core.projects.listUserProjects('u@example.com', ['gcp-demo-search-dev-admins@example.com', 'readers@example.com']);
    expect(out.map(p => [p.projectId, p.accessLevel])).toEqual([['demo-search-dev', 'read']]);
  });

  it('a composite of real and simulated resolvers is built from config', () => {
    const core = build({ accessResolver: { mode: 'composite', compositeOf: ['backstage-catalog', 'simulated'] } });
    expect(core.projects.id).toContain('composite');
  });

  it('backstage-catalog reads the catalog attached by the first plugin', async () => {
    const seen: GcpCoreService[] = [];
    await startTestBackend({
      features: [
        mockServices.rootConfig.factory({ data: { gcpCore: { accessResolver: { mode: 'backstage-catalog', catalog: { kinds: ['Component'], ownerLevel: 'configure' } } } } }),
        catalogServiceMock.factory({
          entities: [
            {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'Component',
              metadata: { name: 'pay', annotations: { 'gcp.cloud.google.com/project-id': 'demo-payments-dev' } },
              spec: { owner: 'team-payments', type: 'service', lifecycle: 'production' },
            },
          ],
        }),
        createBackendPlugin({
          pluginId: 'one',
          register(env) {
            env.registerInit({ deps: { gcpCore: gcpCoreServiceRef }, async init({ gcpCore }) { seen.push(gcpCore); } });
          },
        }),
      ],
    });
    const out = await seen[0].projects.listUserProjects('dev@example.com', ['group:default/team-payments']);
    expect(out.map(p => [p.projectId, p.accessLevel, p.displayName])).toEqual([['demo-payments-dev', 'configure', 'Payments (dev)']]);
  });

  it('without an attached catalog the catalog resolver is UPSTREAM_UNAVAILABLE', async () => {
    const core = build({ accessResolver: { mode: 'backstage-catalog' } });
    await expect(core.projects.listUserProjects('u@example.com', ['group:default/x'])).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
  });
});

describe('boolean keys from environment substitution', () => {
  it('shadowMode "false" turns it off; a malformed value fails at start instead of defaulting', () => {
    const read = (v: string) => readGcpCoreSettings(new ConfigReader({ gcpCore: { shadowMode: v } }));
    expect(read('false').shadowMode).toBe(false);
    expect(read('true').shadowMode).toBe(true);
    expect(() => read('${SHADOW_MODE}')).toThrow();
    expect(() => read('maybe')).toThrow();
  });
});

describe('integrations (LOT-003)', () => {
  const build = (gcpCore: object, overrides = {}) =>
    createGcpCoreService({ config: new ConfigReader({ gcpCore }), logger: mockServices.logger.mock(), overrides });
  const itsmInput = { plugin: 'p', action: 'a', actorEmail: 'u@example.com', projectId: 'demo-a', summary: 's', details: {} };

  it('builds every real mode from configuration', () => {
    const core = build({
      shadowMode: false,
      itsm: { mode: 'github-issue', github: { repository: 'o/r', token: 't' } },
      gitops: { provider: 'gitlab', baseUrl: 'https://gitlab.example.com', token: 't' },
      directory: { mode: 'http', http: { url: 'https://hr.example.com/p/{email}', authType: 'oauth2-client-credentials', tokenUrl: 'https://idp.example.com/t', clientId: 'a', clientSecret: 'b' } },
      notifications: { mode: 'backstage-notifications' },
    });
    expect([core.itsm.id, core.gitops.id, core.directory.id, core.notifications.id]).toEqual(['github-issue', 'gitlab', 'http', 'backstage-notifications']);
  });

  it.each([
    ['jira-dc', { mode: 'jira-dc', jira: { baseUrl: 'https://jira.example.com', projectKey: 'K', token: 't' } }],
    ['gitlab-issue', { mode: 'gitlab-issue', gitlab: { baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't' } }],
    ['github-issue', { mode: 'github-issue', github: { repository: 'o/r', token: 't' } }],
  ])('gcpCore.referencePrefixes reaches the %s ITSM hook', async (_mode, itsm) => {
    const bodies: string[] = [];
    const fetch = async (_url: string | URL, init?: { body?: unknown }) => {
      bodies.push(String(init?.body ?? ''));
      const created = { number: 1, html_url: 'https://forge.example.com/o/r/issues/1', iid: 1, web_url: 'https://forge.example.com/g/p/-/issues/1', id: '1', key: 'K-1' };
      return new Response(JSON.stringify(created), { status: 201, headers: { 'content-type': 'application/json' } });
    };
    const core = createGcpCoreService({
      config: new ConfigReader({ gcpCore: { shadowMode: false, referencePrefixes: ['OPS'], itsm } }),
      logger: mockServices.logger.mock(),
      fetch: fetch as any,
    });
    await core.itsm.recordEvent({ ...itsmInput, actorEmail: 'ops-12@example.com' }).catch(() => undefined);
    expect(bodies.join('')).toContain('ops-\u200B12@example.com');
    expect(bodies.join('')).not.toContain('ops-12@example.com');
  });

  it.each(['github', 'gitlab'])('gcpCore.referencePrefixes reaches the %s GitOps provider', async provider => {
    const bodies: string[] = [];
    // Every forge call answers with the fields either forge reads; a file or new-branch read answers "not found".
    const forge = { default_branch: 'main', object: { sha: 's1' }, tree: { sha: 't1' }, sha: 's2', commit: { id: 's1' }, id: 'c1', number: 1, iid: 1, html_url: 'https://forge.example.com/1', web_url: 'https://forge.example.com/1' };
    const fetch = async (url: string | URL, init?: { method?: string; body?: unknown }) => {
      bodies.push(String(init?.body ?? ''));
      // The listing of a tree, asked for to see what stands at a new path.
      if (String(url).includes('/git/trees/') && (init?.method ?? 'GET') === 'GET') {
        return new Response('{"tree":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const read = (init?.method ?? 'GET') === 'GET' && /\/(?:contents|repository\/files)\/|\/repository\/tree\?|\/(?:branches|heads)\/new$/.test(String(url));
      return new Response(read ? '{}' : JSON.stringify(forge), { status: read ? 404 : 201, headers: { 'content-type': 'application/json' } });
    };
    const core = createGcpCoreService({
      config: new ConfigReader({
        gcpCore: { shadowMode: false, referencePrefixes: ['OPS'], gitops: { provider, baseUrl: 'https://forge.example.com', token: 't' } },
      }),
      logger: mockServices.logger.mock(),
      fetch: fetch as any,
    });
    const input = { repository: 'o/iac', branch: 'new', title: 't', description: 'd', actorEmail: 'ops-12@example.com', mutations: [replaceFileMutation('a.txt', 'a')] };
    await core.gitops.openChangeRequest(input);
    expect(bodies.join('')).toContain('ops-\u200B12@example.com');
    expect(bodies.join('')).not.toContain('ops-12@example.com');
  });

  it('an invalid gcpCore.referencePrefixes entry refuses to start', () => {
    expect(() => build({ referencePrefixes: ['a b'] })).toThrow(/referencePrefixes/);
  });

  it('a real ITSM hook records nothing in shadow mode', async () => {
    const core = build({ itsm: { mode: 'webhook', webhook: { url: 'https://hooks.example.com/x' } } });
    expect(await core.itsm.recordEvent(itsmInput)).toEqual({ status: 'skipped' });
  });

  it('smtp without a host or an injected transport refuses to start', async () => {
    expect(() => build({ notifications: { mode: 'smtp', smtp: { from: 'b@example.com' } } })).toThrow(/overrides.smtpTransport/);
    const sent: unknown[] = [];
    const core = build({ shadowMode: false, notifications: { mode: 'smtp', smtp: { from: 'b@example.com' } } }, { smtpTransport: { sendMail: async (m: unknown) => sent.push(m) } });
    expect((await core.notifications.send({ to: ['a@example.com'], subject: 's', text: 't' })).status).toBe('sent');
    expect(sent).toHaveLength(1);
  });

  it('backstage-notifications sends once a module attaches the notification service', async () => {
    const core = build({ shadowMode: false, notifications: { mode: 'backstage-notifications' } }, {
      catalogUsers: { findUsersByEmail: async () => [{ metadata: { name: 'alice' }, spec: { profile: { email: 'a@example.com' } } }] },
    });
    const msg = { to: ['a@example.com'], subject: 's', text: 't' };
    expect((await core.notifications.send(msg)).status).toBe('failed');
    const sent: any[] = [];
    attachGcpCoreNotificationService(core, { send: async o => void sent.push(o) });
    expect((await core.notifications.send(msg)).status).toBe('sent');
    expect(sent[0].recipients).toEqual({ type: 'entity', entityRef: ['user:default/alice'] });
  });

  it('the catalog directory reads users through the attached catalog', async () => {
    const seen: GcpCoreService[] = [];
    await startTestBackend({
      features: [
        mockServices.rootConfig.factory({ data: { gcpCore: { directory: { mode: 'catalog' } } } }),
        catalogServiceMock.factory({
          entities: [{ apiVersion: 'backstage.io/v1alpha1', kind: 'User', metadata: { name: 'alice' }, spec: { profile: { email: 'alice@example.com', displayName: 'Alice' } } }],
        }),
        createBackendPlugin({
          pluginId: 'one',
          register(env) {
            env.registerInit({ deps: { gcpCore: gcpCoreServiceRef }, async init({ gcpCore }) { seen.push(gcpCore); } });
          },
        }),
      ],
    });
    expect(await seen[0].directory.getAccount('Alice@example.com')).toEqual({ email: 'alice@example.com', displayName: 'Alice', activity: 'active', attributes: {} });
  });
});

describe('enumerated keys and header names are checked at start', () => {
  const build = (gcpCore: object) => createGcpCoreService({ config: new ConfigReader({ gcpCore }), logger: mockServices.logger.mock() });
  const dir = (http: object) => ({ directory: { mode: 'http', http: { url: 'https://hr.example.com/{email}', token: 't', ...http } } });

  it('an unknown authType refuses to start instead of falling back', () => {
    expect(() => build({ itsm: { mode: 'jira-dc', jira: { baseUrl: 'https://jira.example.com', projectKey: 'K', token: 't', authType: 'oauth' } } })).toThrow(
      /gcpCore\.itsm\.jira\.authType must be one of bearer, basic/,
    );
    expect(() => build(dir({ authType: 'basic' }))).toThrow(/gcpCore\.directory\.http\.authType must be one of bearer, header, oauth2-client-credentials/);
  });

  it('headerName must be an HTTP field name (no CR, LF, space or colon)', () => {
    for (const headerName of ['\r\nX-Api-Key', 'X-Api-Key\r\nX-Evil', 'X Api', 'X:Api', '']) {
      expect(() => build(dir({ authType: 'header', headerName }))).toThrow(/gcpCore\.directory\.http\.headerName/);
    }
    expect(() => build(dir({ authType: 'header', headerName: 'X-Api-Key' }))).not.toThrow();
  });
});

describe('configured URLs must be HTTPS', () => {
  const build = (gcpCore: object, nodeEnv = 'production') =>
    createGcpCoreService({ config: new ConfigReader({ gcpCore }), logger: mockServices.logger.mock(), nodeEnv });
  const prod = { clients: { mode: 'simulated' }, accessResolver: { mode: 'simulated' }, gitops: { provider: 'simulated' }, directory: { mode: 'simulated' }, notifications: { mode: 'log' } };

  it.each([
    ['itsm.webhook.url', { ...prod, itsm: { mode: 'webhook', webhook: { url: 'http://hooks.example.com/x' } } }],
    ['itsm.jira.baseUrl', { ...prod, itsm: { mode: 'jira-dc', jira: { baseUrl: 'http://jira.example.com', projectKey: 'K', token: 't' } } }],
    ['itsm.gitlab.baseUrl', { ...prod, itsm: { mode: 'gitlab-issue', gitlab: { baseUrl: 'http://gitlab.example.com', project: 'g/p', token: 't' } } }],
    ['itsm.github.apiBaseUrl', { ...prod, itsm: { mode: 'github-issue', github: { apiBaseUrl: 'http://ghe.example.com/api/v3', repository: 'o/r', token: 't' } } }],
    ['gitops.baseUrl', { ...prod, itsm: { mode: 'log' }, gitops: { provider: 'gitlab', baseUrl: 'http://gitlab.example.com', token: 't' } }],
    ['gitops.baseUrl', { ...prod, itsm: { mode: 'log' }, gitops: { provider: 'github', baseUrl: 'http://ghe.example.com/api/v3', token: 't' } }],
    ['directory.http.url', { ...prod, itsm: { mode: 'log' }, directory: { mode: 'http', http: { url: 'http://hr.example.com/{email}', token: 't' } } }],
    ['directory.http.tokenUrl', { ...prod, itsm: { mode: 'log' }, directory: { mode: 'http', http: { url: 'https://hr.example.com/{email}', authType: 'oauth2-client-credentials', tokenUrl: 'http://idp.example.com/t', clientId: 'a', clientSecret: 'b' } } }],
    ['directory.http.managerLookup.url', { ...prod, itsm: { mode: 'log' }, directory: { mode: 'http', http: { url: 'https://hr.example.com/{email}', token: 't', managerLookup: { idField: 'm', url: 'http://hr.example.com/{id}', emailField: 'e' } } } }],
  ])('%s over http refuses to start', (key, gcpCore) => {
    // test: key comes from the table of the test, escaped
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    expect(() => build(gcpCore)).toThrow(new RegExp(`gcpCore.${key.replace(/\./g, '\\.')} must be an https URL`));
  });

  it('refuses credentials in a URL', () => {
    expect(() => build({ ...prod, itsm: { mode: 'webhook', webhook: { url: 'https://u:p@hooks.example.com/x' } } })).toThrow(/must not carry credentials/);
  });

  it('allows http://localhost outside production only', () => {
    const local = { ...prod, itsm: { mode: 'webhook', webhook: { url: 'http://localhost:7007/hook' } } };
    expect(() => build(local, 'development')).not.toThrow();
    expect(() => build(local)).toThrow(/must be an https URL/);
  });
});

describe('call telemetry', () => {
  it('every outbound client records through the service recorder, without payloads', async () => {
    const telemetry = createInMemoryTelemetryRecorder();
    const fetch = async (url: string) => ({
      status: 200,
      ok: true,
      text: async () => (url.includes('serviceusage') ? '{"services":[]}' : ''),
    });
    const core = createGcpCoreService({
      config: new ConfigReader({ gcpCore: { shadowMode: false, clients: { mode: 'google' }, itsm: { mode: 'webhook', webhook: { url: 'https://hooks.example.com/x', secret: 's' } } } }),
      logger: mockServices.logger.mock(),
      overrides: { telemetry, auth: createSimulatedAuth() },
      fetch,
    });
    expect(core.telemetry).toBe(telemetry);
    await core.clients.serviceUsage.listEnabledServices('demo-a');
    await core.itsm.recordEvent({ plugin: 'p', action: 'a', actorEmail: 'u@example.com', projectId: 'demo-a', summary: 's', details: {} });
    expect(telemetry.events.map(e => [e.target, e.outcome])).toEqual([
      ['serviceusage', 'ok'],
      ['webhook', 'ok'],
    ]);
    expect(JSON.stringify(telemetry.events)).not.toContain('u@example.com');
  });

  it('the shared Google client sends the ADC token to Google API hosts only', async () => {
    const fetch = jest.fn(async () => ({ status: 200, ok: true, text: async () => '{}' }));
    const core = createGcpCoreService({ config: new ConfigReader({}), logger: mockServices.logger.mock(), overrides: { auth: createSimulatedAuth() }, fetch });
    await core.http.request({ url: 'https://serviceusage.googleapis.com/v1/x', target: 't', operation: 'o' });
    await expect(core.http.request({ url: 'https://hooks.example.com/x', target: 't', operation: 'o' })).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    for (const url of [
      'https://evilgoogleapis.com/x',
      'https://googleapis.com.evil.example/x',
      'https://x.googleapis.com.evil.example/x',
      'https://x.googleapis.com@evil.example/x',
      'https://evil.example#.googleapis.com',
      'https://evil.example\\.googleapis.com/x',
      'http://serviceusage.googleapis.com/x',
    ]) {
      await expect(core.http.request({ url, target: 't', operation: 'o' })).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('the shared Google client never sends the token in clear, even to localhost outside production', async () => {
    const fetch = jest.fn(async () => ({ status: 200, ok: true, text: async () => '{}' }));
    const core = createGcpCoreService({ config: new ConfigReader({}), logger: mockServices.logger.mock(), overrides: { auth: createSimulatedAuth() }, fetch, nodeEnv: 'development' });
    await expect(core.http.request({ url: 'http://localhost:7007/x', target: 't', operation: 'o' })).rejects.toThrow(/only https/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('purge refuses a retention that is not a number of days', async () => {
    await expect(createInMemoryTelemetryRecorder().purge(Number.NaN)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(createInMemoryTelemetryRecorder().purge(-1)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});
