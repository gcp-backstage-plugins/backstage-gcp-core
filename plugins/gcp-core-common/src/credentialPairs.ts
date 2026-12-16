/**
 * Credential pairs for redactText and redactValue (redact.ts): which key names a credential, and where its value is
 * in free text. Not exported from the package: redactText and redactValue are the interface.
 *
 * No pattern has a nested or ambiguous quantifier, and every rule reads the text from left to right, each part of it a
 * bounded number of times: linear time. A read that could go on to the end of the text from every key is bounded
 * instead. Three bounds fail closed (past the bound, the whole run is hidden): a prose value (PROSE_MAX), the values
 * read again inside a value (INNER_MAX), a key (KEY_MAX in redact.ts). The others fail open: past them the rule stops
 * reading, and a value further on is hidden only if another rule reads it. As on master: a bracketed value
 * (BRACKET_MAX: its first word is hidden, not the rest of the brackets), a closing tag (CLOSE_MAX: the element text is
 * hidden up to its first child tag), a named field (FIELD_AFTER, FIELD_BEFORE: a value field further than that from
 * the name is not read); and the opening tag or the text of a credential element met inside a value (TAG_MAX: read that
 * far); credentialPairs.test.ts pins both sides of FIELD_AFTER, FIELD_BEFORE and TAG_MAX. The start and the end of a
 * line are read once per line and pass (lineStart, lineEnd). redactText also cuts its input before any rule;
 * credentialPairs.test.ts and redactTime.test.ts hold a failing shape per rule, and the cost tests compare the time at
 * n and 4n characters (timing.testUtils.ts). One value is shown under a credential key: a count (isCount), only when
 * the number is the whole value (closers only after it) and no other word of the plural key names a credential or
 * qualifies a code (`sms`, `reset`, `verification`…).
 * What is out of reach, on purpose, is listed in the comments of the rule it concerns.
 */

import { isResourceName } from './resourceName';

const R = '<redacted>';

/**
 * Letters that look like Latin ones and that Unicode normalisation (NFKC, NFKD) does not fold: Cyrillic, Greek,
 * Armenian and Latin small capitals or IPA letters, each mapped to the Latin letter it looks like (the pairs of the
 * Unicode confusables data, UTS #39 https://www.unicode.org/reports/tr39/, for the letters credential names use).
 * Other scripts (Cherokee, Lisu…) are out of reach: closing them needs the whole confusables data file.
 */
