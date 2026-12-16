import { isCredentialKey } from './credentialPairs';
import { redactText } from './index';
import { redactText as redactAtMaster } from './redactAt2143088.testUtils';
import { redactText as redactAt7358 } from './redactAt7358ea4.testUtils';
import { redactText as redactAtB65 } from './redactAtb65d244.testUtils';
import { redactText as redactAtF2e } from './redactAtf2e5d2c.testUtils';

/**
 * Old versus new: no value that redactText hid at an earlier commit of this branch (f2e5d2c, b65d244, 7358ea4) is
 * shown now, and none that master hid (2143088, the merge of #41) on the fixed shapes; on the random texts, at most 1
 * in 10,000 against master (see the last test).
 * The texts are generated: credential values that hold another pair (nested JSON with or without a space after the
 * separator, Python and Go prints, YAML), flags whose value is an authentication scheme word, and random sequences of
 * keys, separators and value shapes (seeded, so a failure is reproducible).
 */
const S = 'Zq7xW';
const shown = (redact: (t: string) => string, text: string) => redact(text).includes(S);
/** Hidden by a rule of an earlier version: its output is read whole, so a value only cut off by the cap does not count. */
const hiddenBefore = (text: string) =>
  !shown(t => redactAtF2e(t, Infinity), text) ||
  !shown(t => redactAtB65(t, Infinity), text) ||
  (!deferredSince7358(text) && !shown(t => redactAt7358(t, Infinity), text));
const regressions = (texts: string[]) => texts.filter(t => shown(redactText, t) && hiddenBefore(t));
/** Texts whose secret master (2143088) hid and redactText shows. */
const regressionsFromMaster = (texts: string[]) =>
  texts.filter(t => shown(redactText, t) && !shown(u => redactAtMaster(u, Infinity), t));

/**
 * Two classes left out of the comparison with 7358ea4 only (f2e5d2c and b65d244 are compared on every text): a text
 * that holds a credential element, and a scheme word at a line end with a credential key on the next line. 7358ea4
 * hid the rest of such a text after the element or the scheme word, whatever followed. The rules now read the element
 * (its text, its attributes, a value that opens it) and the scheme word's credential on the next line, and stop
 * there, so a later value that no rule names (`<secret> id = x`, an element text that holds a `<`) can show where
 * 7358ea4 hid it by reading on. Those texts, about 0.2 % of the random ones, stay out of this comparison; the leak
 * cases of both classes are in redactFollowup.test.ts.
 */
