import type { FetchLike } from '../auth/http';
import { createCatalogDirectoryProvider, createClientCredentialsTokenSource, createHttpDirectoryProvider, jsonPath } from './real';

function hr(route: (url: URL, init: any) => { status: number; json?: unknown }) {
  const seen: Array<{ url: URL; init: any }> = [];
  const fetch: FetchLike = async (u, init) => {
    const url = new URL(u);
    seen.push({ url, init });
    const r = route(url, init);
    const text = r.json === undefined ? '' : JSON.stringify(r.json);
    return { status: r.status, ok: r.status < 300, text: async () => text };
  };
  return { fetch, seen };
}

const people: Record<string, unknown> = {
  'alice@example.com': { name: 'Alice', status: 'ACTIVE', job: { code: 'DEV' }, managerId: 'm1' },
  'dave@example.com': { name: 'Dave', status: 'LEFT', job: { code: 'DEV' } },
};

describe('jsonPath', () => {
  it('walks objects and arrays', () => {
    expect(jsonPath({ a: { b: [{ c: 1 }] } }, 'a.b.0.c')).toBe(1);
    expect(jsonPath({ a: null }, 'a.b')).toBeUndefined();
  });
});

describe('http directory', () => {
  const fields = { active: 'status', activeValues: ['ACTIVE'], inactiveValues: ['LEFT'], displayName: 'name', attributes: { roleCode: 'job.code' } };

  it('maps a record, follows the manager lookup and treats 404 as unknown', async () => {
    const { fetch, seen } = hr(url => {
      if (url.pathname.startsWith('/people/')) {
        const p = people[decodeURIComponent(url.pathname.slice(8))];
        return p ? { status: 200, json: p } : { status: 404 };
      }
      if (url.pathname === '/managers/m1') return { status: 200, json: { mail: 'Carol@Example.com' } };
      return { status: 404 };
    });
    const d = createHttpDirectoryProvider({
      url: 'https://hr.example.com/people/{email}',
      authType: 'header',
      headerName: 'X-Api-Key',
      token: 'k',
      fields,
      managerLookup: { idField: 'managerId', url: 'https://hr.example.com/managers/{id}', emailField: 'mail' },
      fetch,
    });
    expect(await d.getAccount('Alice@example.com')).toEqual({
      email: 'alice@example.com',
      displayName: 'Alice',
      activity: 'active',
      managerEmail: 'carol@example.com',
      attributes: { roleCode: 'DEV' },
    });
    expect(seen[0].init.headers['x-api-key']).toBe('k');
    const many = await d.getAccounts(['dave@example.com', 'nobody@example.com']);
    expect([...many.keys()]).toEqual(['dave@example.com']);
    expect(many.get('dave@example.com')!.activity).toBe('inactive');
  });

  it('raises on a server error instead of reporting the person unknown or inactive', async () => {
    const { fetch } = hr(() => ({ status: 500 }));
    const d = createHttpDirectoryProvider({ url: 'https://hr.example.com/people/{email}', authType: 'bearer', token: 't', fetch, sleep: async () => {} });
    await expect(d.getAccount('alice@example.com')).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
  });

  it('OAuth2 client credentials: basic client auth, token cached, refreshed once on 401', async () => {
    let tokenCalls = 0;
    let rejectNext = false;
    const { fetch, seen } = hr((url, init) => {
      if (url.pathname === '/oauth/token') {
        tokenCalls++;
        return { status: 200, json: { access_token: `tok${tokenCalls}`, expires_in: 3600, token_type: 'Bearer' } };
      }
      if (rejectNext && init.headers.authorization === 'Bearer tok1') {
        return { status: 401 };
      }
      return { status: 200, json: people['alice@example.com'] };
    });
    const d = createHttpDirectoryProvider({
      url: 'https://hr.example.com/people/{email}',
      authType: 'oauth2-client-credentials',
      clientCredentials: { tokenUrl: 'https://idp.example.com/oauth/token', clientId: 'id:1', clientSecret: 's&2', scope: 'people.read' },
      fields,
      fetch,
    });
    await d.getAccount('alice@example.com');
    await d.getAccount('alice@example.com');
    expect(tokenCalls).toBe(1);
    const tokenReq = seen[0].init;
    expect(tokenReq.headers.authorization).toBe(`Basic ${Buffer.from('id%3A1:s%262').toString('base64')}`);
    expect(tokenReq.body).toBe('grant_type=client_credentials&scope=people.read');
    rejectNext = true;
    expect((await d.getAccount('alice@example.com'))!.activity).toBe('active');
    expect(tokenCalls).toBe(2);
  });

  it('a token is reused until 60 s before it expires; a failed token request is not cached', async () => {
    let now = 0;
    let n = 0;
    let fail = true;
    const { fetch } = hr(() => {
      if (fail) return { status: 503 };
      n++;
      return { status: 200, json: { access_token: `t${n}`, expires_in: 120 } };
    });
    const src = createClientCredentialsTokenSource({ tokenUrl: 'https://idp.example.com/t', clientId: 'a', clientSecret: 'b', fetch, now: () => now });
    await expect(src.getToken()).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    fail = false;
    expect(await src.getToken()).toBe('t1');
    now = 59_000;
    expect(await src.getToken()).toBe('t1');
    now = 61_000;
    expect(await src.getToken()).toBe('t2');
  });

  it('activity is unknown, never inactive, on a missing field, a non-record body, an unknown account or an outage', async () => {
    const cases: Array<[number, unknown]> = [[200, { name: 'Alice' }], [200, []], [200, 'text'], [200, null], [404, undefined], [500, undefined]];
    for (const [status, json] of cases) {
      const { fetch } = hr(() => ({ status, json }));
      const d = createHttpDirectoryProvider({ url: 'https://hr.example.com/people/{email}', authType: 'bearer', token: 't', fields, fetch, sleep: async () => {} });
      expect(await d.getActivity('alice@example.com')).toBe('unknown');
    }
  });

  it('a body that is not a record is an error for getAccount; a missing active field gives an unknown activity', async () => {
    const arr = hr(() => ({ status: 200, json: [] }));
    const d1 = createHttpDirectoryProvider({ url: 'https://hr.example.com/people/{email}', authType: 'bearer', token: 't', fields, fetch: arr.fetch });
    await expect(d1.getAccount('alice@example.com')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    const partial = hr(() => ({ status: 200, json: { name: 'Alice' } }));
    const d2 = createHttpDirectoryProvider({ url: 'https://hr.example.com/people/{email}', authType: 'bearer', token: 't', fields, fetch: partial.fetch });
    expect((await d2.getAccount('alice@example.com'))!.activity).toBe('unknown');
  });

  it('with inactiveValues, a value in neither list is unknown', async () => {
    const strict = { ...fields, inactiveValues: ['LEFT'] };
    for (const [status, want] of [['ACTIVE', 'active'], ['LEFT', 'inactive'], ['ON_LEAVE?', 'unknown']] as const) {
      const { fetch } = hr(() => ({ status: 200, json: { name: 'A', status } }));
      const d = createHttpDirectoryProvider({ url: 'https://hr.example.com/people/{email}', authType: 'bearer', token: 't', fields: strict, fetch });
      expect(await d.getActivity('a@example.com')).toBe(want);
    }
  });

  it('with the default lists, a value in neither list is unknown, never inactive (nobody purgeable by a typo)', async () => {
    const want: Array<[unknown, string]> = [
      ['Active', 'unknown'],
      ['LEFT', 'unknown'],
      ['active', 'active'],
      ['ACTIVE', 'active'],
      ['inactive', 'inactive'],
      ['INACTIVE', 'inactive'],
      ['false', 'inactive'],
      [0, 'inactive'],
      [true, 'active'],
      [false, 'inactive'],
    ];
    for (const [status, activity] of want) {
      const { fetch } = hr(() => ({ status: 200, json: { status } }));
      const d = createHttpDirectoryProvider({ url: 'https://hr.example.com/people/{email}', authType: 'bearer', token: 't', fields: { active: 'status' }, fetch });
      expect([status, await d.getActivity('a@example.com')]).toEqual([status, activity]);
    }
  });

  it.each([400, 401, 403, 404, 410, 429, 500])('a %i from the token URL is an error, never "no such person"', async status => {
    const { fetch, seen } = hr(url => (url.pathname === '/oauth/token' ? { status } : { status: 404 }));
    const d = createHttpDirectoryProvider({
      url: 'https://hr.example.com/people/{email}',
      authType: 'oauth2-client-credentials',
      clientCredentials: { tokenUrl: 'https://idp.example.com/oauth/token', clientId: 'a', clientSecret: 'b' },
      fetch,
      sleep: async () => {},
    });
    await expect(d.getAccount('alice@example.com')).rejects.not.toMatchObject({ code: 'NOT_FOUND' });
    expect(await d.getActivity('alice@example.com')).toBe('unknown');
    expect(seen.every(r => r.url.pathname === '/oauth/token')).toBe(true);
  });

  it('concurrent callers share one token request', async () => {
    let calls = 0;
    const { fetch } = hr(() => {
      calls++;
      return { status: 200, json: { access_token: `t${calls}`, expires_in: 3600 } };
    });
    const src = createClientCredentialsTokenSource({ tokenUrl: 'https://idp.example.com/t', clientId: 'a', clientSecret: 'b', fetch });
    expect(await Promise.all([src.getToken(), src.getToken(), src.getToken()])).toEqual(['t1', 't1', 't1']);
    expect(calls).toBe(1);
  });

  it('a late 401 for an old token does not drop a fresh one', async () => {
    let calls = 0;
    const { fetch } = hr(() => {
      calls++;
      return { status: 200, json: { access_token: `t${calls}`, expires_in: 3600 } };
    });
    const src = createClientCredentialsTokenSource({ tokenUrl: 'https://idp.example.com/t', clientId: 'a', clientSecret: 'b', fetch });
    expect(await src.getToken()).toBe('t1');
    src.invalidate('t1');
    expect(await src.getToken()).toBe('t2');
    src.invalidate('t1');
    expect(await src.getToken()).toBe('t2');
    expect(calls).toBe(2);
  });

  it('refuses an unknown authType or a header name that is not an HTTP token', () => {
    const url = 'https://hr.example.com/people/{email}';
    expect(() => createHttpDirectoryProvider({ url, authType: 'basic' as any, token: 't' })).toThrow(/authType/);
    expect(() => createHttpDirectoryProvider({ url, authType: 'header', headerName: 'X-Key\r\nX-Evil', token: 't' })).toThrow(/headerName/);
  });

  it('refuses a URL without {email}', () => {
    expect(() => createHttpDirectoryProvider({ url: 'https://hr.example.com/people', authType: 'bearer', token: 't' })).toThrow(/\{email\}/);
  });

  // #40 item 2: a manager e-mail is kept only when it has the suite's format.
  it.each(['carol', 'carol@example', 'carol smith@example.com'])('drops a manager value outside the e-mail format (%j)', async mail => {
    const { fetch } = hr(url => (url.pathname.startsWith('/people/') ? { status: 200, json: { name: 'Alice', mgr: mail } } : { status: 404 }));
    const d = createHttpDirectoryProvider({ url: 'https://hr.example.com/people/{email}', authType: 'bearer', token: 't', fields: { managerEmail: 'mgr' }, fetch });
    const account = await d.getAccount('alice@example.com');
    expect(account).toBeDefined();
    expect(account!.managerEmail).toBeUndefined();
  });
});

describe('catalog directory', () => {
  it('maps User entities found by e-mail', async () => {
    const asked: string[][] = [];
    const d = createCatalogDirectoryProvider({
      async findUsersByEmail(emails) {
        asked.push(emails);
        return [
          { metadata: { name: 'alice', labels: { team: 'payments' } }, spec: { profile: { email: 'Alice@example.com', displayName: 'Alice E.' } } },
          { metadata: { name: 'ghost' }, spec: { profile: {} } },
        ];
      },
    });
    expect(await d.getAccount('ALICE@example.com')).toEqual({ email: 'alice@example.com', displayName: 'Alice E.', activity: 'active', attributes: { team: 'payments' } });
    expect(asked[0]).toEqual(['alice@example.com']);
    expect((await d.getAccounts(['bob@example.com'])).size).toBe(0);
  });

  it('an e-mail claimed by several User entities is not resolved (unknown), never the first one', async () => {
    const d = createCatalogDirectoryProvider({
      findUsersByEmail: async () => [
        { metadata: { name: 'alice' }, spec: { profile: { email: 'alice@example.com' } } },
        { metadata: { name: 'impostor' }, spec: { profile: { email: 'ALICE@example.com' } } },
      ],
    });
    expect(await d.getAccount('alice@example.com')).toBeUndefined();
    expect(await d.getActivity('alice@example.com')).toBe('unknown');
  });

  it('a catalog outage is unknown for getActivity (never inactive) and an error for getAccount', async () => {
    const d = createCatalogDirectoryProvider({ findUsersByEmail: async () => Promise.reject(new Error('catalog down')) });
    expect(await d.getActivity('alice@example.com')).toBe('unknown');
    await expect(d.getAccount('alice@example.com')).rejects.toThrow('catalog down');
  });
});

// #39: an address the directory ignores because it is outside the suite's format is logged once (redacted).
describe('directory: e-mails outside the suite format', () => {
  it('catalog: a User entity whose e-mail is outside the format is ignored and logged once', async () => {
    const logger = { warn: jest.fn() };
    const d = createCatalogDirectoryProvider(
      { findUsersByEmail: async () => [{ metadata: { name: 'john' }, spec: { profile: { email: 'John-@example.com' } } }] },
      { logger },
    );
    expect(await d.getAccount('john-@example.com')).toBeUndefined();
    expect(await d.getAccount('john-@example.com')).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/outside the suite's e-mail format/), { source: 'directory', email: 'john-@example.com' });
  });

  it('http: a manager e-mail outside the format is dropped and logged once', async () => {
    const logger = { warn: jest.fn() };
    const { fetch } = hr(url => (url.pathname.startsWith('/people/') ? { status: 200, json: { name: 'Alice', mgr: 'carol+@example.com' } } : { status: 404 }));
    const d = createHttpDirectoryProvider({
      url: 'https://hr.example.com/people/{email}',
      authType: 'bearer',
      token: 't',
      fields: { managerEmail: 'mgr' },
      fetch,
      logger,
    });
    expect((await d.getAccount('alice@example.com'))!.managerEmail).toBeUndefined();
    await d.getAccount('alice@example.com');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { source: 'directory', email: 'carol+@example.com' });
  });

  it('http: a manager field that is not an address is never logged as it is (a directory payload)', async () => {
    const logger = { warn: jest.fn() };
    const payload = 'Doe, Jane (Finance, badge 4411) +33 6 00 00 00 00';
    const { fetch } = hr(url => (url.pathname.startsWith('/people/') ? { status: 200, json: { name: 'Alice', mgr: payload } } : { status: 404 }));
    const d = createHttpDirectoryProvider({ url: 'https://hr.example.com/people/{email}', authType: 'bearer', token: 't', fields: { managerEmail: 'mgr' }, fetch, logger });
    await d.getAccount('alice@example.com');
    expect(logger.warn.mock.calls).toEqual([[expect.any(String), { source: 'directory', email: '<not an address>' }]]);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/Doe|4411|Finance/);
  });
});
