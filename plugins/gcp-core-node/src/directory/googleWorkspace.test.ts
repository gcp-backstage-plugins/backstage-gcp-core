import { ConfigReader } from '@backstage/config';
import { mockServices } from '@backstage/backend-test-utils';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { fakeWorkspace, googleError } from '../__testUtils__/fakeWorkspace';
import { createSimulatedAuth } from '../auth/adc';
import { createInMemoryTelemetryRecorder } from '../helpers/telemetry';
import { createGcpCoreService } from '../service';
import { createGoogleWorkspaceDirectoryProvider, GoogleWorkspaceDirectoryOptions } from './googleWorkspace';

const tokens: Array<{ scopes?: unknown }> = [];
jest.mock('google-auth-library', () => ({
  GoogleAuth: class {
    constructor(options: { scopes?: unknown }) {
      tokens.push(options);
    }
    async getAccessToken() {
      return 'adc-token';
    }
  },
}));

const alice = {
  id: '1',
  primaryEmail: 'Alice@example.com',
  aliases: ['ally@example.com'],
  suspended: false,
  archived: false,
  name: { fullName: 'Alice Example' },
  relations: [{ type: 'assistant', value: 'bob@example.com' }, { type: 'manager', value: 'Carol@example.com' }],
  organizations: [{ title: 'Old' }, { title: 'Engineer', costCenter: 'CC1', primary: true }],
  customSchemas: { Licensing: { eligibilityCode: 'DEV' } },
};
const gone = { id: '9', primaryEmail: 'gone@example.com', deletionTime: '2026-12-20T00:00:00Z', customSchemas: { Licensing: { eligibilityCode: 'OPS' } } };

const attributes = {
  eligibilityCode: 'customSchemas.Licensing.eligibilityCode',
  costCenter: 'organizations.primary.costCenter',
  jobTitle: 'organizations.primary.title',
};

function directory(api: ReturnType<typeof fakeWorkspace>, extra: Partial<GoogleWorkspaceDirectoryOptions> = {}) {
  return createGoogleWorkspaceDirectoryProvider({
    customerId: 'C000000',
    domains: ['example.com'],
    auth: createSimulatedAuth(),
    fields: { attributes },
    fetch: api.fetch,
    sleep: async () => {},
    ...extra,
  });
}

/** An outcome that must never be read as a departure: `getAccount` throws and `getActivity` is `unknown`. */
async function neverALeaver(d: ReturnType<typeof directory>, email: string, error?: object) {
  await expect(d.getAccount(email)).rejects.toMatchObject(error ?? {});
  expect(await d.getActivity(email)).toBe('unknown');
  await expect(d.getAccounts([email])).rejects.toThrow();
}