const SCHEME_AT_LINE_END =
  /(?:bearer|basic|token|negotiate|digest|ntlm|oauth|apikey|sharedkey(?:lite)?|hawk|dpop|gnap|privatetoken|ssws|scram-sha-(?:1|256)|aws4-hmac-sha256)[ \t"'`]*\r?\n\s*([^\r\n]*)/giu;
const hasCredentialKey = (line: string) => line.split(/[^\p{L}\p{N}_-]+/u).some(isCredentialKey);
function deferredSince7358(text: string): boolean {
  for (const m of text.matchAll(/<([\p{L}\p{N}_-]+)[\s>]/gu)) if (isCredentialKey(m[1])) return true;
  for (const m of text.matchAll(SCHEME_AT_LINE_END)) if (hasCredentialKey(m[1])) return true;
  return false;
}

const OUTER = ['auth', 'credentials', 'credential', 'session', 'secrets', 'secret', 'cookies', 'cookie', 'token', 'tokens',
  'basic', 'oauth', 'password', 'creds', 'apiKey', 'authorization', 'sig', 'signature', 'user', 'config'];
const INNER = ['password', 'token', 'secret', 'api_key', 'client_secret', 'sid', 'pin', 'value', 'data', 'id', 'name', 'user'];
const NESTED: Array<(a: string, i: string) => string> = [
  (a, i) => `{"${a}": {"${i}": "${S}"}}`,
  (a, i) => `{"${a}":{"${i}": "${S}"}}`,
  (a, i) => `{"${a}":{"${i}":"${S}"}}`,
  (a, i) => `{'${a}': {'${i}': '${S}'}}`,
  (a, i) => `${a}: {${i}: ${S}}`,
  (a, i) => `${a}: { ${i}: "${S}" }`,
  (a, i) => `${a}={${i}=${S}}`,
  (a, i) => `${a}: map[${i}:${S}]`,
  (a, i) => `${a}=[${i}: "${S}"]`,
  (a, i) => `"${a}": [{"${i}": "${S}"}]`,
  (a, i) => `${a}: ${i}=${S}`,
  (a, i) => `${a}: ${i}: ${S}`,
  (a, i) => `${a}: user=bob ${i}=${S}`,
  (a, i) => `"${a}": {\n  "${i}": "${S}"\n}`,
  (a, i) => `${a}:\n  ${i}: ${S}`,
  (a, i) => `${a}={"${i}": "${S}"}`,
  (a, i) => `${a}: {"user": "bob", "${i}": "${S}"}`,
  (a, i) => `${a}(${i}="${S}")`,
  (a, i) => `${a}: <${i}>${S}</${i}>`,
  (a, i) => `${a}=\n${i}: ${S}`,
  (a, i) => `${a}:\n${i}=${S} next`,
  (a, i) => `${a}="${i}=${S} next"`,
  (a, i) => `${a}: {"${i}": {"${i}": "${S}"}}`,
];
const FLAGS = ['--api_key', '--pass', '--secret', '--token', '--password', '-password', '--auth', '--session'];
const SCHEMES = ['Bearer', 'Basic', 'Token', 'Digest', 'NTLM', 'Negotiate', 'OAuth', 'bearer'];
const FLAGGED: Array<(f: string, s: string) => string> = [
  (f, s) => `${f} ${s} ${S}`,
  (f, s) => `${f} ${s} ${S} next`,
  (f, s) => `run ${f}  ${s} ${S}`,
  (f, s) => `${f}\t${s}\t${S}`,
  (f, s) => `${f} "${s}" ${S}`,
];

/**
 * Random texts: 1 to 7 `<prefix><key><separator>` pieces, each followed by a value: a short one, the secret, or a
 * nested value of 0 to 20 inner pairs in a random style (compact or spaced JSON, form fields, words), the secret
 * possibly inside it. The secret goes in one piece chosen at random, not only the last, and pieces may be separated
 * by line ends or credential elements. Seeded (mulberry32): the same texts on every run.
 */
function randomTexts(count: number, seedStart = 41): string[] {
  let seed = seedStart;
  const rnd = (k: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * k);
  };
  const pick = <T,>(a: readonly T[]) => a[rnd(a.length)];
  const keys = ['password', 'token', 'secret', 'api_key', 'auth', 'session', 'pin', 'sid', 'user', 'name', 'id', 'Bearer',
    'Basic', 'cookie', 'authorization', 'x', 'data', 'credentials', 'pass', 'key', 'value', 'DB_PASSWORD', 'db_pw'];
  const seps = ['=', ': ', ':', ' = ', '=>', ' ', ', ', '":"', '": "', "': '", '\\":\\"', '=\n', '(', ' is ', '|', ' -> ',
    '%3D'];
  const pre = ['', '{', '{"', '"', '[', '(', "'", '{ ', '- ', '&', '?', ' ', '\n', '<', '--', 'x.', '$', '["', "['", ', "',
    '; ', '\t', '{\\"', '<auth>', '<token>x; ', '<secret> ', '\r\n', ','];
  const mid = ['', ' ', '"', "'", '{', '{"', '[', '["', '(', 'b"', '\\"', '{ "', '[ ', 'Bearer ', 'Basic ', '!x ', '- ', '<',
    '`', '“', 'Bearer\n', 'x.Bearer\n', '<b>', 'correct horse '];
  const post = ['', '"', "'", '}', '"}', ']', '")', ' ', '\n', ',', '"; ', '&x=1', '\\"}', '" }', ' }', '>', '`', '”',
    ' x', '","', ' staple"', 'pass:abc', '</auth>', '"}}'];
  const short = ['a', 'bob', 'x1', '', '1', 'Bearer', 'v0'];
  const innerKeys = ['DB_PASSWORD', 't0_pw', 'API_TOKEN', 'secret', 'user', 'id', 'password', 'token'];
  /** A nested value of 0 to 20 inner pairs, the secret as the value of the last one when `withSecret`. */
  const nested = (withSecret: boolean) => {
    const style = rnd(4);
    const n = rnd(21);
    const pairs: string[] = [];
    for (let k = 0; k < n; k++) pairs.push([`"${pick(innerKeys)}${k}":"v${k}"`, `"${pick(innerKeys)}${k}": "v${k}"`,
      `${pick(innerKeys)}${k}=v${k}`, `${pick(innerKeys)}${k}: v${k}`][style]);
    if (withSecret) pairs.push([`"password":"${pick(mid)}${S}${pick(post)}"`, `"password": "${pick(mid)}${S}"`,
      `password=${pick(mid)}${S}`, `password: ${pick(mid)}${S}`][style]);
    return style < 2 ? `{${pairs.join(',')}}` : pairs.join(style === 2 ? '&' : ' ');
  };
  const texts: string[] = [];
  for (let n = 0; n < count; n++) {
    const pieces = 1 + rnd(7);
    const secretAt = rnd(pieces);
    let t = '';
    for (let j = 0; j < pieces; j++) {
      t += pick(pre) + pick(keys) + pick(seps);
      const isNested = rnd(4) === 0;
      if (j === secretAt) t += isNested ? nested(true) : pick(mid) + S;
      else t += isNested ? nested(false) : pick(mid) + pick(short);
      t += pick(post);
    }
    texts.push(t);
  }
  return texts;
}

