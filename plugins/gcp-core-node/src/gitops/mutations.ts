import type { GitOpsChangeResult } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { hclLiteral, refuseNonFinite, topLevelAssignments } from './tfvars';
import type { FileMutation } from './types';

/**
 * Stable JSON: keys sorted recursively, 2-space indent, trailing newline (deterministic diffs). Refuses what would be
 * written as something else: no value at all, `NaN` or an infinite number.
 */
export function stableJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    // As `JSON.stringify` does first: a date is its text, not an object without keys.
    if (v && typeof (v as { toJSON?: unknown }).toJSON === 'function') return sort((v as { toJSON(): unknown }).toJSON());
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
  const json: string | undefined = JSON.stringify(sort(value), refuseNonFinite, 2);
  if (json === undefined) throw new Error('there is no value to write');
  return `${json}\n`;
}

/** A decimal literal as its significant digits and the power of ten of the last one; the sign is left out. */
function decimal(literal: string): string | undefined {
  const parts = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!parts) return undefined;
  const [, whole, fraction = '', exponent = '0'] = parts;
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  const significant = digits.replace(/0+$/, '');
  return significant === '' ? '0' : `${significant}e${Number(exponent) - fraction.length + digits.length - significant.length}`;
}

/** `JSON.parse` that refuses a number it would change (an integer beyond 2^53, too many decimals, `1e400`). */
function parseExact(text: string): unknown {
  // The third argument, with the text of a value, is in the Node versions of `engines` and not yet in the types.
  const reviver = (_key: string, value: unknown, context?: { source?: string }) => {
    const source = context?.source;
    if (typeof value === 'number' && source !== undefined && decimal(source) !== decimal(String(value))) {
      throw new Error(`the number ${source} cannot be written back unchanged`);
    }
    return value;
  };
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}

/** What a mutation of `path` throws, saying which file. */
function about<T>(path: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    // A file that is no JSON keeps the error of the parser.
    if (error instanceof SyntaxError) throw error;
    throw new Error(`${path}: ${(error as Error).message}`, { cause: error });
  }
}

/**
 * Edits a JSON file through `update(current)`; a missing file starts from `initial` (default `{}`). The file is written
 * as stable JSON, with its own line ends. It throws rather than write a value changed: a number of the file that
 * JavaScript cannot hold, an update that gives nothing, `NaN` or an infinite number.
 */
export function jsonFileMutation<T = any>(path: string, update: (current: T) => T, initial?: T): FileMutation {
  return {
    path,
    apply(current) {
      const parsed = current === undefined ? (initial ?? ({} as T)) : (about(path, () => parseExact(current)) as T);
      const updated = update(structuredClone(parsed));
      const written = about(path, () => stableJson(updated));
      return current?.includes('\r\n') ? written.replace(/\n/g, () => '\r\n') : written;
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
 * Sets `key = value` in a Terraform `.tfvars` file (top-level assignments only). The value is written as an HCL literal
 * that reads back as the value given (strings, numbers, booleans, null, lists and objects): its JSON form, which HCL
 * reads (https://developer.hashicorp.com/terraform/language/syntax/json), but for some strings. An existing assignment of
 * the key is replaced, whole when it spans several lines; a comment after it stays, comments inside it do not.
 * Otherwise a line is appended. Every other byte of the file is kept. It throws on a value with no literal form, and on
 * a file whose strings, comments or brackets are not closed.
 */
export function tfvarsSetMutation(path: string, key: string, value: unknown): FileMutation {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) throw new Error(`Invalid tfvars key "${key}"`);
  return {
    path,
    apply(current) {
      const text = current ?? '';
      const [line, assignments] = about(path, () => [`${key} = ${hclLiteral(value)}`, topLevelAssignments(text)] as const);
      const found = assignments.find(a => a.name === key);
      // Joined, not `replace`d: in a replacement string `$&`, `$'` or `$1` of the value would mean something.
      if (found) return `${text.slice(0, found.start)}${line}${text.slice(found.end)}`;
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      return `${text}${text && !text.endsWith('\n') ? eol : ''}${line}${eol}`;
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
