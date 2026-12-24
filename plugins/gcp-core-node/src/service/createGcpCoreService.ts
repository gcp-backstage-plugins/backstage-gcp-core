import type { LoggerService } from '@backstage/backend-plugin-api';
import { referencePrefixes } from '../helpers/trustedFields';
import { LOCAL_MODES, shadowClient, shadowGitOpsProvider, type ShadowableClients, shadowItsmHook, shadowNotificationProvider } from './shadowProviders';
import type { Config } from '@backstage/config';
import { GcpCoreError, PROJECT_ACCESS_LEVELS, ProjectAccessLevel } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createAdcAuth, createSimulatedAuth } from '../auth/adc';
import { createGcpHttpClient, FetchLike, isGoogleApiHost } from '../auth/http';
import { createServiceAccountAuth } from '../auth/serviceAccountToken';
import { createInMemoryTelemetryRecorder } from '../helpers/telemetry';
import {
  createGoogleBigQueryReader,
  createGoogleCloudAssetClient,
  createGoogleCloudIdentityGroupsClient,
  createGoogleServiceUsageClient,
  createSimulatedBigQueryReader,
  createSimulatedCloudAssetClient,
  createSimulatedCloudIdentityGroupsClient,
  createSimulatedServiceUsageClient,
} from '../clients';
import {
  ARCHIVED_AS,
  createCatalogDirectoryProvider,
  createGoogleWorkspaceDirectoryProvider,
  createHttpDirectoryProvider,
  createLdapDirectoryProvider,
  createSimulatedDirectoryProvider,
  DIRECTORY_USER_READONLY_SCOPE,
  DirectoryProvider,
} from '../directory';
import { createGithubGitOpsProvider, createGitlabGitOpsProvider, createSimulatedGitOpsProvider } from '../gitops';
import {
  createGithubIssueItsmHook,
  createGitlabIssueItsmHook,
  createJiraItsmHook,
  createLogItsmHook,
  createSimulatedItsmHook,
  createWebhookItsmHook,
  GcpItsmHook,
} from '../itsm';
import {
  BackstageNotificationSink,
  createBackstageNotificationProvider,
  createLogNotificationProvider,
  createSimulatedNotificationProvider,
  createSmtpNotificationProvider,
  createSmtpTransportFromConfig,
  NotificationProvider,
} from '../notify';
import { createResourceManagerInventory, createSimulatedInventory } from '../inventory';
import {
  CatalogProjectSource,
  CatalogUserSource,
  createBackstageCatalogResolver,
  createCachedProjectAccessResolver,
  createCloudIdentityGroupResolver,
  createDeferredCatalogSource,
  createGcpIamResolver,
  createCompositeProjectAccessResolver,
  createScopedProjectAccessResolver,
  createScopeGuard,
  createSimulatedProjectAccessResolver,
  GcpProjectAccessResolver,
} from '../projects';
import { readGcpCoreSettings } from './config';
import type { GcpCoreOverrides, GcpCoreService } from './types';

/** Inputs to build a service outside the factory (tests, custom wiring). */
export interface CreateGcpCoreServiceOptions {
  config: Config;
  logger: LoggerService;
  /** Replace any part (an internal IAM/CMDB/ITSM integration) without forking. */
  overrides?: GcpCoreOverrides;
  /** Default `process.env.NODE_ENV`. */
  nodeEnv?: string;
  /** Test seam: the fetch used by every outbound client. */
  fetch?: FetchLike;
}

const notYet = (what: string): never => {
  throw new GcpCoreError(
    'CONFIG_INVALID',
    `${what} is not available in this version of gcp-core; use "simulated" or provide an override`,
  );
};

/** Lets the plugin-scoped factory hand its catalog client to the root-context service (see `gcpCoreServiceRef`). */
export const catalogAttachers = new WeakMap<GcpCoreService, (source: CatalogProjectSource & CatalogUserSource) => void>();
const notificationAttachers = new WeakMap<GcpCoreService, (sink: BackstageNotificationSink) => void>();

/**
 * Hands Backstage's notification service to gcp-core for `notifications.mode: backstage-notifications`, from a
 * backend module of the adopter (`deps: { gcpCore: gcpCoreServiceRef, notifications: notificationService }`,
 * HOW_TO_INTEGRATE.md). The first attached service wins.
 */
