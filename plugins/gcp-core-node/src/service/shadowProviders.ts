import type { LoggerService } from '@backstage/backend-plugin-api';
import { GcpCoreError, GitOpsChangeResult, safeErrorSummary } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { CloudIdentityGroupsClient, ServiceUsageClient } from '../clients';
import type { GcpGitOpsProvider, GitOpsChangeRequestInput } from '../gitops';
import { planMutations } from '../gitops/mutations';
import { repoPath } from '../gitops/plan';
import { answered, previewOfReads } from '../gitops/refusals';
import { assertNotMoved, expectedVersions, honoursVersions, previewOf, UNCHECKED, UNVERSIONED, versioned } from '../gitops/versions';
import type { AuditLog } from '../helpers/audit';
import { insideShadowWrite, isAuditAfterWriteError, shadowWrite } from '../helpers/shadowWrite';
import type { GcpItsmHook } from '../itsm';
import type { NotificationProvider } from '../notify';

/** What the shadow wrappers need: the switch, a logger and, when the adopter gives one, an audit log. */
export interface ShadowContext {
  shadowMode: boolean;
  logger: LoggerService;
  audit?: AuditLog;
  /** Environments where the operator allows GitOps auto-merge; absent or empty: nowhere. */
  autoMergeEnvironments?: readonly string[];
}

/**
 * Built-in modes that never write outside the process (`log`, `simulated`): the service leaves them unwrapped. The
 * decision is made by the service on the mode it built, never on a provider's `id`, so an override cannot skip the
 * boundary by calling itself `log`.
 */
export const LOCAL_MODES: ReadonlySet<string> = new Set(['log', 'simulated']);

const AUDIT_WARNING = 'audit row not stored';

/** Audit outcome of a `recorded | sent / skipped / failed` result: what the provider did, with its error code. */
function statusOutcome(done: string) {
  return (r: { status: string; error?: string }) =>
    r.status === done ? { outcome: 'executed' } : { outcome: r.status, ...(r.error ? { error: r.error } : {}) };
}

/**
 * Routes the ticket creation of any ITSM hook through `shadowWrite()` (SUITE.md §5): in shadow mode nothing is
 * recorded, the skip is logged and audited, and the result is `skipped`. The audit row carries the hook's own outcome
 * (`executed`, `failed` with its code, `skipped`). Like every hook it never throws: an audit failure becomes a warning,
 * a hook that throws becomes `failed`.
 */
export function shadowItsmHook(hook: GcpItsmHook, ctx: ShadowContext): GcpItsmHook {
  return {
    id: hook.id,
    async recordEvent(input) {
      try {
        const r = await shadowWrite({
          ...ctx,
          action: 'gcpcore.itsm.record',
          target: input.projectId ?? input.plugin,
          actor: input.actorEmail,
          details: { hook: hook.id, plugin: input.plugin, event: input.action },
          write: () => hook.recordEvent(input),
          outcomeOf: statusOutcome('recorded'),
        });
        return r.executed ? r.result : { status: 'skipped' };
      } catch (err) {
        if (isAuditAfterWriteError(err)) {
          const done = err.result as Awaited<ReturnType<GcpItsmHook['recordEvent']>>;
          return { ...done, warnings: [...(done.warnings ?? []), AUDIT_WARNING] };
        }
        if (ctx.shadowMode) return { status: 'skipped', warnings: [AUDIT_WARNING] };
        return { status: 'failed', error: safeErrorSummary(err).code };
      }
    },
  };
}

/**
 * Same boundary for notifications: in shadow mode no message leaves (returns `skipped` with reason `shadow`); out of
 * shadow mode the provider's own result, reason included, is returned as is. Never throws either.
 */
export function shadowNotificationProvider(provider: NotificationProvider, ctx: ShadowContext): NotificationProvider {
  return {
    id: provider.id,
    async send(message) {
      try {
        const r = await shadowWrite({
          ...ctx,
          action: 'gcpcore.notification.send',
          target: message.topic ?? 'notification',
          actor: 'system:gcp-core',
          // A count, never the addresses or the body (SUITE.md §5 "Logs").
          details: { provider: provider.id, recipients: message.to.length + (message.cc?.length ?? 0) },
          write: () => provider.send(message),
          outcomeOf: statusOutcome('sent'),
        });
        return r.executed ? r.result : { status: 'skipped', provider: provider.id, reason: 'shadow' };
      } catch (err) {
        if (isAuditAfterWriteError(err)) {
          const done = err.result as Awaited<ReturnType<NotificationProvider['send']>>;
          return { ...done, warnings: [...(done.warnings ?? []), AUDIT_WARNING] };
        }
        if (ctx.shadowMode) return { status: 'skipped', provider: provider.id, reason: 'shadow', warnings: [AUDIT_WARNING] };
        return { status: 'failed', provider: provider.id, error: safeErrorSummary(err).code };
      }
    },
  };
}

