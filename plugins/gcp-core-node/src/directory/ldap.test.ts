import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { ConfigReader } from '@backstage/config';
import { mockServices } from '@backstage/backend-test-utils';
import { Client } from 'ldapts';
import { fakeLdap, FakeLdap, FakeLdapOptions, LdapEntry, testCertificate } from '../__testUtils__/fakeLdap';
import { createInMemoryTelemetryRecorder } from '../helpers/telemetry';
import { createGcpCoreService } from '../service';
import { createLdapDirectoryProvider, LdapDirectoryOptions } from './ldap';

const certificate = testCertificate();
const people = 'ou=people,dc=example,dc=com';
const departedBase = 'ou=departed,dc=example,dc=com';
const alice: LdapEntry = { dn: `uid=alice,${people}`, mail: 'Alice@example.com', displayName: 'Alice Example', employeeType: 'DEV', status: 'ok', bossMail: 'Carol@example.com', multi: ['a', 'b'] };
const gone: LdapEntry = { dn: `uid=gone,${departedBase}`, mail: 'gone@example.com', employeeType: 'OPS' };
const fields = { active: 'status', activeValues: ['ok'], inactiveValues: ['left'], managerEmail: 'bossMail', attributes: { roleCode: 'employeeType', many: 'multi' } };

/** One lookup in a plain Node process (TypeScript through the Backstage CLI transform), with `env` added. */
async function runOutsideJest(options: { url: string; startTls: boolean }, env: Record<string, string>): Promise<unknown> {
  const script = `
    const { createLdapDirectoryProvider } = require(${JSON.stringify(path.join(__dirname, 'ldap'))});
    createLdapDirectoryProvider({ ...${JSON.stringify(options)}, bindDn: 'cn=r', bindPassword: 'p', baseDn: ${JSON.stringify(people)} })
      .getAccount('alice@example.com')
      .then(account => ({ found: !!account }), error => ({ code: error.code }))
      .then(out => process.stdout.write(JSON.stringify(out)));
  `;
  const transform = require.resolve('@backstage/cli/config/nodeTransform.cjs');
  const { stdout } = await promisify(execFile)(process.execPath, ['--require', transform, '-e', script], {
    env: { ...process.env, ...env },
    cwd: path.resolve(__dirname, '../..'),
    timeout: 30_000,
  });
  return JSON.parse(stdout);
}

const servers: FakeLdap[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => s.close()));
});

async function setup(server: Partial<FakeLdapOptions> = {}, extra: Partial<LdapDirectoryOptions> = {}) {
  const ldap = await fakeLdap({ certificate, entries: [alice, gone], ...server });
  servers.push(ldap);
  const options: LdapDirectoryOptions = {
    url: ldap.url,
    startTls: server.mode === 'starttls',
    ca: certificate.cert,
    bindDn: 'cn=reader,dc=example,dc=com',
    bindPassword: 'test-bind-value',
    baseDn: people,
    departed: { baseDn: departedBase },
    fields,
    timeoutMs: 1_000,
    connectTimeoutMs: 1_000,
    ...extra,
  };
  return { ldap, options, directory: createLdapDirectoryProvider(options) };
}

/** An outcome that must never be read as a departure: an error for `getAccount` and the batch, `unknown` activity. */
async function neverALeaver(d: ReturnType<typeof createLdapDirectoryProvider>, email: string, error: object = {}) {
  const thrown = await d.getAccount(email).then(
    value => {
      throw new Error(`expected an error, got ${JSON.stringify(value)}`);
    },
    e => e,
  );
  expect(thrown).toMatchObject(error);
  expect(JSON.stringify([thrown.message, thrown.details])).not.toMatch(/@|test-bind-value|dc=|secret diagnostic/);
  expect(await d.getActivity(email)).toBe('unknown');
  await expect(d.getAccounts([email])).rejects.toThrow();
}

