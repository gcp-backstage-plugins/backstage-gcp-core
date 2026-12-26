import type { GitOpsChangeResult } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { FileMutation } from './types';

/** Stable JSON: keys sorted recursively, 2-space indent, trailing newline (deterministic diffs). */
export function stableJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as object)
          .sort()
          .map(k => [k, sort((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

/** Edits a JSON file through `update(current)`; a missing file starts from `initial` (default `{}`). */
export function jsonFileMutation<T = any>(path: string, update: (current: T) => T, initial?: T): FileMutation {
  return {
    path,
    apply(current) {
      const parsed: T = current === undefined ? (initial ?? ({} as T)) : JSON.parse(current);
      return stableJson(update(structuredClone(parsed)));
    },
  };
}

/** Replaces the whole content of a file. */
export function replaceFileMutation(path: string, content: string): FileMutation {
  return { path, apply: () => content };
}

/** Deletes a file. */
export function deleteFileMutation(path: string): FileMutation {
  return { path, apply: () => null };
}

/**
 * Sets `key = value` in a Terraform `.tfvars` file (top-level assignments only). The value is written as a JSON
 * literal, which is valid HCL for strings, numbers, booleans, lists and objects
 * (https://developer.hashicorp.com/terraform/language/syntax/json). An existing single-line assignment of the key is
 * replaced; otherwise the line is appended.
 */
export function tfvarsSetMutation(path: string, key: string, value: unknown): FileMutation {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) throw new Error(`Invalid tfvars key "${key}"`);
  return {
    path,
    apply(current) {
      const line = `${key} = ${JSON.stringify(value)}`;
      const text = current ?? '';
      // key is validated as a tfvars identifier just above
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
      const re = new RegExp(`^${key}\\s*=.*$`, 'm');
      if (re.test(text)) return text.replace(re, line);
      return `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`;
    },
  };
}

/** Applies the mutations in order on top of `read` (later mutations of the same path see earlier results). */
export async function planMutations(
  mutations: FileMutation[],
  read: (path: string) => Promise<string | undefined>,
): Promise<GitOpsChangeResult['files']> {
  const state = new Map<string, { before?: string; after: string | null }>();
  for (const m of mutations) {
    let entry = state.get(m.path);
    if (!entry) {
      const before = await read(m.path);
      entry = { before, after: before ?? null };
      state.set(m.path, entry);
    }
    entry.after = m.apply(entry.after ?? undefined);
  }
  return [...state.entries()]
    .filter(([, e]) => e.after !== (e.before ?? null))
    .map(([path, e]) => ({ path, ...(e.before !== undefined ? { before: e.before } : {}), after: e.after }));
}
