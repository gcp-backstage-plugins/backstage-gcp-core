import { fakeGoogle, SeenRequest } from '../../__testUtils__/fakeGoogle';
import { createSimulatedAuth } from '../../auth/adc';
import { createGcpHttpClient } from '../../auth/http';
import { createInMemoryTelemetryRecorder } from '../../helpers/telemetry';
import { createGoogleCloudIdentityGroupsClient } from './cloudIdentityGroups';

type Reply = { status?: number; json?: unknown } | undefined;
const GROUP = 'team@example.com';
const who = 'alice@example.com';

/** A Google with one group; each of the three reads can be overridden. */
function google(over: { group?: () => Reply; member?: (r: SeenRequest) => Reply; list?: () => Reply; get?: () => Reply } = {}) {
  const fake = fakeGoogle(req => {
    const path = req.url.pathname;
    if (path === '/v1/groups:lookup') return over.group ? over.group() : { json: { name: 'groups/g1' } };
    if (path.endsWith('/memberships:lookup')) return over.member ? over.member(req) : { json: { name: 'groups/g1/memberships/m1' } };
    if (path.endsWith('/memberships')) return over.list ? over.list() : { json: {} };
    if (/\/memberships\/[^/]+$/.test(path)) return over.get ? over.get() : { json: { name: 'groups/g1/memberships/m1', roles: [{ name: 'MEMBER' }] } };
    return undefined;
  });
  const client = createGoogleCloudIdentityGroupsClient({ http: fake.http });
  const calls = () => fake.seen.map(r => `${r.method} ${r.url.pathname}`);
  return { ...fake, client, calls };
}
const unknown = (reason: string) => ({ status: 'unknown', reason });

