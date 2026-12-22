import { isCredentialKey, redactCredentialPairs, redactSchemes } from './credentialPairs';
import { growth, LINEAR_GROWTH_MAX } from './timing.testUtils';

describe('credential pair rules on long input, without the cut of redactText (every rule linear)', () => {
  // Each shape at 50,000 and 200,000 characters: a linear rule takes four times as long on the larger text, a rule
  // that reads the rest of the text again from each position sixteen times as long (no absolute budget: a shared
  // runner slows both sizes alike).
  const N = 50_000;
  it.each([
    ['key runs', (n: number) => 'token'.repeat(n / 5)],
    ['words without a separator', (n: number) => 'a '.repeat(n / 2)],
    ['keys and spaces', (n: number) => 'token '.repeat(n / 6)],
    ['keys and separators', (n: number) => 'token = '.repeat(n / 8)],
    ['quoted keys and open quotes', (n: number) => '"password": "'.repeat(n / 13)],
    ['fullwidth separators', (n: number) => 'a：'.repeat(n / 2)],
    ['separators only', (n: number) => ' = : '.repeat(n / 5)],
    ['credential words', (n: number) => 'password '.repeat(n / 9)],
    ['credential words and open quotes', (n: number) => 'password "'.repeat(n / 10)],
    ['calls with open quotes', (n: number) => 'token x("'.repeat(n / 9)],
    ['backslashes', (n: number) => `password=${'\\'.repeat(n)}`],
    ['escaped quotes', (n: number) => 'password=\\"'.repeat(n / 12)],
    ['element openers', (n: number) => '<a '.repeat(n / 3)],
    ['credential element openers', (n: number) => '<password '.repeat(n / 10)],
    ['named fields', (n: number) => 'name: name: '.repeat(n / 12)],
    ['named credential fields', (n: number) => 'name: password '.repeat(n / 15)],
    ['scheme parameters', (n: number) => 'Bearer a=b, '.repeat(n / 12)],
    ['scheme open quotes', (n: number) => 'Bearer "'.repeat(n / 8)],
    ['flags', (n: number) => '--password '.repeat(n / 11)],
    ['arrows', (n: number) => 'password -> '.repeat(n / 12)],
    ['one long word', (n: number) => 'x'.repeat(n)],
    ['encoded brackets', (n: number) => '%5B'.repeat(n / 3)],
    ['YAML tags', (n: number) => 'password: !'.repeat(n / 11)],
    ['YAML list marks', (n: number) => 'password: - '.repeat(n / 12)],
    ['credential values that hold credential pairs', (n: number) => '{"password": '.repeat(n / 13)],
    ['quoted credential values that hold credential pairs', (n: number) => 'password="token='.repeat(n / 16)],
    ['escaped credential values that hold credential pairs', (n: number) => 'auth=\\"secret=\\"x '.repeat(n / 18)],
    ['keys followed by a comment', (n: number) => 'password: # '.repeat(n / 12)],
    ['keys whose value is a scheme word', (n: number) => 'token = '.repeat(n / 8)],
    ['encoded quotes', (n: number) => 'password=&quot;x '.repeat(n / 17)],
    ['YAML blocks', (n: number) => 'pw:\n  - x\n'.repeat(n / 10)],
    ['JSON named fields', (n: number) => '{"name":"password",'.repeat(n / 19)],
    ['credential element openers glued to values', (n: number) => 'pw=x<secret>'.repeat(n / 12)],
    ['user flags', (n: number) => '-u a:b '.repeat(n / 7)],
    ['brackets left open', (n: number) => 'pw=[{('.repeat(n / 6)],
    ['named fields between escaped quotes', (n: number) => 'xval:pw name: pw \\"'.repeat(n / 19)],
    ['keys followed by a comment, then an element, on one line', (n: number) => `${'pw: # }<auth> '.repeat(n / 15)}token\n`],
    ['bracketed values, value fields and comments, on one line', (n: number) => `${'pw=[]value=pw: # '.repeat(n / 17)}\n  - `],
    ['empty brackets glued to an element, then a key', (n: number) => '{ }<auth> pw={%3D'.repeat(n / 17)],
    ['credential names as values', (n: number) => 'pw=sid pass[]=backup '.repeat(n / 21)],
    ['counts before object members', (n: number) => '{"tokens":12,"a":'.repeat(n / 17)],
    ['counts before quoted words', (n: number) => 'tokens: 12,"'.repeat(n / 12)],
    ['counts under keys joined by a slash', (n: number) => 'a/sms/tokens: 12 '.repeat(n / 17)],
    // Without the 4096-character cut of redactText: each count walks back through its joiners, a bound read per word.
    ['counts under keys joined by a bar, many words', (n: number) => 'a|b|c|d|e|sms|tokens: 12 '.repeat(n / 26)],
    ['counts under keys joined by a comma', (n: number) => 'sms,tokens: 12 '.repeat(n / 15)],
    ['counts under keys joined by full-width forms, many words', (n: number) => 'a\uFF5Cb\uFF5Cc\uFF5Cd\uFF5Ce\uFF5Csms\uFF0Ftokens: 12 '.repeat(n / 26)],
    ['counts under keys joined by `^` and `!`, many words', (n: number) => 'a^b!c^d!e^sms!tokens: 12 '.repeat(n / 24)],
    ['counts under keys joined by `^ ` with blanks', (n: number) => 'a^ b^ c^ d^ sms^ tokens: 12 '.repeat(n / 28)],
    ['digit-like characters between joiners before a count', (n: number) => '\u2460/\u00B2/\u2083|sms/tokens: 12 '.repeat(n / 22)],
    ['full-width characters that NFKC lengthens before a count', (n: number) => `${'\u3300'.repeat(n / 2)}tokens: 12 `],
    ['joiners and key characters before one count', (n: number) => `${'a|'.repeat(n / 2)}tokens: 12 `],
  ])('%s: linear from 50,000 to 200,000 characters', (_name, shape) => {
    expect(growth(shape, text => redactSchemes(redactCredentialPairs(text)), N)).toBeLessThan(LINEAR_GROWTH_MAX);
  });

  it('the same text redacted twice, as two strings: each pass reads its own lines (no cache across texts)', () => {
    // Two equal strings, not one: a cache keyed by content would serve the second pass from the first.
    const twice = (n: number) => ['pw: # '.repeat(n), 'pw: # '.repeat(n)];
    const run = ([a, b]: string[]) => {
      redactCredentialPairs(a);
      redactCredentialPairs(b);
    };
    expect(growth(twice, run, 25_000)).toBeLessThan(LINEAR_GROWTH_MAX);
  });

  it('a line end read in one text is not used for the next one', () => {
    redactCredentialPairs(`password: # ${'c'.repeat(40)}`);
    expect(redactCredentialPairs('password: # c\n  Zq7xW')).not.toContain('Zq7xW');
  });

  // A rule that reads the rest of a run from every character of it (a start of a key not limited to the start of a
  // run) is quadratic in the length of the run: sixteen times slower at 20,000 characters than at 5,000.
  it.each([
    ['one long word', (n: number) => 'x'.repeat(n)],
    ['one long word, then a word', (n: number) => `${'a'.repeat(n)}b c`],
    ['long words', (n: number) => `${'a'.repeat(n / 4)} `.repeat(4)],
  ])('%s: each run of key characters is read once', (_name, shape) => {
    expect(growth(shape, text => redactCredentialPairs(text), 5_000)).toBeLessThan(LINEAR_GROWTH_MAX);
  });
});

