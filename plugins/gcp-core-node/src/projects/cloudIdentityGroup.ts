import { GcpCoreError, maxAccessLevel, ProjectAccessLevel, ScopedGcpProject } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { CloudIdentityGroupsClient } from '../clients';
import type { ProjectInventory } from '../inventory';
import { resolverFromLister } from './base';
import type { GcpProjectAccessResolver } from './types';

/** An explicit group grant: the level on the listed projects and on every project under the listed folders. */
export interface GroupMapping {
  group: string;
  level: ProjectAccessLevel;
  projects?: string[];
  folders?: string[];
}

/** Options of the `cloud-identity-group` resolver. */
export interface CloudIdentityGroupResolverOptions {
  inventory: ProjectInventory;
  /** When given, the user's groups are read transitively from Cloud Identity (added to the groups passed in). */
  groups?: CloudIdentityGroupsClient;
  /**
   * Also accept the group e-mails passed by the caller (from catalog Group entities) as proven membership. Default
   * false: anyone able to edit a catalog Group could otherwise claim any Google group.
   */
  trustCallerGroups?: boolean;
  /** e.g. `gcp-{project}-admins@example.com` → `configure`. */
  configurePattern?: string;
  /** e.g. `gcp-{project}-viewers@example.com` → `read`. */
  readPattern?: string;
  mappings?: GroupMapping[];
}

/** Project id syntax (https://docs.cloud.google.com/resource-manager/docs/creating-managing-projects#before_you_begin). */
const PROJECT_ID = '([a-z][a-z0-9-]{4,28}[a-z0-9])';

function compilePattern(pattern: string): RegExp {
  const parts = pattern.trim().toLowerCase().split('{project}');
  if (parts.length !== 2) {
    throw new GcpCoreError('CONFIG_INVALID', `gcpCore.accessResolver.groupPattern: "${pattern}" must contain {project} once`);
  }
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // operator-configured pattern, escaped around a constant group
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  return new RegExp(`^${esc(parts[0])}${PROJECT_ID}${esc(parts[1])}$`);
}

/**
 * `cloud-identity-group` (spec §3.1): levels from group membership only, through naming patterns (the project id is
 * read from the group e-mail) and explicit mappings. Only projects present in the inventory are returned.
 */
export function createCloudIdentityGroupResolver(options: CloudIdentityGroupResolverOptions): GcpProjectAccessResolver {
  const patterns: Array<[RegExp, ProjectAccessLevel]> = [];
  if (options.configurePattern) patterns.push([compilePattern(options.configurePattern), 'configure']);
  if (options.readPattern) patterns.push([compilePattern(options.readPattern), 'read']);
  const mappings = (options.mappings ?? []).map(m => ({ ...m, group: m.group.trim().toLowerCase() }));

  return resolverFromLister('cloud-identity-group', async (email, userGroups) => {
    // Group membership is proven by Cloud Identity only; e-mails supplied by the caller (catalog Group entities) count
    // only when the adopter declares that source trusted (`trustCallerGroups`).
    const groups = new Set(options.trustCallerGroups ? userGroups.filter(g => g.includes('@') && !g.includes('/')) : []);
    if (options.groups) for (const g of await options.groups.listUserGroups(email)) groups.add(g);
    const byProject = new Map<string, ProjectAccessLevel>();
    const byFolder = new Map<string, ProjectAccessLevel>();
    const grant = (map: Map<string, ProjectAccessLevel>, key: string, level: ProjectAccessLevel) => {
      const prev = map.get(key);
      map.set(key, prev ? maxAccessLevel([prev, level])! : level);
    };
    for (const g of groups) {
      for (const [re, level] of patterns) {
        const m = re.exec(g);
        if (m) grant(byProject, m[1], level);
      }
    }
    for (const m of mappings) {
      if (!groups.has(m.group)) continue;
      for (const p of m.projects ?? []) grant(byProject, p, m.level);
      // `123` and `folders/123` name the same folder (as in scopeFolders).
      for (const f of m.folders ?? []) grant(byFolder, folderKey(f), m.level);
    }
    if (!byProject.size && !byFolder.size) return [];
    const out: ScopedGcpProject[] = [];
    for (const { organizationId: _org, ...p } of await options.inventory.listProjects()) {
      const levels = [byProject.get(p.projectId), ...(p.ancestorFolderIds ?? []).map(f => byFolder.get(folderKey(f)))].filter(
        (l): l is ProjectAccessLevel => !!l,
      );
      if (levels.length) out.push({ ...p, accessLevel: maxAccessLevel(levels)!, accessSource: 'cloud-identity-group' });
    }
    return out;
  });
}

function folderKey(id: string): string {
  return id.startsWith('folders/') ? id : `folders/${id}`;
}
