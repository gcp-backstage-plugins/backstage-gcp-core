import { redactUserinfo } from './userinfo';
import { GcpCoreError, isGcpCoreError, redactText, redactValue, safeErrorSummary, toErrorBody } from './index';
import { bestOf, growth, LINEAR_GROWTH_MAX } from './timing.testUtils';

// Made-up Google and GitLab tokens, built so that secret scanners see none in this file.
const YA29 = ['ya29', ''].join('.');
const GLPAT = ['glpat', 'AbCdEfGhIjKlMnOpQrStUv'].join('-');
const LEAKY = `POST https://bot:hunter2@git.example.com/api/v4/x?private_token=abc123&ok=1#frag failed: Authorization: Bearer ${YA29}a0AfH6SMBsecret token=s3cr3t password: p4ss ${GLPAT} ghp_0123456789abcdefghijABCDEFGHIJ eyJhbGciOi.eyJzdWIiOi.SflKxwRJSMeKKF2QT4fwpM`;

describe('redactText', () => {
  it('removes credentials, query strings, tokens and opaque secrets', () => {
    const out = redactText(LEAKY);
    for (const secret of ['bot', 'hunter2', 'abc123', 'frag', 'ya29.', 's3cr3t', 'p4ss', 'glpat-', 'ghp_', 'eyJhbGciOi']) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('https://git.example.com/api/v4/x');
    expect(out).toContain('Authorization: <redacted>');
    expect(redactText('header Bearer abc.def-123')).toBe('header Bearer <redacted>');
  });

  it('keeps ordinary text and caps the length', () => {
    expect(redactText('Project demo-a not found')).toBe('Project demo-a not found');
    expect(redactText('x'.repeat(10).concat(' ', 'y '.repeat(400))).length).toBeLessThanOrEqual(301);
  });

  it('replaces a long opaque string', () => {
    expect(redactText('key AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd end')).toBe('key <redacted> end');
  });
});

describe('redactText: credential headers and pairs (hardening)', () => {
  it.each([
    ['authorization: bearer s3cr3tvalue', 's3cr3tvalue'],
    ['Authorization: Token abc123def', 'abc123def'],
    ['Authorization: Negotiate YIIabc123', 'YIIabc123'],
    ['Authorization: Digest username="u", response="d1g3st"', 'd1g3st'],
    ['{"authorization":"bearer abc123"}', 'abc123'],
    ['Proxy-Authorization: Basic cHJveHk6cHc=', 'cHJveHk6cHc'],
    ['Cookie: sid=c00kie; theme=dark', 'c00kie'],
    ['set-cookie: sid=c00kie2; Path=/', 'c00kie2'],
    ['header BEARER upperc4se', 'upperc4se'],
    ['clone bot:hunter2@git.example.com/x.git failed', 'hunter2'],
    ['pass=p4ssw0rd', 'p4ssw0rd'],
    ['passphrase: phr4se', 'phr4se'],
    ['sig=s1gn4ture&sv=2020', 's1gn4ture'],
    ['DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=k3yvalue;', 'k3yvalue'],
  ])('%s hides the secret', (input, secret) => {
    expect(redactText(input)).not.toContain(secret);
  });

  it('keeps Google resource names readable', () => {
    expect(redactText('folders/123/projects/demo-a not found')).toBe('folders/123/projects/demo-a not found');
    const long = 'organizations/ORG_ID/folders/FOLDER_ID_000000/projects/demo-project-1';
    expect(redactText(`${long} denied`)).toBe(`${long} denied`);
  });
});

describe('redactValue', () => {
  it('never returns a raw subtree past the depth limit', () => {
    const deep = { a: { b: { c: { d: { e: { f: `Bearer ${YA29}deep` } } } } } };
    expect(JSON.stringify(redactValue(deep))).not.toContain(`${YA29}deep`);
  });

  it('redacts a value whose key names a credential', () => {
    expect(redactValue({ password: 'plain', note: 'ok' })).toEqual({ password: '<redacted>', note: 'ok' });
  });
});