const LOOK_ALIKE: Record<string, string> = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ԛ: 'q', ԝ: 'w', һ: 'h',
  ӏ: 'l', к: 'k', г: 'r', А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', Х: 'X',
  Ѕ: 'S', І: 'I', Ј: 'J', Ү: 'Y', Ԛ: 'Q', Ԝ: 'W', Ӏ: 'I', α: 'a', ο: 'o', ρ: 'p', ν: 'v', ι: 'i', κ: 'k', υ: 'u',
  χ: 'x', γ: 'y', ϲ: 'c', ς: 'c', ϳ: 'j', Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N',
  Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X', Ϲ: 'C', Ϳ: 'J', օ: 'o', ս: 'u', ո: 'n', հ: 'h', զ: 'q', ց: 'g', ı: 'i',
  ɑ: 'a', ɡ: 'g', ɩ: 'i', ɪ: 'i', ꜱ: 's', ᴄ: 'c', ᴏ: 'o', ᴜ: 'u', ᴠ: 'v', ᴡ: 'w', ᴢ: 'z',
};
const LOOK_ALIKE_CHAR = new RegExp(`[${Object.keys(LOOK_ALIKE).join('')}]`, 'gu');
/** Combining marks and invisible characters (soft hyphen, zero-width space, word joiner…) inside a key. */
const MARK_OR_INVISIBLE = /[\p{M}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * A key as compared with the names below: look-alike letters mapped, compatibility forms folded and accents dropped
 * (NFKD: `ＰＡＳＳＷＯＲＤ`, `contraseña`), marks and invisible characters removed (`pass\u00ADword`).
 */
function fold(key: string): string {
  const mapped = key.replace(LOOK_ALIKE_CHAR, c => LOOK_ALIKE[c]);
  return mapped.normalize('NFKD').replace(MARK_OR_INVISIBLE, '').replace(LOOK_ALIKE_CHAR, c => LOOK_ALIKE[c]);
}

/** "Password" in other languages (folded like a key, spaces removed): matched as the end of a key. */
const FOREIGN = [
  'passwort', 'kennwort', 'mot de passe', 'contraseña', 'senha', 'wachtwoord', 'lösenord', 'passord', 'adgangskode',
  'salasana', 'hasło', 'heslo', 'jelszó', 'şifre', 'пароль', '密码', '密碼', 'パスワード', '비밀번호', 'סיסמה',
  'كلمة المرور', 'รหัสผ่าน',
].map(w => fold(w).toLowerCase().replace(/\s+/g, ''));

/**
 * Names that are credentials as the end of a key, whatever comes before them (`PGPASSWORD`, `privateToken`,
 * `x-goog-iap-jwt-assertion`, `AWS_SECRET_ACCESS_KEY`, `JSESSIONID`, `hostkey`, `backup_codes`). Matched against the
 * key folded, lowercased, with its separators (`_`, `-`, `.`, white space) removed.
 */
const LONG_NAME = new RegExp(
  `(?:${[
    'token', 'secret', 'password', 'passwd', 'passphrase', 'passcode', 'credentials?', 'creds?', 'authorization',
    'cookie', 'assertion', 'signature', 'connectionstring', 'connstr', 'session(?:id|key)', 'sessid', 'verifier',
    'mnemonic', '(?:seed|recovery)phrase',
    '(?:api|access|account|private|priv|secret|signing|encryption|master|client|shared|storage|subscription|auth|ssh|' +
      'deploy|licen[cs]e|kms|sa|host|pass|functions?|serviceaccount|hmac|webhook|root|recovery|backup|consumer|app|' +
      'application)key',
    '(?:recovery|backup|verification|security|reset|access|auth|login|signin|otp|mfa|sms|confirmation)code',
    ...FOREIGN,
  ].join('|')})$`,
);
/**
 * Short names that are credentials as a whole word of the key (its last word): `pin`, `userPin`, `sid`, `csrf`, but
 * not `spin` or `consider`. The authentication scheme words are here too, so that `token = x` or `basic: x` is a pair.
 * `pat` is a personal access token (`GH_PAT`), `mdp` the French short form of "mot de passe", `skey` a secret key.
 */
const SHORT_NAME =
  /^(?:pass|pwd|pw|pswd|psw|pin|otp|totp|hotp|mfa|sid|sig|sas|o?auth|jwt|dsn|psk|session|bearer|basic|digest|negotiate|ntlm|csrf|xsrf|nonce|hmac|salt|cred|pat|mdp|skey)$/;
/**
 * Short names that are credentials also glued to a word before them (`dbpass`, `PGPASS`, `rootpw`, `proxyauth`,
 * `usersession`, `apisig`), as every short name was before this rule: except the ordinary words below.
 */
const GLUED_NAME = /(?:pass|pwd|pw|pswd|psw|auth|session|sig|sas|jwt|bearer)$/;
/**
 * Ordinary words that end with the letters of a glued name: never credentials as a whole word of the key (`compass`,
 * `my_bypass`), but a word glued in front still makes a credential (`bobsession` is `bob` + `session`).
 */
const ORDINARY_WORD =
  /^(?:compass|bypass|trespass|surpass|overpass|underpass|encompass|kansas|arkansas|possession|obsession)$/;
/**
 * Words after a credential name that say the key holds something about the credential, not the credential itself:
 * `tokenUrl`, `secret_name`, `sessionCount`, `password_policy`, `token_type`, `TOKEN_TTL`, `cookie_domain`. Any other
 * word after a credential name keeps the key a credential: a qualifier (`TOKEN_GITHUB`, `PASSWORD_DB`, `token_prod`,
 * `password_for_db`, `token_v2`, `id_token_hint`), a form (`password_hash`, `secret_value`) or a number (`password1`).
 * A word missing here over-redacts, the safe direction.
 */
const META_WORD =
  /^(?:urls?|uris?|endpoints?|names?|counts?|types?|kinds?|length|len|policy|policies|expiry|expires|expiration|expired|ttl|lifetime|age|timeout|duration|interval|files?|paths?|dir|location|domain|min|max|size|format|mode|fields?|label|prompt|required|enabled|disabled|errors?|status|versions?|scopes?|provider|source|store|manager|rotation|rotated|created|updated|at|date|time|changed|strength|rules?|regex|pattern|validation|valid|invalid|missing|limits?|state|issuer|audience|algorithm|alg|method|env|var|ref|secure|samesite|httponly|exists|present|last|set)$/;

/** `name` without its trailing digits (a loop: a pattern anchored at the end would start again at every digit). */
function withoutDigits(name: string): string {
  let end = name.length;
  while (end > 0 && name.charCodeAt(end - 1) >= 48 && name.charCodeAt(end - 1) <= 57) end--;
  return name.slice(0, end);
}

/** The name and its forms without a trailing number or plural `s`. */
const forms = (name: string) => [name, withoutDigits(name), name.endsWith('s') ? name.slice(0, -1) : name];

/** The words of a key: folded (see fold), lowercased, split at `_`, `-`, `.`, white space and camelCase boundaries. */
function keyWords(key: string): string[] {
  return fold(key)
    .split(/[_.\s-]+|(?<=[a-z0-9])(?=[A-Z])/u)
    .filter(w => w)
    .map(w => w.toLowerCase());
}

/**
 * Words that may follow a credential name, also after a blank, without changing what the key holds
 * (`password_confirmation`, `secret_value`, `tokenValue`, `password_hash`, `secret_id`, `private_key_pem`,
 * `client_secret_post`, `pin_code`, `auth_header`), as may a number (`password1`, `token_2`) or a plural (`tokens`).
 */
const SUFFIX_WORD =
  /^(?:value|val|values|hash|hashed|digest|salt|confirmation|confirm|confirmed|again|repeat|verify|verification|id|ids|pem|der|b64|base64|enc|encrypted|plain|plaintext|raw|text|str|string|data|post|code|codes|key|keys|header|old|new|current|hex|bytes)$/;

/** Whether the words, joined, end with a long name, or the last one is a short name or ends with a glued one. */
function namesCredential(words: string[]): boolean {
  const last = words[words.length - 1];
  if (forms(words.join('')).some(f => LONG_NAME.test(f))) return true;
  return forms(last).some(f => SHORT_NAME.test(f) || (GLUED_NAME.test(f) && !ORDINARY_WORD.test(f)));
}

/**
 * Whether a key names a credential, the one rule `redactValue` (object keys) and `redactText` (pairs) share. The key
 * is split into words (see keyWords); it counts when its words name a credential (namesCredential) once up to three
 * trailing words are set aside: suffix words or numbers anywhere (`password hash`, `token 2`), any other word inside
 * the last blank-free part of the key, the one written as a key (`TOKEN_GITHUB`, `password_for_db`, `id_token_hint`),
 * unless it is a META_WORD (`tokenUrl`, `secret_name`, `sessionCount`, `password_policy`). Prose words before a key
 * are not its qualifiers (`Basic acct`, `password 2026-12-07T10`). A count word never rules a key out (`max_tokens`
 * counts): only its value can tell a count (isCount). `ticketKey`, `projectKey`, `compass` or `spin` do not count. A key
 * that is only `key` or `code` does not count either: they are the issue key of a Jira response and the status code of
 * a Google API error (out of reach; an API key or an OAuth code there is still caught by its shape, see redact.ts).
 * Card numbers, `cvv`, `ssn`, `refresh` and `pkey` are not credential names here: personal data or ambiguous words, a
 * product choice.
 */
export function isCredentialKey(key: string): boolean {
  const parts = fold(key).trim().split(/\s+/);
  const own = keyWords(parts[parts.length - 1]);
  let words = keyWords(key);
  let ownLeft = own.length;
  // A last part that starts with a digit is a value written after a prose key (`password 2026-12-07T10`).
  const ownIsKey = parts.length === 1 || /^\p{L}/u.test(parts[parts.length - 1]);
  for (let step = 0; words.length && step < 4; step++) {
    if (namesCredential(words)) return true;
    const last = words[words.length - 1];
    if (words.length < 2 || META_WORD.test(last)) return false;
    if (!(/^\d+$/.test(last) || SUFFIX_WORD.test(last) || (ownLeft > 1 && ownIsKey))) return false;
    ownLeft--;
    words = words.slice(0, -1);
  }
  return false;
}

/**
 * Plural names whose count is logged and whose items are not themselves the value: model tokens, sessions, backup
 * codes. The largest count kept readable: 5 digits (99,999), 2 for backup codes (a code is 6 digits or more).
 */
const COUNTED = /^(?:tokens|sessions|codes)$/;
/**
 * Qualifier words of the `…code` names of LONG_NAME: a plural key that carries one (`sms_tokens`, `reset tokens`,
 * `verification_sessions`) holds codes, not a count, whatever the number of digits (#60). A word qualifies in the forms
 * the key check reads (see forms: `sms2`, `logins`) and at the end of a longer word (`appsms`); `sign in` is read as
 * one word.
 */
const QUALIFIER = /(?:recovery|backup|verification|security|reset|access|auth|login|signin|otp|mfa|sms|confirmation)$/;
const qualifies = (word: string) => forms(word).some(f => QUALIFIER.test(f));

/**
 * Whether `value`, under the credential key `key`, is a count and not a secret (operator decision
 * `redaction.over-redaction`: kept readable only when the value decides, with a leak test under the same rule): the
 * key ends with `tokens`, `sessions` or `codes`, no other word of it names a credential or is a QUALIFIER, and the
 * value is a whole number of at most 5 digits (2 for codes). In free text, a word joined to the key by a joiner
 * (`sms/tokens`, `reset:tokens`, `sms|tokens`) is read as a word of it (joinedKey). `prompt_tokens=12`, `sessions: 3`, `max_tokens: 4096`,
 * `backup codes: 10` stay; `tokens: 123456` (an OTP-sized number), `otp_tokens: 12`, `sms_tokens: 12`,
 * `verification_tokens: 4821`, `passwords: 1234`, `pins: 12`, `token: 12` are hidden (#60).
 */
export function isCount(key: string, value: string): boolean {
  const words = keyWords(key);
  const last = words[words.length - 1] ?? '';
  if (!COUNTED.test(last) || !/^\d{1,5}$/.test(value)) return false;
  const before = words.slice(0, -1);
  if (last === 'codes' && (value.length > 2 || !/^(?:backup|recovery)$/.test(before[before.length - 1] ?? ''))) {
    return false;
  }
  // `backup` or `recovery` right before `codes` is what makes them counted codes; anywhere else it qualifies.
  const others = last === 'codes' ? before.slice(0, -1) : before;
  if (others.some((w, i) => qualifies(w) || qualifies(w + (others[i + 1] ?? '')))) return false;
  return !before.some(w => isCredentialKey(w));
}

/** A key character: a letter of any script, a digit, a mark, an invisible character, `_`, `.`, `-`. */
const KC = '[\\p{L}\\p{N}\\p{M}\\p{Default_Ignorable_Code_Point}_.\\-]';
/**
 * Quotes that may close a key or open a value (typographic, fullwidth, corner, reversed, double-prime and ornament
 * quotes, primes and the acute accent used as one included).
 */
const QUOTES =
  '"\'`“”„‘’‚«»‹›「『＂＇‟‛〝❝❛' +
  '′″´';
/**
 * The closing quotes of each opening quote. An English “…” or ‘…’, a German „…“ or ‚…‘, a Swedish ”…”, French «…»,
 * Danish »…«, corner quotes 「…」 『…』, reversed ‟…” and ‛…’, double-prime 〝…〞, ornaments ❝…❞ and ❛…❜, primes ′…′
 * and ″…″, accents ´…´.
 */
const CLOSERS: Record<string, string> = {
  '"': '"', "'": "'", '`': '`', '“': '”“', '”': '”', '„': '“”',
  '‘': '’', '’': '’', '‚': '‘’', '«': '»', '»': '«',
  '‹': '›', '›': '‹', '「': '」', '『': '』', '＂': '＂', '＇': '＇',
  '‟': '”‟', '‛': '’‛', '〝': '〞〟', '❝': '❞', '❛': '❜',
  '′': '′', '″': '″', '´': '´',
};
/** Quotes written as a character reference or percent-encoded (`&quot;`, `&#34;`, `%22`): a quoted part is read to the same form. */
const ENCODED_QUOTE = '(?:&quot;|&apos;|&#0*3[49];|&#[xX]0*2[27];|%2[27])';
const ENCODED_QUOTE_AT = new RegExp(ENCODED_QUOTE, 'y');
/**
 * `:` and `=`, and the characters that look like them: every character whose Unicode name says colon (not semicolon),
 * ratio, two-dot punctuation or equals sign (fullwidth, small, superscript, subscript, modifier, presentation forms,
 * Syriac, Ethiopic, Mongolian, Bamum, SignWriting colons, `≔`, `≕`, `⩴`, `⩵`, `⩶`, `⫶`, `⦂`, heavy equals), and the
 * look-alikes named otherwise: Armenian full stop, Hebrew sof pasuq, Devanagari and Gujarati visarga, runic multiple
 * punctuation, Lisu tone letter mya jeu, `≡`, double hyphens.
 */
const SEP_CHARS =
  ':=\uFF1A\uFF1D\uFE13\uFE55\uFE66\uFE30\u2236\uA789\uA78A\u02D0\u02D1\u02F8\u207C\u208C\u0589\u05C3\u0703-\u0709' +
  '\u0903\u0A83\u1365\u1366\u1804\u16EC\u205A\u205D\u2254\u2255\u2261\u2982\u2A74-\u2A76\u2AF6\uA4FD\uA6F4\u30A0' +
  '\u2E40\u1400\u{10781}\u{1DA8A}\u{1F7F0}';
/**
 * A separator: one of SEP_CHARS, or `:` or `=` percent-encoded (once or twice: `%3D`, `%253D`), as an HTML character
 * reference (with or without `;`, leading zeros, `x` or `X`), or as a `\x3d` / `=` escape; or the R assignment `<-`.
 */
const SEP = `(?:[${SEP_CHARS}]|%(?:25)?3[aAdD]|&#0*(?:58|61);?|&#[xX]0*3[aAdD];?|&(?:colon|equals);|\\\\x3[aAdD]|\\\\u003[aAdD]|<-)`;
/** A compound operator before a separator: `+=`, `?=`, `||=`, `!=`, `~=`, `^=`, `*=`, `.=`, `?:`. */
const OPERATOR = `(?:[+?!~^*|.]{1,2}(?=[${SEP_CHARS}]))`;
/** A quote after a key: a quote character, escaped or not, or its encoded form. */
const KEY_QUOTE = `(?:\\\\*(?:[${QUOTES}]|${ENCODED_QUOTE}))`;
/** An index after a key: `[]`, `[0]`, `%5B%5D` (a named one, `user[password]`, is a key of its own). */
const INDEX = `(?:\\[\\d{0,9}\\]|%5[bB]\\d{0,9}%5[dD])`;
/** White space, or a space percent-encoded. */
const BLANK = '(?:\\s|%20)';
/**
 * A key and a separator. The key: a run of key characters, optionally after `[`, `(` or `%5B` and before `]`, `)` or
 * `%5D` (`user[password]`), optionally quoted before or after that bracket (`config["password"]`), the quote escaped
 * or not (`\"password\":`) or encoded (`&quot;password&quot;:`, `%22password%22%3A`), then up to four indexes
 * (`password[]`, `user[password][0]`); the words just before it count too (see keyBefore). The separator: SEP after an
 * optional operator, repeated or followed by `>`/`|` (`:=`, `=>`, `==`, `: =`, `+=`, YAML `: >`), `(` before a quote
 * (`setPassword("…")`), or `,` before a quote (`map.put("password", "…")`, checked in strongPairs), white space around.
 * The match starts only at the start of a run of key characters, or right after a separator that ends with key
 * characters (`a%3Dpass:x`, `q=a%3Dpassword%3Dx`, `a<-token=x`, `a\x3dpw:x`), so each run is read at most twice:
 * linear time.
 */
const PAIR_HEAD = new RegExp(
  `(?:(?<!${KC})|(?<=${SEP}))(?:(?<=%)5[bB])?(${KC}+)` +
    `((?:${KEY_QUOTE})?(?:[\\])]|%5[dD])?(?:${KEY_QUOTE})?(?:${INDEX}){0,4}${BLANK}*` +
    `(?:${OPERATOR}?${SEP}(?:[ \\t]*(?:${SEP}|[>|][+-]?\\d?))*|\\((?=[ \\t]*\\\\*[${QUOTES}])|,(?=[ \\t]*\\\\*[${QUOTES}]))${BLANK}*)`,
  'gu',
);
const ONE_KC = new RegExp(`^${KC}$`, 'u');
/** Longest word read before a key (a credential name is short: a longer word is not part of it). */
const WORD_MAX = 64;
/** Most blanks between the words of a key (`Api   Key`). */
const BLANKS_MAX = 4;

/**
 * The key that ends at `end` and starts at `start`, with up to two words before it when at most BLANKS_MAX spaces or
 * tabs separate them (`pass word`, `api key`, `secret key`, `mot de passe`); each such word is at most WORD_MAX
 * characters, so this reads a bounded part of the text.
 */
function keyBefore(text: string, start: number, end: number): string {
  let from = start;
  for (let words = 0; words < 2; words++) {
    let blank = from;
    while (blank > 0 && from - blank < BLANKS_MAX && (text[blank - 1] === ' ' || text[blank - 1] === '\t')) blank--;
    if (blank === from) break;
    let k = blank;
    while (k > 0 && blank - k < WORD_MAX + 1 && ONE_KC.test(codePointBefore(text, k))) k -= codePointBefore(text, k).length;
    if (k === blank || blank - k > WORD_MAX || (k > 0 && ONE_KC.test(codePointBefore(text, k)))) break;
    from = k;
  }
  return text.slice(from, end);
}

/** The character (one code point) that ends at index `i` of the text. */
function codePointBefore(text: string, i: number): string {
  const low = text.charCodeAt(i - 1);
  return low >= 0xdc00 && low <= 0xdfff && i >= 2 ? text.slice(i - 2, i) : text.slice(i - 1, i);
}

/** Characters that end a value right after its closing quote (JSON, form and argument lists). */
const AFTER_QUOTE_END = /[\s,;&)}\]>]/u;
/**
 * Authentication scheme words (those of redactSchemes): a value that is one of them, or ends with one after a
 * character other than a letter, digit or `_` (`x.token`, `{"Bearer`, `(Basic`, where redactSchemes would have seen
 * it), optionally followed by `:` or `=` (`Bearer:`), is followed by the credential itself.
 */
