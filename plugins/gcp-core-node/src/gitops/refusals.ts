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

/**
 * What a mutation threw, saying which file it was for. The error stays the one thrown (its class and message): the
 * reason is added to it.
 */
export function mutationFailure(error: unknown, path: string): unknown {
  const details = { reason: 'mutation_failed', paths: [path] };
  if (isGcpCoreError(error)) {
    if (typeof (error.details as Details | undefined)?.reason === 'string') return error;
    return new GcpCoreError(error.code, error.message, { ...error.details, ...details });
  }
  if (error && typeof error === 'object' && Object.isExtensible(error) && !('details' in error)) {
    Object.defineProperty(error, 'details', { value: details, enumerable: true });
  }
  return error;
}

/** A thrown error as the preview reports it. The message of a foreign error is not copied: it can quote the file. */
function refusalOf(error: unknown): GitOpsRefusal {
  const { reason, paths } = ((error as { details?: Details } | null)?.details ?? {}) as Details;
  const about = Array.isArray(paths) ? { paths: paths as string[] } : {};
  if (isGcpCoreError(error)) {
    const typed = typeof reason === 'string' ? (reason as GitOpsRefusalReason) : reasonOf(error);
    return { reason: typed, code: error.code, message: error.message, ...about };
  }
  if (reason === 'mutation_failed') {
    return { reason, code: 'INVALID_REQUEST', message: `a mutation failed on the current content of ${(paths as string[]).join(', ')}`, ...about };
  }
  return { reason: 'unexpected', code: 'INTERNAL', message: 'Internal error' };
}

/** What no read can tell; `labels` and `auto_merge` only when the request asks for them. */
const unchecked = (input: GitOpsChangeRequestInput): GitOpsUnchecked[] => [
  'write_access',
  'repository_rules',
  ...(input.labels?.length ? (['labels'] as const) : []),
  ...(input.autoMerge === true ? (['auto_merge'] as const) : []),
];

/** The answer of a preview, from the reads that plan the change (they throw what would be refused). */
export async function previewOfReads(
  input: GitOpsChangeRequestInput,
  plan: () => Promise<GitOpsChangePreview['files']>,
): Promise<GitOpsChangePreview> {
  const notChecked = unchecked(input);
  try {
    const files = await plan();
    return { status: files.length > 0 ? 'ready' : 'no_change', files, notChecked };
  } catch (error) {
    return { status: 'refused', files: [], refusal: refusalOf(error), notChecked };
  }
}