describe('google-workspace directory', () => {
  it('maps a user with its custom schema, organisation and manager attributes', async () => {
    const api = fakeWorkspace({ users: [alice] });
    expect(await directory(api).getAccount('ALICE@example.com')).toEqual({
      email: 'alice@example.com',
      displayName: 'Alice Example',
      activity: 'active',
      managerEmail: 'carol@example.com',
      attributes: { eligibilityCode: 'DEV', costCenter: 'CC1', jobTitle: 'Engineer' },
    });
    const { url } = api.seen[0];
    expect(url.origin + url.pathname).toBe('https://admin.googleapis.com/admin/directory/v1/users/alice%40example.com');
    expect(url.searchParams.get('projection')).toBe('custom');
    expect(url.searchParams.get('customFieldMask')).toBe('Licensing');
    expect(api.seen).toHaveLength(1);
  });

  it('`primary` is the flagged entry, or the only one; several without a flag give no attribute', async () => {
    for (const [organizations, expected] of [
      [[{ title: 'Only' }], 'Only'],
      [[{ title: 'A' }, { title: 'B' }], undefined],
    ] as const) {
      const d = directory(fakeWorkspace({ users: [{ ...alice, organizations }] }));
      expect((await d.getAccount('alice@example.com'))!.attributes.jobTitle).toBe(expected);
    }
  });

  it('asks for no custom schema when none is mapped', async () => {
    const api = fakeWorkspace({ users: [alice] });
    await directory(api, { fields: {} }).getAccount('alice@example.com');
    expect([...api.seen[0].url.searchParams.keys()]).toEqual([]);
  });

  it('finds a user by an alias and answers under the address asked for', async () => {
    const api = fakeWorkspace({ users: [alice] });
    expect((await directory(api).getAccount('ally@example.com'))?.email).toBe('ally@example.com');
  });

  it.each([
    ['suspended', { suspended: true }, undefined, 'inactive'],
    ['suspended and archived', { suspended: true, archived: true }, 'active', 'inactive'],
    ['archived, by default', { suspended: false, archived: true }, undefined, 'unknown'],
    ['archived as inactive', { suspended: false, archived: true }, 'inactive', 'inactive'],
    ['archived as active', { suspended: false, archived: true }, 'active', 'active'],
    ['no suspended field', { suspended: undefined }, undefined, 'unknown'],
    ['suspended as a string', { suspended: 'true' }, undefined, 'unknown'],
    ['no archived field', { archived: undefined }, undefined, 'active'],
  ] as const)('%s', async (_name, patch, archivedAs, activity) => {
    const d = directory(fakeWorkspace({ users: [{ ...alice, ...patch }] }), { archivedAs });
    expect(await d.getActivity('alice@example.com')).toBe(activity);
  });

  it('a non-editable alias of a deleted user is inactive', async () => {
    const api = fakeWorkspace({ deleted: [{ ...gone, nonEditableAliases: ['gone@alias.example.com'] }] });
    expect(await directory(api, { domains: ['example.com', 'alias.example.com'] }).getActivity('gone@alias.example.com')).toBe('inactive');
  });

  it('a failure of any credentials is not "not found", even while the deleted users are cached', async () => {
    let fail = false;
    const auth = createSimulatedAuth();
    const headers = auth.getRequestHeaders.bind(auth);
    auth.getRequestHeaders = async () => {
      if (fail) throw new GcpCoreError('NOT_FOUND', 'token not found');
      return headers();
    };
    const d = directory(fakeWorkspace(), { auth });
    expect(await d.getAccount('nobody@example.com')).toBeUndefined();
    fail = true;
    await neverALeaver(d, 'nobody@example.com', { code: 'CONFIG_INVALID' });
  });

  it('a deleted user is inactive, with its attributes, even on a later page', async () => {
    const api = fakeWorkspace({ deleted: [{ id: '7', primaryEmail: 'x@example.com' }, { id: '8', primaryEmail: 'y@example.com' }, gone], pageSize: 1 });
    expect(await directory(api).getAccount('gone@example.com')).toEqual({
      email: 'gone@example.com',
      activity: 'inactive',
      attributes: { eligibilityCode: 'OPS' },
    });
    const list = api.seen[1].url;
    expect(Object.fromEntries(list.searchParams)).toEqual({ customer: 'C000000', showDeleted: 'true', maxResults: '500', projection: 'custom', customFieldMask: 'Licensing' });
    expect(api.seen).toHaveLength(4);
  });

  it('an alias of a deleted user is inactive', async () => {
    const api = fakeWorkspace({ deleted: [{ ...gone, aliases: ['old@example.com'] }] });
    expect(await directory(api).getActivity('old@example.com')).toBe('inactive');
  });

  it('an active account wins over a deleted entry with the same address', async () => {
    const api = fakeWorkspace({ users: [alice], deleted: [{ id: '2', primaryEmail: 'alice@example.com' }] });
    expect(await directory(api).getActivity('alice@example.com')).toBe('active');
  });

  it('two deleted accounts for one address are ambiguous, never "not found"', async () => {
    const api = fakeWorkspace({ deleted: [gone, { id: '10', primaryEmail: 'gone@example.com' }] });
    await neverALeaver(directory(api), 'gone@example.com', { code: 'CONFLICT' });
  });

  it('an address in neither list is not found', async () => {
    const d = directory(fakeWorkspace({ users: [alice], deleted: [gone] }));
    expect(await d.getAccount('nobody@example.com')).toBeUndefined();
    expect(await d.getActivity('nobody@example.com')).toBe('unknown');
  });

  it('an address outside the configured domains is an error, not "not found", and is never sent', async () => {
    const api = fakeWorkspace();
    await neverALeaver(directory(api), 'someone@example.org', { code: 'INVALID_REQUEST' });
    await neverALeaver(directory(api), '12345', { code: 'INVALID_REQUEST' });
    expect(api.seen).toHaveLength(0);
  });

  const onList = (answer: { status: number; body?: unknown }) => (req: { url: URL }) => (req.url.pathname.endsWith('/users') ? answer : undefined);
  const onGet = (answer: { status: number; body?: unknown }) => (req: { url: URL }) => (req.url.pathname.endsWith('/users') ? undefined : answer);

  it.each([
    ['users.get 500', onGet({ status: 500 })],
    ['users.get 400', onGet({ status: 400 })],
    ['users.get 403', onGet(googleError(403, 'forbidden'))],
    ['users.get without primaryEmail', onGet({ status: 200, body: {} })],
    ['users.get with an empty body', onGet({ status: 200 })],
    ['the deleted list 403', onList(googleError(403, 'forbidden'))],
    ['the deleted list 404', onList({ status: 404 })],
    ['users.get 401', onGet({ status: 401 })],
    ['the deleted list 503', onList({ status: 503 })],
    ['the deleted list with an empty body', onList({ status: 200 })],
    ['the deleted list of another kind', onList({ status: 200, body: { message: 'sign in' } })],
    ['users is not an array', onList({ status: 200, body: { kind: 'admin#directory#users', users: {} } })],
    ['an entry without primaryEmail', onList({ status: 200, body: { kind: 'admin#directory#users', users: [{ id: '1' }] } })],
    ['a page token that repeats', onList({ status: 200, body: { kind: 'admin#directory#users', nextPageToken: 'same' } })],
  ])('%s is never a departure', async (_name, fail) => {
    await neverALeaver(directory(fakeWorkspace({ fail })), 'nobody@example.com');
  });

  it('a failure on a later page is never a departure', async () => {
    const api = fakeWorkspace({ deleted: [{ id: '7', primaryEmail: 'x@example.com' }, gone], pageSize: 1, fail: req => (req.url.searchParams.has('pageToken') ? { status: 500 } : undefined) });
    await neverALeaver(directory(api), 'gone@example.com', { code: 'UPSTREAM_UNAVAILABLE' });
  });

  it('a list longer than the page limit is truncated: an error', async () => {
    let n = 0;
    const api = fakeWorkspace({ fail: onList({ status: 200, body: { kind: 'admin#directory#users', get nextPageToken() { return String(n++); } } }) });
    await neverALeaver(directory(api), 'nobody@example.com', { code: 'UPSTREAM_ERROR' });
  });

  it('a permission error names the role, the scope and the API, and no address', async () => {
    const api = fakeWorkspace({ fail: () => googleError(403, 'forbidden') });
    const error = await directory(api)
      .getAccount('alice@example.com')
      .catch(e => e);
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toMatch(/admin role/);
    expect(error.message).toMatch(/admin\.directory\.user\.readonly/);
    expect(error.message).toMatch(/Admin SDK API/);
    expect(JSON.stringify([error.message, error.details])).not.toMatch(/alice|example\.com|C000000/);
  });

  it.each(['userRateLimitExceeded', 'rateLimitExceeded', 'quotaExceeded'])('a 403 %s is retried', async reason => {
    let n = 0;
    const api = fakeWorkspace({ users: [alice], fail: () => (n++ === 0 ? googleError(403, reason) : undefined) });
    expect((await directory(api).getAccount('alice@example.com'))?.activity).toBe('active');
    expect(n).toBe(2);
  });

  it('a quota that stays exhausted is an outage, not a configuration error', async () => {
    const api = fakeWorkspace({ fail: () => googleError(403, 'userRateLimitExceeded') });
    await neverALeaver(directory(api), 'alice@example.com', { code: 'UPSTREAM_UNAVAILABLE' });
  });

  it('getAccounts lists the deleted users once for all the unknown addresses, again after the cache period', async () => {
    let now = 0;
    const api = fakeWorkspace({ users: [alice], deleted: [gone] });
    const d = directory(api, { now: () => now });
    const out = await d.getAccounts(['gone@example.com', 'alice@example.com', 'n1@example.com', 'n2@example.com']);
    expect([...out.keys()]).toEqual(['alice@example.com', 'gone@example.com']);
    const lists = () => api.seen.filter(r => r.url.pathname.endsWith('/users')).length;
    expect(lists()).toBe(1);
    now = 59_000;
    await d.getAccount('n3@example.com');
    expect(lists()).toBe(1);
    now = 61_000;
    await d.getAccount('n3@example.com');
    expect(lists()).toBe(2);
  });

  it('a failed listing is not cached', async () => {
    let fail = true;
    const api = fakeWorkspace({ deleted: [gone], fail: req => (fail && req.url.pathname.endsWith('/users') ? { status: 500 } : undefined) });
    const d = directory(api);
    await expect(d.getAccount('gone@example.com')).rejects.toThrow();
    fail = false;
    expect((await d.getAccount('gone@example.com'))?.activity).toBe('inactive');
  });

  it('records each call as directory telemetry', async () => {
    const telemetry = createInMemoryTelemetryRecorder();
    await directory(fakeWorkspace(), { telemetry }).getAccount('nobody@example.com');
    expect(telemetry.events.map(e => [e.target, e.operation])).toEqual([
      ['directory', 'users.get'],
      ['directory', 'users.list.deleted'],
    ]);
  });

  it('refuses to start without a customer id or a domain, or with an unknown archivedAs', () => {
    const api = fakeWorkspace();
    expect(() => directory(api, { customerId: '' })).toThrow(/customerId/);
    expect(() => directory(api, { domains: [] })).toThrow(/domains/);
    expect(() => directory(api, { domains: ['alice@example.com'] })).toThrow(/domains/);
    expect(() => directory(api, { archivedAs: 'gone' as any })).toThrow(/archivedAs/);
  });
});

