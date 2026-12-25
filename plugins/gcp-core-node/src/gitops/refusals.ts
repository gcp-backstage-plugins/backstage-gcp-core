/** Why a change request is refused: one typed reason on the errors and in the preview. */
import {
  GcpCoreError,
  isGcpCoreError,
  type GcpCoreErrorCode,
  type GitOpsChangePreview,
  type GitOpsRefusal,
  type GitOpsRefusalReason,
  type GitOpsUnchecked,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GitOpsChangeRequestInput } from './types';

/** An error of this package with its reason, and the paths it is about. */
export const refusal = (code: GcpCoreErrorCode, message: string, reason: GitOpsRefusalReason, paths?: string[]) =>
  new GcpCoreError(code, message, { reason, ...(paths ? { paths } : {}) });

type Details = { reason?: unknown; status?: unknown; rateLimited?: unknown; paths?: unknown };

/** Every reason there is: a preview gives no other, whatever an error says of itself. */
const REASONS: Record<GitOpsRefusalReason, true> = {
  symlink: true,
  linked_directory: true,
  not_a_file: true,
  file_too_large: true,
  unreadable: true,
  listing_truncated: true,
  listing_too_large: true,
  file_moved: true,
  branch_exists: true,
  conflict: true,
  mutation_failed: true,
  invalid_request: true,
  unauthorised: true,
  forbidden: true,
  rate_limited: true,
  not_found: true,
  unavailable: true,
  upstream_error: true,
  misconfigured: true,
  unexpected: true,
};

/** The reason of an error that does not carry one yet: from the code and the HTTP status. */
function reasonOf(error: GcpCoreError): GitOpsRefusalReason {
  const { status, rateLimited } = (error.details ?? {}) as Details;
  if (status === 429 || rateLimited === true) return 'rate_limited';
  switch (error.code) {
    case 'FORBIDDEN':
      return status === 401 ? 'unauthorised' : 'forbidden';
    case 'NOT_FOUND':
      return 'not_found';
    case 'UPSTREAM_UNAVAILABLE':
      return 'unavailable';
    case 'UPSTREAM_ERROR':
      return 'upstream_error';
    case 'INVALID_REQUEST':
      return 'invalid_request';
    case 'CONFLICT':
      return 'conflict';
    case 'CONFIG_INVALID':
      return 'misconfigured';
    default:
      return 'unexpected';
  }
}

/** The same error with `details.reason`; anything that is not a suite error is returned as it is. */
export function withReason(error: unknown): unknown {
  if (!isGcpCoreError(error) || typeof (error.details as Details | undefined)?.reason === 'string') return error;
  return new GcpCoreError(error.code, error.message, { ...error.details, reason: reasonOf(error) });
}

/** A mutation threw: kept apart until it is known who asks, the preview or the request. */
export class MutationFailed {
  constructor(
    readonly path: string,
    readonly thrown: unknown,
  ) {}
}

const ownReason = (thrown: unknown) => {
  const reason = (thrown as { details?: Details } | null | undefined)?.details?.reason;
  return typeof reason === 'string' && reason !== 'mutation_failed' ? reason : undefined;
};

/**
 * What the request throws for a failed mutation: the very value the mutation threw, its class, message and own reason
 * included. An error that has no reason is given `mutation_failed` in its `details`.
 */
function asThrown({ path, thrown }: MutationFailed): unknown {
  if (thrown && typeof thrown === 'object' && ownReason(thrown) === undefined) {
    const error = thrown as { details?: unknown };
    // A frozen error, or `details` that cannot be written: it is thrown as it is.
    Reflect.set(error, 'details', { ...(error.details as object | undefined), reason: 'mutation_failed', paths: [path] });
  }
  return thrown;
}

/** The end of the reads of a request: throws what is to be thrown to the caller. */
export function rethrow(error: unknown): never {
  throw error instanceof MutationFailed ? asThrown(error) : error;
}

/** A thrown value as the preview reports it. The message of a foreign error is not copied: it can quote the file. */
function refusalOf(error: unknown): GitOpsRefusal {
  if (error instanceof MutationFailed) {
    const { path, thrown } = error;
    const cause = ownReason(thrown);
    return {
      reason: 'mutation_failed',
      code: isGcpCoreError(thrown) ? thrown.code : 'INVALID_REQUEST',
      message: isGcpCoreError(thrown) ? thrown.message : `a mutation failed on the current content of ${path}`,
      paths: [path],
      ...(cause === undefined ? {} : { cause: { reason: cause } }),
    };
  }
  if (!isGcpCoreError(error)) return { reason: 'unexpected', code: 'INTERNAL', message: 'Internal error' };
  const { reason, paths } = (error.details ?? {}) as Details;
  const typed = typeof reason === 'string' && Object.prototype.hasOwnProperty.call(REASONS, reason) ? (reason as GitOpsRefusalReason) : reasonOf(error);
  return { reason: typed, code: error.code, message: error.message, ...(Array.isArray(paths) ? { paths: paths as string[] } : {}) };
}

/** What no read can tell; `labels` and `auto_merge` only when the request asks for them. */
const unchecked = (input: GitOpsChangeRequestInput): GitOpsUnchecked[] => [
  'write_access',
  'repository_rules',
  ...(input.labels?.length ? (['labels'] as const) : []),
  ...(input.autoMerge === true ? (['auto_merge'] as const) : []),
];

/** A preview that always answers: whatever `run` throws is a refusal. */
export async function answered(input: GitOpsChangeRequestInput, run: () => Promise<GitOpsChangePreview>): Promise<GitOpsChangePreview> {
  try {
    return await run();
  } catch (error) {
    return { status: 'refused', files: [], refusal: refusalOf(error), notChecked: unchecked(input) };
  }
}

/** The answer of a preview, from the reads that plan the change (they throw what would be refused). */
export const previewOfReads = (input: GitOpsChangeRequestInput, plan: () => Promise<GitOpsChangePreview['files']>) =>
  answered(input, async () => {
    const files = await plan();
    return { status: files.length > 0 ? 'ready' : 'no_change', files, notChecked: unchecked(input) };
  });