const SCHEME_WORD =
  /(?:^|[^A-Za-z0-9_])(?:bearer|basic|token|negotiate|digest|ntlm|oauth|apikey|sharedkey(?:lite)?|hawk|dpop|gnap|privatetoken|ssws|scram-sha-(?:1|256)|aws4-hmac-sha256)[:=]?$/i;
/**
 * A plain word: letters with at most a capital first (`expired`, at most 15 of them) or a short version number (`2`,
 * `2.0`), with a closing punctuation mark. Used only where the rules hide more than master did (a scheme word in a
 * list): a plain word after a scheme word in free text is still hidden (`Bearer hunter`), as on master.
 */
const PLAIN_WORD = /^(?:[A-Za-z][a-z]{0,14}|\d{1,3}(?:\.\d{1,3}){0,3})[.,;:!?]?$/;

/**
 * The last line read by lineEnd in the current pass: a start and the end of that start's line. Every pass over a text
 * (the rule functions of this file) starts with newPass(), so the cache never compares texts: a text is the same
 * object for the whole pass.
 */
let lastLine = { from: 0, end: -1 };
/** The last index asked of lineStart in the current pass, and the start of its line. */
let lastStart = { at: 0, start: 0 };
function newPass(): void {
  lastLine = { from: 0, end: -1 };
  lastStart = { at: 0, start: 0 };
}

/**
 * End of the line that holds index `i` (the index of its `\r` or `\n`, or the end of the text). The last line read
 * in the pass is kept, so asking again from anywhere in it (one key after the other on a long line) does not read it
 * again.
 */
function lineEnd(text: string, i: number): number {
  if (i >= lastLine.from && i <= lastLine.end) return lastLine.end;
  let k = i;
  while (k < text.length && text[k] !== '\n' && text[k] !== '\r') k++;
  lastLine = { from: i, end: k };
  return k;
}

/**
 * Start of the line that holds index `i`. Asked from left to right in a pass (one key after the other), it reads on
 * from the index asked last, so a long line is read once (linear time); asked further left, it reads back.
 */
function lineStart(text: string, i: number): number {
  if (i >= lastStart.at) {
    let start = lastStart.start;
    for (let k = lastStart.at; k < i; k++) if (text[k] === '\n' || text[k] === '\r') start = k + 1;
    lastStart = { at: i, start };
    return start;
  }
  let k = i;
  while (k > 0 && text[k - 1] !== '\n' && text[k - 1] !== '\r') k--;
  return k;
}

/**
 * End of the quoted part opened at `open` (a quote preceded by `level` backslashes, `\"` inside a JSON string): the
 * first closing quote preceded by exactly `level` backslashes, or, for a plain quote, by an even number of them (`\"`
 * inside is part of the value). An unclosed quote runs to the end of the line, or to `max` when it comes first.
 */
function quotedEnd(text: string, open: number, level: number, max = text.length): number {
  const closers = CLOSERS[text[open]];
  let slashes = 0;
  for (let i = open + 1; i < max; i++) {
    const c = text[i];
    if (c === '\r' || c === '\n') return i;
    if (closers.includes(c) && (level ? slashes === level : slashes % 2 === 0)) return i + 1;
    slashes = c === '\\' ? slashes + 1 : 0;
  }
  return max;
}

/**
 * End of the part quoted with an encoded quote at `i` (`&quot;a b&quot;`, `%22a%22`): after the same form further on
 * the line, else the end of the line; -1 when no encoded quote is at `i`.
 */
function encodedQuoteEnd(text: string, i: number): number {
  ENCODED_QUOTE_AT.lastIndex = i;
  const m = ENCODED_QUOTE_AT.exec(text);
  if (!m) return -1;
  const close = text.indexOf(m[0], i + m[0].length);
  if (close >= 0 && !/[\r\n]/.test(text.slice(i, close))) return close + m[0].length;
  return lineEnd(text, i + m[0].length);
}

/** The closing bracket of each opening bracket. */
const BRACKETS: Record<string, string> = { '[': ']', '(': ')', '{': '}' };
/** Longest bracketed value read whole (a longer one is read as a word, see valueEnd). */
const BRACKET_MAX = 512;

/**
 * End of the bracketed value opened at `open` (`["a", "b"]`, `(a b)`, `{"x": "y"}`): after its matching closing
 * bracket, plain quoted parts and escaped characters read as such; -1 when it is not closed on its line within
 * BRACKET_MAX characters.
 */
function bracketEnd(text: string, open: number): number {
  if (BRACKETS[text[open]] === undefined) return -1;
  const closers: string[] = [];
  const limit = Math.min(text.length, open + BRACKET_MAX);
  for (let i = open; i < limit; ) {
    const c = text[i];
    if (c === '\n' || c === '\r') return -1;
    if (BRACKETS[c] !== undefined) {
      closers.push(BRACKETS[c]);
      i++;
    } else if (c === ']' || c === ')' || c === '}') {
      if (closers.pop() !== c) return -1;
      i++;
      if (!closers.length) return i;
    } else if (c === '"' || c === "'" || c === '`') {
      i = quotedEnd(text, i, 0);
    } else {
      i += c === '\\' ? 2 : 1;
    }
  }
  return -1;
}

