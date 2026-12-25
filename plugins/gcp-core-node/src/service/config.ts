import type { Config } from '@backstage/config';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';

/** Accepted values of `gcpCore.accessResolver.mode`. */
export const ACCESS_RESOLVER_MODES = ['gcp-iam', 'cloud-identity-group', 'backstage-catalog', 'composite', 'simulated'] as const;
/** Accepted values of `gcpCore.itsm.mode`. */
export const ITSM_MODES = ['jira-dc', 'jira-cloud', 'gitlab-issue', 'github-issue', 'webhook', 'log', 'simulated'] as const;
/** Accepted values of `gcpCore.gitops.provider`. */
export const GITOPS_PROVIDERS = ['gitlab', 'github', 'simulated'] as const;
/** Accepted values of `gcpCore.directory.mode`. */
export const DIRECTORY_MODES = ['catalog', 'http', 'google-workspace', 'ldap', 'simulated'] as const;
/** Accepted values of `gcpCore.notifications.mode`. */
export const NOTIFICATION_MODES = ['smtp', 'log', 'backstage-notifications', 'simulated'] as const;
/** Accepted values of `gcpCore.clients.mode`. */
export const CLIENT_MODES = ['google', 'simulated'] as const;

/** A `gcpCore.accessResolver.mode` value. */
export type AccessResolverMode = (typeof ACCESS_RESOLVER_MODES)[number];
/** A `gcpCore.itsm.mode` value. */
export type ItsmMode = (typeof ITSM_MODES)[number];
/** A `gcpCore.gitops.provider` value. */
export type GitOpsProviderMode = (typeof GITOPS_PROVIDERS)[number];
/** A `gcpCore.directory.mode` value. */
export type DirectoryMode = (typeof DIRECTORY_MODES)[number];
/** A `gcpCore.notifications.mode` value. */
export type NotificationMode = (typeof NOTIFICATION_MODES)[number];
/** A `gcpCore.clients.mode` value. */
export type ClientMode = (typeof CLIENT_MODES)[number];

/** Settings read from `gcpCore.*` (schema: `config.d.ts`; every key in `templates/app-config.example.yaml`). */
export interface GcpCoreSettings {
  /** Default true: no external write runs until the adopter sets `gcpCore.shadowMode: false` (SUITE §5). */
  shadowMode: boolean;
  quotaProject?: string;
  scopeProjects: string[];
  scopeFolders: string[];
  clientsMode: ClientMode;
  accessResolver: {
    mode: AccessResolverMode;
    /** Members of `composite`. */
    compositeOf: Exclude<AccessResolverMode, 'composite'>[];
    cacheTtlSeconds: number;
  };
  itsmMode: ItsmMode;
  gitopsProvider: GitOpsProviderMode;
  /** `gcpCore.gitops.autoMerge.environments`: where a plugin may ask for auto-merge; empty (default): nowhere. */
  gitopsAutoMergeEnvironments?: string[];
  directoryMode: DirectoryMode;
  notificationsMode: NotificationMode;
  /** Modes that were not set explicitly and fell back to a simulator or a no-op. */
  defaulted: string[];
}

function oneOf<T extends string>(config: Config | undefined, key: string, allowed: readonly T[], fallback: T, defaulted: string[], label: string): T {
  const value = config?.getOptionalString(key);
  if (value === undefined) {
    defaulted.push(label);
    return fallback;
  }
  if (!(allowed as readonly string[]).includes(value)) {
    throw new GcpCoreError('CONFIG_INVALID', `gcpCore.${label}: "${value}" is not one of ${allowed.join(', ')}`);
  }
  return value as T;
}

/**
 * Reads and validates `gcpCore`. Without configuration every dependency is simulated (zero cloud, SUITE §5
 * "Simulators"). In production (`NODE_ENV=production`) a mode left unset is an error, so an adopter never runs on
 * simulated data by omission; an explicit `simulated` stays allowed (demo instances).
 */
export function readGcpCoreSettings(root: Config, options: { nodeEnv?: string } = {}): GcpCoreSettings {
  const c = root.getOptionalConfig('gcpCore');
  const defaulted: string[] = [];
  const clientsMode = oneOf(c, 'clients.mode', CLIENT_MODES, 'simulated', defaulted, 'clients.mode');
  const mode = oneOf(c, 'accessResolver.mode', ACCESS_RESOLVER_MODES, 'simulated', defaulted, 'accessResolver.mode');
  const compositeOf = (c?.getOptionalStringArray('accessResolver.compositeOf') ?? []) as GcpCoreSettings['accessResolver']['compositeOf'];
  for (const m of compositeOf) {
    if (m === ('composite' as string) || !(ACCESS_RESOLVER_MODES as readonly string[]).includes(m)) {
      throw new GcpCoreError('CONFIG_INVALID', `gcpCore.accessResolver.compositeOf: "${m}" is not a resolver mode`);
    }
  }
  if (mode === 'composite' && compositeOf.length === 0) {
    throw new GcpCoreError('CONFIG_INVALID', 'gcpCore.accessResolver.compositeOf must list the resolvers of the composite mode');
  }
  const ttl = c?.getOptionalNumber('accessResolver.cacheTtlSeconds') ?? 300;
  if (!(ttl >= 0)) throw new GcpCoreError('CONFIG_INVALID', 'gcpCore.accessResolver.cacheTtlSeconds must be >= 0');

  const settings: GcpCoreSettings = {
    shadowMode: c?.getOptionalBoolean('shadowMode') ?? true,
    quotaProject: c?.getOptionalString('quotaProject') || undefined,
    scopeProjects: c?.getOptionalStringArray('scopeProjects') ?? [],
    scopeFolders: c?.getOptionalStringArray('scopeFolders') ?? [],
    clientsMode,
    accessResolver: { mode, compositeOf, cacheTtlSeconds: ttl },
    itsmMode: oneOf(c, 'itsm.mode', ITSM_MODES, 'log', defaulted, 'itsm.mode'),
    gitopsProvider: oneOf(c, 'gitops.provider', GITOPS_PROVIDERS, 'simulated', defaulted, 'gitops.provider'),
    gitopsAutoMergeEnvironments: c?.getOptionalStringArray('gitops.autoMerge.environments') ?? [],
    directoryMode: oneOf(c, 'directory.mode', DIRECTORY_MODES, 'simulated', defaulted, 'directory.mode'),
    notificationsMode: oneOf(c, 'notifications.mode', NOTIFICATION_MODES, 'log', defaulted, 'notifications.mode'),
    defaulted,
  };
  if (options.nodeEnv === 'production' && defaulted.length > 0) {
    throw new GcpCoreError(
      'CONFIG_INVALID',
      `gcpCore: set these modes explicitly in production (they would default to a simulator or a no-op): ${defaulted
        .map(d => `gcpCore.${d}`)
        .join(', ')}`,
    );
  }
  return settings;
}
