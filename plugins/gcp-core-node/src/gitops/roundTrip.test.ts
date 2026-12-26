/**
 * What a mutation writes is read back unchanged, and it touches nothing else. Random values and files from a fixed
 * seed, so that a failure repeats.
 */
import { jsonFileMutation, tfvarsSetMutation } from './mutations';

/** mulberry32: small, seeded, enough to mix cases. */
function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, pick: <T>(list: T[]) => list[below(list.length)] };
}
type Random = ReturnType<typeof random>;

/** What has a meaning to a replacement string, to an HCL string or to a JSON one. */
const PIECES = [
  'a',
  'é',
  ' ',
  '$',
  '$$',
  '$&',
  "$'",
  '$`',
  '$1',
  '$<n>',
  '{',
  '}',
  '${',
  '$${',
  '%',
  '%{',
  '%%{',
  '"',
  '\\',
  '\\n',
  '\n',
  '\r',
  '\t',
  '\b',
  '\f',
  '\u0000',
  '\u001b',
  '\u2028',
  '😀',
  '#',
  '//',
  '/*',
  '*/',
  '<<EOT',
  '=',
  '[',
  ']',
  '.*',
];
const text = (r: Random) => Array.from({ length: r.below(8) }, () => r.pick(PIECES)).join('');
function value(r: Random, depth = 0): unknown {
  switch (r.below(depth < 3 ? 7 : 4)) {
    case 0:
      return r.pick([0, -1, 1.5, 1e21, 123456789]);
    case 1:
      return r.pick([true, false, null]);
    case 4:
      return Array.from({ length: r.below(4) }, () => value(r, depth + 1));
    case 5:
    case 6:
      return Object.fromEntries(Array.from({ length: r.below(4) }, () => [text(r), value(r, depth + 1)]));
    default:
      return text(r);
  }
}

/** Reads a literal as HCL does (spec.md, "Template Expressions"): its escapes, `$${` and `%%{`; anything else fails. */
function readHcl(literal: string): unknown {
  const strings = literal.replace(/"(?:[^"\\]|\\.)*"/g, token => {
    let out = '';
    let i = 1;
    while (i < token.length - 1) {
      const rest = token.slice(i);
      const escaped = /^\\(?:([nrt"\\])|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))/.exec(rest);
      if (escaped) {
        const [all, one, four, eight] = escaped;
        const named: Record<string, string> = { n: '\n', r: '\r', t: '\t' };
        out += one ? named[one] ?? one : String.fromCodePoint(parseInt(four ?? eight, 16));
        i += all.length;
      } else if (rest.startsWith('$${') || rest.startsWith('%%{')) {
        out += rest.slice(1, 3);
        i += 3;
      } else {
        const unreadable = rest[0] === '\\' || rest[0] === '\n' || rest.startsWith('${') || rest.startsWith('%{');
        if (unreadable) throw new Error(`not a literal at ${rest.slice(0, 8)}`);
        out += rest[0];
        i += 1;
      }
    }
    return JSON.stringify(out);
  });
  return JSON.parse(strings);
}

/** Other assignments, some of which hold what looks like the one that is changed. */
const OTHERS = [
  'region = "eu"',
  '# target = "in a comment"',
  '/* a block comment\ntarget = "inside"\n*/',
  'notes = <<EOT\ntarget = "inside a heredoc"\n}\nEOT',
  'indented = <<-END\n    target = [\n    END',
  'nested = {\ntarget = "inside a map"\n  "}" = "]" # )\n}',
  'list = [\n  "a", // ]\n  "${x}[",\n]',
  'target_2 = 1',
  'a.target = 1',
  '',
];
const PREVIOUS = ['"old"', '[\n  "a",\n  "b",\n]', '{\n  "k" = "}"\n}', '<<EOT\nold\nEOT', '"a $${x} \\" b"', '1'];

describe('tfvarsSetMutation: property', () => {
  const cases = Array.from({ length: 400 }, (_, i) => i + 1);

  it.each(cases)('seed %i: the value is read back, every other line stays', seed => {
    const r = random(seed);
    const eol = r.pick(['\n', '\r\n']);
    const inEol = (s: string) => s.replace(/\n/g, () => eol);
    const lines = () => Array.from({ length: r.below(4) }, () => inEol(r.pick(OTHERS)) + eol).join('');
    const before = lines();
    const after = lines();
    const previous = inEol(r.pick(PREVIOUS));
    const trailing = r.pick(['', ' # kept', ' // kept $&']);
    // A comment may not follow the closing word of a heredoc on its line.
    const tail = previous.startsWith('<<') ? '' : trailing;
    const next = value(r);
    const exists = r.below(4) > 0;
    const file = exists ? `${before}target   = ${previous}${tail}${eol}${after}` : `${before}${after}`;
    const written = tfvarsSetMutation('x.tfvars', 'target', next).apply(file)!;
    const [head, rest] = exists ? [`${before}target = `, `${tail}${eol}${after}`] : [`${file}target = `, file.includes('\r\n') ? '\r\n' : '\n'];
    expect(written.slice(0, head.length)).toBe(head);
    expect(written.slice(written.length - rest.length)).toBe(rest);
    const literal = written.slice(head.length, written.length - rest.length);
    expect(literal).not.toMatch(/[\n\r]/);
    expect(readHcl(literal)).toEqual(JSON.parse(JSON.stringify(next)));
    // Setting the same value again changes nothing.
    expect(tfvarsSetMutation('x.tfvars', 'target', next).apply(written)).toBe(written);
  });
});