describe('google-workspace directory: wiring', () => {
  const googleWorkspace = { customerId: 'C000000', domains: ['example.com'], fields: { attributes: { code: 'customSchemas.Licensing.eligibilityCode' } } };
  const build = (directoryConfig: object, fetch: ReturnType<typeof fakeWorkspace>['fetch']) =>
    createGcpCoreService({
      config: new ConfigReader({ gcpCore: { directory: { mode: 'google-workspace', ...directoryConfig } } }),
      logger: mockServices.logger.mock(),
      fetch,
    });

  beforeEach(() => tokens.splice(0));

  it('uses Application Default Credentials with the read-only user scope only', async () => {
    const api = fakeWorkspace({ users: [alice] });
    const core = build({ googleWorkspace }, api.fetch);
    expect(core.directory.id).toBe('google-workspace');
    expect((await core.directory.getAccount('alice@example.com'))?.attributes).toEqual({ code: 'DEV' });
    expect(api.seen[0].headers.authorization).toBe('Bearer adc-token');
    expect(tokens).toEqual([{ scopes: ['https://www.googleapis.com/auth/admin.directory.user.readonly'] }]);
  });

  it('with serviceAccount, mints the token of that account for the scope through IAM Credentials', async () => {
    const api = fakeWorkspace({ users: [alice] });
    const bodies: unknown[] = [];
    const sa = 'reader@example.com';
    let minted = 0;
    const core = build({ googleWorkspace: { ...googleWorkspace, serviceAccount: sa } }, async (url, init) => {
      if (new URL(url).hostname !== 'iamcredentials.googleapis.com') return api.fetch(url, init);
      bodies.push([url, JSON.parse(init.body!)]);
      minted++;
      return { status: 200, ok: true, text: async () => JSON.stringify({ accessToken: 'sa-token', expireTime: new Date(Date.now() + 3600_000).toISOString() }) };
    });
    await core.directory.getAccount('alice@example.com');
    await core.directory.getAccount('alice@example.com');
    expect(minted).toBe(1);
    expect(bodies[0]).toEqual([
      `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(sa)}:generateAccessToken`,
      { scope: ['https://www.googleapis.com/auth/admin.directory.user.readonly'] },
    ]);
    expect(api.seen[0].headers.authorization).toBe('Bearer sa-token');
    expect(tokens).toEqual([{ scopes: ['https://www.googleapis.com/auth/cloud-platform'] }]);
  });

  const saWiring = (token: () => { status: number; json?: unknown }) => {
    const api = fakeWorkspace({ users: [alice] });
    let mints = 0;
    const core = build({ googleWorkspace: { ...googleWorkspace, serviceAccount: 'reader@example.com' } }, async (url, init) => {
      if (new URL(url).hostname !== 'iamcredentials.googleapis.com') return api.fetch(url, init);
      mints++;
      const { status, json } = token();
      return { status, ok: status < 300, text: async () => (json === undefined ? '' : JSON.stringify(json)) };
    });
    return { core, api, mints: () => mints };
  };
  const minted = (lifetimeMs: number) => ({ status: 200, json: { accessToken: 'sa-token', expireTime: new Date(Date.now() + lifetimeMs).toISOString() } });

  it.each([400, 401, 403, 404, 409, 410, 429, 500, 503])('a %i from the token step is never "not found"', async status => {
    const { core, api } = saWiring(() => ({ status }));
    const error = await core.directory.getAccount('alice@example.com').then(
      value => {
        throw new Error(`expected an error, got ${JSON.stringify(value)}`);
      },
      e => e,
    );
    expect(['CONFIG_INVALID', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_ERROR']).toContain(error.code);
    expect(await core.directory.getActivity('alice@example.com')).toBe('unknown');
    await expect(core.directory.getAccounts(['alice@example.com'])).rejects.toThrow();
    expect(api.seen).toEqual([]);
  });

  it('a token renewal answering 404 while the deleted users are cached is not a departure', async () => {
    let answer = minted(3600_000);
    const { core } = saWiring(() => answer);
    const start = Date.now();
    expect(await core.directory.getAccount('nobody@example.com')).toBeUndefined();
    answer = { status: 404 } as never;
    // The token is past its lifetime, the list of deleted users (60 s) is re-read by the same clock: freeze it between.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 3599_000);
    try {
      await expect(core.directory.getAccount('alice@example.com')).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([403, 401])('a %i from the token step names the missing IAM role, not the Workspace one', async status => {
    const { core } = saWiring(() => ({ status }));
    const error = await core.directory.getAccount('alice@example.com').catch(e => e);
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toMatch(/roles\/iam\.serviceAccountTokenCreator/);
    expect(error.message).not.toMatch(/admin role|reader@/);
  });

  it('a token is shared by concurrent lookups and minted again 60 s before it expires', async () => {
    const start = Date.now();
    const { core, mints } = saWiring(() => minted(3600_000));
    await Promise.all([core.directory.getAccount('alice@example.com'), core.directory.getAccount('alice@example.com')]);
    expect(mints()).toBe(1);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 3500_000);
    try {
      await core.directory.getAccount('alice@example.com');
      expect(mints()).toBe(1);
      clock.mockReturnValue(start + 3590_000);
      await core.directory.getAccount('alice@example.com');
      expect(mints()).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['reader', 'projects/x/serviceAccounts/reader'])('refuses at start a serviceAccount that is no e-mail address (%j)', serviceAccount => {
    expect(() => build({ googleWorkspace: { ...googleWorkspace, serviceAccount } }, fakeWorkspace().fetch)).toThrow(/serviceAccount/);
  });

  it('is refused at start without its settings', () => {
    expect(() => build({}, fakeWorkspace().fetch)).toThrow(/googleWorkspace/);
    expect(() => build({ googleWorkspace: { domains: ['example.com'] } }, fakeWorkspace().fetch)).toThrow(/customerId/);
  });
});
