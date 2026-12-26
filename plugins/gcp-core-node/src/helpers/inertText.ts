/**
 * User-supplied text written into a merge request, pull request, commit or ticket with the bot's token is rendered
 * inert: forge markup in it (quick actions, mentions, references with or without a sigil, closing keywords, CI skip
 * directives, draft markers, git trailers, Jira wiki macros and links) is broken with a zero-width space,
 * bidirectional and C1 controls are dropped, a block is fenced, and the length is capped.
 *
 * Unicode: forges match some of these forms ignoring case the Unicode way. GitLab's CI skip pattern is a Ruby `/i`
 * regex (`SKIP_PATTERN` in lib/gitlab/ci/pipeline/chain/skip.rb, read in gitlab-org/gitlab on master on 2026-12-07), and
 * Ruby folds `ſ` (U+017F) to `s` and the Kelvin sign (U+212A) to `k`, where a JavaScript `/i` regex without the `u`
 * flag does not. So the text is first brought to Unicode normalisation form NFKC (fullwidth letters and signs,
 * ligatures, `ſ` and the Kelvin sign become their plain forms), and every case-insensitive rule below also carries the
 * `u` flag (Unicode case folding): whatever a forge folds or normalises, the rules have seen it first.
 */
import { cutWhole } from './cutWhole';
import { ISO_DATE_SOURCE } from './trustedFields';

const ZW = '​';
const TRUNCATED = '\n… (truncated)';
/**
 * Closing keywords of GitLab (Close, Closes, Closed, Closing, Fix, Fixes, Fixed, Fixing, Resolve, Resolves, Resolved,
 * Resolving, Implement, Implements, Implemented, Implementing; optional colon) and GitHub (close, closes, closed, fix,
 * fixes, fixed, resolve, resolves, resolved; optional colon), any case. The official pages
 * (https://docs.gitlab.com/user/project/issues/managing_issues/#closing-issues-automatically and
 * https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue)
 * could not be fetched when this was written: the list is a deliberate superset, and the keyword itself is broken
 * (a zero-width space after its first letter), so no separator, colon or reference form after it can match.
 */
const CLOSING = /\b(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|implement(?:s|ed|ing)?)\b/giu;
/** Bidirectional controls (Unicode UAX #9: embeddings, overrides, isolates, marks) and U+FEFF: text reads as it is. */
const BIDI = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\uFEFF]/g;

/**
 * CI skip directives. GitLab: `[ci skip]` or `[skip ci]`, any capitalisation, in a commit message skips the push
 * pipeline and in a merge request title skips the merge request pipelines (doc/ci/pipelines/_index.md, "Skip a
 * pipeline", read in the gitlab-org/gitlab repository on master on 2026-12-06; published at
 * https://docs.gitlab.com/ci/pipelines/#skip-a-pipeline, not reachable from the session that wrote this). GitHub:
 * `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]` in the head commit message, or a
 * `skip-checks: true` trailer (https://docs.github.com/en/actions/how-tos/manage-workflow-runs/skip-workflow-runs,
 * read in the github/docs repository, content/actions/how-tos/manage-workflow-runs/skip-workflow-runs.md). The bracket is broken
 * whatever follows a `skip`, `ci`, `no` or `actions` word, so separator variants (`[skip-ci]`) are covered too.
 */
const SKIP_BRACKET = /\[(?=\s*(?:skip|ci|no|actions)(?![a-z]))/giu;
/**
 * Draft markers of GitLab: `[Draft]`, `Draft:` or `(Draft)` at the start of a merge request title, `draft:` or
 * `fixup!` at the start of a commit message (doc/user/project/merge_requests/drafts.md, read in the gitlab-org/gitlab
 * repository on master on 2026-12-06; published at https://docs.gitlab.com/user/project/merge_requests/drafts/), and
 * `squash!`, which GitLab's commit draft pattern also lists (`DRAFT_REGEX` in app/models/commit.rb). Broken wherever
 * they stand.
 */
const DRAFT = /\b(?:draft\s*[:\])]|fixup!|squash!)/giu;
/** GitHub's `skip-checks` trailer word (any separator, any case). */
const SKIP_CHECKS = /\b(s)(kip[ _-]?checks)/giu;
/** A line git reads as a trailer (`Token: value`: letters, digits, `-`, then `:`; git-interpret-trailers). */
const TRAILER = /^[ \t]*[A-Za-z0-9-]+[ \t]*:/;

