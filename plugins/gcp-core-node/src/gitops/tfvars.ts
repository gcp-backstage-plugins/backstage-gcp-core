/**
 * Just enough of HCL to change one assignment of a `.tfvars` file and nothing else: how to write a value as a literal,
 * and where each top-level assignment begins and ends (the HCL native syntax specification, `hclsyntax/spec.md` of
 * hashicorp/hcl).
 */

/** Refuses what JSON would write as `null`, which is not the value given. */
export function refuseNonFinite(_key: string, value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`${value} has no literal form`);
  return value;
}

/**
 * A value as an HCL literal: its JSON form, which HCL reads, but for what differs in a string. `${` and `%{` open a
 * template and are doubled (`$${`, `%%{`); `\b` and `\f` are no HCL escapes; half a surrogate pair is no character.
 */
export function hclLiteral(value: unknown): string {
  const json: string | undefined = JSON.stringify(value, refuseNonFinite);
  if (json === undefined) throw new Error('there is no value to write');
  return json.replace(/"(?:[^"\\]|\\.)*"/g, token =>
    token
      .replace(/\\(u[0-9a-f]{4}|.)/g, (escape: string, what: string) => {
        if (/^ud[89a-f]/.test(what)) throw new Error('a string holds half of a surrogate pair');
        if (what === 'b') return '\\u0008';
        if (what === 'f') return '\\u000c';
        return escape;
      })
      .replace(/[$%]\{/g, open => `${open[0]}${open}`),
  );
}

/** A top-level assignment: from the first letter of its name to the end of its expression, comments left out. */
export interface Assignment {
  name: string;
  start: number;
  end: number;
}

const unreadable = () => new Error('a string, a comment, a heredoc or a bracket is not closed, or closed twice');

/** After the quoted template that opens at `from`. */
function afterString(text: string, from: number): number {
  let i = from + 1;
  while (i < text.length) {
    if (text[i] === '"') return i + 1;
    if (text[i] === '\n') break;
    if (text[i] === '\\') i += 2;
    else if (text.startsWith('$${', i) || text.startsWith('%%{', i)) i += 3;
    else if (text.startsWith('${', i) || text.startsWith('%{', i)) i = afterTemplate(text, i + 2);
    else i += 1;
  }
  throw unreadable();
}

/**
 * After the comment that opens at `from`, or `undefined` when none opens there. A `#` or `//` comment stops before its
 * line feed; a `/*` one may span lines.
 */
function afterComment(text: string, from: number): number | undefined {
  if (text[from] === '#' || text.startsWith('//', from)) {
    const end = text.indexOf('\n', from);
    return end < 0 ? text.length : end;
  }
  if (!text.startsWith('/*', from)) return undefined;
  const end = text.indexOf('*/', from + 2);
  if (end < 0) throw unreadable();
  return end + 2;
}

/** After the quoted string or the heredoc that opens at `from`, or `undefined` when none opens there. */
function afterText(text: string, from: number): number | undefined {
  if (text[from] === '"') return afterString(text, from);
  return text[from] === '<' ? afterHeredoc(text, from) : undefined;
}

/** After the `}` that closes an interpolation or a directive: an expression, with strings and comments of its own. */
function afterTemplate(text: string, from: number): number {
  let depth = 1;
  let i = from;
  while (i < text.length) {
    const skipped = afterComment(text, i) ?? afterText(text, i);
    if (skipped !== undefined) {
      i = skipped;
      continue;
    }
    if (text[i] === '{') depth += 1;
    if (text[i] === '}') depth -= 1;
    i += 1;
    if (depth === 0) return i;
  }
  throw unreadable();
}

/**
 * What HCL trims around the closing word of a heredoc: the spaces of Go's `bytes.TrimSpace` but the line ends. It is not
 * what `\s` or `trim` take: U+0085 is one of them, U+FEFF is not.
 */
const HEREDOC_BLANKS = '[\\t\\v\\f \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]*';

/**
 * After the closing word of the heredoc that opens at `from`, or `undefined` when none opens there. The word closes it
 * on a line of its own, ended by a line feed (no other character ends a line) and holding no interpolation.
 */
function afterHeredoc(text: string, from: number): number | undefined {
  const opening = /<<-?([\p{ID_Start}_][\p{ID_Continue}-]*)\r?\n/uy;
  opening.lastIndex = from;
  const word = opening.exec(text)?.[1];
  if (!word) return undefined;
  // Without the `m` flag, `^` and `$` are the ends of the line given.
  // word holds identifier characters and hyphens only (the pattern above): nothing to escape
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const closing = new RegExp(`^${HEREDOC_BLANKS}${word}${HEREDOC_BLANKS}\\r?$`, 'u');
  let i = opening.lastIndex;
  let lineStart = i;
  let plain = true;
  while (i < text.length) {
    if (text.startsWith('$${', i) || text.startsWith('%%{', i)) i += 3;
    else if (text.startsWith('${', i) || text.startsWith('%{', i)) {
      i = afterTemplate(text, i + 2);
      plain = false;
    } else if (text[i] === '\n') {
      if (plain && closing.test(text.slice(lineStart, i))) return text[i - 1] === '\r' ? i - 1 : i;
      i += 1;
      lineStart = i;
      plain = true;
    } else i += 1;
  }
  throw unreadable();
}

/** The top-level assignments, in order. Throws on a file whose strings, comments or brackets cannot be followed. */
export function topLevelAssignments(text: string): Assignment[] {
  const found: Assignment[] = [];
  let current: Assignment | undefined;
  let depth = 0;
  let i = 0;
  // Between a name and its `=`: spaces, tabs and `/* */` comments.
  const assignment = /([\p{ID_Start}_][\p{ID_Continue}-]*)(?:[ \t]|\/\*(?:[^*]|\*(?!\/))*\*\/)*=(?!=)/uy;
  while (i < text.length) {
    const c = text[i];
    if (c === '\n') {
      if (current && depth === 0) {
        found.push(current);
        current = undefined;
      }
      i += 1;
      continue;
    }
    // The blanks of HCL: a space, a tab, the carriage return of a line end, the byte order mark of the file.
    if (c === ' ' || c === '\t' || (c === '\r' && text[i + 1] === '\n') || (c === '\uFEFF' && i === 0)) {
      i += 1;
      continue;
    }
    const comment = afterComment(text, i);
    if (comment !== undefined) {
      i = comment;
      continue;
    }
    if (!current && depth === 0) {
      assignment.lastIndex = i;
      const name = assignment.exec(text)?.[1];
      if (name) {
        current = { name, start: i, end: assignment.lastIndex };
        i = assignment.lastIndex;
        continue;
      }
    }
    const skipped = afterText(text, i);
    if (skipped !== undefined) i = skipped;
    else {
      if (c === '(' || c === '[' || c === '{') depth += 1;
      if (c === ')' || c === ']' || c === '}') depth -= 1;
      if (depth < 0) throw unreadable();
      // A word is taken whole, so that no assignment is seen to start in the middle of one (`a.b = 1`).
      const word = /[\p{ID_Continue}.-]+/uy;
      word.lastIndex = i;
      i = word.exec(text) ? word.lastIndex : i + 1;
    }
    if (current) current.end = i;
  }
  if (depth !== 0) throw unreadable();
  if (current) found.push(current);
  return found;
}
