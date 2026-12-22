import { normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';

/** Member of a Cloud Identity group (https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships). */
export interface GroupMember {
  email: string;
  /** Membership roles: OWNER, MANAGER, MEMBER. */
  roles: Array<'OWNER' | 'MANAGER' | 'MEMBER'>;
  type: 'USER' | 'GROUP' | 'SERVICE_ACCOUNT' | 'OTHER';
}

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
  /** Adds a MEMBER (`memberships.create`); already a member = no-op. */
  addMember(groupEmail: string, memberEmail: string): Promise<void>;
  /** Removes the membership (`memberships.lookup` + `memberships.delete`); not a member = no-op. */
  removeMember(groupEmail: string, memberEmail: string): Promise<void>;
}

/** In-memory twin. `groups`: group e-mail → member e-mails (a member may be a group: nesting is followed). */
export function createSimulatedCloudIdentityGroupsClient(groups: Record<string, string[]> = {}) {
  const state = new Map<string, Set<string>>();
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
  const client: CloudIdentityGroupsClient & { state: Map<string, Set<string>> } = {
    state,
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
