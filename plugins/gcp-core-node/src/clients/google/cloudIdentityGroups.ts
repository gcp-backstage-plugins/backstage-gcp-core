import { GcpCoreError, normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from '../../auth/http';
import { collect, paginateTokens } from '../../helpers/paginate';
import type { CloudIdentityGroupsClient, GroupMember } from '../cloudIdentityGroups';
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
  roles?: Array<{ name?: string }>;
  type?: string;
}

/**
 * Cloud Identity Groups API v1 over the shared HTTP client (https://docs.cloud.google.com/identity/docs/reference/rest):
 * - `groups.lookup` (group e-mail → `groups/<id>`), cached for the life of the client;
 * - `groups.memberships.list` (`view=FULL`), `searchTransitiveGroups`, `checkTransitiveMembership`;
 * - `groups.memberships.create`, `lookup` and `delete` for writes, which `createGcpCoreService` wraps in `shadowWrite()`.
 * The identity needs a Cloud Identity / Workspace admin role that can read (and, for writes, manage) groups: see
 * `docs/iam-permissions.md` and #17.
 */
export function createGoogleCloudIdentityGroupsClient(options: { http: GcpHttpClient }): CloudIdentityGroupsClient {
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

  return {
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
        ({ name } = await http.request<{ name?: string }>({
          url: `${BASE}/${parent}/memberships:lookup`,
          query: { 'memberKey.id': id },
          target: TARGET,
          operation: 'memberships.lookup',
        }));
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