describe('redaction of header names and schemeless userinfo (hardening)', () => {
  it('a value under a credential header name is replaced whole', () => {
    const out = redactValue({
      'PRIVATE-TOKEN': 'abc',
      'x-api-key': 'k1',
      'X-Auth-Token': 'k2',
      privateToken: 'k3',
      apiKey: 'k4',
      'x-gitlab-token': 'k5',
      client_secret: 'k6',
      credentials: 'k7',
      tokenUrl: 'https://idp.example.com/t',
      ticketKey: 'T-1',
      projectKey: 'K',
    }) as Record<string, string>;
    for (const k of ['PRIVATE-TOKEN', 'x-api-key', 'X-Auth-Token', 'privateToken', 'apiKey', 'x-gitlab-token', 'client_secret', 'credentials']) {
      expect([k, out[k]]).toEqual([k, '<redacted>']);
    }
    expect(out).toMatchObject({ tokenUrl: 'https://idp.example.com/t', ticketKey: 'T-1', projectKey: 'K' });
  });

  it.each([
    ['fetch //user:pw1@host.example.com/x failed', 'pw1'],
    ['clone user:p@ss@host.example.com/x', 'p@ss'],
    ['clone user:p/ss@host.example.com/x', 'p/ss'],
    ['at (user:s3cret@db.example.com)', 's3cret'],
  ])('%s', (text, secret) => {
    const out = redactText(text);
    expect(out).not.toContain(secret);
    expect(out).toMatch(/(host|db)\.example\.com/);
  });
});

describe('redactText and redactValue share one list of credential key names', () => {
  it.each([
    ['DB_PASSWORD=zzz1', 'zzz1'],
    ['db_password: zzz2', 'zzz2'],
    ['my_token=zzz3', 'zzz3'],
    ['PGPASSWORD=zzz4', 'zzz4'],
    ['access_key=zzz5', 'zzz5'],
    ['access-key: zzz6', 'zzz6'],
    ['bearer=zzz7', 'zzz7'],
    ['auth=zzz8', 'zzz8'],
    ['assertion=zzz9', 'zzz9'],
    ['dbPwd=zzz10', 'zzz10'],
    ['"x-goog-iap-jwt-assertion": "zzz11"', 'zzz11'],
    ['private_key=zzz12', 'zzz12'],
    ['credentials=zzz13', 'zzz13'],
    [`${'x_'.repeat(40)}password=zzz14`, 'zzz14'],
  ])('%s hides the secret', (input, secret) => {
    expect(redactText(input)).not.toContain(secret);
  });

  it('a key name redacts in text exactly when it redacts in a value', () => {
    const keys = [
      'password', 'DB_PASSWORD', 'PGPASSWORD', 'privateToken', 'x-api-key', 'apikey', 'access_key', 'AccountKey', 'bearer',
      'auth', 'assertion', 'dbPwd', 'client_secret', 'sig', 'sas', 'pass', 'credentials', 'jwt', 'session_id', 'cookie',
      'authorization', 'passphrase', 'signature', 'tokenUrl', 'ticketKey', 'projectKey', 'name', 'region',
    ];
    for (const k of keys) {
      const inValue = (redactValue({ [k]: 'v4lue' }) as Record<string, string>)[k] === '<redacted>';
      const inText = !redactText(`${k}=v4lue`).includes('v4lue');
      expect([k, inText]).toEqual([k, inValue]);
    }
  });

  it('a long run of key-like characters is handled in linear time', () => {
    expect(bestOf(() => {
      redactText(`${'a-'.repeat(50_000)}=x`);
      redactText(`${'a_'.repeat(50_000)}password`);
    }, 3)).toBeLessThan(2000);
  });
});

describe('isGcpCoreError', () => {
  it('does not accept inherited object keys as codes', () => {
    expect(isGcpCoreError(Object.assign(new Error('x'), { name: 'GcpCoreError', code: 'constructor' }))).toBe(false);
  });
});

describe('safeErrorSummary and toErrorBody', () => {
  it('a suite error keeps its code and a redacted message', () => {
    const err = new GcpCoreError('UPSTREAM_ERROR', `call to ${'https://u:p@h.example.com/a?token=t'} failed`, { url: 'https://u:p@h.example.com/a?token=t', status: 502 });
    expect(safeErrorSummary(err)).toEqual({ code: 'UPSTREAM_ERROR', message: 'call to https://h.example.com/a failed' });
    const body = toErrorBody(err);
    expect(JSON.stringify(body)).not.toMatch(/u:p@|token=t/);
    expect(body.error.details).toEqual({ url: 'https://h.example.com/a', status: 502 });
  });

  it('an unknown error is INTERNAL without its text', () => {
    expect(safeErrorSummary(new Error('https://u:p@h.example.com'))).toEqual({ code: 'INTERNAL', message: 'Internal error' });
    expect(safeErrorSummary('boom')).toEqual({ code: 'INTERNAL', message: 'Internal error' });
  });

  it('recognises a suite error from another copy of the package (duck typing)', () => {
    const foreign = Object.assign(new Error('x token=abc'), { name: 'GcpCoreError', code: 'CONFLICT' });
    expect(safeErrorSummary(foreign)).toEqual({ code: 'CONFLICT', message: 'x token=<redacted>' });
  });
});

