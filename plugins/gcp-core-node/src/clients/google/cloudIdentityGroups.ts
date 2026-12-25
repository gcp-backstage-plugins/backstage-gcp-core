import { GcpCoreError, normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from '../../auth/http';
import { collect, paginateTokens } from '../../helpers/paginate';
import type { CloudIdentityGroupsClient, GroupMember, GroupMembershipLookup } from '../cloudIdentityGroups';
import { celEmail } from './util';

const BASE = 'https://cloudidentity.googleapis.com/v1';
const TARGET = 'cloudidentity';
const MEMBER_TYPES = new Set(['USER', 'GROUP', 'SERVICE_ACCOUNT']);
const ROLES = new Set(['OWNER', 'MANAGER', 'MEMBER']);

/** Label carried by Google Groups (discussion forums), required in a searchTransitiveGroups query. */
const DISCUSSION_FORUM_LABEL = 'cloudidentity.googleapis.com/groups.discussion_forum';

interface Membership {
  name?: string;
  preferredMemberKey?: { id?: string };
  roles?: Array<{ name?: string; expiryDetail?: { expireTime?: string } }>;
  type?: string;
}

/** The largest page `memberships.list` gives in the `BASIC` view (`pageSize`, same page as `lookupMember` cites). */
const BASIC_PAGE = 1000;

type UnknownReason = Extract<GroupMembershipLookup, { status: 'unknown' }>['reason'];

/** Why a read says nothing about a membership. A 404 is read by the caller, which knows what was asked. */
function unknownBecause(err: unknown): GroupMembershipLookup {
  const { code, details } = (err ?? {}) as Partial<GcpCoreError>;
  // A group answer without a name is told as NOT_FOUND by `groupName`, but the API did not say 404.
  if (code === 'NOT_FOUND' && (details as { status?: number } | undefined)?.status !== 404) return { status: 'unknown', reason: 'unreadable' };
  const reasons: Partial<Record<string, UnknownReason>> = {
    FORBIDDEN: 'denied',
    NOT_FOUND: 'group_not_found',
    UPSTREAM_UNAVAILABLE: 'unavailable',
  };
  // Not an error of this package: the credentials could not be had.
  return { status: 'unknown', reason: code === undefined ? 'unavailable' : reasons[code] ?? 'unreadable' };
}

/**
 * Cloud Identity Groups API v1 over the shared HTTP client (https://docs.cloud.google.com/identity/docs/reference/rest):
 * - `groups.lookup` (group e-mail → `groups/<id>`), cached for the life of the client;
 * - `groups.memberships.list` (`view=FULL`), `searchTransitiveGroups`, `checkTransitiveMembership`;
 * - `groups.memberships.lookup` for one direct membership (`lookupMember`);
 * - `groups.memberships.create`, `lookup` and `delete` for writes, which `createGcpCoreService` wraps in `shadowWrite()`.
 * The identity needs a Cloud Identity / Workspace admin role that can read (and, for writes, manage) groups: see
 * `docs/iam-permissions.md` and #17.
 */
export function createGoogleCloudIdentityGroupsClient(options: {
  http: GcpHttpClient;
}): CloudIdentityGroupsClient & Required<Pick<CloudIdentityGroupsClient, 'lookupMember'>> {
  const { http } = options;
  const groupNames = new Map<string, Promise<string>>();

  // https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups/lookup
  const groupName = (groupEmail: string): Promise<string> => {
    const key = celEmail(groupEmail);
    let hit = groupNames.get(key);
    if (!hit) {
      hit = http
        .request<{ name?: string }>({ url: `${BASE}/groups:lookup`, query: { 'groupKey.id': key }, target: TARGET, operation: 'groups.lookup' })
        .then(r => {
          if (!r.name) throw new GcpCoreError('NOT_FOUND', 'Cloud Identity group not found');
          return r.name;
        });
      groupNames.set(key, hit);
      hit.catch(() => groupNames.delete(key));
    }
    return hit;
  };

  const membershipName = (parent: string, memberId: string) =>
    http.request<{ name?: string } | null>({
      url: `${BASE}/${parent}/memberships:lookup`,
      query: { 'memberKey.id': memberId },
      target: TARGET,
      operation: 'memberships.lookup',
    });

  /**
   * The look-up gives a name only; the membership says whether it has expired
   * (https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/get, `roles[].expiryDetail`).
   */
  const stillValid = async (name: string): Promise<GroupMembershipLookup> => {
    let found: Membership | null;
    try {
      found = await http.request<Membership | null>({ url: `${BASE}/${name}`, target: TARGET, operation: 'memberships.get' });
    } catch (err) {
      return (err as GcpCoreError).code === 'NOT_FOUND' ? { status: 'unknown', reason: 'unconfirmed' } : unknownBecause(err);
    }
    if (found?.name !== name) return { status: 'unknown', reason: 'unreadable' };
    const expiries = (found.roles ?? []).map(r => r.expiryDetail?.expireTime);
    // A role without an expiry keeps the membership.
    if (expiries.length === 0 || expiries.some(e => e === undefined)) return { status: 'member' };
    const times = expiries.map(e => Date.parse(e!));
    if (times.some(Number.isNaN)) return { status: 'unknown', reason: 'unreadable' };
    return times.every(t => t <= Date.now()) ? { status: 'unknown', reason: 'expired' } : { status: 'member' };
  };

  /**
   * A 404 on the look-up is taken for "not a member" only if the memberships of this very group can be read now and
   * that read, complete in one page, does not hold the account
   * (https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/list). When in doubt the side
   * taken is `unknown`: an `absent` can make a plugin remove somebody.
   */
  const confirmedAbsent = async (parent: string, id: string): Promise<GroupMembershipLookup> => {
    let page: { memberships?: Membership[]; nextPageToken?: string } | null;
    try {
      page = await http.request({
        url: `${BASE}/${parent}/memberships`,
        query: { view: 'BASIC', pageSize: BASIC_PAGE },
        target: TARGET,
        operation: 'memberships.list',
      });
    } catch (err) {
      return unknownBecause(err);
    }
    if (!page) return { status: 'unknown', reason: 'unreadable' };
    const keys = (page.memberships ?? []).map(m => m.preferredMemberKey?.id);
    if (page.nextPageToken || keys.some(k => !k || normalizeEmail(k) === id)) return { status: 'unknown', reason: 'unconfirmed' };
    return { status: 'absent' };
  };

  return {
    // https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/lookup
    async lookupMember(groupEmail, memberEmail) {
      const id = celEmail(memberEmail);
      // The group is resolved anew: an address can have moved to another group since it was cached.
      groupNames.delete(celEmail(groupEmail));
      let parent: string;
      try {
        parent = await groupName(groupEmail);
      } catch (err) {
        return unknownBecause(err);
      }
      let name: string | undefined;
      try {
        name = (await membershipName(parent, id))?.name;
        if (!name?.startsWith(`${parent}/memberships/`)) return { status: 'unknown', reason: 'unreadable' };
      } catch (err) {
        if ((err as GcpCoreError).code !== 'NOT_FOUND') return unknownBecause(err);
      }
      return name ? stillValid(name) : confirmedAbsent(parent, id);
    },

    // https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/list
    async listMembers(groupEmail) {
      const parent = await groupName(groupEmail);
      const items = await collect(
        paginateTokens<Membership>(async pageToken => {
          const r = await http.request<{ memberships?: Membership[]; nextPageToken?: string }>({
            url: `${BASE}/${parent}/memberships`,
            query: { view: 'FULL', pageSize: 500, pageToken },
            target: TARGET,
            operation: 'memberships.list',
          });
          return { items: r.memberships, nextPageToken: r.nextPageToken };
        }),
      ).catch(err => {
        if ((err as GcpCoreError).code !== 'FORBIDDEN') throw err;
        throw new GcpCoreError(
          'CONFIG_INVALID',
          'Cloud Identity refused searchTransitiveGroups: it needs Google Workspace Enterprise or Cloud Identity Premium and read access to group memberships; otherwise set expandGroups: false',
          { target: TARGET, operation: 'memberships.searchTransitiveGroups' },
        );
      });
      return items
        .filter(m => m.preferredMemberKey?.id)
        .map(
          (m): GroupMember => ({
            email: normalizeEmail(m.preferredMemberKey!.id!),
            roles: (m.roles ?? []).map(r => r.name ?? '').filter((r): r is GroupMember['roles'][number] => ROLES.has(r)),
            type: (MEMBER_TYPES.has(m.type ?? '') ? m.type : 'OTHER') as GroupMember['type'],
          }),
        );
    },

    // https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/searchTransitiveGroups
    // Google documents this method as available only to Google Workspace Enterprise and Cloud Identity Premium
    // accounts (same page): a refusal is a configuration problem, said as such.
    async listUserGroups(userEmail) {
      const query = `member_key_id == '${celEmail(userEmail)}' && '${DISCUSSION_FORUM_LABEL}' in labels`;
      const items = await collect(
        paginateTokens<{ groupKey?: { id?: string } }>(async pageToken => {
          const r = await http.request<{ memberships?: Array<{ groupKey?: { id?: string } }>; nextPageToken?: string }>({
            url: `${BASE}/groups/-/memberships:searchTransitiveGroups`,
            query: { query, pageSize: 500, pageToken },
            target: TARGET,
            operation: 'memberships.searchTransitiveGroups',
          });
          return { items: r.memberships, nextPageToken: r.nextPageToken };
        }),
      ).catch(err => {
        if ((err as GcpCoreError).code !== 'FORBIDDEN') throw err;
        throw new GcpCoreError(
          'CONFIG_INVALID',
          'Cloud Identity refused searchTransitiveGroups: it needs Google Workspace Enterprise or Cloud Identity Premium and read access to group memberships; otherwise set expandGroups: false',
          { target: TARGET, operation: 'memberships.searchTransitiveGroups' },
        );
      });
      return [...new Set(items.map(m => m.groupKey?.id).filter((id): id is string => !!id).map(normalizeEmail))].sort();
    },

    // https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/checkTransitiveMembership
    async isMember(groupEmail, memberEmail) {
      const query = `member_key_id == '${celEmail(memberEmail)}'`;
      const parent = await groupName(groupEmail);
      const r = await http.request<{ hasMembership?: boolean }>({
        url: `${BASE}/${parent}/memberships:checkTransitiveMembership`,
        query: { query },
        target: TARGET,
        operation: 'memberships.checkTransitiveMembership',
      });
      return r.hasMembership === true;
    },

    // https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/create
    async addMember(groupEmail, memberEmail) {
      const id = celEmail(memberEmail);
      const parent = await groupName(groupEmail);
      try {
        await http.request({
          method: 'POST',
          url: `${BASE}/${parent}/memberships`,
          body: { preferredMemberKey: { id }, roles: [{ name: 'MEMBER' }] },
          target: TARGET,
          operation: 'memberships.create',
        });
      } catch (err) {
        if ((err as GcpCoreError).code !== 'CONFLICT') throw err; // already a member
      }
    },

    // https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/lookup and .../delete
    async removeMember(groupEmail, memberEmail) {
      const id = celEmail(memberEmail);
      const parent = await groupName(groupEmail);
      let name: string | undefined;
      try {
        name = (await membershipName(parent, id))?.name;
      } catch (err) {
        if ((err as GcpCoreError).code === 'NOT_FOUND') return; // not a member
        throw err;
      }
      if (!name) return;
      try {
        await http.request({ method: 'DELETE', url: `${BASE}/${name}`, target: TARGET, operation: 'memberships.delete' });
      } catch (err) {
        if ((err as GcpCoreError).code !== 'NOT_FOUND') throw err; // removed meanwhile
      }
    },
  };
}