export function attachGcpCoreNotificationService(core: GcpCoreService, sink: BackstageNotificationSink): void {
  notificationAttachers.get(core)?.(sink);
}

/** An access level read from configuration: absent = undefined, unknown = CONFIG_INVALID at start (fail closed). */
const levelKey = (c: Config | undefined, key: string, path: string, allowed: readonly string[] = PROJECT_ACCESS_LEVELS) => {
  const v = c?.getOptionalString(key);
  if (v !== undefined && !allowed.includes(v)) {
    throw new GcpCoreError('CONFIG_INVALID', `gcpCore.accessResolver.${path} must be one of ${allowed.join(', ')}`);
  }
  return v;
};

/** Builds the service from `gcpCore` configuration (the default factory of `gcpCoreServiceRef` calls this). */
export function createGcpCoreService(options: CreateGcpCoreServiceOptions): GcpCoreService {
  const { config, logger } = options;
  const o = options.overrides ?? {};
  const settings = readGcpCoreSettings(config, { nodeEnv: options.nodeEnv ?? process.env.NODE_ENV });
  const simulatedClients = settings.clientsMode === 'simulated';

  const auth =
    o.auth ??
    (simulatedClients
      ? createSimulatedAuth({ quotaProject: settings.quotaProject })
      : createAdcAuth({ quotaProject: settings.quotaProject }));
  // Call telemetry (SUITE §5): every outbound client records through one recorder. Default: in memory, purged on the
  // 10-day retention every 6 hours; a plugin with a database passes overrides.telemetry (createDatabaseTelemetryRecorder).
  const telemetry = o.telemetry ?? createInMemoryTelemetryRecorder({ maxEvents: 10_000 });
  setInterval(() => void telemetry.purge().catch(() => undefined), 6 * 3600_000).unref();
  const seams = { telemetry, ...(options.fetch ? { fetch: options.fetch } : {}) };
  // The ADC token goes to Google API hosts only, over https in every environment (no plain-http localhost exception:
  // no Google API host is local). GcpCoreService.http is also used by the plugins.
  const http = createGcpHttpClient({
    auth,
    ...seams,
    allowedHosts: isGoogleApiHost,
    production: true,
  });

  const shadowCtx = { shadowMode: settings.shadowMode, logger, audit: o.audit };
  // The write methods of the Google clients (Cloud Identity addMember/removeMember, Service Usage enable/disable) pass
  // through the shadow boundary here, so a direct call through `service.clients` honours shadowMode (SUITE.md §5).
  // As for the providers, only a built-in simulated twin is left unwrapped; an override is always wrapped.
  const guarded = <K extends keyof ShadowableClients>(name: K, override: ShadowableClients[K] | undefined, simulated: () => ShadowableClients[K], google: () => ShadowableClients[K]) => {
    if (override) return shadowClient(name, override, shadowCtx);
    return simulatedClients ? simulated() : shadowClient(name, google(), shadowCtx);
  };
  const clients: GcpCoreService['clients'] = {
    cloudIdentityGroups: guarded('cloudIdentityGroups', o.clients?.cloudIdentityGroups, createSimulatedCloudIdentityGroupsClient, () =>
      createGoogleCloudIdentityGroupsClient({ http }),
    ),
    serviceUsage: guarded('serviceUsage', o.clients?.serviceUsage, createSimulatedServiceUsageClient, () => createGoogleServiceUsageClient({ http })),
    cloudAsset: o.clients?.cloudAsset ?? (simulatedClients ? createSimulatedCloudAssetClient() : createGoogleCloudAssetClient({ http })),
    bigQuery:
      o.clients?.bigQuery ??
      (simulatedClients
        ? createSimulatedBigQueryReader()
        : createGoogleBigQueryReader({
            http,
            defaultProjectId: settings.quotaProject,
            defaultMaximumBytesBilled: config.getOptionalString('gcpCore.clients.bigQuery.maximumBytesBilled'),
          })),
  };
  const inventory =
    o.inventory ??
    (simulatedClients
      ? createSimulatedInventory()
      : createResourceManagerInventory({
          http,
          projectQuery: config.getOptionalString('gcpCore.inventory.projectQuery'),
          environmentLabel: config.getOptionalString('gcpCore.inventory.environmentLabel'),
          ttlSeconds: config.getOptionalNumber('gcpCore.inventory.cacheTtlSeconds'),
        }));
  const deferredCatalog = createDeferredCatalogSource();
  const catalogSource = o.catalog ?? deferredCatalog;
  const userSource: CatalogUserSource = o.catalogUsers ?? deferredCatalog;
  const ar = config.getOptionalConfig('gcpCore.accessResolver');

  const resolverFor = (mode: string): GcpProjectAccessResolver => {
    if (mode === 'simulated') {
      return createSimulatedProjectAccessResolver({
        adminPrincipals: config.getOptionalStringArray('gcpCore.accessResolver.simulated.adminPrincipals'),
        everyoneReads: config.getOptionalBoolean('gcpCore.accessResolver.simulated.everyoneReads'),
      });
    }
    if (mode === 'gcp-iam') {
      const searchScope = ar?.getOptionalString('gcpIam.searchScope');
      if (!searchScope) {
        throw new GcpCoreError('CONFIG_INVALID', 'gcpCore.accessResolver.gcpIam.searchScope is required (organizations/<n> or folders/<n>)');
      }
      return createGcpIamResolver({
        cloudAsset: clients.cloudAsset,
        inventory,
        groups: ar?.getOptionalBoolean('gcpIam.expandGroups') === false ? undefined : clients.cloudIdentityGroups,
        searchScope,
        readRoles: ar?.getOptionalStringArray('gcpIam.readRoles'),
        configureRoles: ar?.getOptionalStringArray('gcpIam.configureRoles'),
        platformAdminGroups: ar?.getOptionalStringArray('gcpIam.platformAdminGroups'),
        trustCallerGroups: ar?.getOptionalBoolean('trustCatalogGroups') === true,
      });
    }
    if (mode === 'cloud-identity-group') {
      const gp = ar?.getOptionalConfig('groupPattern');
      return createCloudIdentityGroupResolver({
        inventory,
        groups: gp?.getOptionalBoolean('expandGroups') === false ? undefined : clients.cloudIdentityGroups,
        trustCallerGroups: ar?.getOptionalBoolean('trustCatalogGroups') === true,
        // `enabled: false` switches the naming patterns off; explicit mappings still apply.
        configurePattern: gp?.getOptionalBoolean('enabled') === false ? undefined : gp?.getOptionalString('configurePattern'),
        readPattern: gp?.getOptionalBoolean('enabled') === false ? undefined : gp?.getOptionalString('readPattern'),
        mappings: (gp?.getOptionalConfigArray('mappings') ?? []).map((m, i) => ({
          group: m.getString('group'),
          level: (levelKey(m, 'level', `groupPattern.mappings[${i}].level`) ?? 'read') as ProjectAccessLevel,
          projects: m.getOptionalStringArray('projects'),
          folders: m.getOptionalStringArray('folders'),
        })),
      });
    }
    if (mode === 'backstage-catalog') {
      return createBackstageCatalogResolver({
        catalog: catalogSource,
        inventory,
        annotation: ar?.getOptionalString('catalog.annotation'),
        kinds: ar?.getOptionalStringArray('catalog.kinds'),
        ownerLevel: levelKey(ar, 'catalog.ownerLevel', 'catalog.ownerLevel') as ProjectAccessLevel | undefined,
        othersLevel: levelKey(ar, 'catalog.othersLevel', 'catalog.othersLevel', ['none', 'read']) as 'none' | 'read' | undefined,
      });
    }
    return notYet(`accessResolver mode "${mode}"`);
  };
  const scope = createScopeGuard({ scopeProjects: settings.scopeProjects, scopeFolders: settings.scopeFolders });
  const rawResolver =
    o.projects ??
    (settings.accessResolver.mode === 'composite'
      ? createCompositeProjectAccessResolver(settings.accessResolver.compositeOf.map(resolverFor))
      : resolverFor(settings.accessResolver.mode));
  const projects = createCachedProjectAccessResolver(createScopedProjectAccessResolver(rawResolver, scope), {
    ttlSeconds: settings.accessResolver.cacheTtlSeconds,
  });

  const required = (key: string): string => {
    const v = config.getOptionalString(key);
    if (!v) throw new GcpCoreError('CONFIG_INVALID', `${key} is required by the selected mode`);
    return v;
  };

  // SUITE.md §5 "Links: HTTPS only": a token, a client secret or a payload never travels in clear.
  const production = (options.nodeEnv ?? process.env.NODE_ENV) === 'production';
  const checkUrl = (key: string, value: string): string => {
    let u: URL;
    try {
      u = new URL(value);
    } catch {
      throw new GcpCoreError('CONFIG_INVALID', `${key} must be an https URL`);
    }
    if (u.username || u.password) throw new GcpCoreError('CONFIG_INVALID', `${key} must not carry credentials`);
    const local = u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && !production;
    if (u.protocol !== 'https:' && !local) throw new GcpCoreError('CONFIG_INVALID', `${key} must be an https URL (http://localhost only outside production)`);
    return value;
  };
  const requiredUrl = (key: string) => checkUrl(key, required(key));
  /** An enumerated key: absent = `fallback`, anything else outside `allowed` = CONFIG_INVALID at start. */
  const oneOfKey = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
    const v = config.getOptionalString(key);
    if (v === undefined) return fallback;
    if (!(allowed as readonly string[]).includes(v)) throw new GcpCoreError('CONFIG_INVALID', `${key} must be one of ${allowed.join(', ')}`);
    return v as T;
  };
  const optionalUrl = (key: string) => {
    const v = config.getOptionalString(key);
    return v === undefined ? undefined : checkUrl(key, v);
  };

  // Tracker keys and autolink prefixes broken inside trusted values of forge text (helpers/trustedFields), checked at start.
  const references = { referencePrefixes: referencePrefixes(config.getOptionalStringArray('gcpCore.referencePrefixes')) };
  const itsmFor = (mode: string): GcpItsmHook => {
    if (mode === 'log') return createLogItsmHook(logger);
    if (mode === 'simulated') return createSimulatedItsmHook();
    const k = 'gcpCore.itsm';
    if (mode === 'jira-dc' || mode === 'jira-cloud') {
      const authType = oneOfKey(`${k}.jira.authType`, ['bearer', 'basic'] as const, mode === 'jira-cloud' ? 'basic' : 'bearer');
      return createJiraItsmHook({
        ...seams,
        ...references,
        flavor: mode === 'jira-cloud' ? 'cloud' : 'dc',
        baseUrl: requiredUrl(`${k}.jira.baseUrl`),
        projectKey: required(`${k}.jira.projectKey`),
        issueType: config.getOptionalString(`${k}.jira.issueType`),
        authType,
        email: authType === 'basic' ? required(`${k}.jira.email`) : undefined,
        token: required(`${k}.jira.token`),
        labels: config.getOptionalStringArray(`${k}.jira.labels`),
        transitionId: config.getOptionalString(`${k}.jira.transitionId`),
      });
    }
    if (mode === 'gitlab-issue') {
      return createGitlabIssueItsmHook({
        ...seams,
        ...references,
        baseUrl: requiredUrl(`${k}.gitlab.baseUrl`),
        project: required(`${k}.gitlab.project`),
        token: required(`${k}.gitlab.token`),
        labels: config.getOptionalStringArray(`${k}.gitlab.labels`),
      });
    }
    if (mode === 'github-issue') {
      return createGithubIssueItsmHook({
        ...seams,
        ...references,
        apiBaseUrl: optionalUrl(`${k}.github.apiBaseUrl`),
        repository: required(`${k}.github.repository`),
        token: required(`${k}.github.token`),
        labels: config.getOptionalStringArray(`${k}.github.labels`),
      });
    }
    if (mode === 'webhook') {
      const secret = config.getOptionalString(`${k}.webhook.secret`);
      if (!secret) logger.warn('gcp-core: itsm.webhook.secret is not set, webhook events are sent unsigned');
      return createWebhookItsmHook({
        ...seams, url: requiredUrl(`${k}.webhook.url`), secret });
    }
    return notYet(`itsm mode "${mode}"`);
  };
  // Every provider that writes outside the process, built-in or override, goes through shadowWrite() (SUITE.md §5).
  // Only a built-in local mode skips the boundary; an override is always wrapped, whatever its id.
  const builtInItsm = () => (LOCAL_MODES.has(settings.itsmMode) ? itsmFor(settings.itsmMode) : shadowItsmHook(itsmFor(settings.itsmMode), shadowCtx));
  const itsm = o.itsm ? shadowItsmHook(o.itsm, shadowCtx) : builtInItsm();

  const gitopsFor = (provider: string) => {
    if (provider === 'simulated') return createSimulatedGitOpsProvider({ shadowMode: settings.shadowMode });
    const base = {
      ...seams,
      ...references,
      token: required('gcpCore.gitops.token'),
      defaultBranch: config.getOptionalString('gcpCore.gitops.defaultBranch'),
      shadowMode: settings.shadowMode,
    };
    if (provider === 'gitlab') return createGitlabGitOpsProvider({ ...base, baseUrl: requiredUrl('gcpCore.gitops.baseUrl') });
    if (provider === 'github') return createGithubGitOpsProvider({ ...base, apiBaseUrl: optionalUrl('gcpCore.gitops.baseUrl') });
    return notYet(`gitops provider "${provider}"`);
  };
  const gitops = shadowGitOpsProvider(o.gitops ?? gitopsFor(settings.gitopsProvider), {
    ...shadowCtx,
    autoMergeEnvironments: settings.gitopsAutoMergeEnvironments,
  });

  const directoryFor = (mode: string): DirectoryProvider => {
    if (mode === 'simulated') return createSimulatedDirectoryProvider();
    if (mode === 'catalog') return createCatalogDirectoryProvider(userSource, { logger });
    if (mode === 'http') {
      const h = config.getConfig('gcpCore.directory.http');
      const authType = oneOfKey('gcpCore.directory.http.authType', ['bearer', 'header', 'oauth2-client-credentials'] as const, 'bearer');
      const headerName = h.getOptionalString('headerName');
      // An HTTP field name is a token (RFC 9110 §5.1, https://www.rfc-editor.org/rfc/rfc9110#section-5.1).
      if (headerName !== undefined && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(headerName)) {
        throw new GcpCoreError('CONFIG_INVALID', 'gcpCore.directory.http.headerName must be an HTTP header name');
      }
      const fields = h.getOptionalConfig('fields');
      const manager = h.getOptionalConfig('managerLookup');
      return createHttpDirectoryProvider({
        ...seams,
        logger,
        url: requiredUrl('gcpCore.directory.http.url'),
        authType,
        headerName,
        token: authType === 'oauth2-client-credentials' ? undefined : required('gcpCore.directory.http.token'),
        clientCredentials:
          authType === 'oauth2-client-credentials'
            ? {
                tokenUrl: requiredUrl('gcpCore.directory.http.tokenUrl'),
                clientId: required('gcpCore.directory.http.clientId'),
                clientSecret: required('gcpCore.directory.http.clientSecret'),
                scope: h.getOptionalString('scope'),
              }
            : undefined,
        fields: fields && {
          active: fields.getOptionalString('active'),
          activeValues: fields.getOptionalStringArray('activeValues'),
          inactiveValues: fields.getOptionalStringArray('inactiveValues'),
          displayName: fields.getOptionalString('displayName'),
          managerEmail: fields.getOptionalString('managerEmail'),
          attributes: fields.getOptional<Record<string, string>>('attributes'),
        },
        managerLookup: manager && {
          idField: manager.getString('idField'),
          url: checkUrl('gcpCore.directory.http.managerLookup.url', manager.getString('url')),
          emailField: manager.getString('emailField'),
        },
      });
    }
    if (mode === 'google-workspace') {
      const g = config.getConfig('gcpCore.directory.googleWorkspace');
      const serviceAccount = g.getOptionalString('serviceAccount');
      const fields = g.getOptionalConfig('fields');
      // ADC itself carries the directory scope, or, with serviceAccount, asks IAM Credentials for a token that does.
      const directoryAuth = serviceAccount
        ? createServiceAccountAuth({
            http: createGcpHttpClient({ auth: createAdcAuth(), ...seams, allowedHosts: isGoogleApiHost, production: true }),
            serviceAccount,
            scopes: [DIRECTORY_USER_READONLY_SCOPE],
          })
        : createAdcAuth({ quotaProject: settings.quotaProject, scopes: [DIRECTORY_USER_READONLY_SCOPE] });
      return createGoogleWorkspaceDirectoryProvider({
        ...seams,
        auth: directoryAuth,
        customerId: required('gcpCore.directory.googleWorkspace.customerId'),
        domains: g.getOptionalStringArray('domains') ?? [],
        archivedAs: oneOfKey('gcpCore.directory.googleWorkspace.archivedAs', ARCHIVED_AS, 'unknown'),
        fields: fields && {
          displayName: fields.getOptionalString('displayName'),
          managerEmail: fields.getOptionalString('managerEmail'),
          attributes: fields.getOptional<Record<string, string>>('attributes'),
        },
      });
    }
    if (mode === 'ldap') {
      const l = config.getConfig('gcpCore.directory.ldap');
      const departed = l.getOptionalConfig('departed');
      const fields = l.getOptionalConfig('fields');
      return createLdapDirectoryProvider({
        telemetry,
        url: required('gcpCore.directory.ldap.url'),
        startTls: l.getOptionalBoolean('startTls'),
        ca: l.getOptionalString('ca'),
        bindDn: required('gcpCore.directory.ldap.bindDn'),
        bindPassword: required('gcpCore.directory.ldap.bindPassword'),
        baseDn: required('gcpCore.directory.ldap.baseDn'),
        filter: l.getOptionalString('filter'),
        departed: departed && { baseDn: departed.getString('baseDn'), filter: departed.getOptionalString('filter') },
        fields: fields && {
          displayName: fields.getOptionalString('displayName'),
          managerEmail: fields.getOptionalString('managerEmail'),
          active: fields.getOptionalString('active'),
          activeValues: fields.getOptionalStringArray('activeValues'),
          inactiveValues: fields.getOptionalStringArray('inactiveValues'),
          attributes: fields.getOptional<Record<string, string>>('attributes'),
        },
        timeoutMs: l.getOptionalNumber('timeoutMs'),
        connectTimeoutMs: l.getOptionalNumber('connectTimeoutMs'),
      });
    }
    return notYet(`directory mode "${mode}"`);
  };
  const directory = o.directory ?? directoryFor(settings.directoryMode);

  let notificationSink: BackstageNotificationSink | undefined;
  const notificationsFor = (mode: string): NotificationProvider => {
    if (mode === 'log') return createLogNotificationProvider(logger);
    if (mode === 'simulated') return createSimulatedNotificationProvider();
    if (mode === 'smtp') {
      const from = required('gcpCore.notifications.smtp.from');
      const transport = o.smtpTransport ?? createSmtpTransportFromConfig(config.getOptionalConfig('gcpCore.notifications.smtp'));
      return createSmtpNotificationProvider({ transport, from, telemetry, logger });
    }
    if (mode === 'backstage-notifications') {
      return createBackstageNotificationProvider({ sink: () => notificationSink, users: userSource, logger });
    }
    return notYet(`notifications mode "${mode}"`);
  };
  const builtInNotifications = () => {
    const built = notificationsFor(settings.notificationsMode);
    return LOCAL_MODES.has(settings.notificationsMode) ? built : shadowNotificationProvider(built, shadowCtx);
  };
  const notifications = o.notifications ? shadowNotificationProvider(o.notifications, shadowCtx) : builtInNotifications();

  const external = [
    o.itsm || !LOCAL_MODES.has(settings.itsmMode) ? 'itsm' : undefined,
    o.notifications || !LOCAL_MODES.has(settings.notificationsMode) ? 'notifications' : undefined,
    o.gitops || !LOCAL_MODES.has(settings.gitopsProvider) ? 'gitops' : undefined,
  ].filter(Boolean);
  if (!o.audit && external.length) {
    // SUITE.md §5: a skipped or executed write is audited. The service lives in the root context, without a plugin
    // database: the adopter passes an audit log (HOW_TO_INTEGRATE.md §5).
    logger.warn(
      `gcp-core: no overrides.audit, the writes of ${external.join(', ')} (and their shadow skips) are logged but not audited`,
    );
  }
  if (settings.defaulted.length) {
    logger.warn(`gcp-core: simulated or no-op defaults in use for ${settings.defaulted.join(', ')}`);
  }
  logger.info('gcp-core ready', {
    shadowMode: settings.shadowMode,
    accessResolver: projects.id,
    itsm: itsm.id,
    gitops: gitops.id,
    directory: directory.id,
    notifications: notifications.id,
    auth: auth.mode,
    inventory: inventory.id,
  });
  const service: GcpCoreService = { settings, auth, http, telemetry, projects, scope, inventory, itsm, gitops, directory, notifications, clients };
  catalogAttachers.set(service, source => deferredCatalog.attach(source));
  notificationAttachers.set(service, sink => {
    notificationSink ??= sink;
  });
  return service;
}