describe('redactText against its earlier versions (old versus new)', () => {
  it('a credential value that holds another pair does not hide the inner pair from the scan', () => {
    const texts = NESTED.flatMap(shape => OUTER.flatMap(a => INNER.map(i => shape(a, i))));
    expect(texts.length).toBeGreaterThan(5_000);
    expect(regressions(texts).slice(0, 10)).toEqual([]);
    expect(regressionsFromMaster(texts).slice(0, 10)).toEqual([]);
  });

  it('a flag whose value is an authentication scheme word takes the credential after it', () => {
    const texts = FLAGGED.flatMap(shape => FLAGS.flatMap(f => SCHEMES.map(s => shape(f, s))));
    expect(regressions(texts).slice(0, 10)).toEqual([]);
    expect(regressionsFromMaster(texts).slice(0, 10)).toEqual([]);
  });

  it('random sequences of keys, separators and values, the secret anywhere, nested values of 0 to 20 pairs', () => {
    const texts = randomTexts(60_000);
    expect(texts.filter(t => t.includes(S)).length).toBe(texts.length);
    // The output cap cuts at most a fifth of them: the comparison reaches the secret in the rest.
    expect(texts.filter(t => redactText(t).endsWith('…')).length).toBeLessThan(texts.length / 5);
    // The classes deferred since 7358ea4 leave most texts in the comparison with it.
    expect(texts.filter(t => !deferredSince7358(t)).length).toBeGreaterThan(texts.length / 2);
    expect(regressions(texts).slice(0, 10)).toEqual([]);
    // Against master, no class is left out. Master hid the rest of a text after a credential element or a scheme
    // word at a line end, or after a key no rule of this branch reads the same way; the shapes that remain shown
    // are generated ones, minimised in #46 to forms such as `pin:Bearer& pass, x:` (the value ends with `:`, read
    // as a key) and `TOKEN=v<auth></x` (a closing tag of another name). Each class found is fixed and tested in
    // redactFollowup.test.ts; this bound (4 of 60,000 at this commit) fails when a change shows more of them.
    expect(regressionsFromMaster(texts).length).toBeLessThanOrEqual(6);
  });

  it.each([
    // A bracketed value is read to its matching bracket (#46): the whole inner object is the value.
    [`{"auth": {"password": "${S}"}}`, '{"auth": <redacted>}'],
    [`{"credentials": {"client_secret": "${S}"}}`, '{"credentials": <redacted>}'],
    [`"session": {"token": "${S}"}`, '"session": <redacted>'],
    [`"auth": [{"token": "${S}"}]`, '"auth": <redacted>'],
    [`{'auth': {'password': '${S}'}}`, "{'auth': <redacted>}"],
    [`secrets:\n  token: ${S}`, 'secrets:\n  <redacted>'],
    [`secrets: token: ${S}`, 'secrets: <redacted>'],
    [`auth: user=bob password=${S}`, 'auth: <redacted> password=<redacted>'],
    [`password="token=${S} next"`, 'password=<redacted>'],
    ['password=abc,token=def', 'password=<redacted>'],
    [`--api_key Bearer ${S} next`, '--api_key <redacted> next'],
    [`--secret Basic ${S}`, '--secret <redacted>'],
  ])('%j becomes %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each([
    [`"auth": {\n  "password": "${S}"\n}`, '"auth": {\n  "password": <redacted>\n}'],
    [`auth: {"\n  password: ${S}`, 'auth: {"\n  password: <redacted>'],
  ])('a value made only of opening punctuation holds nothing and stays readable: %j becomes %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each([
    ['token={Zq7xW}', 'token=<redacted>'],
    ['auth: {"user": "bob"}', 'auth: <redacted>'],
  ])('a value without an inner credential key is hidden whole: %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });
});