describe.each(['ldaps', 'starttls'] as const)('ldap directory over %s', mode => {
  it('binds over TLS and maps the entry and its attributes', async () => {
    const { ldap, directory } = await setup({ mode });
    expect(await directory.getAccount('ALICE@example.com')).toEqual({
      email: 'alice@example.com',
      displayName: 'Alice Example',
      activity: 'active',
      managerEmail: 'carol@example.com',
      attributes: { roleCode: 'DEV' },
    });
    expect(ldap.binds).toEqual([{ dn: 'cn=reader,dc=example,dc=com', password: 'test-bind-value', encrypted: true }]);
    expect(ldap.searches).toEqual([
      { base: people, filter: { op: '=', attribute: 'mail', value: 'alice@example.com' }, attributes: ['displayName', 'bossMail', 'status', 'employeeType', 'multi'] },
    ]);
  });

  it('an untrusted certificate is a configuration error and no credential is sent', async () => {
    const { ldap, directory } = await setup({ mode }, { ca: testCertificate().cert });
    await neverALeaver(directory, 'alice@example.com', { code: 'CONFIG_INVALID' });
    expect(ldap.binds).toEqual([]);
  });

  // Jest hands tests a copy of process.env, so the variable only means something in a process of its own.
  it('without the private CA the self-signed server is refused, even with NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
    const { ldap } = await setup({ mode });
    const run = await runOutsideJest({ url: ldap.url, startTls: mode === 'starttls' }, { NODE_TLS_REJECT_UNAUTHORIZED: '0' });
    expect(run).toEqual({ code: 'CONFIG_INVALID' });
    expect(ldap.binds).toEqual([]);
  });

  it('an answer larger than a few megabytes is cut off', async () => {
    const { directory } = await setup({ mode, floodSearch: 8 * 1024 * 1024 }, { departed: undefined, timeoutMs: 5_000 });
    await expect(directory.getAccount('nobody@example.com')).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
  });

  it('a certificate for another host is refused', async () => {
    const other = testCertificate('DNS:other.example.com');
    const { ldap, directory } = await setup({ mode, certificate: other }, { ca: other.cert });
    await neverALeaver(directory, 'alice@example.com', { code: 'CONFIG_INVALID' });
    expect(ldap.binds).toEqual([]);
  });
});