/** What may come before a quote inside a value: a literal prefix (`b"…"`, `u'…'`, `@"…"`) or calls (`String("…")`). */
const QUOTE_PREFIX = /^(?:[\p{L}\p{N}_.:]{0,64}\()*[\p{L}@$]{0,2}$/u;

/**
 * End of the value that starts at `start`: an optional YAML tag, anchor or list mark (`!secret `, `&anchor `, `- `),
 * then a bracketed value read to its matching bracket on the line (`["a", "b"]`, `(a b)`), and a word read to the
 * next white space (glued text after the bracket goes on with the word, unless it only closes: `[]}x` is one value). A quote opens a quoted part, read to its closing quote (spaces included), at the start of the word,
 * after a literal prefix or a call (QUOTE_PREFIX) or right after another quoted part; elsewhere it is a character of
 * the word (`abc"def`). An encoded quote opens one the same way (`&quot;a b&quot;`). After a quoted part the word goes
 * on unless a delimiter follows (`""abc`, `b"abc"`, `String("a b")` are one value; `"a","b"` is not), or the part is
 * empty and `>` is glued to more text (`“”>abc`). A leading delimiter is part of the value (`=,abc`). A scheme word
 * value takes the next word too (`token: Bearer abc`). `start` when there is no value.
 * Out of reach by nature: an unquoted value with a space (`password=correct horse` keeps `horse`), a value on the
 * next line that is not indented under its key (see blockEnd).
 */
function valueEnd(text: string, start: number): number {
  let i = start;
  const prefix = /(?:[!&][^\s]*[ \t]+|-[ \t]+)(?=\S)/y;
  prefix.lastIndex = i;
  if (prefix.test(text)) i = prefix.lastIndex;
  const wordStart = i;
  // Bracketed values read whole, one after the other (`[]{…}`); text glued after them goes on as a plain word.
  for (let close = bracketEnd(text, i); close > 0; close = bracketEnd(text, i)) {
    i = close;
    // Glued text goes on with the value up to white space (`{"a":1},x`, `[]}x`), as before #46, unless it is only
    // closing brackets, quotes and commas (`{"a": {"b": 1}}`, `{…}, "user"`).
    let k = i;
    while (k < text.length && /[\]})"'`,;]/u.test(text[k])) k++;
    if (k >= text.length || /\s/u.test(text[k])) return i;
  }
  let afterQuote = false;
  while (i < text.length && !/\s/u.test(text[i])) {
    // A credential element opened inside the word ends it (`x=1<auth>…`): the element rule reads that element.
    if (text[i] === '<' && i > wordStart) {
      const stop = elementStop(text, i);
      if (stop === i) break;
      if (stop > i) return stop;
    }
    let slashes = 0;
    while (text[i + slashes] === '\\') slashes++;
    const canOpen = afterQuote || (i - wordStart <= 200 && QUOTE_PREFIX.test(text.slice(wordStart, i)));
    const encoded = canOpen && !slashes ? encodedQuoteEnd(text, i) : -1;
    const open = i + slashes;
    if (encoded >= 0 || (canOpen && CLOSERS[text[open]] !== undefined)) {
      i = encoded >= 0 ? encoded : quotedEnd(text, open, slashes);
      afterQuote = true;
      const emptyThenText = encoded < 0 && i === open + 2 && text[i] === '>' && /[^\s<]/u.test(text[i + 1] ?? ' ');
      if (emptyThenText) i++;
      else if (i >= text.length || AFTER_QUOTE_END.test(text[i])) break;
    } else {
      i += slashes || 1;
      afterQuote = false;
    }
  }
  i = schemeValueEnd(text, wordStart, i);
  return i === wordStart ? start : i;
}

/**
 * Whether a value word names a credential by its last letters, whatever is before them or after them: punctuation,
 * digits, a `name:` part, another word glued (`pw2`, `token—`, `3Token`, `val:pw`, `x"secret`, `e3Bearer`). Such a value is read as a key in prose, and takes the word after it. One
 * word only, or a bracketed or quoted one (`[ "session "]`): two words (`Basic 1`, after a scheme word) are not a name.
 */