describe('redaction of local hosts and more credential keys (hardening)', () => {
  it.each([
    ['connect user:pw9@localhost:5432/db failed', 'pw9', 'localhost:5432'],
    ['connect u:pw8@[::1]:5432 failed', 'pw8', '[::1]:5432'],
    ['connect u:pw7@db:5432 failed', 'pw7', 'db:5432'],
    ['session=abc123def', 'abc123def', 'session='],
    ['jwt: eyX.1.2', 'eyX.1.2', 'jwt'],
  ])('%s', (text, secret, kept) => {
    const out = redactText(text);
    expect(out).not.toContain(secret);
    expect(out).toContain(kept);
  });

  it('a value under these keys is replaced whole', () => {
    const keys = ['accessKey', 'bearer', 'auth', 'session', 'sessionId', 'jwt', 'x-goog-iap-jwt-assertion', 'dbPwd', 'oauth'];
    const out = redactValue(Object.fromEntries(keys.map(k => [k, 'v-1']))) as Record<string, string>;
    for (const k of keys) expect([k, out[k]]).toEqual([k, '<redacted>']);
    expect(redactValue({ author: 'a', sessionCount: 2, keyword: 'k' })).toEqual({ author: 'a', sessionCount: 2, keyword: 'k' });
  });
});

describe('redactText on long input (cut before any rule runs, every rule linear)', () => {
  it.each([
    ['userinfo-like runs', '=a:'.repeat(70_000)],
    ['userinfo-like runs before a host', `${'=a:'.repeat(70_000)}@host.example.com`],
    ['delimiters inside a user part', `${'=a'.repeat(100_000)}(b:c@host.example.com`],
    ['brackets', '['.repeat(200_000)],
  ])('%s', (_name, text) => {
    expect(redactText(text).length).toBeLessThanOrEqual(301);
    expect(redactUserinfo(text).length).toBeGreaterThan(0);
    expect(bestOf(() => {
      redactText(text);
      redactUserinfo(text);
    }, 3)).toBeLessThan(1000);
  });

  it('a secret cut at the input limit leaves no part of itself', () => {
    // 99 opaque runs (one `<redacted>` once collapsed), then the token across the 4096-character input limit.
    const before = `${'k'.repeat(40)} `.repeat(99);
    const token = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
    for (let pad = 0; pad < 40; pad++) {
      const out = redactText(`${before}${' '.repeat(pad)}${token}`);
      expect([pad, out.includes('ghp_') || out.includes('A1b2')]).toEqual([pad, false]);
    }
  });

  it('a text of exactly the input limit is not cut', () => {
    const tail = `${'word '.repeat(7)}ok`;
    const text = `${`${'k'.repeat(40)} `.repeat(99)}${tail}`;
    expect(text).toHaveLength(4096);
    expect(redactText(text)).toBe(`<redacted> ${tail}`);
  });

  it('a cut input is marked as cut', () => {
    expect(redactText(`${'k'.repeat(40)} `.repeat(200)).endsWith('…')).toBe(true);
  });
});

describe('schemeless userinfo rule', () => {
  it.each([
    ['a:b@h1.example.com=c:d@h2.example.com x', '<redacted>@h2.example.com x'],
    ['=a=a(b:c@host.example.com', '=a=a(<redacted>@host.example.com'],
    ['(a:b@db:5432', '(<redacted>@db:5432'],
    ['//u:p@[::1]:5432', '//<redacted>@[::1]:5432'],
    ['x u:p@ y', 'x u:p@ y'],
    ['x :p@host.example.com', 'x :p@host.example.com'],
    ['x a/b:p@host.example.com', 'x a/b:p@host.example.com'],
    ['x ///u:p@host.example.com', 'x ///<redacted>@host.example.com'],
    ['"u:p@db" \'v:q@db\'', '"<redacted>@db" \'<redacted>@db\''],
    ['u:p@a.example.com u2:p2@b.example.com', '<redacted>@a.example.com <redacted>@b.example.com'],
    ['a@b:c@host.example.com', 'a@b:c@host.example.com'],
    ['(a@b:c@host.example.com', '(a@b:c@host.example.com'],
    ['a=u:p@db', '<redacted>@db'],
    ['x/y=u:p@db', 'x/y=<redacted>@db'],
    ['x/y(u:p@db', 'x/y(<redacted>@db'],
    ['u:p@db.example.com@ x', '<redacted>@db.example.com@ x'],
    ['@1:=b:c', '@1:=b:c'],
  ])('%j', (text, expected) => {
    expect(redactUserinfo(text)).toBe(expected);
  });
});