/** `count` credential pairs in a compact JSON object (default `JSON.stringify`), the last value holding a space. */
function manyPairs(count: number, outer: string): string {
  const names = ['DB_PASSWORD', 'API_TOKEN', 'CLIENT_SECRET', 'SESSION_KEY', 'SIGNING_KEY', 'JWT_SECRET', 'SMTP_PASSWORD',
    'REDIS_PASSWORD', 'GITHUB_TOKEN', 'SLACK_TOKEN'];
  const obj: Record<string, string> = {};
  for (let i = 0; i < count; i++) obj[`${names[i % names.length]}_${i}`] = `v${i}`;
  obj.ADMIN_PASSPHRASE = `correct horse ${S} staple`;
  return JSON.stringify({ [outer]: obj });
}

describe('a value being replaced that holds many pairs, a secret holding a key, elements, line ends', () => {
  it('past the bound on inner values read again, the rest of the value stays hidden (fails closed)', () => {
    const texts: string[] = [];
    for (let count = 0; count <= 20; count++) {
      for (const outer of ['credentials', 'secrets', 'auth', 'tokens']) {
        texts.push(manyPairs(count, outer), `secrets: ${manyPairs(count, outer)}`);
        texts.push(`request failed: body=${manyPairs(count, outer)} status=400`);
      }
      const inner = Array.from({ length: count }, (_, i) => `"t${i}_pw":"1"`).join(',');
      texts.push(`{"auth":{${inner},"password": "${S}"}}`);
      const form = Array.from({ length: count }, (_, i) => `t${i}_pw=1`).join('&');
      texts.push(`auth=${form}&password= ${S}`, `auth=${form}&password="${S} x"`, `auth=${form}&token=Bearer ${S}`);
    }
    expect(texts.filter(t => shown(redactText, t)).slice(0, 5)).toEqual([]);
  });

  it.each([
    [`password=${S}pass:abc`, 'password=<redacted>'],
    [`password: My${S}Secret=1`, 'password: <redacted>'],
    [`token=${S}Pw:rest`, 'token=<redacted>'],
    [`password=${S}.sig=abc`, 'password=<redacted>'],
    [`secret="${S}_token: x"`, 'secret=<redacted>'],
  ])('a secret that holds a key and a separator is hidden whole: %j becomes %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each([
    `<auth>password: <${S}></auth>`,
    `<session>token=<${S}></session>`,
    `<secret>password=<b>${S}</b></secret>`,
    `<token>x; password=<${S}`,
    `<pass>password="<${S}>"</pass>`,
    `<password>pin=1 ${S}</password>`,
    `<secret>token: a b ${S} c</secret>`,
    `<auth>password <${S}></auth>`,
  ])('a pair inside a credential element keeps its value hidden: %j', text => {
    expect(redactText(text)).not.toContain(S);
  });

  it.each([
    `<secret id="1" name="db">${S}</secret>`,
    `<Password Type="PasswordText" Id="p-1">${S}</Password>`,
    `<token expires="1" scope="read write">${S}</token>`,
    `<password note="a b">${S}</password>`,
    `<password note='a b'>${S}</password>`,
    `<password type="text" >${S}</password>`,
    `<clientSecret env="prod" rotated="no">${S}</clientSecret>`,
    `<password a="1" b="2">\n  ${S}\n</password>`,
    `<api-key enabled="true" name="ci">${S}</api-key>`,
    `<password class="x">a1</password> and <password class="y z">${S}</password>`,
    `<password type="text" >pin=1 ${S}</password>`,
    // The replaced attribute took the `>` of the tag.
    `<token bob> ${S}`,
    `<authorization ret> ${S}`,
    `<authorization ret> ${S}[Basic=e`,
    `<Bearer th>[ ${S}>`,
    `<pin n=>[ ${S}`,
    `<auth '>'${S}`,
  ])('a credential element whose opening tag holds a replaced value keeps its text hidden: %j', text => {
    expect(redactText(text)).not.toContain(S);
  });

  it.each([
    [`<secret id="1" name="db">${S}</secret>`, '<secret <redacted></secret>'],
    [`<password type="text" >${S}</password> next`, '<password <redacted></password> next'],
    [`<token bob> ${S}`, '<token <redacted>'],
  ])('a replaced value ends the opening tag, what follows it is hidden: %j becomes %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each([
    `password x.Bearer\n${S}`,
    `password Ab1:Bearer\n${S}`,
    `token: Bearer\n${S}`,
    `auth=Basic\n${S}`,
    `token=Bearer\r\n ${S}`,
    `--token Bearer\n${S}`,
    `auth=t0_pw=1&token=Bearer\n${S}`,
    `token: Bearer\n\n  ${S}`,
    `${'token=a1 '.repeat(9)}`.replace(/^/, 'password="').concat(`" x=Bearer\n${S}`),
  ])('a value that ends with a scheme word at a line end takes the credential on the next line: %j', text => {
    expect(redactText(text)).not.toContain(S);
  });

  it.each([
    `token\n'token \n${S}`,
    `sid='Bearer \n${S}`,
    `token: "Bearer \n${S}`,
    `Token:"token \n${S}`,
    `Bearer 'token \n${S}`,
    `pw 'token \n${S}`,
    `token: "Bearer \t \r\n${S}`,
  ])('an unclosed quoted value that ends with a scheme word then blanks takes the credential on the next line: %j', text => {
    expect(redactText(text)).not.toContain(S);
  });

  it.each([
    [`a%3Dpass:${S}`, 'a%3Dpass:<redacted>'],
    [`x%3Dpass=${S}`, 'x%3Dpass=<redacted>'],
    [`a&b%3Dtoken=${S}`, 'a&b%3Dtoken=<redacted>'],
    [`q=a%3Dpassword%3D${S}&n=1`, 'q=a%3Dpassword%3D<redacted>'],
    [`a%3atoken:${S}`, 'a%3atoken:<redacted>'],
  ])('a key right after an encoded separator is read: %j becomes %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each([
    [`Bearer\n"Bearer\n${S}`, 'Bearer <redacted>'],
    [`x Bearer\n"Bearer\n${S} next`, 'x Bearer <redacted> next'],
    [`Token x=Bearer\n${S}`, 'Token <redacted>'],
    [`Basic "Bearer ${S}`, 'Basic <redacted>'],
  ])('a scheme credential that ends with a scheme word takes the word after it: %j becomes %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });
});