function valueNamesCredential(word: string): boolean {
  if (word.length > WORD_MAX || (/\s/u.test(word) && !/^[[{("'`]/u.test(word))) return false;
  const core = /\p{L}+(?=[^\p{L}]*$)/u.exec(word)?.[0] ?? '';
  return core !== '' && isCredentialKey(core);
}

/**
 * Whether the last letters of `word` and the first of `next` name a credential together (`backup code`, `pass hash`),
 * and not `next` alone or as a pair of its own (`bob password=x`: the pair rule reads it).
 */
function namesWithNext(word: string, next: string): boolean {
  const a = /\p{L}+$/u.exec(word)?.[0] ?? '';
  const b = /^\p{L}+/u.exec(next)?.[0] ?? '';
  if (a === '' || b === '' || a.length + b.length > WORD_MAX || /[:=]/.test(next) || isCredentialKey(b)) return false;
  return isCredentialKey(`${a} ${b}`);
}

/**
 * Whether `word` names a credential key by itself, written as a key: a bare name, a flag or a tag, letters only
 * (`password`, `--pw`, `<token>`, `DB_PASSWORD:`); a word with digits is more likely a value (`mypass123`).
 */
function keyWord(word: string): boolean {
  // Longer than a key and its marks: not a key, and not read (a long value costs nothing here).
  if (word.length > 2 * WORD_MAX) return false;
  const core = word.replace(/^(?:--?|<\/?|\\*["'`])/, '').replace(/(?:["'`]|[>:=])+$/, '');
  return core.length <= WORD_MAX && /^\p{L}[\p{L}_.-]*$/u.test(core) && isCredentialKey(core);
}

/**
 * End of a value that is the word `text[start, end)`: past the next word too when the value ends with a scheme word,
 * and so on while the word taken ends with one (`Basic x.Bearer abc`). The next word may be on a later line, as for
 * redactSchemes, whose search would no longer see the scheme word once the value is replaced (`token: Bearer` then
 * the credential on the next line). The value is read without its trailing white space: an unclosed quoted value runs
 * to the line end, blanks included (`sid='Bearer ` then the credential on the next line). The next word is read whole,
 * quotes included (`token: Basic "a b"`). It is not taken when it is a credential key (`token: Bearer` then
 * `password x` on the next line: the rules read that pair).
 * Each word is read once (linear time).
 */
function schemeValueEnd(text: string, start: number, end: number): number {
  let to = end;
  let scheme = end > start && SCHEME_WORD.test(text.slice(start, end).trimEnd());
  while (scheme) {
    let next = to;
    while (next < text.length && /\s/u.test(text[next])) next++;
    if (next >= text.length) break;
    const after = wordEndBeforeElement(text, next);
    const word = text.slice(next, after);
    // A dash or an arrow between the scheme word and its credential is taken with it (`Bearer - x`).
    if (/^[-–—=:|>]+$/.test(word)) {
      to = after;
      continue;
    }
    // A key (`Bearer password=x`) or `is` (`token is x`, prose read by weakPairs) is not a credential.
    if (!SCHEME_WORD.test(word) && (keyWord(word) || /^(?:is|was)$/.test(word))) break;
    to = after;
    // A credential that is itself a scheme word or a credential name takes the word after it too (`Bearer& pass, x`).
    scheme = SCHEME_WORD.test(word.trimEnd()) || valueNamesCredential(word);
  }
  return to;
}

/**
 * End of a YAML-style block value that starts at `from`, on a line after its key (the key at `keyStart`): the lines
 * indented deeper than the key (`secrets:` then `  db: x`, a block scalar `password: |` then its lines, blank lines
 * inside included), or, when the first starts with `- `, the list items at the key's own indentation too. -1 when the
 * value is not such a block. Each line is read once.
 */
function blockEnd(text: string, keyStart: number, from: number): number {
  let first = from;
  while (first > 0 && (text[first - 1] === ' ' || text[first - 1] === '\t')) first--;
  if (first > 0 && text[first - 1] !== '\n' && text[first - 1] !== '\r') return -1;
  const keyColumn = keyStart - lineStart(text, keyStart);
  const isItem = (at: number) => text[at] === '-' && (text[at + 1] === ' ' || text[at + 1] === '\t');
  const list = isItem(from);
  const inside = (indent: number, at: number) => indent > keyColumn || (list && indent === keyColumn && isItem(at));
  if (!inside(from - first, from)) return -1;
  let end = lineEnd(text, from);
  let pos = end;
  while (pos < text.length) {
    let next = pos + (text[pos] === '\r' && text[pos + 1] === '\n' ? 2 : 1);
    const lineFrom = next;
    while (next < text.length && (text[next] === ' ' || text[next] === '\t')) next++;
    const to = lineEnd(text, next);
    if (to > next) {
      if (!inside(next - lineFrom, next)) break;
      end = to;
    }
    pos = to;
  }
  return end;
}

/** A credential element opened at an index, optionally after a quote (`<secret>`, `"<auth `). */
const OPEN_TAG_AT = new RegExp(`\\\\*["'\`]?<(?!redacted>)((?:${KC}+:)?${KC}+)[\\s>]`, 'uy');
function opensCredentialElement(text: string, i: number): boolean {
  OPEN_TAG_AT.lastIndex = i;
  const m = OPEN_TAG_AT.exec(text);
  // A name without digits (`<password>`, `<wsse:Password>`): `<Zq7xWtoken` is a value that starts with `<`.
  return m !== null && !/\d/.test(m[1]) && isCredentialKey(m[1]);
}

/** How far the end of an opening tag is looked for (see elementTakesValue). */
const TAG_MAX = 512;

/** End (`>`) of the opening tag of a credential element at `i` within TAG_MAX characters, else -1. */
function tagEnd(text: string, i: number): number {
  if (!opensCredentialElement(text, i)) return -1;
  const open = text.indexOf('<', i);
  let k = open + 1;
  while (k < text.length && k - open <= TAG_MAX && text[k] !== '<' && text[k] !== '>') k++;
  return text[k] === '>' ? k : -1;
}

/**
 * Where the text of an element whose opening tag ends at `k` stops: the first character matching `stop` within TAG_MAX
 * characters, a value already replaced (`<redacted>`) read as text, as the element rule reads it.
 */
function elementTextStop(text: string, k: number, stop: RegExp): number {
  let j = k + 1;
  while (j < text.length && j - k <= TAG_MAX) {
    if (text.startsWith(R, j)) j += R.length;
    else if (stop.test(text[j])) break;
    else j++;
  }
  return j;
}

/**
 * Whether a credential element opens at `i` with text on its line (its opening tag ends within TAG_MAX characters, a
 * non-blank text follows up to the line end or a closing tag): a word stops there and the element rule hides that text.
 */
function opensElement(text: string, i: number): boolean {
  const k = tagEnd(text, i);
  if (k < 0) return false;
  const j = elementTextStop(text, k, /[<\n]/);
  return text.slice(k + 1, j).trim() !== '' && (text[j] !== '<' || text[j + 1] === '/');
}

/**
 * Where a word stops at a credential element opened inside it at `i`: `i` when the element rule reads that element
 * (opensElement); when it cannot (`{ }<auth> x<`, `}<auth>` then the text on the next line), the word takes the text
 * that element would hold, up to the next `<` within TAG_MAX characters of its tag, or the line end when that `<` does
 * not close it (fails closed); -1 for any other `<`.
 */
function elementStop(text: string, i: number): number {
  if (opensElement(text, i)) return i;
  const k = tagEnd(text, i);
  if (k < 0) return -1;
  const j = elementTextStop(text, k, /</);
  // A `<` that does not close it (`<auth><x`): the rest of the line too.
  return text[j] === '<' && text[j + 1] !== '/' ? Math.max(j, lineEnd(text, j)) : j;
}

/**
 * Whether a value at `i` is left to the element rule: it opens a credential element (opensCredentialElement) whose
 * opening tag ends within TAG_MAX characters, and whose text that rule reads whole (elementTextEnd): up to its closing
 * tag, non-blank, without a child element and not glued to the text after it, or, without one, up to the end of the text, non-blank. Otherwise the
 * value is hidden by the rule that reads it.
 */
function elementTakesValue(text: string, i: number): boolean {
  const k = tagEnd(text, i);
  if (k < 0) return false;
  OPEN_TAG_AT.lastIndex = i;
  const close = closingTag(text, OPEN_TAG_AT.exec(text)?.[1] ?? '', k + 1);
  if (close >= 0) {
    const shut = text.indexOf('>', close);
    const glued = shut >= 0 && shut + 1 < text.length && !/[\s<]/u.test(text[shut + 1]);
    return !glued && text.slice(k + 1, close).trim() !== '' && !text.slice(k + 1, close).includes('<');
  }
  // No closing tag: the element rule reads the text up to the next `<`; it must hold something, and no `<` follow.
  let j = k + 1;
  while (j < text.length && j - k <= TAG_MAX && text[j] !== '<') j++;
  return text[j] !== '<' && text.slice(k + 1, j).trim() !== '';
}

/**
 * End of a pair value at `start`: `start` when the element rule reads it (elementTakesValue), the end of the line
 * when it opens a credential element that rule cannot read (`<auth>1<x`, `<token> <x`: fails closed), past it the
 * credential after a scheme word at that line end, else -1.
 */
function elementValueEnd(text: string, start: number): number {
  if (!opensCredentialElement(text, start)) return -1;
  if (elementTakesValue(text, start)) return start;
  const end = lineEnd(text, start);
  return Math.max(end, schemeValueEnd(text, text.indexOf('<', start) + 1, end));
}

/** End of the word at `start` (wordEnd), before a credential element opened inside it (`bob","<secret>`). */
function wordEndBeforeElement(text: string, start: number): number {
  const end = wordEnd(text, start);
  for (let k = start + 1; k < end; k++) {
    if (text[k] !== '<') continue;
    const stop = elementStop(text, k);
    if (stop === k) return k;
    if (stop > k) return Math.max(end, stop);
  }
  return end;
}

/**
 * What may stand between a credential key and its value in prose or on a command line: white space, a bar, a comma,
 * an arrow, a dash, `is`, `was`.
 */
const WEAK_SEP = /(?:[ \t]*(?:->|→|=>|[|,—–])[ \t]*|[ \t]+(?:(?:-|is|was)[ \t]+)?)(?=\S)/uy;
/** A separator of a strong pair right after a key (see PAIR_HEAD). */
const PAIR_SEP_AT = new RegExp(`(?:${KEY_QUOTE})?${BLANK}*${OPERATOR}?${SEP}`, 'uy');

/** Inner values read again per replaced value (see strongPairs). */
const INNER_MAX = 8;
/** A part of a value that is only opening punctuation (`{"`, `[{`, `(`): written as it is, it holds nothing. */
const OPENING_ONLY = /^[\s{[(\\"'`]*$/;
/** A part of a value, replaced unless it is only opening punctuation. */
const hidden = (part: string) => (OPENING_ONLY.test(part) ? part : R);
/**
 * A whole number that is the whole value: only closers (`)`, `}`, `]`) may follow it before a blank, the end of the
 * text, a comma and a blank before a word that is not quoted, or a comma before the next member of an object, its
 * name quoted then its separator (`12`, `(12)`, `12, x`, `12}},"model":` and `12,\\"stream\\":` in compact or escaped
 * JSON). Anything else after it (`12;x`, `12&x`, `12)x`, `2,x1`, `12,"x"`, `12, 'x'`) makes the number the start of a
 * longer value, hidden whole (#60).
 */
const LEADING_NUMBER = new RegExp(
  `\\d{1,7}(?=[)}\\]]*(?:\\s|$|,(?:\\s*$|\\s+(?=[^\\s\\\\"'])|\\s*\\\\*["']${KC}{1,64}\\\\*["']\\s*:)))`,
  'uy',
);

/**
 * A word joined before a key (`sms/tokens`, `reset:tokens`, `sms|tokens`, `sms,tokens`): the word, its quote if it has
 * one, then a joiner. Two kinds (operator decisions `redaction.count-rule`, #64 and #69): path-style joiners, one or
 * two of `/ \ | > + @ ~ # ^` or `:` (so `::` and `//` too), with one blank allowed after them; and `, ; & !` (one or
 * two), only glued to the key, because `, ` and `; ` separate fields (`prompt_tokens: 12, total_tokens: 52`) and `! `
 * ends a clause. A blank, a quote or a bracket before the joiner is not part of it, so `{"mode":"reset","tokens":12}`
 * stays two members. `= ? * $ % <` are not joiners (operator decision 2026-12-16).
 */
const JOINED_WORD = new RegExp(
  `(${KC}{1,64})[${QUOTES}]?(?:[/\\\\|>+@~#:^]{1,2}[ \\t]?|[,;&!]{1,2})$`,
  'u',
);
/** An all-digit word is a value (`12, tokens`), not a word of the key: the walk stops before it. */
const DIGITS_ONLY = /^\p{Nd}+$/u;
/** Words read back before a key (`a/sms/tokens`), and the characters read for each of them. */
const JOINED_WORDS_MAX = 4;
const JOINED_WORD_SPAN = 64 + 6;
/** A character outside ASCII: the only ones NFKC can change. */
const NON_ASCII = /\P{ASCII}/gu;
/** What a character must fold to (NFKC) to be read as a joiner: one of the characters of JOINED_WORD. */
const JOINER_CHAR = /^[/\\|>+@~#:^,;&!]$/;
/**
 * The slice with its joiners folded: a character outside ASCII that NFKC turns into one joiner character of the same
 * length (`／` `：` `｜` `，` `﹕` `！` `＾`…) is replaced by it. Nothing else is folded: not a word (a full-width or
 * digit-like character in a word stays as written, so the all-digit test of the walk reads the text, never a fold),
 * not a character that NFKC would turn into several (so every offset of the slice stays true to the text), and not an
 * astral character that folds to one UTF-16 unit (`𝐬` is two units, its fold is one: left as it is, on purpose).
 */
function foldedSlice(slice: string): string {
  return slice.replace(NON_ASCII, c => {
    const folded = c.normalize('NFKC');
    return folded.length === c.length && JOINER_CHAR.test(folded) ? folded : c;
  });
}

/**
 * The key with the words joined before it, read as words of it (isCount): at most JOINED_WORDS_MAX of them, each read
 * from one slice of JOINED_WORD_SPAN characters, so the cost is bounded whatever the text; the key alone when none.
 * The slice has its joiners folded (foldedSlice) before the match, so a full-width form of a joiner is the joiner.
 *
 * The slice is cut on both sides on purpose. JOINED_WORD is anchored at its end (`$`): V8 matches an end-anchored
 * pattern of bounded length from the end, so a slice that started at 0 (`text.slice(0, at)`) would cost the same
 * there, but that is an optimisation of V8, not of the language, and gcp-core-common can run on other engines, which
 * may try the pattern from every start of the text. The left bound keeps the cost at JOINED_WORD_SPAN characters per
 * word on any engine.
 */
function joinedKey(text: string, key: string, keyStart: number): string {
  let at = keyStart;
  let joined = key;
  for (let hop = 0; hop < JOINED_WORDS_MAX; hop++) {
    const word = JOINED_WORD.exec(foldedSlice(text.slice(Math.max(0, at - JOINED_WORD_SPAN), at)));
    if (!word || DIGITS_ONLY.test(word[1])) break;
    joined = `${word[1]}_${joined}`;
    at -= word[0].length;
  }
  return joined;
}

/**
 * End of the value of the credential pair whose key `key` starts at `keyStart` and whose separator `sep` ends at
 * `start`; `start` when there is none. A comment after the separator (`password: # x`) or a line end in it moves the
 * value to the lines below: a block indented under the key is read whole (blockEnd); with no such block, a `#` right
 * after the separator starts the value (`password: #x1`). A value that opens a credential
 * element is left to the element rule. When `outer`, a count under a plural key is left as it is (isCount). A value
 * that is itself a credential name followed by a prose value (`pw=pw x1y`) takes that value too.
 */
function pairValueEnd(text: string, key: string, keyStart: number, sep: string, start: number, outer: boolean): number {
  let from = start;
  let crossed = /[\r\n]/.test(sep);
  if (text[from] === '#' && /\s$/.test(sep)) {
    from = lineEnd(text, from);
    while (from < text.length && /\s/u.test(text[from])) from++;
    crossed = true;
  }
  if (crossed) {
    const block = blockEnd(text, keyStart, from);
    if (block > from) return schemeValueEnd(text, from, block);
    // No block under the key: the `#` starts the value itself (`password: #x1`), read as any other (fails closed).
  }
  const element = elementValueEnd(text, start);
  if (element >= 0) return element;
  if (outer) {
    LEADING_NUMBER.lastIndex = start;
    const number = LEADING_NUMBER.exec(text);
    if (number && isCount(joinedKey(text, key, keyStart), number[0])) return start;
  }
  let end = trailingProseKey(text, start, valueEnd(text, start));
  if (outer && end > start) end = afterNamedValue(text, start, end);
  return end;
}

/**
 * End of the value `text[start, end)` with the words a prose key in it takes: a value that names a credential is a
 * prose key, it takes the word after it, and so on while the word taken names one too (`pw=sid >auth x`), alone or with
 * the word after it (`pass[]=backup code x`). At most INNER_MAX words, each read once.
 */
function afterNamedValue(text: string, start: number, valueTo: number): number {
  let end = valueTo;
  let word = text.slice(start, end);
  let names = keyWord(word) || valueNamesCredential(word);
  for (let taken = 0; taken < INNER_MAX; taken++) {
    WEAK_SEP.lastIndex = end;
    if (!WEAK_SEP.test(text)) break;
    const next = WEAK_SEP.lastIndex;
    const after = wordEndBeforeElement(text, next);
    const nextWord = text.slice(next, after);
    if (after <= next || elementTakesValue(text, next) || keyWord(nextWord) || /[:=]$/.test(nextWord)) break;
    // After a prose separator (`is`, `->`), only a word written like a secret (`pw is x1`; `password is required`).
    if (/\b(?:is|was)\b|->|=>|→/u.test(text.slice(end, next)) && !secretShaped(nextWord)) break;
    if (names) {
      // A scheme word taken this way takes its credential too (`[Bearer" name:Basic x`).
      end = schemeValueEnd(text, next, after);
      word = nextWord;
      names = valueNamesCredential(word);
    } else if (namesWithNext(word, nextWord)) {
      end = after;
      word = nextWord;
      names = true;
    } else {
      break;
    }
  }
  return end;
}

/** The run of key characters that ends a word. */
const LAST_RUN = new RegExp(`(?<!${KC})${KC}+$`, 'u');

/**
 * End of the value `text[start, end)` without a credential key glued at its end that starts a prose pair of its own
 * (`api_key:[v0]["secret` then ` is "x"`): the key is then read by the prose rule. Only when that pair has a value to
 * hide (written like a secret, see secretShaped), so the cut never shows a part of the value for nothing.
 */
function trailingProseKey(text: string, start: number, end: number): number {
  // A `,` or `|` glued to the key is the separator of that pair (`password, x`).
  const keyEnd = end > start && /[,|]/.test(text[end - 1]) ? end - 1 : end;
  const run = LAST_RUN.exec(text.slice(start, keyEnd));
  if (!run || run.index === 0 || !keyWord(run[0])) return end;
  WEAK_SEP.lastIndex = keyEnd;
  if (!WEAK_SEP.test(text)) return end;
  const next = WEAK_SEP.lastIndex;
  // A scheme word and its credential after a blank (`(Basic x`) stay in the value (see schemeValueEnd).
  if (SCHEME_WORD.test(run[0]) && !text.slice(keyEnd, next).trim()) return end;
  const after = wordEnd(text, next);
  return after > next && secretShaped(text.slice(next, after)) ? start + run.index : end;
}

/** `(` and a quote just before a key: the key is the first argument of a call (`map.put("password", …)`). */
const CALL_BEFORE = /\(\s*\\*["'`]$/;

/**
 * Every `key=value` / `key: value` pair whose key names a credential, with its value replaced (see pairValueEnd). The
 * scan goes on inside a value, so a value that holds another credential pair never hides that pair's key from it: in
 * `auth: user=bob password=x y` the value of `auth` reads `user=bob`, and the inner pair, whose value goes past it, is
 * found there. The replaced part then runs to the end of the inner value, and is replaced whole, inner keys included:
 * a key read inside a value may be part of the secret (`password=Zq7xWpass:abc`), so nothing of a value is ever shown
 * that a value read whole would have hidden. The scan only moves forward. An inner value that starts inside the value
 * being replaced is read again from its start, so at most INNER_MAX of them are read per value; past that bound the
 * scan fails closed: the replaced part runs to the end of the text, unread (the end of the line would not do: a
 * separator may cross a line end, and so may a scheme word's credential). A `,` separator counts only after the first
 * argument of a call (`os.Setenv("TOKEN", "…")`), not in a list (`["password", "user"]`). Each part of the text is read
 * a bounded number of times, linear time.
 */
function strongPairs(text: string): string {
  newPass();
  let out = '';
  // The text before `last` is written; the value being replaced is `[last, valueTo)`, empty when valueTo <= last.
  let last = 0;
  let valueTo = 0;
  let reread = 0;
  PAIR_HEAD.lastIndex = 0;
  for (let m = PAIR_HEAD.exec(text); m; m = PAIR_HEAD.exec(text)) {
    const keyStart = m.index + m[0].length - m[1].length - m[2].length;
    const key = keyBefore(text, keyStart, keyStart + m[1].length);
    // The scan goes on right after the separator: a later key is still seen, also glued to it (`a<-token=x`).
    if (!isCredentialKey(key)) continue;
    if (/,(?:\s|%20)*$/.test(m[2]) && !CALL_BEFORE.test(text.slice(Math.max(0, keyStart - 16), keyStart))) continue;
    const start = PAIR_HEAD.lastIndex;
    if (keyStart < valueTo) {
      // A credential pair inside the value being replaced: the replaced part runs to the end of its value too.
      if (start < valueTo && ++reread > INNER_MAX) {
        // Past the bound, the scan fails closed: the value being replaced runs to the end of the text, unread.
        valueTo = text.length;
        break;
      }
      valueTo = Math.max(valueTo, pairValueEnd(text, key, keyStart, m[2], start, false));
      continue;
    }
    const end = pairValueEnd(text, key, keyStart, m[2], start, true);
    if (end === start) continue;
    if (valueTo > last) {
      out += hidden(text.slice(last, valueTo));
      last = valueTo;
    }
    out += text.slice(last, start);
    last = start;
    valueTo = end;
    reread = 0;
  }
  if (valueTo > last) {
    out += hidden(text.slice(last, valueTo));
    last = valueTo;
  }
  return out + text.slice(last);
}

/**
 * The head of a named field: a `key` or `name` field whose value is a key (`name: DB_PASSWORD`, `"key":"password"`,
 * `name="password"`), or a Terraform `variable "password"` block.
 */
const FIELD_HEAD = new RegExp(
  `\\b(?:(?:key|name)(?:\\\\*["'])?\\s*[:=]\\s*\\\\*["']?((?:${KC}+:)?${KC}+)|(?:variable|output)\\s+"(${KC}+)")`,
  'giu',
);
/** The value of a named field (`value`, `val`, `default`, HTML `content`). */
const VALUE_FIELD = /\b(?:value|val|default|content)(?:\\*["'])?\s*[:=]\s*/giu;
/** How far a named field reaches after its name, and before it (its value written first). */
const FIELD_AFTER = 512;
const FIELD_BEFORE = 256;

/** End of the record that goes on at `from`: its first `}` or `>` outside a quoted part, at most `to`. */
function recordEnd(text: string, from: number, to: number): number {
  for (let i = from; i < to; ) {
    const c = text[i];
    if (c === '}' || c === '>') return i;
    // The quoted part is read up to `to` at most: a record costs FIELD_AFTER characters (linear time).
    i = c === '"' || c === "'" ? quotedEnd(text, i, 0, to) : i + 1;
  }
  return to;
}

/**
 * A key named by a sibling field: `key="password" value="…"` (.NET settings), `name: DB_PASSWORD` then `value: …`
 * (Kubernetes env), `{"name":"token","type":"string","value":"…"}`, `{"value":"…","name":"token"}`, an HTML
 * `<input name="password" … value="…">` or `<meta name="csrf-token" content="…">`, Terraform
 * `variable "password" { default = "…" }`. The value field is looked for in the same record: after the name, up to the
 * first `}` or `>`, the next named field or FIELD_AFTER characters; before it, from a `{` or `<` on the same line, after
 * the previous named field and at most FIELD_BEFORE characters back. Each record is read a bounded number of times.
 */
function namedPairs(text: string): string {
  newPass();
  const heads: Array<{ start: number; end: number; credential: boolean }> = [];
  FIELD_HEAD.lastIndex = 0;
  for (let m = FIELD_HEAD.exec(text); m; m = FIELD_HEAD.exec(text)) {
    heads.push({ start: m.index, end: FIELD_HEAD.lastIndex, credential: isCredentialKey(m[1] ?? m[2]) });
  }
  const spans: Array<[number, number]> = [];
  let done = 0;
  heads.forEach((head, n) => {
    if (!head.credential) return;
    const previousEnd = n > 0 ? heads[n - 1].end : 0;
    const nextStart = n + 1 < heads.length ? heads[n + 1].start : text.length;
    const to = recordEnd(text, head.end, Math.min(nextStart, head.end + FIELD_AFTER));
    let from = head.end;
    for (let k = head.start - 1; k >= Math.max(previousEnd, head.start - FIELD_BEFORE); k--) {
      if (text[k] === '\n' || text[k] === '\r') break;
      if (text[k] === '{' || text[k] === '<') {
        from = k;
        break;
      }
    }
    from = Math.max(from, done);
    const record = text.slice(from, to);
    VALUE_FIELD.lastIndex = 0;
    for (let v = VALUE_FIELD.exec(record); v; v = VALUE_FIELD.exec(record)) {
      const at = from + v.index;
      if (at >= head.start && at < head.end) continue;
      const start = from + VALUE_FIELD.lastIndex;
      const valueTo = trailingProseKey(text, start, valueEnd(text, start));
      if (valueTo === start || start < done) continue;
      const end = afterNamedValue(text, start, valueTo);
      spans.push([start, end]);
      done = end;
      VALUE_FIELD.lastIndex = end - from;
    }
  });
  let out = '';
  let last = 0;
  for (const [start, end] of spans) {
    out += text.slice(last, start) + R;
    last = end;
  }
  return out + text.slice(last);
}

/**
 * An XML or HTML element (`<password>…</password>`, `<wsse:Password Type="…">`): its name (with its namespace
 * prefix), its attributes and its text up to the next `<` that does not open a replaced value. In the opening tag,
 * where the prose rule may have replaced an attribute (`<secret <redacted> name="db">`), a replaced value ends the tag:
 * it may have taken the `>` (`<token bob>` becomes `<token <redacted>`), so what follows it is read as the element
 * text, the attributes after it included. A replaced value does not open an element: the search starts only at
 * another `<`, and an opening tag reads at most up to the next one (linear time).
 */
const ELEMENT = new RegExp(
  `<(?!redacted>)((?:${KC}+:)?${KC}+)((?:\\s(?:[^<>]|${R})*?)?)(?:>|(?<=${R}))((?:[^<]|${R})*)`,
  'gu',
);
/** An attribute that names the element's value (`<param name="password">`, `<entry key="token">`). */
const NAME_ATTRIBUTE = new RegExp(`(?:^|\\s)(?:name|key)\\s*=\\s*\\\\*["']?((?:${KC}+:)?${KC}+)`, 'u');
/** The closing tag of a label element, then the opening tag of the element that holds its value. */
const LABEL_THEN_VALUE = new RegExp(
  `</((?:${KC}+:)?${KC}+)\\s*>\\s*<((?:${KC}+:)?${KC}+)(?:\\s[^<>]*)?>`,
  'uy',
);
/** A label text that names a credential (`Password`, `API key`). */
const LABEL = /^\p{L}[\p{L} _.-]{0,40}$/u;
/** How far the closing tag of a credential element is looked for. */
const CLOSE_MAX = 512;

/** Index of the closing tag `</name>` within CLOSE_MAX characters of `from` (any case), or -1. */
function closingTag(text: string, name: string, from: number): number {
  const needle = `</${name.toLowerCase()}`;
  const window = text.slice(from, from + CLOSE_MAX + needle.length + 1).toLowerCase();
  for (let k = window.indexOf(needle); k >= 0; k = window.indexOf(needle, k + 1)) {
    const c = window[k + needle.length];
    if (c === '>' || (c !== undefined && /\s/u.test(c))) return from + k;
  }
  return -1;
}

/**
 * End of the text of an element that starts at `from` and stops at `stop` (a `<`): its closing tag when it comes
 * within CLOSE_MAX characters (child elements, `<![CDATA[…]]>` and a `<` inside the value included), else `stop`, or,
 * when the text ends with a scheme word then an opening quote (`token\n'`), the quoted credential after it.
 */
function elementTextEnd(text: string, name: string, from: number, stop: number): number {
  const close = closingTag(text, name, from);
  if (close >= 0) return close;
  let k = stop;
  while (k > from && /[\s"'`\u201C\u2018]/u.test(text[k - 1])) k--;
  if (k === stop || !SCHEME_WORD.test(text.slice(from, k))) return stop;
  while (k < stop && /\s/u.test(text[k])) k++;
  return k < stop ? Math.max(stop, schemeValueEnd(text, k, wordEnd(text, k))) : stop;
}

/**
 * Elements that hold a credential: one named like a credential (`<password>`, `<wsse:Password>`), or whose `name` or
 * `key` attribute does (`<param name="password">`), has its text replaced, up to its closing tag when it comes soon
 * (elementTextEnd); and an element whose text is a credential name (`<td>password</td>`, `<key>password</key>`,
 * `<dt>API key</dt>`) has the text of the element right after it replaced (`<td>…</td>`, `<string>…</string>`). This
 * rule runs after the pair rules, so that a pair inside the element keeps its whole value hidden, also one that starts
 * with `<` (`<auth>password: <x></auth>`); a value they replaced does not end the text
 * (`<password>pin=<redacted> x</password>`). Out of reach: an element without its closing tag whose text holds a `<`
 * (`<pw>b<x`), unless it is the value of a credential pair (elementTakesValue).
 */
function elements(text: string): string {
  newPass();
  let out = '';
  let last = 0;
  ELEMENT.lastIndex = 0;
  for (let m = ELEMENT.exec(text); m; m = ELEMENT.exec(text)) {
    const [all, name, attributes, body] = m;
    const bodyStart = m.index + all.length - body.length;
    const bodyStop = bodyStart + body.length;
    let from = bodyStart;
    let to = -1;
    const named = NAME_ATTRIBUTE.exec(attributes);
    if (isCredentialKey(name) || (named !== null && isCredentialKey(named[1]))) {
      to = elementTextEnd(text, name, bodyStart, bodyStop);
    } else if (LABEL.test(body.trim()) && isCredentialKey(body.trim())) {
      LABEL_THEN_VALUE.lastIndex = bodyStop;
      const next = LABEL_THEN_VALUE.exec(text);
      if (next !== null && next[1].toLowerCase() === name.toLowerCase()) {
        from = LABEL_THEN_VALUE.lastIndex;
        let stop = from;
        while (stop < text.length && text[stop] !== '<') stop = text.startsWith(R, stop) ? stop + R.length : stop + 1;
        to = elementTextEnd(text, next[2], from, stop);
      }
    }
    if (to < 0 || !text.slice(from, to).trim()) continue;
    out += text.slice(last, from) + R;
    last = to;
    ELEMENT.lastIndex = to;
  }
  return out + text.slice(last);
}

/**
 * End of one word: a quoted string (escaped or not) read to its closing quote, and the text glued after it
 * (`"a b"x1`), else a run up to white space; with `max`, -1 when that run is longer.
 */
function wordEnd(text: string, start: number, max = Infinity): number {
  let slashes = 0;
  while (text[start + slashes] === '\\') slashes++;
  let i = start;
  if (CLOSERS[text[start + slashes]] !== undefined) {
    i = quotedEnd(text, start + slashes, slashes);
    if (i >= text.length || AFTER_QUOTE_END.test(text[i])) return i;
  }
  while (i < text.length && !/\s/u.test(text[i])) {
    if (i - start >= max) return -1;
    i++;
  }
  return i;
}

/**
 * A run of key characters (a CLI flag `--password` included: `-` is a key character). The search goes on from the end
 * of the previous run or value, so each run is read whole, once.
 */
const KEY_RUN = new RegExp(`${KC}+`, 'gu');
/** Punctuation that may close a sentence after a value (`password Zq7xW.`), read from the end of the word. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]/;
/**
 * A word written like a secret: letters and digits mixed, mixed case after the first letter, or a symbol inside. Not
 * a date or timestamp, nor a Google resource name, bracketed or not (`[projects/p1/secrets/s]`).
 */
function secretShaped(word: string): boolean {
  let end = word.length;
  while (end > 0 && TRAILING_PUNCTUATION.test(word[end - 1])) end--;
  const w = word.slice(0, end);
  if (CLOSERS[w.replace(/^\\+/, '')[0]] !== undefined) return true;
  if (w.length < 4 || /^\d{4}-\d{2}-\d{2}/.test(w) || isResourceName(w.replace(/^[[(]/, ''))) return false;
  return (/\d/.test(w) && /\p{L}/u.test(w)) || /^.+\p{Lu}/u.test(w) && /\p{Ll}/u.test(w) || /[!@#$%^&*+=~|\\<>]/.test(w);
}

/** Longest prose value read as a word (a secret word is shorter; a longer run after a credential key is hidden whole). */
const PROSE_MAX = 256;

/**
 * End of the prose value `text[start, end)` without a credential key that starts a pair of its own after `,`, `;`,
 * `&` or `|`, or right after a value a pair rule replaced, opening brackets between (`x1,api_key "…"`, `x1,(pw -> x`,
 * `<redacted>,auth x`,
 * `<redacted>}Basic x`): the key is then read on its own. A key not followed by a separator stays in the value
 * (`a&session((x`). A quoted value is kept whole.
 */
function proseValueEnd(text: string, start: number, end: number): number {
  let slashes = 0;
  while (text[start + slashes] === '\\') slashes++;
  if (CLOSERS[text[start + slashes]] !== undefined) return end;
  const word = text.slice(start, end);
  const delimited = new RegExp(`(?:[,;&|]|(?<=${R})[)}\\]])[([{]{0,4}(${KC}+)`, 'gu');
  for (let d = delimited.exec(word); d; d = delimited.exec(word)) {
    const keyEnd = start + d.index + d[0].length;
    if (!keyWord(d[1])) continue;
    WEAK_SEP.lastIndex = keyEnd;
    PAIR_SEP_AT.lastIndex = keyEnd;
    if (WEAK_SEP.test(text) || PAIR_SEP_AT.test(text)) return start + d.index + d[0].length - d[1].length;
  }
  return end;
}


/**
 * A credential key followed by its value without `=` or `:`: a command-line flag (`--password x`, `--api-key x`:
 * the next word whatever it is), or prose (`password Zq7xW`, `password is Zq7xW`, `password -> Zq7xW`: the next word
 * when it is written like a secret, see secretShaped, so `password authentication failed` stays readable). A value
 * that ends with an authentication scheme word takes the word after it too (`--token Bearer Zq7xW`). A value ends
 * before a credential key that starts a pair of its own (proseValueEnd), and a value that opens a credential element
 * is left to the element rule (`token <secret> x`).
 * Out of reach: a secret made of lower-case letters only in prose (`password letmein`), a word between the key and
 * the value (`password for bob is x`, `password set to x`), a value on the next line (`password\nx`), single-letter
 * flags (`-p` is a port for psql and ssh, a password for mysql). A candidate value longer than PROSE_MAX is hidden
 * whole and read once, so each key costs at most PROSE_MAX characters: linear time.
 */
function weakPairs(text: string): string {
  newPass();
  let out = '';
  let last = 0;
  KEY_RUN.lastIndex = 0;
  for (let m = KEY_RUN.exec(text); m; m = KEY_RUN.exec(text)) {
    if (!isCredentialKey(keyBefore(text, m.index, KEY_RUN.lastIndex))) continue;
    WEAK_SEP.lastIndex = KEY_RUN.lastIndex;
    if (!WEAK_SEP.test(text)) continue;
    const start = WEAK_SEP.lastIndex;
    const element = elementValueEnd(text, start);
    if (element === start) continue;
    if (element > start) {
      out += text.slice(last, start) + R;
      last = KEY_RUN.lastIndex = element;
      continue;
    }
    let wordTo = wordEnd(text, start, PROSE_MAX);
    if (wordTo < 0) {
      wordTo = schemeValueEnd(text, start, wordEnd(text, start));
      out += text.slice(last, start) + R;
      last = KEY_RUN.lastIndex = wordTo;
      continue;
    }
    for (let k = start + 1; k < wordTo; k++) {
      if (text[k] === '<' && opensElement(text, k)) {
        wordTo = k;
        break;
      }
    }
    wordTo = trailingProseKey(text, start, proseValueEnd(text, start, wordTo));
    const flag = /^--?[^\s-]/.test(m[0]) && /^\s+$/.test(text.slice(KEY_RUN.lastIndex, start));
    if (wordTo === start || !(flag || secretShaped(text.slice(start, wordTo)))) continue;
    // A value that ends with a scheme word takes the credential after it (`--token Bearer abc`).
    const end = trailingProseKey(text, start, schemeValueEnd(text, start, wordTo));
    out += text.slice(last, start) + R;
    last = KEY_RUN.lastIndex = end;
    // A value that ends with a credential name (`secret—val:pw x`): the scan reads that name again, as a key.
    const name = /\p{L}+(?=[^\p{L}\s]*$)/u.exec(text.slice(start, end));
    if (name && name.index > 0 && valueNamesCredential(text.slice(start, end))) KEY_RUN.lastIndex = start + name.index;
  }
  return out + text.slice(last);
}

/**
 * A user and password given to a command-line flag (`curl -u bob:x`, `--user bob:x`, `--proxy-user bob:x`): the part
 * after the first `:` is replaced, unless both parts are numbers (`docker run -u 1000:1000`, a user and group id).
 * `sshpass -p x`: the word after `-p`. This rule runs after the others, so a credential name there that starts a pair
 * of its own (`sshpass -p pw: x`) has its value read first; a part already replaced is left as it is. A quoted
 * `sshpass -p` value is read first, whole (`sshpass -p'a b'`).
 */
const USER_FLAG = /(?<![\w-])(?:(?:-u|-U|--user|--proxy-user|--basic-auth)(?:[ \t]+|=)(?!-)([^\s:@]+):(\S+)|sshpass[ \t]+-p(?![\p{L}-])[ \t]*)/gu;

function userFlags(text: string, quotedOnly = false): string {
  newPass();
  let out = '';
  let last = 0;
  USER_FLAG.lastIndex = 0;
  for (let m = USER_FLAG.exec(text); m; m = USER_FLAG.exec(text)) {
    let start = USER_FLAG.lastIndex;
    let end = start;
    if (quotedOnly !== (m[1] === undefined && /["'`]/.test(text[start] ?? ''))) continue;
    if (m[1] === undefined) {
      end = schemeValueEnd(text, start, Math.max(valueEnd(text, start), wordEnd(text, start)));
    } else if (!(/^\d+$/.test(m[1]) && /^\d+$/.test(m[2]))) {
      // The password, read as a value: a quoted part whole, a scheme word with its credential (`-u bob:Bearer x`).
      start = end - m[2].length;
      end = schemeValueEnd(text, start, Math.max(end, wordEnd(text, start)));
    }
    if (end === start || text.startsWith(R, start)) continue;
    out += text.slice(last, start) + R;
    last = USER_FLAG.lastIndex = end;
  }
  return out + text.slice(last);
}

/** Every credential pair of the text, with its value replaced (see the rules above). */
export function redactCredentialPairs(text: string): string {
  return userFlags(elements(weakPairs(strongPairs(namedPairs(userFlags(text, true))))));
}

/** Auth-params (RFC 9110 §11.4): `name=value` or `name="value"`, separated by commas. */
const AUTH_PARAMS =
  '[\\w-]+[ \\t]*=[ \\t]*(?:"(?:[^"\\\\\\r\\n]|\\\\.)*"?|[^\\s,]*)(?:[ \\t]*,[ \\t]*[\\w-]+[ \\t]*=[ \\t]*(?:"(?:[^"\\\\\\r\\n]|\\\\.)*"?|[^\\s,]*))*';

/**
 * Credentials after an authentication scheme word, from the IANA HTTP Authentication Scheme Registry
 * (https://www.iana.org/assignments/http-authschemes/http-authschemes.xhtml: Basic, Bearer, Digest, DPoP, GNAP,
 * Negotiate, OAuth, PrivateToken, SCRAM-SHA-1, SCRAM-SHA-256) and in common use outside it (Token, NTLM, ApiKey,
 * SharedKey, Hawk, SSWS, AWS4-HMAC-SHA256): a quoted string, a list of `name=value` parameters (RFC 9110 §11.4
 * auth-params: `Hawk id="…", mac="…"`), or a token (`acct:signature` included). The word and the credential are
 * separated by white space, invisible characters, `%20` or `+` (`Bearer%20abc`), or, in a list, by a comma before a
 * quote (`"Bearer", "abc"`). A separator after the word was a pair, handled before.
 */
const SCHEME = new RegExp(
  '\\b(Bearer|Basic|Token|Negotiate|Digest|NTLM|OAuth|ApiKey|SharedKey(?:Lite)?|Hawk|DPoP|GNAP|PrivateToken|SSWS|' +
    'SCRAM-SHA-(?:1|256)|AWS4-HMAC-SHA256)((?:[\\s\\u200B-\\u200D\\u2060\\uFEFF+]|%20)+|["\'`]?[ \\t]*,[ \\t]*(?=["\']))(?![=:])' +
    `(?:"(?:[^"\\\\\\r\\n]|\\\\.)*"?|'(?:[^'\\\\\\r\\n]|\\\\.)*'?|${AUTH_PARAMS}|` +
    '[A-Za-z0-9._~+/=:-]+)',
  'gi',
);
/**
 * Schemes whose word is also an ordinary word, matched with their case and only on the credential form they use:
 * `AWS <access key id>:<signature>` (AWS signature version 2,
 * https://docs.aws.amazon.com/AmazonS3/latest/userguide/RESTAuthentication.html), `MAC kid="…", …` with any
 * parameters (OAuth 2.0 MAC tokens, https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-http-mac-05; `Mac`
 * too), `Splunk <token>`
 * (https://docs.splunk.com/Documentation/Splunk/latest/Data/UsetheHTTPEventCollector) and `Key <key>`, the last two
 * only when the word is written like a secret.
 */
const OTHER_SCHEME = new RegExp(
  `\\b(?:AWS[ \\t]+[A-Za-z0-9._~+/=-]+:[A-Za-z0-9._~+/=-]+|(?:MAC|Mac)[ \\t]+${AUTH_PARAMS}|(Splunk|Key)[ \\t]+([A-Za-z0-9._~+/=-]+))`,
  'g',
);

/**
 * A credential that itself ends with a scheme word (`Bearer "Bearer` then the credential on the next line) takes the
 * word after it too, as a pair value does (see schemeValueEnd): the search goes on after it, so it would not be seen.
 * Any word after a scheme word is hidden, a plain one too (`Bearer hunter`, `Bearer token expired` loses `token`: the
 * safe side). In a list (`"Bearer", "x"`), a form master did not read, a quoted plain word is kept (`["Basic",
 * "Bearer"]`).
 */
export function redactSchemes(text: string): string {
  newPass();
  let out = '';
  let last = 0;
  SCHEME.lastIndex = 0;
  for (let m = SCHEME.exec(text); m; m = SCHEME.exec(text)) {
    const credentialStart = m.index + m[1].length + m[2].length;
    const credential = text.slice(credentialStart, SCHEME.lastIndex);
    const list = m[2].includes(',');
    if (list && PLAIN_WORD.test(credential.slice(1, -1))) {
      SCHEME.lastIndex = m.index + m[1].length;
      continue;
    }
    const end = schemeValueEnd(text, credentialStart, SCHEME.lastIndex);
    out += `${text.slice(last, m.index)}${m[1]}${list ? m[2] : ' '}${R}`;
    last = SCHEME.lastIndex = end;
  }
  out += text.slice(last);
  return out.replace(OTHER_SCHEME, (all: string, word?: string, credential?: string) => {
    if (word === undefined) return `${all.slice(0, all.search(/[ \t]/))} ${R}`;
    return secretShaped(credential ?? '') ? `${word} ${R}` : all;
  });
}