describe('schemeless userinfo rule: same result as the regular expression it replaces', () => {
  // The rule of 0.x, quadratic on a long run, kept here as the reference.
  const REFERENCE =
    /(^|[\s"'(=]|\/\/)[^\s"'@/:()]+:[^\s"']*@(?=[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+|\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9-]+(?:[:/\s"'),;]|$))/g;
  const ALPHABET = ['a', 'b', '1', '-', '.', ':', '@', '/', '(', ')', '=', ' ', '"', "'", '[', ']', ',', ';', '\t', 'f'];

  it('on 20,000 random short texts', () => {
    // A fixed linear congruential generator: the same texts on every run.
    let seed = 12345;
    const next = () => Math.floor((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 65536) % ALPHABET.length;
    for (let n = 0; n < 20_000; n++) {
      const text = Array.from({ length: 1 + (n % 24) }, () => ALPHABET[next()]).join('');
      expect([text, redactUserinfo(text)]).toEqual([text, text.replace(REFERENCE, '$1<redacted>@')]);
    }
  });
});

/** True when the text holds half of a surrogate pair. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('credential pairs, by class: any key shape, any separator, any value form', () => {
  // Key shapes: plain, env style, header style, camelCase, prefixed, and keys made of two words.
  const KEYS = [
    'password', 'PASSWORD', 'db_password', 'DB_PASSWORD', 'PGPASSWORD', 'dbPassword', 'x-password', 'passwd', 'passphrase',
    'passcode', 'pass', 'pwd', 'MYSQL_PWD', 'pin', 'userPin', 'pin_code', 'otp', 'totp', 'otp_code', 'token', 'Token',
    'api_token', 'accessToken', 'X-Auth-Token', 'secret', 'client_secret', 'SECRET_KEY', 'secretKey', 'secret-key',
    'aws_secret_access_key', 'api_key', 'apiKey', 'x-api-key', 'private_key', 'signing_key', 'encryption_key', 'master_key',
    'account_key', 'AccountKey', 'auth', 'oauth', 'auth_code', 'authorization', 'bearer', 'basic', 'digest', 'negotiate',
    'ntlm', 'cookie', 'session', 'sessionId', 'session_id', 'sid', 'JSESSIONID', 'PHPSESSID', 'jwt', 'assertion',
    'signature', 'sig', 'sas', 'credential', 'credentials', 'connectionString', 'connection_string', 'conn_str', 'dsn',
  ];
  const SEPARATORS = ['=', ':', ' = ', ' : ', '\t=\t', ': ', ' =', '= ', ':=', '=>', '\uFF1A', '\uFF1D', ' \uFF1A ', '  =  '];
  const QUOTES = [['', ''], ['"', '"'], ["'", "'"]];

  it('the value never shows, whatever the key shape, separator and quoting', () => {
    const leaks: string[] = [];
    for (const key of KEYS) {
      for (const sep of SEPARATORS) {
        for (const [open, close] of QUOTES) {
          for (const [k, v] of [[key, 'Zq7x'], [`"${key}"`, 'Zq7x'], [`'${key}'`, 'Zq7x']]) {
            const text = `before ${k}${sep}${open}${v}${close} after`;
            if (redactText(text).includes('Zq7x')) leaks.push(text);
          }
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it('a quoted value is hidden up to its closing quote, spaces included', () => {
    for (const text of ['{"password": "abc def ghi"}', "password='abc def'", 'token = "abc def"', 'secret: "abc\tdef"']) {
      const out = redactText(text);
      expect([text, /abc|def|ghi/.test(out)]).toEqual([text, false]);
    }
  });

  it('a scheme word used as a key, with spaces around the separator, hides its value', () => {
    for (const key of ['token', 'Token', 'bearer', 'Bearer', 'basic', 'digest', 'negotiate', 'ntlm', 'NTLM']) {
      for (const sep of [' = ', '\t=\t', ' =\t', ' : ']) {
        const text = `${key}${sep}S3CR3Tabc`;
        expect([text, redactText(text).includes('S3CR3T')]).toEqual([text, false]);
      }
    }
  });

  it('a key that only ends with the letters of a short credential name is ordinary text', () => {
    for (const text of ['compass: north', 'bypass=yes', 'kansas: city', 'spin=fast', 'raid: 5', 'design: ok', 'keyword: k',
      'ticketKey=T-1', 'projectKey: K', 'author: a', 'region=eu', 'topic: x']) {
      expect(redactText(text)).toBe(text);
    }
  });

  it('a pair keeps its key and separator, one marker for the value', () => {
    expect(redactText('token = abc')).toBe('token = <redacted>');
    expect(redactText('Bearer: abc')).toBe('Bearer: <redacted>');
  });

  it('the scheme words are still redacted in their own form', () => {
    expect(redactText('header Bearer abc.def-123')).toBe('header Bearer <redacted>');
    expect(redactText('use Basic dXNlcjpwYXNz now')).toBe('use Basic <redacted> now');
  });

  it('text and value agree on every key shape', () => {
    for (const k of KEYS) {
      const inValue = (redactValue({ [k]: 'v4lue' }) as Record<string, string>)[k] === '<redacted>';
      const inText = !redactText(`${k}=v4lue`).includes('v4lue');
      expect([k, inValue, inText]).toEqual([k, true, true]);
    }
    for (const k of ['compass', 'bypass', 'kansas', 'spin', 'ticketKey', 'projectKey', 'keyword', 'tokenUrl']) {
      const inValue = (redactValue({ [k]: 'v4lue' }) as Record<string, string>)[k] === '<redacted>';
      expect([k, inValue]).toEqual([k, false]);
    }
  });

  // #42, decision: a pagination cursor under a token key (`nextPageToken`, `pageToken`, `next_page_token`) stays
  // hidden. It is opaque, some APIs encode the query or the caller's state in it, and no log reader needs it; a
  // `page` qualifier would be the first word before a credential name that makes it ordinary (over-redaction is the
  // safe direction, credentialPairs.ts META_WORD).
  it.each(['nextPageToken', 'pageToken', 'next_page_token', 'NEXT_PAGE_TOKEN'])('a pagination cursor key (%s) stays hidden, in text and in a value', k => {
    expect(redactText(`${k}: CiAKGjBpNDd2Nmp`)).toBe(`${k}: <redacted>`);
    expect(redactValue({ [k]: 'CiAKGjBpNDd2Nmp' })).toEqual({ [k]: '<redacted>' });
  });

  it.each([
    ['key-like runs', 'token'.repeat(100_000)],
    ['keys then spaces', `${'token '.repeat(83_334)}`],
    ['keys and separators', `${'token = '.repeat(62_500)}`],
    ['quoted keys and open quotes', `${'"password": "'.repeat(38_462)}`],
    ['fullwidth separators', `${'a\uFF1A'.repeat(250_000)}`],
    ['separators only', `${' = : '.repeat(100_000)}`],
  ])('%s: 500,000 characters in linear time', (_name, text) => {
    expect(redactText(text).length).toBeLessThanOrEqual(301);
    expect(bestOf(() => redactText(text), 3)).toBeLessThan(1000);
  });
});

describe('the output cap never splits a surrogate pair', () => {
  it('at every offset', () => {
    for (let pad = 0; pad < 4; pad++) {
      const out = redactText(`${'x'.repeat(pad)}${'\u{1F600}'.repeat(400)}`);
      expect([pad, LONE_SURROGATE.test(out)]).toEqual([pad, false]);
    }
  });
});

describe('the userinfo rule is linear on runs separated by white space', () => {
  // Growth from n to 4n characters (timing.testUtils.ts): a backward search that leaves its run (back to the start of
  // the text, for every run) is quadratic, sixteen times slower on the larger text; a search bounded to the run is
  // linear. No absolute budget: a shared runner slows both sizes alike.
  it.each([': ', 'a ', '[\n', ' /', '@ '])('%j repeated to 500,000 characters', unit => {
    const text = (n: number) => unit.repeat(n / unit.length);
    expect(growth(text, t => redactUserinfo(t), 125_000)).toBeLessThan(LINEAR_GROWTH_MAX);
  });

  it.each([': ', 'a ', '[\n', ' /', '@ '])('%j repeated to 40,000 characters, well under the quadratic time', unit => {
    const text = (n: number) => unit.repeat(n / unit.length);
    expect(growth(text, t => redactUserinfo(t), 10_000)).toBeLessThan(LINEAR_GROWTH_MAX);
  }, 60_000);
});

const S = 'Zq7xW';

describe('glued credential names: every key redacted by the rule of f2e5d2c is still redacted', () => {
  // The key rule of f2e5d2c, kept here as the reference: a key that ends with one of these names, any case.
  const OLD =
    /(?:token|secret|password|passwd|passphrase|pass|pwd|api[_-]?key|access[_-]?key|account[_-]?key|private[_-]?key|authorization|auth|bearer|cookie|session(?:[_-]?id)?|jwt|assertion|signature|sig|sas|credentials?)$/i;
  // Ordinary words that end with the letters of a short credential name: the only keys allowed to differ.
  const ORDINARY = ['compass', 'bypass', 'trespass', 'surpass', 'overpass', 'underpass', 'encompass', 'kansas', 'arkansas', 'possession', 'obsession'];
  const PREFIXES = [
    '', 'db', 'DB', 'pg', 'PG', 'user', 'root', 'admin', 'my', 'smtp', 'ftp', 'ssh', 'mail', 'ldap', 'sudo', 'api', 'app',
    'auth', 'x', 'new', 'old', 'http', 'proxy', 'git', 'aws', 'gcp', 'sa', 'svc', 'client', 'bot', 'master', 'redis',
    'mongo', 'mysql', 'es', 'mq', 'k8s', 'jwt', 'login', 'web', 'com', 'by', 'tres', 'kan', 'arkan', 'pos', 'ob', 'Web',
  ];
  const NAMES = [
    'pass', 'PASS', 'Pass', 'pwd', 'PWD', 'Pwd', 'pin', 'otp', 'sid', 'sig', 'SIG', 'sas', 'SAS', 'auth', 'AUTH', 'Auth',
    'jwt', 'JWT', 'dsn', 'psk', 'session', 'SESSION', 'Session', 'sessionid', 'session_id', 'token', 'secret', 'password',
    'passwd', 'passphrase', 'key', 'apikey', 'api_key', 'privatekey', 'cookie', 'credential', 'credentials', 'signature',
    'assertion', 'bearer', 'BEARER', 'authorization', 'mfa', 'totp',
  ];
  const JOINERS = ['', '_', '-', '.'];

  it('on generated keys (prefixes, names, joiners), in text and in a value', () => {
    const leaks: string[] = [];
    let checked = 0;
    for (const p of PREFIXES) {
      for (const n of NAMES) {
        for (const j of p ? JOINERS : ['']) {
          const k = p + j + n;
          if (!OLD.test(k) || ORDINARY.some(w => k.toLowerCase().endsWith(w))) continue;
          checked++;
          if (redactText(`${k}=${S}`).includes(S)) leaks.push(`text ${k}`);
          if ((redactValue({ [k]: S }) as Record<string, string>)[k] !== '<redacted>') leaks.push(`value ${k}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(5000);
    expect(leaks).toEqual([]);
  });

  it.each(['dbpass', 'DBPASS', 'dbpwd', 'userpass', 'pgpass', 'rootpass', 'smtppass', 'proxyauth', 'userauth', 'usersession', 'websession', 'apisig', 'userpwd', 'MYSQLPWD', 'adminpass', 'mailbearer', 'xjwt', 'blobsas'])(
    '%s, glued, is a credential key',
    k => {
      expect(redactText(`${k}=${S}`)).toBe(`${k}=<redacted>`);
      expect(redactValue({ [k]: S })).toEqual({ [k]: '<redacted>' });
    },
  );

  it.each(ORDINARY)('%s, an ordinary word, is not', w => {
    expect(redactText(`${w}: north`)).toBe(`${w}: north`);
    expect(redactValue({ [w]: 'north' })).toEqual({ [w]: 'north' });
  });
});

describe('credential pairs, round 2: the rest of the class', () => {
  const NEVER = /Zq7xW|Kk9v/;
  // Every look-alike separator of credentialPairs.ts (SEP_CHARS), ranges expanded.
  const LOOK_ALIKE_SEPARATORS = [
    '\uFF1A', '\uFF1D', '\uFE13', '\uFE55', '\uFE66', '\uFE30', '\u2236', '\uA789', '\uA78A', '\u02D0', '\u02D1',
    '\u02F8', '\u207C', '\u208C', '\u0589', '\u05C3', '\u0703', '\u0704', '\u0705', '\u0706', '\u0707', '\u0708',
    '\u0709', '\u0903', '\u0A83', '\u1365', '\u1366', '\u1804', '\u16EC', '\u205A', '\u205D', '\u2254', '\u2255',
    '\u2261', '\u2982', '\u2A74', '\u2A75', '\u2A76', '\u2AF6', '\uA4FD', '\uA6F4', '\u30A0', '\u2E40', '\u1400',
    '\u{10781}', '\u{1DA8A}', '\u{1F7F0}',
  ];

  it.each([
    // A credential word followed by a number, a plural or a word that does not change what it holds.
    ...['password1', 'password2', 'passwords', 'tokens', 'secrets', 'password_confirmation', 'passwordConfirm', 'secret_value',
      'tokenValue', 'token_value', 'password_hash', 'secret_id', 'token2', 'private_key_pem', 'client_secret_post',
      'backup_codes', 'password_digest', 'pin_value', 'otp_key', 'pass_id', 'sid_value', 'pin_code', 'pin_1', 'sid_2'].map(k => `${k}=${S}`),
    // Other spellings, other languages, keys of several words, look-alike and invisible characters.
    ...['pw', 'PW', 'pswd', 'psw', 'rootpw', 'passkey', 'hostkey', 'ssh_key', 'deploy_key', 'license_key', 'kms_key', 'sa_key',
      'x-functions-key', 'csrf', 'xsrf', 'nonce', 'hmac', 'salt', 'creds', 'cred', 'auth_header', 'recovery_code', 'pass word',
      'api key', 'secret key', 'the db password', 'passwort', 'Kennwort', 'mot_de_passe', 'contraseña', 'senha', 'пароль',
      '密码', 'パスワード', 'раssword', 'passwοrd', 'pass\u00ADword', 'pass\u200Bword', 'pass\u2060word',
      'ＰＡＳＳＷＯＲＤ', 'ｐｉｎ'].map(k => `${k}=${S}`),
    // Escaped quotes (JSON inside a JSON string), once and twice.
    `{\\"password\\":\\"${S}\\"}`, `{\\"password\\": \\"${S} Kk9v\\"}`, `\\"token\\":\\"${S}\\"`, `{\\\\\\"password\\\\\\":\\\\\\"${S}\\\\\\"}`,
    // Bracketed keys (form bodies).
    `user[password]=${S}`, `user%5Bpassword%5D=${S}`, `a%5Bpin%5D=${S}`, `x%5bsid%5d=${S}`, `[password]=${S}`, `(password)=${S}`, `a[b][token]=${S}`,
    // Value forms.
    `password="${S}\\" Kk9v"`, `password='${S}\\' Kk9v'`, `password=b"${S}"`, `password=u'${S}'`, `password = r"${S}"`,
    `password = String("${S} Kk9v")`, `password: Some("${S}")`, `password=\`${S} Kk9v\``, `password=“${S} Kk9v”`,
    `password=«${S} Kk9v»`, `password=‘${S} Kk9v’`, `password=„${S} Kk9v“`, `password=,${S}`,
    `password=;${S}`, `password=&${S}`, `password=abc,Kk9v`, `password=abc;Kk9v`, `password=abc&Kk9v`, `password=abc"Kk9v`,
    `password=abc'Kk9v`, `password=""${S}`, `password: >\n  ${S}`, `password: |\n  ${S}`, `password: >-\n  ${S}`,
    `password: !secret ${S}`, `password: - ${S}`, `token: Bearer ${S}`, `password=(${S})`, `password={${S}}`,
    // Separators: command-line flags, prose, encoded and look-alike forms, invisible characters, markup, calls.
    `--password ${S}`, `--api-key ${S}`, `-password ${S}`, `password ${S}`, `PASSWORD ${S}`, `password\t${S}`, `password|${S}`,
    `password,${S}`, `password - ${S}`, `password -> ${S}`, `password → ${S}`, `password is ${S}`, `password was ${S}`,
    `password — ${S}`, `password%3D${S}`, `password%3A${S}`, `password%3d${S}`, `password&#61;${S}`, `password&#x3D;${S}`,
    `password&equals;${S}`, `password&colon;${S}`, `password\u200B=${S}`, `password\u2060=\u2060${S}`, `password : = ${S}`,
    `password::${S}`, `password===${S}`, `<password>${S}</password>`, `<db-password type="x">${S}</db-password>`,
    `<add key="password" value="${S}"/>`, `{"name":"DB_PASSWORD","value":"${S}"}`, `- name: DB_PASSWORD\n  value: ${S}`,
    `setPassword("${S}")`, `password("${S} Kk9v")`, `withToken('${S}')`,
    // Authentication schemes.
    `bearer "${S} Kk9v"`, `Bearer '${S}'`, `ApiKey ${S}`, `OAuth ${S}`, `SharedKey acct:${S}`, `Hawk id="${S}", mac="Kk9v"`,
    `DPoP ${S}`, `SSWS ${S}`, `Hawk "${S} Kk9v"`, `DPoP '${S} Kk9v'`, `GNAP "${S}\\" Kk9v"`,
  ])('%j hides the value', text => {
    expect(redactText(text)).not.toMatch(NEVER);
  });

  it.each([
    ['Basic acct:zqxwvk sent', 'Basic <redacted> sent'],
    ['Hawk "zqxw kkvv" sent', 'Hawk <redacted> sent'],
    ["SSWS 'zqxw kkvv' sent", 'SSWS <redacted> sent'],
  ])('a scheme value in lower-case letters (%j), not shaped like a secret, is still hidden whole', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each(LOOK_ALIKE_SEPARATORS)('the look-alike separator %j is a separator, glued or between spaces', sep => {
    for (const text of [`password${sep}${S}`, `password ${sep} ${S}`, `pin${sep}${S}`]) {
      expect([text, NEVER.test(redactText(text))]).toEqual([text, false]);
    }
  });

  it.each([
    'password authentication failed for user dev',
    'invalid password, try again',
    'the password policy: min 8',
    'code: 403',
    'error code=500',
    'key: value',
    'primary key: id',
    'Jira key PROJ-1 created',
    'sessionCount: 3',
    'compass: north',
    'secret_name: demo',
    'Project demo-a not found',
  ])('%j stays readable', text => {
    expect(redactText(text)).toBe(text);
  });

  it('a bare `key` or `code` is not a credential key (Jira issue key, Google API error code)', () => {
    const value = { error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED' }, key: 'PROJ-12' };
    expect(redactValue(value)).toEqual(value);
  });

  it.each([
    'password: abc token: xyz',
    'password=abc token=xyz',
    'password=abc secret key=xyz',
    'oauth2: abc fetch token: xyz',
    '--password abc --token xyz',
    'password hunter2 token s3cr3txyz',
  ])('%j: a pair right after a redacted value is still read', text => {
    expect(redactText(text)).not.toMatch(/abc|xyz|hunter2/);
  });

  it('a JSON body keeps its other fields after a credential', () => {
    expect(redactText('{"password":"abc","user":"dev","n":1}')).toBe('{"password":<redacted>,"user":"dev","n":1}');
    expect(redactText('a=1&token=abc def')).toBe('a=1&token=<redacted> def');
  });

  it('a prose value is hidden only when it is written like a secret', () => {
    expect(redactText('password hunter2 rejected')).toBe('password <redacted> rejected');
    expect(redactText('password rejected')).toBe('password rejected');
    expect(redactText('--password hunter rejected')).toBe('--password <redacted> rejected');
  });

  it.each([
    // Each clause of the rule "written like a secret", alone.
    ['letters and digits', 'password hunter2 rejected', 'password <redacted> rejected'],
    ['mixed case after the first letter', 'password hunTer rejected', 'password <redacted> rejected'],
    ['a symbol inside', 'password hunter!x rejected', 'password <redacted> rejected'],
    ['a quoted word, lower-case letters only', 'password "letmein" rejected', 'password <redacted> rejected'],
    ['an escaped quoted word', 'password \\"letmein\\" rejected', 'password <redacted> rejected'],
    ['a capital first letter only is a word', 'password Rejected twice', 'password Rejected twice'],
    // Words that look like a secret and are not: a date or timestamp, a Google resource name.
    ['a timestamp', 'password 2026-12-07T10:00:00Z expired', 'password 2026-12-07T10:00:00Z expired'],
    ['a resource name', 'secret projects/PROJECT_1/secrets/db-1 not found', 'secret projects/PROJECT_1/secrets/db-1 not found'],
    ['a resource name that ends a sentence', 'missing secret projects/PROJECT_1/secrets/db-1.', 'missing secret projects/PROJECT_1/secrets/db-1.'],
  ])('a prose value, %s: %j becomes %j', (_clause, text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each(['Bearer', 'SharedKeyLite', 'GNAP', 'PrivateToken', 'SCRAM-SHA-256', 'AWS4-HMAC-SHA256', 'x.Token', '(Basic'])(
    'a flag value that ends with the scheme word %j takes the credential after it',
    scheme => {
      expect(redactText(`--token ${scheme} Zq7xW next`)).toBe('--token <redacted> next');
    },
  );

  it('the bound on inner values read again is per value: a later value gets its own', () => {
    const atBound = `password="${'token=a1 '.repeat(8)}"`;
    expect(redactText(`${atBound} ${atBound} tail`).endsWith(' tail')).toBe(true);
  });

  it('only inner values read again count against the bound: values that start after the value do not', () => {
    expect(redactText(`auth=${'pw= '.repeat(12)}x tail`)).toBe('auth=<redacted> tail');
  });

  it('past the bound on inner values read again, the rest of the text is replaced (fails closed)', () => {
    const pastBound = `password="${'token=a1 '.repeat(9)}"`;
    expect(redactText(`before ${pastBound} tail\nnext`)).toBe('before password=<redacted>');
    // A separator may cross a line end: the end of the line would leave this value shown.
    expect(redactText(`password=${'token=a&'.repeat(9)}pass=\nZq7xW next`)).toBe('password=<redacted>');
  });

  it.each(['the token is Zq7xW', 'Basic is Zq7xW'])(
    'pairs before schemes: a scheme word used as a key keeps its whole value hidden (%j)',
    text => {
      expect(redactText(text)).not.toContain('Zq7xW');
    },
  );
});

// #40 items 7 to 9: each of these key names hides its value on its own, in text and in a value (the same key rule).
describe('credential key names that no other name covers', () => {
  it.each([
    ['sas', 'sas'],
    ['SAS', 'SAS'],
    ['blobsas', 'sas glued to a word before it'],
    ['sakey', 'sa + key'],
    ['signature', 'signature'],
    ['request_signature', 'signature as the last word'],
    ['credential', 'credential, singular'],
    ['credentials', 'credentials, plural'],
    ['awscredential', 'credential glued to a word before it'],
  ])('%s (%s)', key => {
    expect(redactText(`${key}=Zq7xW1`)).toBe(`${key}=<redacted>`);
    expect(redactValue({ [key]: 'Zq7xW1' })).toEqual({ [key]: '<redacted>' });
  });
});
