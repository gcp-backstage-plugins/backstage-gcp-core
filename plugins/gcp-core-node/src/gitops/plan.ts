/**
 * What every provider checks before a write, from reads alone. This module and the `*Reads` ones never import what
 * sends a request: they are given a `ReadOnlyGet` (see `preview.test.ts`, "by construction").
 */
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { keepable, trustedField } from '../helpers/trustedFields';
import { planMutations } from './mutations';
import { MutationFailed, refusal } from './refusals';
import type { GitOpsChangeRequestInput } from './types';
import { assertNotMoved, expectedVersions } from './versions';

/** A read of a forge: a GET, with no method and no body to give. */
export type ReadOnlyGet = <T>(url: string, operation: string, query?: Record<string, string | number>) => Promise<T>;

/** A repository file path: relative, no `..` or empty segment, no control character. */
export function repoPath(path: string): string {
  const segments = path.split('/');
  if (!path || path.startsWith('/') || segments.some(s => s === '' || s === '.' || s === '..') || [...path].some(ch => ch.charCodeAt(0) < 0x20)) {
    throw new GcpCoreError('INVALID_REQUEST', `"${path}" is not a valid repository file path`);
  }
  return path;
}

/** A branch name accepted by both hosts (subset of git check-ref-format). */
export function branchName(name: string): string {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(name) || name.includes('..') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.lock')) {
    throw new GcpCoreError('INVALID_REQUEST', `"${name}" is not a valid branch name`);
  }
  return name;
}

export const notFound = (err: unknown) => (err as GcpCoreError)?.code === 'NOT_FOUND';

export async function orUndefined<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    if (notFound(err)) return undefined;
    throw err;
  }
}

/**
 * Plans the change on the files of one commit, after checking that those the caller read are unchanged there. The
 * branch is then created from that same commit, so what is written is never older than what it is written on.
 */
export async function planAt(
  input: GitOpsChangeRequestInput,
  read: (path: string) => Promise<{ content: string; version?: string } | undefined>,
  /** Throws when nothing can be a file at a path to change, where the read found none. */
  absent?: (path: string) => Promise<void>,
) {
  const expected = expectedVersions(input, repoPath);
  const cache = new Map<string, ReturnType<typeof read>>();
  const cached = (path: string) => {
    let hit = cache.get(path);
    if (!hit) cache.set(path, (hit = read(path)));
    return hit;
  };
  await assertNotMoved(expected, async path => {
    const file = await cached(path);
    return file ? file.version : null;
  });
  const mutations = input.mutations.map(m => ({
    path: m.path,
    apply(current: string | undefined) {
      try {
        return m.apply(current);
      } catch (error) {
        throw new MutationFailed(m.path, error);
      }
    },
  }));
  return planMutations(mutations, async path => {
    const file = await cached(path);
    if (!file) await absent?.(path);
    return file?.content;
  });
}

/** A change never replaces a symbolic link (git mode 120000): the link would be lost, or point to nowhere. */
export const symlinkRefused = (path: string, repository: string) =>
  refusal('INVALID_REQUEST', `${path} is a symbolic link in ${repository}: it is not changed, nothing was written; change the file it points to`, 'symlink', [path]);

/** Nor is anything written below a link to a directory. */
export const linkedDirectory = (link: string, repository: string) =>
  refusal('INVALID_REQUEST', `${link} is a symbolic link in ${repository}: nothing is written below it; name the directory it points to`, 'linked_directory', [link]);

export const notAFile = (path: string) => refusal('INVALID_REQUEST', `${path} is not a file`, 'not_a_file', [path]);

/** A submodule or a file stands where a directory is needed. */
export const notADirectory = (at: string, path: string) =>
  refusal('INVALID_REQUEST', `${at} is not a directory, so ${path} cannot be a file`, 'not_a_file', [at]);

/** The mode of a changed file cannot be checked, so it may be a symbolic link or an executable: nothing is written. */
export const modeUnknown = (path: string, why: string, reason: 'listing_truncated' | 'listing_too_large') =>
  refusal('UPSTREAM_ERROR', `${path}: ${why}, so its mode cannot be checked; nothing was written`, reason, [path]);

/** The branch to create is already there; it is never written to nor deleted. */
export const branchExists = (branch: string, repository: string) =>
  refusal('CONFLICT', `Branch ${branch} already exists in ${repository}`, 'branch_exists');

/**
 * A branch is a path of references: it cannot be created beside one named like a part of it, nor above one. `taken`
 * reads one branch; `below` says whether any starts with the prefix.
 */
export async function assertBranchFree(
  branch: string,
  repository: string,
  taken: (name: string) => Promise<unknown>,
  below: (prefix: string) => Promise<unknown>,
): Promise<void> {
  const parts = branch.split('/');
  for (let n = parts.length; n > 0; n--) {
    const name = parts.slice(0, n).join('/');
    if (await orUndefined(taken(name))) throw branchExists(name, repository);
  }
  const under = await orUndefined(below(`${branch}/`));
  if (Array.isArray(under) && under.length > 0) throw branchExists(`${branch}/…`, repository);
}

/**
 * The plugin's own fields, checked against their strict format (helpers/trustedFields) and then written byte for
 * byte, except a part a forge reads as a reference (writtenValue); an invalid value is refused (INVALID_REQUEST) before
 * anything is read or written. Returns the values kept intact inside user text (keepable).
 */
export function trusted(input: GitOpsChangeRequestInput, prefixes: readonly string[]): string[] {
  const keep = [trustedField('actorEmail', input.actorEmail)];
  if (input.projectId !== undefined) keep.push(trustedField('projectId', input.projectId));
  return keepable(keep, prefixes);
}
