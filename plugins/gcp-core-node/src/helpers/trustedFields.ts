import { GcpCoreError, isCanonicalEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';

/**
 * Fields a plugin sets itself (plugin id, action, project id, actor e-mail, dates) are written into tickets, merge
 * request titles and commit messages byte for byte, so that they can be copied and searched, with one exception: a
 * part a forge reads as a reference gets a zero-width space (see writtenValue). They are not neutralised like user
 * text (helpers/inertText): they are checked against a strict format instead, and a value outside it is refused
 * (INVALID_REQUEST), never rewritten. The formats hold no forge or Markdown markup: no `#`, `!`, `&`, `$`, `/`, `:`,
 * `[`, `(`, `<`, `|`, `{`, space, no `@` after a non-word character, no `www.` host.
 */
const FORMATS = {
  /** Backstage plugin id, kebab case (e.g. `gcp-api-allowlist`). */
  plugin: /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/,
  /** Dotted action name (e.g. `api.toggle`, `threshold_request.create`); a `www` segment is refused (autolink). */
  action: /^(?!(?:.*\.)?www(?:\.|$))[a-z][a-z0-9_]*(?:[.-][a-z0-9_]+)*$/,
  /** Project id syntax (https://docs.cloud.google.com/resource-manager/docs/creating-managing-projects#before_you_begin). */
  projectId: /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/,
  /**
   * Normalised e-mail (SUITE.md §5 "Identity"): the suite's one e-mail format (`isValidEmail` of gcp-core-common, which
   * the identity resolver applies too, so a signed-in user is never refused here), already normalised
   * (`isCanonicalEmail`).
   */
  actorEmail: { test: (v: string) => isCanonicalEmail(v) },
  /** ISO 8601 date, or date and time with an optional fraction and offset. */
  date: /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/,
} as const satisfies Record<string, { test(value: string): boolean }>;

const MAX_LENGTH: Record<TrustedFieldKind, number> = { plugin: 64, action: 100, projectId: 30, actorEmail: 254, date: 40 };

export type TrustedFieldKind = keyof typeof FORMATS;

/** The value, unchanged, when it has the strict format of `kind`; otherwise INVALID_REQUEST (the value is not echoed). */
export function trustedField(kind: TrustedFieldKind, value: string): string {
  if (typeof value !== 'string' || value.length > MAX_LENGTH[kind] || !FORMATS[kind].test(value)) {
    throw new GcpCoreError('INVALID_REQUEST', `${kind} does not have the expected format`);
  }
  return value;
}

/** Pattern of an ISO date or timestamp inside free text (kept as it is by helpers/inertText). */
export const ISO_DATE_SOURCE = FORMATS.date.source.slice(1, -1);

/** `*` in `gcpCore.referencePrefixes`: every digit run after a hyphen is broken. */
const ANY_PREFIX = '*';
/** A tracker key or an autolink prefix: a letter, then letters, digits, `_` or `-` (`PROJ`, `TICKET-`). */
const PREFIX = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

/**
 * `gcpCore.referencePrefixes` checked: tracker keys and autolink prefixes (`PROJ`, `TICKET-`; at most 32 characters,
 * a letter first), or `*`. Anything else is CONFIG_INVALID at start.
 */
export function referencePrefixes(values: readonly string[] | undefined): string[] {
  for (const v of values ?? []) {
    if (typeof v !== 'string' || (v !== ANY_PREFIX && !PREFIX.test(v))) {
      throw new GcpCoreError('CONFIG_INVALID', 'gcpCore.referencePrefixes holds an entry that is not a tracker key, an autolink prefix or *');
    }
  }
  return [...(values ?? [])];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
const rules = new Map<string, RegExp>();

/**
 * Where a zero-width space goes in a trusted value. By default, only where a forge reads a reference without any
 * configuration: after a sigil before a word character (issue `#`, merge request `!`, epic `&`, snippet `$`, milestone
 * `%`, as in user text: `a%12@…`), before the digits of a `gh-<digits>` or `gl-<digits>` word wherever it stands as a
 * word, that is not right after a letter or digit (`GH-12` is a GitHub issue reference:
 * https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/autolinked-references-and-urls;
 * `my-gh-12` and `a_gh-12` are broken, `high-12` and `webgl-12` are not); nothing else. A Google project id such as
 * `name-123456` or `my-project-123456`, and an e-mail such as `ops-12@example.com`, are written byte for byte. With
 * prefixes, also before the digits after each prefix standing as a word, any case, with or without a hyphen (`PROJ`:
 * `proj-12`, `my-proj12`, not `myproj-12`); with `*`, before every digit run that follows a hyphen
 * (`name-123456` and `my-project-123456` included: such an id can then no longer be copied or searched byte for byte
 * from the ticket).
 */
function breakRule(prefixes: readonly string[]): RegExp {
  const key = prefixes.join('\n');
  let rule = rules.get(key);
  if (!rule) {
    // A `gh-`/`gl-` word and a configured prefix count as a word: not after a letter or digit (`high-12` is no `gh-12`).
    const words = ['g[hl]-', ...prefixes.filter(p => p !== ANY_PREFIX).map(p => `${escape(p)}-?`)];
    const after = [`(?<![a-z0-9])(?:${words.join('|')})`, ...(prefixes.includes(ANY_PREFIX) ? ['-'] : [])];
    // configured prefixes are escaped; the rest is a constant
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    rule = new RegExp(`(?<=[#!&$%])(?=\\w)|(?<=${after.map(p => `(?:${p})`).join('|')})(?=\\d)`, 'gi');
    rules.set(key, rule);
  }
  return rule;
}

/** A trusted value (project id, actor e-mail) as written into a ticket or change request (see breakRule). */
export function writtenValue(value: string, prefixes: readonly string[] = []): string {
  return value.replace(breakRule(prefixes), '\u200B');
}

/** Trusted values that may be kept as they are inside user text: those written without a break. */
export function keepable(values: readonly string[], prefixes: readonly string[] = []): string[] {
  return values.filter(v => writtenValue(v, prefixes) === v);
}