/** The request as it was made: the caller may reuse or change its object while a call runs. */
const copyOf = (request: GitOpsChangeRequestInput): GitOpsChangeRequestInput => ({
  ...request,
  ...(request.expectedVersions ? { expectedVersions: structuredClone(request.expectedVersions) } : {}),
});

/**
 * Compares the files the caller read with what the provider reads now. A file the provider gives no `version` for
 * cannot be compared, only its presence when the caller says it was absent.
 */
async function assertStillAsRead(provider: GcpGitOpsProvider, input: GitOpsChangeRequestInput): Promise<void> {
  const read = new Map<string, string | null | undefined>();
  const comparable: Array<[string, string | null]> = [];
  for (const [path, version] of expectedVersions(input, repoPath)) {
    const file = await provider.readFileVersion(input.repository, path, input.baseBranch);
    read.set(path, file ? file.version : null);
    if (version === null || !file || file.version !== undefined) comparable.push([path, version]);
  }
  await assertNotMoved(comparable, async path => read.get(path));
}

/**
 * Same boundary for GitOps: in shadow mode the change is planned from the provider's reads (the preview stays
 * available) and the provider is never asked to write, built-in or override alike. Out of shadow mode the audit row
 * says `executed` for an opened change request, `no_change` when there was nothing to write.
 */
export function shadowGitOpsProvider(provider: GcpGitOpsProvider, ctx: ShadowContext): GcpGitOpsProvider {
  const wrapped: GcpGitOpsProvider = {
    id: provider.id,
    readFile: (...a) => provider.readFile(...a),
    readFileVersion: (...a) => provider.readFileVersion(...a),
    getChangeRequestState: ref => provider.getChangeRequestState(ref),
    getPipelineStatus: ref => provider.getPipelineStatus(ref),
    async openChangeRequest(request) {
      const input = copyOf(request);
      const asked = input.autoMerge === true;
      const environments = Array.isArray(ctx.autoMergeEnvironments) ? ctx.autoMergeEnvironments : [];
      const allowed = asked && input.environment !== undefined && environments.includes(input.environment);
      // A value that names no version must not count as one, whatever the provider does with it.
      const expected = expectedVersions(input, repoPath);
      // A provider that may ignore them is checked here, and never asked for auto-merge: this check cannot see a change
      // merged between it and the provider's own write.
      const unchecked = expected.length > 0 && !honoursVersions(provider);
      // Without the versions of what it was built from, a change is never merged without a person: enforced here too,
      // for a provider of the adopter that does not know the rule.
      const unversioned = allowed && !versioned(input);
      // The operator's switch, not the caller or the provider, decides whether the forge may be asked.
      const { autoMerge: wanted, ...rest } = input;
      const forwarded: GitOpsChangeRequestInput = wanted === undefined ? rest : { ...rest, autoMerge: allowed && !unversioned && !unchecked };
      const notes = [...(unversioned ? [UNVERSIONED] : []), ...(unchecked ? [UNCHECKED] : [])];
      const noted = (res: GitOpsChangeResult): GitOpsChangeResult =>
        res.status === 'opened' && notes.length > 0
          ? { ...res, warnings: [...(res.warnings ?? []).filter(w => !notes.includes(w)), ...notes] }
          : res;
      const refused = asked && !allowed ? { autoMerge: 'not_allowed' as const } : {};
      const requested = asked ? { autoMerge: allowed ? 'requested' : 'not_allowed', environment: input.environment } : {};
      const event = {
        action: 'gcpcore.gitops.change_request.open',
        target: input.repository,
        actor: input.actorEmail,
        details: { provider: provider.id, branch: input.branch, ...requested },
      };
      if (ctx.shadowMode === false) {
        if (unchecked) await assertStillAsRead(provider, input);
        const r = await shadowWrite({
          ...ctx,
          ...event,
          write: () => provider.openChangeRequest(forwarded),
          outcomeOf: res => ({ outcome: res.status === 'opened' ? 'executed' : res.status }),
        });
        if (!r.executed) return { status: 'shadow_skip', files: [], ...refused };
        // What the provider says it did wins over what it was asked.
        const forbidden = !allowed || unversioned || unchecked;
        const unasked = forbidden && !['unsupported_or_blocked', 'not_allowed', undefined].includes(r.result.autoMerge);
        if (!allowed && !unasked) return noted({ ...r.result, ...refused });
        if (r.result.status !== 'opened') return r.result;
        if (notes.length > 0 && allowed && !unasked) {
          return auditAutoMerge(provider.id, input, noted({ ...r.result, autoMerge: 'unsupported_or_blocked' }), ctx);
        }
        const result = unasked
          ? { ...r.result, warnings: [...(r.result.warnings ?? []), 'the provider reports auto-merge although it was not allowed to ask: check the change request'] }
          : r.result;
        return auditAutoMerge(provider.id, input, noted(result), ctx);
      }
      // A built-in provider plans as it would write, so that the preview announces its refusals too; it only reads.
      const preview = previewOf(provider);
      if (!preview) await assertStillAsRead(provider, input);
      const files = preview ? await preview(input) : await planMutations(input.mutations, p => provider.readFile(input.repository, p, input.baseBranch));
      if (files.length === 0) return { status: 'no_change', files, ...refused };
      await shadowWrite({ ...ctx, ...event, details: { ...event.details, files: files.map(f => f.path) }, write: async () => undefined });
      return { status: 'shadow_skip', files, ...refused };
    },
  };
  // A preview writes nothing, so no switch is looked at. Absent when the provider has none: never made up from
  // `openChangeRequest`.
  const preview = provider.previewChangeRequest?.bind(provider);
  if (preview) {
    Object.defineProperty(wrapped, 'previewChangeRequest', {
      async value(request: GitOpsChangeRequestInput) {
        const input = copyOf(request);
        // The versions a provider may ignore are compared here, as before a write.
        if (!honoursVersions(provider)) {
          const moved = await previewOfReads(input, async () => {
            await assertStillAsRead(provider, input);
            return [];
          });
          if (moved.status === 'refused') return moved;
        }
        // One of the adopter's own that throws is a refusal too: this method never throws.
        return answered(input, () => preview(input));
      },
    });
  }
  // What the plugins see of the rule above (`unchecked`): read at each access, as the rule is at each call. Not
  // enumerable, so that a copy which replaces `openChangeRequest` does not carry the answer of this provider.
  return Object.defineProperty(wrapped, 'honoursExpectedVersions', { get: () => honoursVersions(provider) });
}