/** Lets the close of the connection reach the client before `step` returns: the next request finds it gone. */
function dropsAfter(step: 'bind' | 'startTLS') {
  const original = Client.prototype[step] as (...args: unknown[]) => Promise<void>;
  jest.spyOn(Client.prototype, step).mockImplementation(async function after(this: Client, ...args: unknown[]) {
    await original.apply(this, args);
    for (let i = 0; this.isConnected && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(this.isConnected).toBe(false);
  });
}

describe('ldap directory: a connection that drops', () => {
  afterEach(() => jest.restoreAllMocks());

  it('after the bind, is an error: never an anonymous search on a new connection', async () => {
    const { ldap, directory } = await setup({ closeAfter: 'bind', entries: [] });
    dropsAfter('bind');
    await expect(directory.getAccount('alice@example.com')).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(ldap.connections()).toBe(1);
    expect(ldap.searches).toEqual([]);
  });

  it('after StartTLS, is an error: the password never leaves in clear on a new connection', async () => {
    const { ldap, directory } = await setup({ mode: 'starttls', closeAfter: 'startTls' });
    dropsAfter('startTLS');
    await expect(directory.getAccount('alice@example.com')).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(ldap.connections()).toBe(1);
    expect(ldap.binds).toEqual([]);
  });

  it('bytes sent in clear after the StartTLS answer never reach the encrypted exchange', async () => {
    // A refused bind, then a server that shows nothing: taken for a success, the lookup would read "no such person".
    const { directory } = await setup({ mode: 'starttls', unfinishedBindAfterStartTls: true, bindCode: 49, entries: [] });
    await expect(directory.getAccount('alice@example.com')).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
  });

  it('a connection that cannot be opened is reported as such, not as a failed bind', async () => {
    const { ldap, directory } = await setup();
    await ldap.close();
    servers.splice(0);
    await expect(directory.getAccount('alice@example.com')).rejects.toThrow(/connection failed/);
  });

  it('a server that refuses StartTLS gets no credential', async () => {
    const { ldap, directory } = await setup({ mode: 'starttls', startTlsCode: 2 });
    await neverALeaver(directory, 'alice@example.com');
    expect(ldap.binds).toEqual([]);
  });

  it.each(['bind', 'search', 'tlsHandshake'] as const)('a server silent on %s times out', async silentOn => {
    const { directory } = await setup({ mode: silentOn === 'tlsHandshake' ? 'starttls' : 'ldaps', silentOn }, { timeoutMs: 200 });
    await expect(directory.getAccount('alice@example.com')).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
  });

  it('a server that is down is an outage', async () => {
    const { ldap, directory } = await setup();
    await ldap.close();
    servers.splice(0);
    await neverALeaver(directory, 'alice@example.com', { code: 'UPSTREAM_UNAVAILABLE' });
  });
});

describe('ldap directory', () => {
  it.each(['*', 'alice@example.com)(mail=*', '*)(|(mail=*', 'a*@example.com', 'x\\2a@example.com', 'nul\u0000@example.com'])(
    'escapes %j: it is searched as a literal value and matches nobody',
    async email => {
      const { ldap, directory } = await setup({}, { departed: undefined });
      expect(await directory.getAccount(email)).toBeUndefined();
      expect(ldap.searches[0].filter).toEqual({ op: '=', attribute: 'mail', value: email.toLowerCase() });
    },
  );

  it('escapes every {email} of a custom filter; `$` in an address is not a replacement pattern', async () => {
    const { ldap, directory } = await setup({}, { filter: '(|(mail={email})(uid={email}))', departed: undefined });
    await directory.getAccount("$&$'@example.com");
    const value = "$&$'@example.com";
    expect(ldap.searches[0].filter).toEqual({ op: '|', filters: [{ op: '=', attribute: 'mail', value }, { op: '=', attribute: 'uid', value }] });
  });

  it('an entry of the departed base is inactive, with its attributes', async () => {
    const { directory } = await setup();
    expect(await directory.getAccount('gone@example.com')).toEqual({ email: 'gone@example.com', activity: 'inactive', attributes: { roleCode: 'OPS' } });
  });

  it('a live entry wins over a departed one for the same address', async () => {
    const { ldap, directory } = await setup({ entries: [alice, { ...gone, mail: 'alice@example.com' }] });
    expect(await directory.getActivity('alice@example.com')).toBe('active');
    expect(ldap.searches.map(s => s.base)).toEqual([people]);
  });

  it('a departed base below baseDn: its entries are inactive, a live one still wins', async () => {
    const nested = `ou=left,${people}`;
    const old: LdapEntry = { dn: `uid=old,${nested}`, mail: 'old@example.com', status: 'ok' };
    const extra = { departed: { baseDn: `OU=Left, ${people.toUpperCase()}` } };
    const { directory } = await setup({ entries: [alice, old, { ...old, dn: `uid=a2,${nested}`, mail: 'alice@example.com' }] }, extra);
    expect(await directory.getActivity('alice@example.com')).toBe('active');
    expect(await directory.getActivity('old@example.com')).toBe('inactive');
  });

  it('compares DNs by value: `\\2c` and `\\,` are the same character, an escaped comma does not end an RDN', async () => {
    const nested = `ou=left\\, 2026,${people}`;
    const old: LdapEntry = { dn: `uid=old,${nested}`, mail: 'old@example.com', status: 'ok' };
    const lookalike: LdapEntry = { dn: `cn=a\\,ou=left,${people}`, mail: 'a@example.com', status: 'ok' };
    const byHex = await setup({ entries: [old] }, { departed: { baseDn: `OU=Left\\2C 2026, ${people}` } });
    expect(await byHex.directory.getActivity('old@example.com')).toBe('inactive');
    const notUnder = await setup({ entries: [lookalike] }, { departed: { baseDn: `ou=left,${people}` } });
    expect(await notUnder.directory.getActivity('a@example.com')).toBe('active');
  });

  it('reads the LDAP Boolean syntax by default', async () => {
    for (const [status, activity] of [['TRUE', 'active'], ['FALSE', 'inactive']] as const) {
      const { directory } = await setup({ entries: [{ ...alice, status }] }, { fields: { active: 'status' } });
      expect(await directory.getActivity('alice@example.com')).toBe(activity);
    }
  });

  it('a value of the flag decides, and a missing or unlisted one is unknown', async () => {
    for (const [status, activity] of [['ok', 'active'], ['left', 'inactive'], ['on leave', 'unknown'], [[], 'unknown'], [['ok', 'left'], 'unknown']] as const) {
      const { directory } = await setup({ entries: [{ ...alice, status: status as string }] });
      expect(await directory.getActivity('alice@example.com')).toBe(activity);
    }
  });

  it('without fields.active an entry of baseDn is active; without any field, no attribute is asked', async () => {
    const { ldap, directory } = await setup({}, { fields: undefined });
    expect(await directory.getActivity('alice@example.com')).toBe('active');
    expect(ldap.searches[0].attributes).toEqual(['displayName']);
  });

  it('an address in neither base is not found', async () => {
    const { ldap, directory } = await setup();
    expect(await directory.getAccount('nobody@example.com')).toBeUndefined();
    expect(await directory.getActivity('nobody@example.com')).toBe('unknown');
    expect(ldap.searches.slice(0, 2).map(s => s.base)).toEqual([people, departedBase]);
  });

  const twin: LdapEntry = { ...alice, dn: `uid=alice2,${people}` };
  it('several live entries are ambiguous: an error, and the batch is rejected rather than shortened', async () => {
    const { directory } = await setup({ entries: [alice, twin] });
    await neverALeaver(directory, 'alice@example.com', { code: 'CONFLICT' });
    await expect(directory.getAccounts(['gone@example.com', 'alice@example.com'])).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('several departed entries are ambiguous', async () => {
    const { directory } = await setup({ entries: [gone, { ...gone, dn: `uid=gone2,${departedBase}` }] });
    await neverALeaver(directory, 'gone@example.com', { code: 'CONFLICT' });
  });

  it.each([
    ['sizeLimitExceeded', 4, 'UPSTREAM_UNAVAILABLE'],
    ['timeLimitExceeded', 3, 'UPSTREAM_UNAVAILABLE'],
    ['adminLimitExceeded', 11, 'UPSTREAM_UNAVAILABLE'],
    ['referral', 10, 'UPSTREAM_UNAVAILABLE'],
    ['insufficientAccessRights', 50, 'CONFIG_INVALID'],
    ['noSuchObject', 32, 'CONFIG_INVALID'],
  ])('a search answering %s is never a departure', async (_name, code, error) => {
    for (const base of [people, departedBase]) {
      const { directory } = await setup({ searchCode: b => (b === base ? (code as number) : 0) });
      await neverALeaver(directory, 'nobody@example.com', { code: error });
    }
  });

  it('a continuation reference with nothing found is an error, on either base', async () => {
    for (const base of [people, departedBase]) {
      const { directory } = await setup({ referral: b => b === base });
      await neverALeaver(directory, 'nobody@example.com', { code: 'UPSTREAM_ERROR' });
    }
  });

  it('a continuation reference of baseDn: a departed or inactive finding does not settle it, an active one does', async () => {
    const referral = (b: string) => b === people;
    await neverALeaver((await setup({ referral })).directory, 'gone@example.com', { code: 'UPSTREAM_ERROR' });
    await neverALeaver((await setup({ referral, entries: [{ ...alice, status: 'left' }] })).directory, 'alice@example.com', { code: 'UPSTREAM_ERROR' });
    expect(await (await setup({ referral })).directory.getActivity('alice@example.com')).toBe('active');
  });

  it('wrong bind credentials are a configuration error that carries no credential', async () => {
    const { directory } = await setup({ bindCode: 49 });
    await neverALeaver(directory, 'alice@example.com', { code: 'CONFIG_INVALID' });
  });

  it('getAccounts keeps at most 4 connections open and skips unknown addresses', async () => {
    const { ldap, directory } = await setup();
    const emails = Array.from({ length: 12 }, (_, i) => `n${i}@example.com`);
    expect([...(await directory.getAccounts([...emails, 'alice@example.com', 'gone@example.com'])).keys()]).toEqual(['alice@example.com', 'gone@example.com']);
    expect(ldap.maxOpen()).toBeLessThanOrEqual(4);
  });

  it('records each lookup as directory telemetry', async () => {
    const telemetry = createInMemoryTelemetryRecorder();
    const { directory } = await setup({}, { telemetry });
    await directory.getAccount('alice@example.com');
    expect(telemetry.events.map(e => [e.target, e.operation, e.outcome])).toEqual([['directory', 'ldap.lookup', 'ok']]);
  });

  it('refuses at start a plain or doubtful configuration', async () => {
    const { options } = await setup();
    const build = (patch: Partial<LdapDirectoryOptions>) => () => createLdapDirectoryProvider({ ...options, ...patch });
    expect(build({ url: 'ldap://ldap.example.com', startTls: false })).toThrow(/plain connection/);
    expect(build({ url: 'ldap://ldap.example.com', startTls: undefined })).toThrow(/plain connection/);
    expect(build({ url: 'ldaps://ldap.example.com', startTls: true })).toThrow(/startTls/);
    expect(build({ url: 'https://ldap.example.com' })).toThrow(/url/);
    expect(build({ url: 'ldap.example.com' })).toThrow(/url/);
    expect(build({ url: 'ldaps://user:pw@ldap.example.com' })).toThrow(/url/);
    expect(build({ bindDn: '' })).toThrow(/bindDn/);
    expect(build({ bindPassword: '' })).toThrow(/bindPassword/);
    expect(build({ baseDn: '' })).toThrow(/baseDn/);
    expect(build({ ca: 'not a certificate' })).toThrow(/ca/);
    expect(build({ filter: '(objectClass=person)' })).toThrow(/filter/);
    expect(build({ filter: '(mail={email}' })).toThrow(/filter/);
    expect(build({ departed: { baseDn: departedBase, filter: '(uid=x)' } })).toThrow(/departed\.filter/);
    expect(build({ departed: { baseDn: people } })).toThrow(/departed\.baseDn/);
    expect(build({ departed: { baseDn: 'dc=example,dc=com' } })).toThrow(/departed\.baseDn/);
    expect(build({ departed: { baseDn: '' } })).toThrow(/departed\.baseDn/);
  });
});

describe('ldap directory: wiring', () => {
  const build = (ldapConfig: object) =>
    createGcpCoreService({ config: new ConfigReader({ gcpCore: { directory: { mode: 'ldap', ldap: ldapConfig } } }), logger: mockServices.logger.mock() });

  it('reads gcpCore.directory.ldap', async () => {
    const { ldap } = await setup({ mode: 'starttls' });
    const core = build({
      url: ldap.url,
      startTls: true,
      ca: certificate.cert,
      bindDn: 'cn=reader',
      bindPassword: 'test-bind-value',
      baseDn: people,
      filter: '(mail={email})',
      departed: { baseDn: departedBase },
      fields,
      timeoutMs: 1000,
      connectTimeoutMs: 1000,
    });
    expect(core.directory.id).toBe('ldap');
    expect((await core.directory.getAccount('alice@example.com'))?.attributes).toEqual({ roleCode: 'DEV' });
    expect(await core.directory.getActivity('gone@example.com')).toBe('inactive');
  });

  it('refuses at start a missing block, a missing setting or a plain URL', () => {
    expect(() => build(undefined as any)).toThrow(/ldap/);
    expect(() => build({ url: 'ldap://ldap.example.com', bindDn: 'cn=r', bindPassword: 'p', baseDn: people })).toThrow(/plain connection/);
    expect(() => build({ url: 'ldaps://ldap.example.com', baseDn: people })).toThrow(/bindDn/);
  });
});
