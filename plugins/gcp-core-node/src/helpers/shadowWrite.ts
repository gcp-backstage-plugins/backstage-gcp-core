import { AsyncLocalStorage } from 'node:async_hooks';
import type { LoggerService } from '@backstage/backend-plugin-api';
import { GcpCoreError, safeErrorSummary } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { AuditLog } from './audit';

/**
 * The write boundary of the suite (SUITE §5 "Writes"): every external write goes through `shadowWrite()`. In shadow
 * mode the write is not executed; it is logged and audited with `dry_run = true` and `details.outcome =
 * "shadow_skip"`. Executed writes are audited with `dry_run = false` and `details.outcome = "executed"` (or
 * `"failed"` with `details.error` = the suite code and `details.errorMessage` = a redacted message, then the error is
 * rethrown; or what `outcomeOf` reads from the result). `shadowMode` must be a boolean (anything else throws CONFIG_INVALID); an audit failure after a successful
 * write throws `AuditAfterWriteError` (executed, do not retry).
 */
export interface ShadowWriteOptions<T> {
  shadowMode: boolean;
  logger: LoggerService;
  /** e.g. `gca.license.assign`. */
  action: string;
  /** e.g. the user e-mail or the project id the write targets. */
  target: string;
  /** Lowercased e-mail of the requester, or `system:<job>`. */
  actor: string;
  audit?: AuditLog;
  reason?: string;
  ticketRef?: string;
  /** Extra audit details (never a token or a directory payload). */
  details?: Record<string, unknown>;
  write: () => Promise<T>;
  /**
   * What the write actually did, read from its result, for providers that report a failure or a no-op in their
   * result instead of throwing (an ITSM hook returning `failed`, a change request with `no_change`). The returned
   * fields are merged into the audit details; default `{ outcome: 'executed' }`. Return only codes, never a payload.
   */
  outcomeOf?: (result: T) => { outcome: string } & Record<string, unknown>;
}

/** Whether the write ran; `shadow_skip` when shadow mode held it back. */
export type ShadowWriteResult<T> = { executed: true; result: T } | { executed: false; outcome: 'shadow_skip' };

/**
 * Thrown when the write succeeded but its audit row could not be stored. `executed` is true and `result` holds the
 * write's result: do not retry the write; record or alert on the missing audit row instead.
 */
export class AuditAfterWriteError<T = unknown> extends Error {
  readonly executed = true;
  constructor(readonly action: string, readonly result: T) {
    super(`${action}: executed, but the audit row could not be stored`);
    this.name = 'AuditAfterWriteError';
  }
}

/**
 * Marks the asynchronous scope of a write that `shadowWrite()` is executing, so that a shadow boundary placed lower
 * (the wrappers of `GcpCoreService.clients`) knows the caller already decided and audits: it passes through instead
 * of recording a second entry. One store per process, shared by every copy of this package (`Symbol.for`), scoped to
 * the call chain, never to a time window: a concurrent direct call is not inside it.
 */
const SCOPE_KEY = Symbol.for('@gcp-backstage/gcp-core-node/shadowWriteScope');
const scope: AsyncLocalStorage<{ readonly executing: true }> = ((globalThis as any)[SCOPE_KEY] ??= new AsyncLocalStorage());

/** Whether the caller is inside the `write()` of a `shadowWrite()` that is executing (shadow mode off there). */
export function insideShadowWrite(): boolean {
  return scope.getStore()?.executing === true;
}

/** Runs an external write unless shadow mode is on, and audits both cases (SUITE.md §5). */
export async function shadowWrite<T>(options: ShadowWriteOptions<T>): Promise<ShadowWriteResult<T>> {
  const base = {
    actor: options.actor,
    action: options.action,
    target: options.target,
    reason: options.reason,
    ticketRef: options.ticketRef,
  };
  if (typeof options.shadowMode !== 'boolean') {
    // Fail closed: an unread or malformed switch must never turn into a real write.
    throw new GcpCoreError('CONFIG_INVALID', `shadowWrite(${options.action}): shadowMode must be a boolean`);
  }
  if (options.shadowMode) {
    options.logger.info('Write skipped (shadow mode)', { action: options.action, target: options.target });
    await options.audit?.append({ ...base, dryRun: true, details: { ...options.details, outcome: 'shadow_skip' } });
    return { executed: false, outcome: 'shadow_skip' };
  }
  let result: T;
  try {
    result = await scope.run({ executing: true }, options.write);
  } catch (error) {
    const safe = safeErrorSummary(error);
    options.logger.warn('Write failed', { action: options.action, target: options.target, error: safe.code });
    await options.audit
      ?.append({
        ...base,
        dryRun: false,
        // Only the suite code and a redacted message: raw provider text may quote credentialed URLs or tokens.
        details: { ...options.details, outcome: 'failed', error: safe.code, errorMessage: safe.message },
      })
      .catch(() => undefined);
    throw error;
  }
  let outcome: Record<string, unknown> = { outcome: 'executed' };
  try {
    if (options.outcomeOf) outcome = options.outcomeOf(result);
  } catch {
    outcome = { outcome: 'executed', outcomeUnread: true };
  }
  try {
    await options.audit?.append({ ...base, dryRun: false, details: { ...options.details, ...outcome } });
  } catch (auditError) {
    // The write happened: never report it as failed (the caller would retry and write twice).
    options.logger.error('Write executed but its audit row could not be stored', {
      action: options.action,
      target: options.target,
      error: safeErrorSummary(auditError).code,
    });
    throw new AuditAfterWriteError(options.action, result);
  }
  return { executed: true, result };
}

/** Whether `e` is an `AuditAfterWriteError` (also across package copies). */
export function isAuditAfterWriteError(e: unknown): e is AuditAfterWriteError {
  return !!e && (e as Error).name === 'AuditAfterWriteError' && (e as AuditAfterWriteError).executed === true;
}