/** The audit row of a live auto-merge request, apart from the one of the change request it belongs to. */
async function auditAutoMerge(
  providerId: string,
  input: GitOpsChangeRequestInput,
  result: GitOpsChangeResult,
  ctx: ShadowContext,
): Promise<GitOpsChangeResult> {
  // A provider that does not know the field (an older override) asked nothing.
  const autoMerge = result.autoMerge ?? 'unsupported_or_blocked';
  try {
    await ctx.audit?.append({
      action: 'gcpcore.gitops.change_request.auto_merge',
      target: input.repository,
      actor: input.actorEmail,
      dryRun: false,
      details: {
        provider: providerId,
        branch: input.branch,
        environment: input.environment,
        changeRequest: result.changeRequest?.id,
        outcome: autoMerge === 'enabled' ? 'executed' : autoMerge,
      },
    });
    return { ...result, autoMerge };
  } catch (err) {
    ctx.logger.error('Auto-merge asked but its audit row could not be stored', { target: input.repository, error: safeErrorSummary(err).code });
    return { ...result, autoMerge, warnings: [...(result.warnings ?? []), AUDIT_WARNING] };
  }
}

/** The clients of `GcpCoreService.clients` that expose a write. `cloudAsset` and `bigQuery` are read-only by contract. */
export interface ShadowableClients {
  cloudIdentityGroups: CloudIdentityGroupsClient;
  serviceUsage: ServiceUsageClient;
}

interface WriteMethod {
  action: string;
  /** What the write targets (a group e-mail or a project id); never a payload. */
  target: (...args: any[]) => string;
  /** What a skipped write returns, so that the caller's types hold. */
  skipped: (...args: any[]) => unknown;
}

const skippedOperation = () => ({ name: 'operations/shadow-skip', done: true });

/**
 * Every write-capable method of every client exposed on `GcpCoreService.clients` (SUITE.md §5 "Writes"). A method
 * that is not listed here is a read: the class guard in `shadowClients.test.ts` fails when a client gains a method
 * that is neither listed here nor declared a read, so a new write cannot slip through unwrapped.
 */
