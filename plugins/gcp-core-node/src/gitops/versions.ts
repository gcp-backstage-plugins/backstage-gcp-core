import { createHash } from 'node:crypto';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { previewOfReads, refusal, rethrow } from './refusals';
import type { planMutations } from './mutations';
import type { GcpGitOpsProvider, GitOpsChangeRequestInput } from './types';

type FilePlan = Awaited<ReturnType<typeof planMutations>>[number];

/** The git blob id of a content (what `git hash-object` prints), as both forges report it. */
export function blobVersion(content: string): string {
  return createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0${content}`).digest('hex');
}

/**
 * The versions the caller expects, checked before anything is read: an object, path → version or `null` (the file was
 * absent). A value that is neither is refused rather than ignored: it would leave that file unchecked.
 */
export function expectedVersions(input: GitOpsChangeRequestInput, checkPath: (path: string) => string): Array<[string, string | null]> {
  const expected: unknown = input.expectedVersions;
  if (expected === undefined) return [];
  if (typeof expected !== 'object' || expected === null || Array.isArray(expected)) {
    throw new GcpCoreError('INVALID_REQUEST', 'expectedVersions must map each path to the version that was read');
  }
  return Object.entries(expected).map(([path, version]) => {
    if (version !== null && (typeof version !== 'string' || version === '')) {
      throw new GcpCoreError('INVALID_REQUEST', `expectedVersions: "${path}" needs the version that was read, or null for a file that was absent`);
    }
    return [checkPath(path), version];
  });
}

/** Refuses the whole request (CONFLICT, `details.reason: 'file_moved'`) when a file is not the one the caller read. */
export async function assertNotMoved(
  expected: Array<[string, string | null]>,
  currentVersion: (path: string) => Promise<string | null | undefined>,
): Promise<void> {
  const paths: string[] = [];
  for (const [path, version] of expected) {
    if ((await currentVersion(path)) !== version) paths.push(path);
  }
  if (paths.length === 0) return;
  throw refusal('CONFLICT', `Changed since it was read, nothing was written: ${paths.join(', ')}`, 'file_moved', paths);
}

/** Whether `expectedVersions` names every file the mutations write. */
export function versioned(input: GitOpsChangeRequestInput): boolean {
  const expected = input.expectedVersions;
  return expected !== undefined && input.mutations.every(m => Object.prototype.hasOwnProperty.call(expected, m.path));
}

// The function, not the object: a copy of a built-in that replaces `openChangeRequest` is not one.
const builtIns = new WeakSet<GcpGitOpsProvider['openChangeRequest']>();

/** The reads of `openChangeRequest`, refusals included, without any write: what it would change, or it throws. */
export type Preview = (input: GitOpsChangeRequestInput) => Promise<FilePlan[]>;

const previews = new WeakMap<GcpGitOpsProvider['openChangeRequest'], Preview>();

/**
 * Marks a provider of this package as one that honours `expectedVersions`, and gives it `previewChangeRequest` from the
 * reads its `openChangeRequest` makes first. Not enumerable: a copy that replaces `openChangeRequest` must not keep a
 * preview of another write.
 */
export function builtIn<P extends GcpGitOpsProvider>(provider: P, preview?: Preview): P {
  builtIns.add(provider.openChangeRequest);
  if (preview) {
    previews.set(provider.openChangeRequest, input => preview(input).catch(rethrow));
    Object.defineProperty(provider, 'previewChangeRequest', {
      value: (input: GitOpsChangeRequestInput) => previewOfReads(input, () => preview(input)),
    });
  }
  return provider;
}

/** The reads of a built-in provider, which refuse more than a plan from `readFile` shows. */
export const previewOf = (provider: GcpGitOpsProvider): Preview | undefined => previews.get(provider.openChangeRequest);

/** A built-in provider, or one of the adopter that says so (`honoursExpectedVersions`). */
export const honoursVersions = (provider: GcpGitOpsProvider): boolean =>
  provider.honoursExpectedVersions === true || builtIns.has(provider.openChangeRequest);

/** Why auto-merge is not asked of a provider that may ignore what the request was built from. */
export const UNCHECKED =
  'auto-merge not asked: the GitOps provider does not say it honours expectedVersions, so a change merged while it ran may not be noticed';

/** Why auto-merge is not asked for a request that does not say what it was built from. */
export const UNVERSIONED = 'auto-merge not enabled (expectedVersions does not name every file written)';