/**
 * `trailers`: the text can end up in a commit message, so no line of it may read as a git trailer (`Co-authored-by:`,
 * `Changelog:`, `Signed-off-by:`…). git reads trailers in the last paragraph of a commit message
 * (Documentation/git-interpret-trailers.adoc; trailer.c, find_trailer_block_start; read in git/git on master on
 * 2026-12-07), and a forge builds merge and squash commit messages from a change request: GitHub's default merge commit
 * message ends with the pull request title ("The default message includes the pull request number and title",
 * github/docs on main, content/repositories/configuring-branches-and-merges-in-your-repository/
 * configuring-pull-request-merges/configuring-commit-merging-for-pull-requests.md line 19, quoted by the round-5
 * review of 2026-12-07), GitLab's templates can end with `%{title}` or
 * `%{description}` (doc/user/project/merge_requests/commit_templates.md, read in gitlab-org/gitlab on master on
 * 2026-12-07). So every line of a change request title, description and commit message gets the rule, the first one
 * included (a `feat: …` title gets a zero-width space before it too). Tickets (default) get no trailer rule: a
 * `key: value` line stays as typed. The `skip-checks` word is broken everywhere whatever this says.
 */
export interface InertOptions {
  trailers?: boolean;
}

/**
 * Brings the text to NFKC, then drops C0 and C1 control characters (NEL included) other than tab and newline, and
 * DEL; CRLF and the Unicode line and paragraph separators become LF.
 */