export const CLIENT_WRITE_METHODS: { [K in keyof ShadowableClients]: { [M in keyof ShadowableClients[K]]?: WriteMethod } } = {
  cloudIdentityGroups: {
    addMember: { action: 'gcpcore.clients.cloud_identity_groups.add_member', target: (group: string) => group, skipped: () => undefined },
    removeMember: { action: 'gcpcore.clients.cloud_identity_groups.remove_member', target: (group: string) => group, skipped: () => undefined },
  },
  serviceUsage: {
    enableService: { action: 'gcpcore.clients.service_usage.enable', target: (project: string) => project, skipped: skippedOperation },
    disableService: { action: 'gcpcore.clients.service_usage.disable', target: (project: string) => project, skipped: skippedOperation },
  },
};

/** Details of one client write: the member or the service, as the audit already holds the e-mail key (SUITE.md §5 "Logs"). */
const writeDetails = (name: string, args: unknown[]): Record<string, unknown> =>
  name === 'cloudIdentityGroups' ? { member: args[1] } : { service: args[1] };

/**
 * Same boundary for the write methods of one Google client: a direct call through `service.clients` in shadow mode
 * records the intent (log + audit `shadow_skip`) and sends no request; out of shadow mode it runs and is audited
 * `executed` or `failed`. Reads are passed through untouched.
 *
 * Double shadowing: a caller (a suite plugin) that already wraps the call in `shadowWrite()` owns the audit entry.
 * Inside that `write()`, with the core's own shadow mode off, this wrapper is a pass-through: one audit entry, one
 * real call. Mixed settings FAIL CLOSED (operator decision 2026-12-16): with the core's shadow mode on, a write inside
 * a caller's `shadowWrite()` whose own mode is off is never sent; it is refused with `CONFIG_INVALID` (an inconsistent
 * configuration, operator-fixable, HTTP 500 in the suite's table), and the caller's boundary audits it as failed.
 */
export function shadowClient<K extends keyof ShadowableClients>(name: K, client: ShadowableClients[K], ctx: ShadowContext): ShadowableClients[K] {
  const wrapped = new Map<string | symbol, unknown>();
  for (const [method, spec] of Object.entries(CLIENT_WRITE_METHODS[name] as Record<string, WriteMethod>)) {
    const original = (client as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method];
    if (typeof original !== 'function') continue;
    wrapped.set(method, async (...args: unknown[]) => {
      if (insideShadowWrite()) {
        // Mixed settings fail closed: the core's shadow mode is never overridden by a caller's own switch.
        if (ctx.shadowMode !== false) {
          ctx.logger.warn('gcp-core: a caller\'s shadowWrite() executes a client write while gcpCore.shadowMode is on; the write is refused', {
            action: spec.action,
          });
          throw new GcpCoreError(
            'CONFIG_INVALID',
            'gcpCore.shadowMode is on: this client write is refused, even inside a shadowWrite() whose own shadow mode is off. Align the two settings.',
            { action: spec.action },
          );
        }
        return original.apply(client, args);
      }
      // A direct call: no caller's shadowWrite() scope. When it is shadowed, say so at `warn`, not `info`: a plugin
      // pinned to an older gcp-core-node does not set the scope, so its own write is skipped here while it records
      // `executed`. Nothing else would tell the operator (no error, no result), and a legitimate direct call in
      // shadow mode is rare enough that the line is not noise. The target is left out (no address in the log).
      if (ctx.shadowMode) {
        ctx.logger.warn('gcp-core: a client write was shadowed (not sent); if a plugin made it inside its own shadowWrite(), it may run an older gcp-core-node that does not mark that scope', {
          action: spec.action,
        });
      }
      try {
        const r = await shadowWrite({
          ...ctx,
          action: spec.action,
          target: spec.target(...args),
          actor: 'system:gcp-core',
          details: writeDetails(name, args),
          write: () => original.apply(client, args),
        });
        return r.executed ? r.result : spec.skipped(...args);
      } catch (err) {
        // The write ran; only its audit row is missing. Never report it as failed, never invite a retry.
        if (isAuditAfterWriteError(err)) return err.result;
        throw err;
      }
    });
  }
  // A proxy, not a copy: an override may be a class instance (prototype methods, private fields), so every other
  // member is read from, and called on, the original client.
  return new Proxy(client, {
    get(target, prop) {
      if (wrapped.has(prop)) return wrapped.get(prop);
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