describe('isCredentialKey', () => {
  it.each(['ＰＡＳＳＷＯＲＤ', 'ｐｉｎ', 'Ｔｏｋｅｎ', 'ＤＢ＿ＰＡＳＳ'])('a key in fullwidth letters (%s) is read as its plain form', key => {
    expect(isCredentialKey(key)).toBe(true);
  });

  it.each(['SE\u03F9RET', 'PASSW\u039FRD', 'T\u039FKEN'])('a key with look-alike capitals (%s) is read as its Latin form', key => {
    expect(isCredentialKey(key)).toBe(true);
  });

  it.each(['pin_1', 'sid_2', 'otp_10'])('a short name followed by a number (%s) counts', key => {
    expect(isCredentialKey(key)).toBe(true);
  });

  it.each(['pin_value', 'otp_key', 'pass_id', 'sid_value', 'pin_code', 'pin_hash', 'otp_codes'])(
    'a short name followed by a suffix word (%s) counts',
    key => {
      expect(isCredentialKey(key)).toBe(true);
    },
  );

  it.each(['пароль', 'contraseña', '密码', 'パスワード', 'κωδικός_password', 'banco_senha'])('a key in another script (%s) is read whole', key => {
    expect(isCredentialKey(key)).toBe(true);
  });

  it.each(['bobsession', 'dbbypass', 'my_session'])('a word glued before a short name counts, even when the end reads as an ordinary word (%s)', key => {
    expect(isCredentialKey(key)).toBe(true);
  });

  it.each(['key', 'code', 'tokenUrl', 'ticketKey', 'projectKey', 'sessionCount', 'compass', 'my_bypass', 'spin', 'keyword', 'secret_name', 'client_id', 'design'])(
    '%s does not count',
    key => {
      expect(isCredentialKey(key)).toBe(false);
    },
  );
});

describe('the bounds that fail open (header of credentialPairs.ts): read up to the bound, not past it', () => {
  // Past these bounds the rule stops reading, as on master, so that each record or element costs a bounded number of
  // characters; a value further on is hidden only if another rule reads it. Both sides are pinned here.
  const S = 'Zq7xW';
  const shown = (text: string) => redactCredentialPairs(text).includes(S);

  it('FIELD_AFTER: a value field 400 characters after a credential name is read, 600 is not', () => {
    const text = (gap: number) => `name: password${' '.repeat(gap)}value: ${S}`;
    expect([shown(text(400)), shown(text(600))]).toEqual([false, true]);
  });

  it('FIELD_BEFORE: a value field 150 characters before a credential name is read, 300 is not', () => {
    const text = (gap: number) => `{"value":"${S}",${' '.repeat(gap)}"name":"password"}`;
    expect([shown(text(150)), shown(text(300))]).toEqual([false, true]);
  });

  it('TAG_MAX: the text of a credential element met inside a value is read 400 characters far, not 600', () => {
    const text = (gap: number) => `pw=x<password>${' '.repeat(gap)}${S}</password>`;
    expect([shown(text(400)), shown(text(600))]).toEqual([false, true]);
  });
});