describe('tfvarsSetMutation: cases', () => {
  const set = (file: string | undefined, next: unknown) => tfvarsSetMutation('x.tfvars', 'apis', next).apply(file);

  it.each(['$&', "$'", '$`', '$1', '$$'])('writes a value with %s as it is, over an existing assignment', pattern => {
    expect(set('apis = "old"\nb = 1\n', `a${pattern}b`)).toBe(`apis = "a${pattern}b"\nb = 1\n`);
  });

  it('writes `${` and `%{` so that they stay text, in a value and in a key', () => {
    expect(set(undefined, { '${k}': '%{ if x }$${y}' })).toBe('apis = {"$${k}":"%%{ if x }$$${y}"}\n');
  });

  it('writes a backspace and a form feed with escapes HCL has', () => {
    expect(set(undefined, '\b\f\\b')).toBe('apis = "\\u0008\\u000c\\\\b"\n');
  });

  it.each([
    ['nothing', undefined],
    ['a number that is none', Number.NaN],
    ['an infinite number', [Number.POSITIVE_INFINITY]],
    ['half a character', 'a\ud800'],
  ])('refuses %s rather than writing something else', (_name, next) => {
    expect(() => set('apis = 1\n', next)).toThrow(/tfvars/);
  });

  it('replaces the whole of an assignment on several lines', () => {
    expect(set('apis = [\n  "a",\n]\nregion = "eu"\n', ['b'])).toBe('apis = ["b"]\nregion = "eu"\n');
  });

  it('keeps the indentation and the line ends of the file', () => {
    expect(set('  apis = 1\r\nb = 2\r\n', 3)).toBe('  apis = 3\r\nb = 2\r\n');
    expect(set('b = 2\r\n', 3)).toBe('b = 2\r\napis = 3\r\n');
  });

  it.each(['apis = [\n  "a",\n', 'x = "open\napis = 1\n', '/* apis = 1\n', 'x = <<EOT\napis = 1\n', 'apis = 1\n}\n'])(
    'refuses to edit a file it cannot read: %j',
    file => {
      expect(() => set(file, 2)).toThrow(/x\.tfvars/);
    },
  );
});

describe('jsonFileMutation: property', () => {
  it.each(Array.from({ length: 200 }, (_, i) => i + 1))('seed %i: read back unchanged, and written once', seed => {
    const r = random(seed);
    const next = { [text(r)]: value(r), __k: value(r) };
    const written = jsonFileMutation('x.json', () => next).apply('{}\n')!;
    expect(JSON.parse(written)).toEqual(JSON.parse(JSON.stringify(next)));
    expect(jsonFileMutation('x.json', v => v).apply(written)).toBe(written);
  });
});

describe('jsonFileMutation: cases', () => {
  const same = (file: string) => jsonFileMutation('x.json', v => v).apply(file);

  it('keeps the CRLF line ends of the file', () => {
    expect(same('{\r\n  "a": 1\r\n}\r\n')).toBe('{\r\n  "a": 1\r\n}\r\n');
  });

  it('keeps a key named __proto__', () => {
    expect(same('{\n  "__proto__": 1\n}\n')).toBe('{\n  "__proto__": 1\n}\n');
  });

  it('writes a date as JSON does', () => {
    expect(jsonFileMutation('x.json', () => ({ at: new Date(0) })).apply(undefined)).toBe('{\n  "at": "1970-01-01T00:00:00.000Z"\n}\n');
  });

  it.each(['12345678901234567890', '9007199254740993', '0.1234567890123456789', '1e400'])(
    'refuses a file that holds %s: it could not be written back',
    number => {
      expect(() => same(`{"a": ${number}}`)).toThrow(/x\.json/);
    },
  );

  it.each(['1.0', '1e2', '-0', '0.1', '100', '9007199254740992', '1.5E-7'])('takes a file that holds %s', number => {
    // `-0` is written `0`, as JSON does.
    expect(JSON.parse(same(`{"a": ${number}}`)!).a).toBe(Number(number) + 0);
  });

  it.each<[string, (current: unknown) => unknown]>([
    ['nothing', () => undefined],
    ['a number that is none', () => ({ a: Number.NaN })],
    ['an infinite number', () => [Number.NEGATIVE_INFINITY]],
  ])('refuses an update that gives %s', (_name, update) => {
    expect(() => jsonFileMutation('x.json', update).apply('{}')).toThrow(/x\.json/);
  });
});