describe('the count rule against master (#60)', () => {
  // Every plural key, separator, number and what follows it: no value master hid is shown, neither the text glued after
  // the number nor the number itself (a code under a qualified key).
  const KEYS = ['tokens', 'sessions', 'prompt_tokens', 'max_tokens', 'totalTokens', 'user sessions', 'backup codes',
    'recovery_codes', 'sms_tokens', 'verification_tokens', 'reset tokens', 'access_tokens', 'login_sessions',
    'sign_in_tokens', 'confirmationTokens', 'security-sessions', 'sms backup codes', 'mfa_tokens', 'auth_sessions',
    'sms2_tokens', 'logins_tokens', 'appsms_tokens', 'QResetTokens', 'sms/tokens', 'reset:sessions',
    // Other joiners (#64), a quoted word, a blank after the joiner, a longer chain.
    'sms|tokens', 'sms>tokens', 'sms,tokens', 'sms+tokens', 'sms@tokens', 'sms;tokens', 'sms~tokens', 'sms#tokens',
    'sms&tokens', 'sms\\tokens', 'sms::tokens', 'sms//tokens', '"sms"/tokens', 'sms/ tokens',
    'sms/x/tokens', 'a|sms|sessions',
    // Full-width forms of the decided joiners (#69), folded before the walk.
    'sms\uFF0Ftokens', 'sms\uFF1Atokens', 'sms\uFF5Ctokens', 'sms\uFF0Ctokens', 'sms\uFF0F\uFF0Ftokens', 'reset\uFF1Asessions',
    // Digit-like characters are not digits, the fold reads joiners only (#69, review of a79ce90).
    'sms/\u2460/tokens', 'sms/\u00B2/tokens', 'sms|\u2083|sessions', 'reset:\u2464/sessions', 'sms/\u2070/tokens',
    // `!` and `^` join (operator decision 2026-12-16, #69).
    'sms^tokens', 'sms^^tokens', 'sms^ tokens', 'sms!tokens', 'sms!!tokens', 'sms\uFF3Etokens', 'sms\uFF01tokens',
    'a^sms!sessions'];
  const SEPARATORS = ['=', ': ', ':', ' = ', '%3D', '": ', '":', "'=", ' -> ', ': |\n  '];
  const NUMBERS = ['7', '42', '4821', '58217'];
  const AFTER = ['', ';', '&', ')', '}', ']', ',', ' ', '\n', ',"', ",'", '}},"', ', "'];
  const GLUED = [S, `${S} x`, '9731', `amp;${S}`];

  // A bare count under an unqualified key is shown on purpose (isCount): the number is the marker only for the others.
  const QUALIFIED = /sms|verification|reset|access|login|sign_in|confirmation|security|mfa|auth/i;
  const texts: Array<[string, string]> = [];
  for (const key of KEYS) for (const sep of SEPARATORS) for (const n of NUMBERS) {
    if (QUALIFIED.test(key)) texts.push([`${key}${sep}${n}`, n]);
    for (const after of AFTER) {
      for (const glued of GLUED) {
        // Digits glued straight to the number only make a longer number.
        if (after !== '' || !/^\d/.test(glued)) texts.push([`${key}${sep}${n}${after}${glued}`, glued.slice(0, 5)]);
      }
    }
  }

  it('none of the generated texts shows a value master hid', () => {
    expect(texts.length).toBeGreaterThan(20_000);
    const leaks = texts.filter(([t, m]) => redactText(t).includes(m) && !redactAtMaster(t, Infinity).includes(m));
    expect(leaks.slice(0, 10)).toEqual([]);
  });
});

describe('#64: the count followed by a comma, a blank and a quoted word, against master', () => {
  it.each([`tokens: 12, '${S}'`, `{"tokens": 12, "${S}"}`, `tokens: 12,\n"${S}"`])('%j is the output of master', text => {
    expect(redactText(text)).toBe(redactAtMaster(text, Infinity));
  });
});