describe('Cloud Identity: look-up of one direct membership', () => {
  it('member: the group, then groups.memberships.lookup, with the address lowercased', async () => {
    const g = google();
    expect(await g.client.lookupMember(GROUP, 'Alice@Example.com')).toEqual({ status: 'member' });
    expect(g.calls()).toEqual(['GET /v1/groups:lookup', 'GET /v1/groups/g1/memberships:lookup', 'GET /v1/groups/g1/memberships/m1']);
    expect(g.seen[1].url.searchParams.get('memberKey.id')).toBe(who);
  });

  it('absent only on a 404 confirmed by a read of the memberships of the same group', async () => {
    const g = google({ member: () => ({ status: 404 }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual({ status: 'absent' });
    expect(g.calls()[2]).toBe('GET /v1/groups/g1/memberships');
    // The largest page of the basic view (memberships.list, `pageSize`).
    expect(g.seen[2].url.searchParams.get('pageSize')).toBe('1000');
    expect(g.seen[2].url.searchParams.get('view')).toBe('BASIC');
  });

  it.each([
    [403, 'denied'],
    [401, 'denied'],
    [404, 'group_not_found'],
    [503, 'unavailable'],
    [429, 'unavailable'],
    [400, 'unreadable'],
  ])('a 404 on the member is not "absent" when the confirmation answers %i', async (status, reason) => {
    const g = google({ member: () => ({ status: 404 }), list: () => ({ status }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual(unknown(reason));
  });

  const listed = (...ids: string[]) => ids.map((id, i) => ({ name: `groups/g1/memberships/m${i}`, preferredMemberKey: { id } }));

  it('others listed, the account not among them: absent', async () => {
    const g = google({ member: () => ({ status: 404 }), list: () => ({ json: { memberships: listed('bob@example.com') } }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual({ status: 'absent' });
  });

  it.each([
    ['the list holds the account the look-up did not find', { memberships: listed('bob@example.com', 'Alice@Example.com') }],
    ['the group has more members than one page', { memberships: listed('bob@example.com'), nextPageToken: 'p2' }],
    ['a listed membership has no key to compare', { memberships: [{ name: 'groups/g1/memberships/m9' }] }],
  ])('a 404 is not "absent" when %s', async (_name, json) => {
    const g = google({ member: () => ({ status: 404 }), list: () => ({ json }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual(unknown('unconfirmed'));
    expect(g.seen).toHaveLength(3);
  });

  const role = (name: string, expireTime?: string) => ({ name, ...(expireTime ? { expiryDetail: { expireTime } } : {}) });

  it.each([
    ['no expiry', [role('MEMBER')], { status: 'member' }],
    ['an expiry to come', [role('MEMBER', '2999-01-01T00:00:00Z')], { status: 'member' }],
    ['a role that does not expire beside an expired one', [role('OWNER'), role('MEMBER', '2000-01-01T00:00:00Z')], { status: 'member' }],
    ['every role expired', [role('MEMBER', '2000-01-01T00:00:00.123456Z')], unknown('expired')],
    ['an expiry that cannot be read', [role('MEMBER', 'soon')], unknown('unreadable')],
  ])('a membership found with %s', async (_name, roles, expected) => {
    const g = google({ get: () => ({ json: { name: 'groups/g1/memberships/m1', roles } }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual(expected);
  });

  it('a membership read back without its name is unknown', async () => {
    const g = google({ get: () => ({ json: {} }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual(unknown('unreadable'));
  });

  it.each([
    [404, 'unconfirmed'],
    [403, 'denied'],
    [503, 'unavailable'],
  ])('a membership found that cannot be read back (%i) is unknown', async (status, reason) => {
    const g = google({ get: () => ({ status }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual(unknown(reason));
  });

  // A 403 is also what Cloud Identity may answer for something that does not exist: never read as "absent".
  it.each([
    [403, 'denied'],
    [401, 'denied'],
    [500, 'unavailable'],
    [429, 'unavailable'],
    [400, 'unreadable'],
    [302, 'unreadable'],
  ])('a member look-up answering %i is unknown', async (status, reason) => {
    const g = google({ member: () => ({ status }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual(unknown(reason));
  });

  it.each([
    [403, 'denied'],
    [404, 'group_not_found'],
    [502, 'unavailable'],
  ])('a group look-up answering %i is unknown, and the member is not asked', async (status, reason) => {
    const g = google({ group: () => ({ status }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual(unknown(reason));
    expect(g.calls()).toEqual(['GET /v1/groups:lookup']);
  });

  it.each([
    ['no name', {}],
    ['the membership of another group', { name: 'groups/other/memberships/m1' }],
    ['a name that is no membership', { name: 'groups/g1' }],
    ['null', null],
  ])('a 200 with %s is unknown', async (_name, json) => {
    const g = google({ member: () => ({ json }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual(unknown('unreadable'));
  });

  it('a group answer without a name is unknown', async () => {
    const g = google({ group: () => ({ json: {} }) });
    expect(await g.client.lookupMember(GROUP, who)).toEqual(unknown('unreadable'));
  });

  it('no answer at all is unknown', async () => {
    const http = createGcpHttpClient({
      auth: createSimulatedAuth(),
      maxAttempts: 1,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    expect(await createGoogleCloudIdentityGroupsClient({ http }).lookupMember(GROUP, who)).toEqual(unknown('unavailable'));
  });

  it('resolves the group again each time: an address given to another group is not read on the old one', async () => {
    let name = 'groups/g1';
    const g = google({ get: () => ({ json: { name: `${name}/memberships/m1` } }), group: () => ({ json: { name } }), member: r => ({ json: { name: `${r.url.pathname.slice(4, -'/memberships:lookup'.length)}/memberships/m1` } }) });
    await g.client.lookupMember(GROUP, who);
    name = 'groups/g2';
    expect(await g.client.lookupMember(GROUP, who)).toEqual({ status: 'member' });
    expect(g.calls()[4]).toBe('GET /v1/groups/g2/memberships:lookup');
  });

  it('refuses a value that is no e-mail address before any call', async () => {
    const g = google();
    await expect(g.client.lookupMember(GROUP, "x'@example.com")).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(g.seen).toHaveLength(0);
  });

  it('is in the call telemetry, operation by operation and without any address', async () => {
    const telemetry = createInMemoryTelemetryRecorder();
    const http = createGcpHttpClient({
      auth: createSimulatedAuth(),
      telemetry,
      maxAttempts: 1,
      fetch: async url => {
        const status = url.includes('memberships:lookup') ? 404 : 200;
        return { status, ok: status === 200, text: async () => (url.includes('groups:lookup') ? '{"name":"groups/g1"}' : '{}') };
      },
    });
    await createGoogleCloudIdentityGroupsClient({ http }).lookupMember(GROUP, who);
    expect(telemetry.events.map(e => [e.target, e.operation, e.outcome])).toEqual([
      ['cloudidentity', 'groups.lookup', 'ok'],
      ['cloudidentity', 'memberships.lookup', 'error'],
      ['cloudidentity', 'memberships.list', 'ok'],
    ]);
    expect(JSON.stringify(telemetry.events)).not.toContain('@');
  });
});