function stripControls(text: string): string {
  let out = '';
  for (const ch of text.normalize('NFKC').replace(/\r\n?|[\u2028\u2029]/g, '\n')) {
    const c = ch.charCodeAt(0);
    if (ch === '\n' || ch === '\t' || (c >= 0x20 && c !== 0x7f && (c < 0x80 || c > 0x9f))) out += ch;
  }
  return out.replace(BIDI, '');
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Where a trusted value (helpers/trustedFields: project id, actor e-mail, ISO date) may stand as it is inside user
 * text: after the start of the text, a space or `(`, `"`, `'`, `,`, `;`, and before the end, a space or `)`, `.`, `,`,
 * `;`, `:`, `!`, `?`, `"`, `'`. Next to anything else (`#`, `@`, `-`, `/`, `[issue:`, `{`, a letter…) it is user text
 * and neutralised: a kept value never completes a reference, a mention or a macro.
 */
function keepPattern(keep: readonly string[]): RegExp {
  const values = [...new Set(keep.filter(v => v))].sort((a, b) => b.length - a.length).map(escape);
  // every value is escaped; the rest is a constant
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  return new RegExp(`(?<=^|[\\s("',;])(?:${[...values, ISO_DATE_SOURCE].join('|')})(?=$|[\\s).,;:!?"'])`, 'g');
}

function neutralise(text: string, keep: readonly string[], options: InertOptions): string {
  const clean = stripControls(text);
  let out = '';
  let last = 0;
  for (const m of clean.matchAll(keepPattern(keep))) {
    out += neutralisePiece(clean.slice(last, m.index)) + m[0];
    last = m.index! + m[0].length;
  }
  out += neutralisePiece(clean.slice(last));
  // Line-start rules run on the whole text: they insert before a line, never inside a kept value. A quick action
  // (`/merge`) and a git trailer (`Co-authored-by:`, `Changelog:`) need the line to start with them.
  return out
    .split('\n')
    .map(line => (/^\s*\//.test(line) || (options.trailers && TRAILER.test(line)) ? `${ZW}${line}` : line))
    .join('\n');
}

function neutralisePiece(text: string): string {
  const marked = text
    // Mentions, GitHub enterprise-team mentions (`@/ent:slug`) and GitLab user names starting with `.` included.
    .replace(/(^|[^\w])@(?=[\w/.-])/g, `$1@${ZW}`)
    // Sigil references: issue `#`, merge request `!`, epic `&`, snippet `$`, milestone `%`.
    .replace(/([#!&$%])(?=\w)/g, `$1${ZW}`)
    .replace(SKIP_BRACKET, `[${ZW}`)
    .replace(SKIP_CHECKS, `$1${ZW}$2`)
    .replace(DRAFT, m => `${m[0]}${ZW}${m.slice(1)}`)
    .replace(/\[~/g, `[${ZW}~`)
    // Jira wiki macros (`{noformat}`, `{html}`, `{code}`…) and links (`[label|url]`) are not formed.
    .replace(/\{(?=[a-z])/giu, `{${ZW}`);
  return jiraLinkOpeners(marked)
    .replace(/\|/g, `${ZW}|`)
    .replace(CLOSING, m => `${m[0]}${ZW}${m.slice(1)}`)
    // References without a sigil: the closing pattern is configurable by the forge's administrator, so no keyword
    // list can hold; the reference itself is broken instead. A URL loses its `://` (no link either), and a digit run
    // after a letter, `-`, `:` or `/` gets a zero-width space before it (issue and work-item URLs, `GL-12`, `[issue:12]`,
    // external tracker keys `PROJ-123`, `GH-12`). GitLab scans the raw text, so the code fence alone does not help.
    .replace(/:\/\//g, `:${ZW}//`)
    .replace(/(?<=[A-Za-z:/-])(?=\d)/g, ZW);
}

/**
 * Jira link openers: a `[` followed by a `|` before any `]` or line end is broken (`[label|url]` forms no link). One
 * pass: each match is a run up to the next `]`, `|` or line end, and holds its `|` when it has one, so a long run of
 * `[` costs linear time (a look-ahead from every `[` cost quadratic time).
 */
export function jiraLinkOpeners(text: string): string {
  return text.replace(/[^\]\n|]*\|?/g, run => (run.endsWith('|') ? run.replace(/\[/g, `[${ZW}`) : run));
}

/** One line: every run of white space that holds a line break becomes one space, ends trimmed (linear time). */
export function oneLine(text: string): string {
  return text
    .split(/[\r\n\u2028\u2029]/)
    .map(part => part.trim())
    .filter(part => part)
    .join(' ');
}

/**
 * The input is cut to the output cap before any rule runs, so no rule ever reads more than `max` characters, whatever
 * length a caller lets through (the output is capped at `max` anyway). A cut never leaves half of a surrogate pair.
 * Cost: every rule is linear; the NFKC step is the most expensive one on hostile input (combining marks to reorder),
 * measured at about 0.1 s for 8000 characters of the worst shape found, under 3 ms for 255.
 */
function head(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  const cutText = text.slice(0, max);
  return { text: /[\uD800-\uDBFF]$/.test(cutText) ? cutText.slice(0, -1) : cutText, cut: true };
}

/**
 * At most `max` characters; `marker` ends the text when it was cut, here or before the rules (`cut`). The cut never
 * leaves half of a surrogate pair.
 */
function cap(text: string, max: number, marker: string, cut: boolean): string {
  if (!cut && text.length <= max) return text;
  return cutWhole(text, max - marker.length) + marker;
}

/**
 * `keep`: trusted values (already checked by helpers/trustedFields) left as they are where they stand alone in the
 * text; ISO dates and timestamps are always left as they are.
 */

/** Multi-line user text, inert, at most `max` characters (commit messages with `trailers: true`, Jira bodies). */
export function inertText(text: string, max: number, keep: readonly string[] = [], options: InertOptions = {}): string {
  const input = head(text, max);
  return cap(neutralise(input.text, keep, options), max, TRUNCATED, input.cut);
}

/** One line of user text (titles with `trailers: true`, ticket summaries), inert, at most `max` characters. */
export function inertLine(text: string, max: number, keep: readonly string[] = [], options: InertOptions = {}): string {
  const input = head(text, max);
  return cap(neutralise(oneLine(input.text), keep, options), max, '…', input.cut);
}

/** Longest backtick run kept in a block: a longer run is broken, so the fence never takes more than 2 × 16 characters. */
const LONGEST_RUN = 15;

/**
 * Markdown: user text inside a code fence the text cannot close, inert, at most `max` characters in all (for any `max`
 * of 52 or more: two fences of at most 16 backticks, `text`, two line breaks and the truncation marker).
 */
export function inertBlock(text: string, max: number, keep: readonly string[] = [], options: InertOptions = {}): string {
  if (!text) return '';
  const input = head(text, max);
  const body = neutralise(input.text, keep, options).replace(new RegExp(`\`{${LONGEST_RUN}}(?=\`)`, 'g'), `$&${ZW}`);
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map(r => r.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  const room = max - (2 * fence.length + 'text'.length + 2);
  return `${fence}text\n${cap(body, room, TRUNCATED, input.cut)}\n${fence}`;
}
