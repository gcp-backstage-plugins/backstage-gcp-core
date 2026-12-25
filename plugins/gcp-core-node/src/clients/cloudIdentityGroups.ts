import { normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { celEmail } from './google/util';

/** Member of a Cloud Identity group (https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships). */
export interface GroupMember {
  email: string;
  /** Membership roles: OWNER, MANAGER, MEMBER. */
  roles: Array<'OWNER' | 'MANAGER' | 'MEMBER'>;
  type: 'USER' | 'GROUP' | 'SERVICE_ACCOUNT' | 'OTHER';
}

/**
 * Answer of a look-up of one direct membership. `absent` is said only when the look-up answered 404 and the whole group,
 * read in one page, does not hold the account; anything that leaves a doubt is `unknown`, never `absent`:
 * - `denied`: the API answered 401 or 403. Cloud Identity can answer 403 for something that does not exist as for a
 *   missing right: the two are not told apart;
 * - `group_not_found`: the API answered 404 about the group;
 * - `unconfirmed`: the two reads do not settle it: the list holds the account the look-up did not find, the group has
 *   more direct members than one page (1,000), or a membership found is gone when read;
 * - `expired`: the membership is there, every one of its roles past its `expireTime`;
 * - `unavailable`: no answer, a quota (429) or a server error;
 * - `unreadable`: any other answer.
 *
 * What stays open, so that `absent` is not proof enough to take something away from a person on its own: an account
 * asked by an alias (not documented; the list compares the same address), and one added a moment before, that both
 * reads may not show yet. In a group larger than one page, a non-member is always `unknown`.
 */
export type GroupMembershipLookup =
  | { status: 'member' }
  | { status: 'absent' }
  | { status: 'unknown'; reason: 'denied' | 'group_not_found' | 'unconfirmed' | 'expired' | 'unavailable' | 'unreadable' };

/**
 * Cloud Identity Groups API v1 (https://docs.cloud.google.com/identity/docs/reference/rest). `GcpCoreService.clients`
 * wraps the writes in `shadowWrite()`.
 */
export interface CloudIdentityGroupsClient {
  /** Direct members of the group (`groups.memberships.list`). */
  listMembers(groupEmail: string): Promise<GroupMember[]>;
  /** Every group the user belongs to, directly or through nested groups (`memberships.searchTransitiveGroups`). */
  listUserGroups(userEmail: string): Promise<string[]>;
  /** Transitive membership test (`memberships.checkTransitiveMembership`). */
  isMember(groupEmail: string, memberEmail: string): Promise<boolean>;
  /**
   * Whether one account is a **direct** member of the group, without listing it (`groups.memberships.lookup`,
   * https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/lookup): the key is the one
   * `removeMember` looks up. Both built-in clients offer it; optional because a client of the adopter written before
   * it has none, so list the members then. It never throws for what Google answers, only for a value that is no e-mail.
   */
  lookupMember?(groupEmail: string, memberEmail: string): Promise<GroupMembershipLookup>;
  /** Adds a MEMBER (`memberships.create`); already a member = no-op. */
  addMember(groupEmail: string, memberEmail: string): Promise<void>;
  /** Removes the membership (`memberships.lookup` + `memberships.delete`); not a member = no-op. */
  removeMember(groupEmail: string, memberEmail: string): Promise<void>;
}

/** In-memory twin. `groups`: group e-mail → member e-mails (a member may be a group: nesting is followed). */
export function createSimulatedCloudIdentityGroupsClient(groups: Record<string, string[]> = {}) {
  const state = new Map<string, Set<string>>();
  const denied = new Set<string>();
  for (const [g, members] of Object.entries(groups)) state.set(normalizeEmail(g), new Set(members.map(normalizeEmail)));
  const transitive = (member: string): Set<string> => {
    const found = new Set<string>();
    const queue = [member];
    while (queue.length) {
      const m = queue.shift()!;
      for (const [g, members] of state) {
        if (members.has(m) && !found.has(g)) {
          found.add(g);
          queue.push(g);
        }
      }
    }
    return found;
  };
  const client: CloudIdentityGroupsClient &
    Required<Pick<CloudIdentityGroupsClient, 'lookupMember'>> & {
      state: Map<string, Set<string>>;
      /** Groups (lowercased) whose look-up answers `unknown`, to test a missing right. */
      denied: Set<string>;
    } = {
    state,
    denied,
    async lookupMember(groupEmail, memberEmail) {
      const id = celEmail(memberEmail);
      const g = celEmail(groupEmail);
      if (denied.has(g)) return { status: 'unknown', reason: 'denied' };
      const members = state.get(g);
      if (!members) return { status: 'unknown', reason: 'group_not_found' };
      return { status: members.has(id) ? 'member' : 'absent' };
    },
    async listMembers(groupEmail) {
      return [...(state.get(normalizeEmail(groupEmail)) ?? [])].sort().map(email => ({
        email,
        roles: ['MEMBER'],
        type: state.has(email) ? 'GROUP' : 'USER',
      }));
    },
    async listUserGroups(userEmail) {
      return [...transitive(normalizeEmail(userEmail))].sort();
    },
    async isMember(groupEmail, memberEmail) {
      return transitive(normalizeEmail(memberEmail)).has(normalizeEmail(groupEmail));
    },
    async addMember(groupEmail, memberEmail) {
      const g = normalizeEmail(groupEmail);
      if (!state.has(g)) state.set(g, new Set());
      state.get(g)!.add(normalizeEmail(memberEmail));
    },
    async removeMember(groupEmail, memberEmail) {
      state.get(normalizeEmail(groupEmail))?.delete(normalizeEmail(memberEmail));
    },
  };
  return client;
}
