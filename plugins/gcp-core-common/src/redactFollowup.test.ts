/* eslint jest/expect-expect: ["warn", { "assertFunctionNames": ["expect", "hides", "keeps"] }] */
import { isCredentialKey } from './credentialPairs';
import { redactText, redactValue } from './index';
import { redactText as redactAtMaster } from './redactAt2143088.testUtils';
import { fill, growth, LINEAR_GROWTH_MAX } from './timing.testUtils';

/**
 * Follow-up of the credential-pair rules (#46): more pair shapes whose value must not show, and ordinary log text that
 * must stay as it is. Each class has its leak cases (the value hidden) and its readable cases (the text unchanged, or
 * an exact output), so that a rule widened for the first cannot over-redact the second unseen.
 */
const S = 'Zq7xW';
const K = 'Kk9v';
const NEVER = /Zq7xW|Kk9v/;

const hides = (text: string) => expect([text, redactText(text)].join(' => ')).not.toMatch(new RegExp(`=> .*(?:${NEVER.source})`, 's'));
const keeps = (text: string) => expect(redactText(text)).toBe(text);

describe('a quoted key inside brackets or a call', () => {
  it.each([
    `config["password"] = "${S}"`,
    `os.environ['DB_PASSWORD'] = '${S}'`,
    `$_POST['password'] = '${S} ${K}'`,
    `map.put("password", "${S}")`,
    `os.Setenv("TOKEN", "${S} ${K}")`,
    `("password", "${S}")`,
    `headers.set('x-api-key', '${S}')`,
  ])('%j hides the value', text => hides(text));

  it.each([
    'required: ["password", "username"]',
    'map.put("name", "bob")',
    'os.Setenv("REGION", "eu")',
    'config["region"] = "eu"',
    'fields ("password", count) checked',
  ])('%j stays as it is', text => keeps(text));
});

describe('array and indexed keys', () => {
  it.each([
    `password[]=${S}`,
    `tokens[]=${S}&tokens[]=${K}`,
    `password[0]=${S}`,
    `user[password][]=${S}`,
    `password%5B%5D=${S}`,
    `user%5Bpassword%5D%5B0%5D=${S}`,
  ])('%j hides the value', text => hides(text));

  it.each(['items[0]=bob', 'ids[]=3&ids[]=4', 'user[name]=bob'])('%j stays as it is', text => keeps(text));
});

describe('compound assignment and comparison operators', () => {
  it.each([
    `password+=${S}`,
    `PASSWORD ?= ${S}`,
    `password ||= ${S}`,
    `password != ${S}`,
    `password ~= ${S}`,
    `password <- "${S}"`,
    `password ?: ${S}`,
    `password ^= ${S}`,
    `password *= ${S}`,
    `password+=+${S}`,
  ])('%j hides the value', text => hides(text));

  it.each(['count += 1', 'a != b', 'x <- 3', 'retries ?= 2'])('%j stays as it is', text => keeps(text));
});

describe('container values: brackets, YAML blocks, anchors and comments', () => {
  it.each([
    `"passwords": ["${S}", "${K}"]`,
    `password = [ "${S}" ]`,
    `password=["${S} ${K}"]`,
    `password=(${S} ${K})`,
    `secret: { ${S} }`,
    `{"password": {"x": "${S}"}}`,
    `{"auth": {"password": {"x": "${S}"}}}`,
    `password: {"value": "${S}"}`,
    `secrets: {"a": "${S}", "b": "${K}"} next`,
    `passwords:\n  - ${S}\n  - ${K}`,
    `passwords:\n- ${S}\n- ${K}`,
    `password: |\n  ${S}\n  ${K}`,
    `password: >-\n  ${S}\n\n  ${K}`,
    `  password: |\n    ${S}\n    ${K}\n  user: bob`,
    `password: &anchor ${S}`,
    `password: # comment\n  ${S}`,
    `secrets:\n  db: ${S}\n  api: ${K}`,
  ])('%j hides the value', text => hides(text));

  it.each([
    ['"names": ["a", "b"]', '"names": ["a", "b"]'],
    ['{"user": {"x": "y"}}', '{"user": {"x": "y"}}'],
    [`passwords:\n  - ${S}\nnext: b`, 'passwords:\n  <redacted>\nnext: b'],
    [`password: |\n  ${S}\nuser: bob`, 'password: |\n  <redacted>\nuser: bob'],
    [`  password: |\n    ${S}\n  user: bob`, '  password: |\n    <redacted>\n  user: bob'],
    [`{"password": {"x": "${S}"}, "user": "bob"}`, '{"password": <redacted>, "user": "bob"}'],
    [`password=(${S}) for bob`, 'password=<redacted> for bob'],
  ])('the container ends the value: %j becomes %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });
});

describe('markup: namespaced names, CDATA, child elements, name attributes, label and value cells', () => {
  it.each([
    `<wsse:Password>${S}</wsse:Password>`,
    `<wsse:Password Type="PasswordText">${S}</wsse:Password>`,
    `<ns:password>${S}</ns:password>`,
    `<password><![CDATA[${S} ${K}]]></password>`,
    `<password><![CDATA[a<${S}]]></password>`,
    `<password><value>${S}</value></password>`,
    `<password>ab<${S}</password>`,
    `<param name="password">${S}</param>`,
    `<entry key="password">${S}</entry>`,
    `<string name="api_key">${S}</string>`,
    `<td>password</td><td>${S}</td>`,
    `<th>Password</th> <td>${S}</td>`,
    `<key>password</key>\n<string>${S}</string>`,
    `<dt>API key</dt><dd>${S}</dd>`,
  ])('%j hides the value', text => hides(text));

  it.each([
    '<param name="region">eu</param>',
    '<td>user</td><td>bob</td>',
    '<ns:name>bob</ns:name>',
    '<key>region</key><string>eu</string>',
    '<password/> <name>bob</name>',
    '<b>password</b> reset for bob',
  ])('%j stays as it is', text => keeps(text));

  it.each([
    [`<password><value>${S}</value></password> <user>bob</user>`, '<password><redacted></password> <user>bob</user>'],
    [`<td>password</td><td>${S}</td><td>bob</td>`, '<td>password</td><td><redacted></td><td>bob</td>'],
  ])('the element ends at its closing tag: %j becomes %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });
});

describe('named fields: other fields between, the other order, markup attributes, Terraform', () => {
  it.each([
    `{"name":"password","type":"string","value":"${S}"}`,
    `{"value":"${S}","name":"password"}`,
    `<input name="password" type="text" value="${S}">`,
    `name=password; value=${S}`,
    `{"key":"password","val":"${S}"}`,
    `variable "password" { default = "${S}" }`,
    `variable "db_password" {\n  type = string\n  default = "${S}"\n}`,
    `- name: DB_PASSWORD\n  value: ${S}`,
  ])('%j hides the value', text => hides(text));

  it.each([
    '{"name":"region","type":"string","value":"eu"}',
    '{"value":"eu","name":"region"}',
    '<input name="user" type="text" value="bob">',
    'variable "region" { default = "eu" }',
    '{"name":"password","type":"string","required":true}',
  ])('%j stays as it is', text => keeps(text));

  it('a named credential field does not take the value of the next field', () => {
    expect(redactText(`- name: DB_PASSWORD\n  value: ${S}\n- name: REGION\n  value: eu`)).toBe(
      '- name: DB_PASSWORD\n  value: <redacted>\n- name: REGION\n  value: eu',
    );
    expect(redactText(`[{"name":"region","value":"eu"},{"value":"${S}","name":"token"}]`)).toBe(
      '[{"name":"region","value":"eu"},{"value":<redacted>,"name":"token"}]',
    );
  });
});

describe('encoded separators and quotes, more quote characters', () => {
  it.each([
    `password&#X3D;${S}`,
    `password&#061;${S}`,
    `password&#x003d;${S}`,
    `password&#61${S}`,
    `password\\x3d${S}`,
    `password\\u003d${S}`,
    `password%253D${S}`,
    `x=a%253Dpassword%253D${S}`,
    `a%3D%5Bpin%5D=${S}`,
    `password%20=%20${S}`,
    `%22password%22%3A%22${S}%22`,
    `&quot;password&quot;:&quot;${S} ${K}&quot;`,
    `&#34;password&#34;:&#34;${S} ${K}&#34;`,
    `password=′${S} ${K}′`,
    `password=´${S} ${K}´`,
    `password=‟${S} ${K}”`,
    `password=‛${S} ${K}’`,
    `password=〝${S} ${K}〞`,
    `password=❝${S} ${K}❞`,
  ])('%j hides the value', text => hides(text));

  it.each(['a&#61;b', 'x%3Dy', 'note: ′quoted′', '&quot;user&quot;:&quot;bob smith&quot;', 'q=a%253Db'])(
    '%j stays as it is',
    text => keeps(text),
  );
});

describe('authentication schemes: encoded or invisible blank, a list, more schemes, a quoted word in a pair', () => {
  it.each([
    `Bearer%20${S}`,
    `Bearer+${S}`,
    `"Bearer", "${S}"`,
    `Bearer\u200B${S}`,
    `AWS AKIDEXAMPLE:${S}`,
    `Mac id="${S}", ts="1", mac="${K}"`,
    `MAC kid="${S}", ts="1", mac="${K}"`,
    `Key ${S}9`,
    `Splunk ${S}`,
    `token: Basic "${S} ${K}"`,
    `token=Bearer Bearer ${S}`,
    `secret = Bearer: ${S}`,
    `token: Bearer\n"a ${S}"`,
    `Bearer abcdefghijklmnopqrstuvwxyz`.replace('abcdefghijklmnopqrstuvwxyz', `${S.toLowerCase()}abcdefghijklmnop`),
  ])('%j hides the value', text => {
    expect(redactText(text)).not.toMatch(/Zq7xW|zq7xw|Kk9v/);
  });

  it.each([
    'AWS region eu-west-1',
    'Mac address 00:11:22:33:44:55',
    'Key rotated',
    'Splunk index main',
    'schemes: ["Basic", "Bearer"]',
  ])('%j stays as it is', text => keeps(text));

  // Any word after a scheme word is hidden, a plain one too, as on master (operator decision
  // `redaction.over-redaction`): a credential can be a plain word (`Bearer hunter`).
  it.each([
    ['Basic plan', 'Basic <redacted>'],
    ['Bearer token expired', 'Bearer <redacted>'],
    ['Bearer token is invalid for user bob', 'Bearer <redacted> is invalid for user bob'],
    ['Hawk eye', 'Hawk <redacted>'],
    ['ApiKey missing', 'ApiKey <redacted>'],
    ['OAuth 2.0 client not found', 'OAuth <redacted> client not found'],
    ['token: Bearer\n\n\nNext paragraph', 'token: <redacted> paragraph'],
  ])('a plain word after a scheme word is hidden, as on master: %j', (text, out) => {
    expect(redactText(text)).toBe(out);
  });

  it.each([
    `Bearer hunter`, `Token abcdefgh`, `ApiKey changeme`, `Basic Passw`, `Bearer changeme\nx`, `token: Bearer\nhunter`,
    `Bearer token\n{${S}`, `token token\n>${S}`, `pin:Bearer; cookie, ${S}`,
  ])('%j hides the word after the scheme word', text => {
    expect(redactText(text)).not.toMatch(/Zq7xW|hunter|abcdefgh|changeme|Passw/);
  });
});

describe('key shapes: credential word first, version suffixes, more names', () => {
  const LEAK_KEYS = ['TOKEN_GITHUB', 'PASSWORD_DB', 'API_KEY_PROD', 'token_prod', 'password_for_db', 'SECRET_KEY_BASE',
    'token_v2', 'api_key_v2', 'password_2fa', 'id_token_hint', 'code_verifier', 'oauth_verifier', 'consumer_key', 'app_key',
    'privkey', 'priv_key', 'skey', 'PAT', 'GH_PAT', 'mnemonic', 'seed_phrase', 'Api   Key', 'mdp'];
  it.each(LEAK_KEYS)('%s=… hides the value, in text and in a value', key => {
    hides(`${key}=${S}`);
    hides(`${key}: ${S}`);
    expect(redactValue({ [key]: S })).toEqual({ [key]: '<redacted>' });
  });

  const NOT_KEYS = ['TOKEN_TTL', 'token_url', 'tokenUrl', 'password_policy', 'secret_name', 'session_timeout', 'token_expiry',
    'api_key_name', 'password_length', 'tokenizer', 'secret_version', 'auth_provider',
    'token_endpoint', 'token_type', 'sessionCount', 'password_min_length'];
  it.each(NOT_KEYS)('%s is not a credential key', key => {
    expect(isCredentialKey(key)).toBe(false);
  });

  it.each([
    'TOKEN_TTL=3600',
    'password_policy=strict',
    'session_timeout=30',
    'api_key_name: ci',
    'max_tokens: 100',
    'token_type: Bearer',
  ])('%j stays as it is', text => keeps(text));

  // A key is never ruled out by a count word or an ordinary word ending with a credential name: master hides these, and
  // only the value can tell a count (isCount). Operator decision `redaction.over-redaction`.
  it.each([
    `max_token: ${S}`, `MAX_PASSWORD=${S}`, `total_secret: "${S}"`, `<minPassword>${S}</minPassword>`, `number_pin: ${S}`,
    `max_tokens: ${S}`, `total_tokens=${S}`, `lowpass: ${S}`, `visas: ${S}`,
  ])('a count word or an ordinary-looking word before a credential name keeps the value hidden: %j', text => hides(text));

  it('redactValue hides a string under a count-like key', () => {
    expect(redactValue({ total_secret: S, max_token: S, max_tokens: S })).toEqual({
      total_secret: '<redacted>',
      max_token: '<redacted>',
      max_tokens: '<redacted>',
    });
  });
});

describe('command lines: user and password flags', () => {
  it.each([
    `curl -u bob:${S} https://example.com`,
    `curl --user bob:${S}`,
    `curl --proxy-user bob:${S} x`,
    `sshpass -p ${S} ssh host`,
    `sshpass ${'-p'}'${S} ${K}' ssh host`,
  ])('%j hides the value', text => hides(text));

  it.each([
    'curl -u bob https://example.com',
    'docker run --user 1000:1000 img',
    'docker run -u 1000:1000 img',
    'docker run -u root img',
    'grep -p x',
  ])('%j stays as it is', text => keeps(text));
});

describe('a value never swallows the next credential key', () => {
  it.each([
    `secret -> x1,api_key "${S}"`,
    `sid=>credential= ""}Basics ${S}`,
    `sid=>TOKEN: "",auth ${S}`,
    `token=>apikey: ""}session ${S}`,
    `a%3Dpw=pw ${S}`,
    `token ="pw": "",pw ${S}`,
    `password token ${S}`,
    `api_key = {a }["token is “${S}"`,
    `pw: {"a": "b"}'"password, ${S}`,
    `--sid x1,(password ->  ${S}" }`,
    `{api_key, “1”--session, '${S}"`,
    `pass|\\"apass:abcx.session=>'<api_key is \\"${S}";`,
    `password:(Bearer&x=1<auth>DB_PASSWORD=>[ ${S}}`,
    `["DB_PASSWORD=><${S}authorization (1 staple"`,
    `token = Bearer bob","<secret> ${S}`,
  ])('%j hides the value', text => hides(text));

  it.each([
    ['auth: {"a": "b"}, "password, then retry"', 'auth: <redacted>, "password, then retry"'],
    ['token=["x"]password is required', 'token=<redacted> is required'],
    ['pw: x1,(password -> reset', 'pw: <redacted> -> reset'],
    ['--token (Basic', '--token <redacted>'],
  ])('a key glued at the end of a value, without a secret after it, stays in the value: %j becomes %j', (text, out) => {
    expect(redactText(text)).toBe(out);
  });
});

describe('a scheme word at a line end before a credential key, an element, or a quoted credential', () => {
  it.each([
    `token: Bearer\npassword ${S}`,
    `auth=Basic\n--password ${S}`,
    `pw:Basic\npw ${S}`,
    `sid='Bearer \npw ${S}`,
    `pw 'token \npw ${S}`,
    `sid='Bearer \n--pw ${S}`,
    `pw "Bearer \npin\t${S}`,
    `pin|"Bearer \n<token>\n${S}`,
    `token: Bearer\npassword: ${S}`,
    `pass: \n\tsession, x.Bearer\n${S} x`,
  ])('%j hides the value', text => hides(text));
});

describe('a pair value that opens a credential element', () => {
  it.each([
    `password:\n<secret>\n  ${S}\n</secret>`,
    `pw:<auth> ${S}`,
    `token <secret> ${S}`,
    `sid=<.Basic> ${S}`,
    `pin=<pin.>\n${S}`,
    `pw: <secret >${S}`,
    `token "<secret>" ${S}`,
  ])('%j hides the value', text => hides(text));
});

describe('a credential element whose text ends with a scheme word', () => {
  it.each([
    `<pw a="1" b="2">token\n'<${S}`,
    `<secret ""Bearer\n"<${S}`,
    `<pw q7xW token\n'<${S}`,
    `<pw>token\n'<${S}`,
  ])('%j hides the value', text => hides(text));
});

describe('an empty quoted value glued to more text', () => {
  it.each([`pin=“”>${S}`, `apikey=“”>${S}`, `pin="">${S}`])('%j hides the value', text => hides(text));

  it.each([
    '{"pin":"","user":"bob"}',
    '<input pin=""> <b>x</b>',
  ])('an empty value followed by a delimiter holds nothing: %j stays as it is', text => keeps(text));
});

describe('ordinary log text that holds no secret stays readable', () => {
  it.each([
    'Secret [projects/p1/secrets/s] not found',
    'max_tokens: 100',
    'max_tokens: 4096',
    'prompt_tokens=12',
    'prompt_tokens: 99999',
    'sessions: 3 active',
    'backup codes: 10 remaining',
    '{"usage":{"prompt_tokens":12,"completion_tokens":40}}',
  ])('%j stays as it is', text => keeps(text));

  it.each([
    `password: aa/${S}`,
    `secret: projects/${S}`,
    `token: projects/p/secrets/s/versions/${S}`,
    `KMS key: projects/p/locations/l/keyRings/r/cryptoKeys/${S}`,
    `backup codes: 12345678`,
    `recovery_codes=123456`,
    `pins: 1234`,
    `passwords: 123456`,
    `secrets=4242`,
    `credentials: 1234`,
    `api_keys=123456`,
    `{"tokens":123456}`,
    `tokens: 123456`,
    `prompt_tokens: 123456`,
    `otp_tokens: 12`,
    `tokens:2,${S}`,
  ])('a value that only looks like a resource name or a count is still hidden: %j', text => {
    expect(redactText(text)).not.toMatch(/Zq7xW|12345678|123456|4242|1234|: 12$/);
  });

  it('a backup code count has at most 2 digits: a longer number is a code', () => {
    expect(redactText('backup codes: 123')).toBe('backup codes: <redacted>');
    expect(redactText('recovery codes: 999')).toBe('recovery codes: <redacted>');
  });

  it('a resource name under a credential key is hidden, as on master (the value decides nothing there)', () => {
    expect(redactText('secret: projects/p1/secrets/db-1')).toBe('secret: <redacted>');
    expect(redactText('KMS key: projects/p/locations/l/keyRings/r/cryptoKeys/k')).toBe('KMS key: <redacted>');
  });

  it('redactValue keeps a count only under `tokens`, `sessions` or backup `codes`, and hides a string there', () => {
    expect(redactValue({ prompt_tokens: 12, sessions: 3, max_tokens: 4096, tokens: 'abc' })).toEqual({
      prompt_tokens: 12,
      sessions: 3,
      max_tokens: 4096,
      tokens: '<redacted>',
    });
    expect(redactValue({ passwords: 123456, credentials: 4242, otp_tokens: 123456, tokens: 123456 })).toEqual({
      passwords: '<redacted>',
      credentials: '<redacted>',
      otp_tokens: '<redacted>',
      tokens: '<redacted>',
    });
  });
});

describe('round 2: values master hid stay hidden (review of 7023cf6)', () => {
  // A `#` right after a blank is a comment only when an indented block follows; otherwise it starts the value.
  it.each([
    `password: #${S}`, `password = #${S}!`, `PASSWORD: #${S} # prod`, `password:\t#${S}`, `"password": #${S}`,
    `export PASSWORD= #${S}`, `password: #${S} next`,
  ])('a value that starts with `#` after a blank: %j', text => hides(text));

  it('a comment followed by a block under the key still reads the block', () => {
    expect(redactText(`password: # prod\n  ${S}`)).not.toContain(S);
  });

  // The separators added by #46 start a key glued to the text before them.
  it.each([`resp<-password: ${S}`, `x <-token=${S}`, `s<-pass%3D${S}`, `a\\x3dtoken:${S}`])(
    'a key right after `<-` or an encoded `=`: %j',
    text => hides(text),
  );

  // A value that is itself a credential name is a prose key: it takes the word after it, and so on.
  it.each([
    `pass<-pw2 ${S}`, `cred+=token— ${S}`, `pass[]=3Token ${S}`, `key=secret—val:pw ${S}`, `pw=& pass hash ${S}`,
    `pass[]=backup code ${S}`, `pw%3Dsid >auth ${S}`, `pw:pin x"secret ${S}`, `pw=sid >auth ${S}`, `token=pw is ${S}`,
    `secret=[Bearer" name:Basic ${S}`, `sid:[ "session "] ${S}`, `pin:Bearer& pass, ${S}`, `sid=pw token"- ${S}`,
    `pw:Bearer" 6cookie ${S}`, `apikey=Bearer token} ${S}`, `token%3DBearer Basic} ${S}`, `pass 3Token ${S}`,
    `Bearer 3cookie ${S}`,
  ])('a credential name as a value takes the word after it: %j', text => hides(text));

  it.each([
    ['token=["x"]password is required', 'token=<redacted> is required'],
    ['pw: x1,(password -> reset', 'pw: <redacted> -> reset'],
    [`auth: user=bob password=${S}`, 'auth: <redacted> password=<redacted>'],
    ['sid=\nBasic 1 x', 'sid=\n<redacted> x'],
  ])('a credential name as a value takes only a secret-shaped word after `is` or an arrow: %j', (text, out) => {
    expect(redactText(text)).toBe(out);
  });

  // Text glued after a bracketed value goes on with the value, unless it only closes.
  it.each([`secret=[]}${S}`, `auth:{},${S}`, `sid:{}]${S}`, `auth:{};${S}`])('%j', text => hides(text));

  // A credential element inside a value that the element rule cannot read: the value takes its text (fails closed).
  it.each([
    `session:{ }<auth> ${S}<`, `pass:pass }<auth>\n${S}`, `password: ab<auth>\n${S}`, `pin%3D}<secret><${S}`, `pass:c<token>cookie:"" Bearer\n${S}`,
  ])('a value that runs into an unreadable credential element: %j', text => hides(text));

  // The `sshpass -p` and `-u user:password` rules read the value as a pair rule does.
  it.each([`sshpass -pass ${S}`, `sshpass -p Bearer ${S}`, `-u ":Bearer ${S}`, `-u token:" ${S}`, `sshpass ${'-p'}'a ${S}'`])(
    '%j',
    text => hides(text),
  );

  it.each([
    [`password: &quot;a ${S}&quot;`, 'an encoded quote opens a quoted part, read whole'],
    [`pass=%22 ${S}`, 'an encoded quote left open runs to the line end'],
    [`secret%3A%22 ${S}`, 'an encoded quote left open runs to the line end'],
    [`password x1,api_key ${S}`, 'a key after a comma in a prose value is read on its own'],
    [`Bearer &token l =${S}`, 'a key after `&` in a prose value is read on its own'],
  ])('%j: %s', text => hides(text));
});

describe('cost bounds', () => {
  // Growth from n to 4n characters, not an absolute budget (timing.testUtils.ts): a shared runner slows both sizes
  // alike, a quadratic rule is sixteen times slower on the larger input.
  it('redactValue: a long object key is not read by the key check, its value is hidden (fails closed)', () => {
    const key = (n: number) => `${'1'.repeat(n)}a`;
    const run = (k: string) => redactValue({ [k]: 'x', ok: 'y' });
    expect(growth(key, run, 25_000)).toBeLessThan(LINEAR_GROWTH_MAX);
    expect(run(key(100_000))).toEqual({ [key(100_000)]: '<redacted>', ok: 'y' });
  });

  it.each([
    ['a key of a long digit run', (n: number) => `${fill('1', n - 3)}a=x`],
    ['prose keys each followed by a comma', (n: number) => fill('pw,\u0301', n)],
    ['prose keys each followed by a comma, no mark', (n: number) => fill('pw,', n)],
    ['keys whose value is a scheme word', (n: number) => fill('token = ', n)],
    ['keys each followed by a comment', (n: number) => fill('password: # ', n)],
    ['keys glued after quoted values', (n: number) => fill('pw "a"token ', n)],
  ])('%s: linear from 1024 to the 4096 characters of the input cut', (_name, shape) => {
    expect(growth(shape, text => redactText(text), 1024)).toBeLessThan(LINEAR_GROWTH_MAX);
  });

  it('isCredentialKey on a 100,000-character key of digits stays linear', () => {
    expect(growth(n => `pw${'1'.repeat(n)}x`, key => isCredentialKey(key), 25_000)).toBeLessThan(LINEAR_GROWTH_MAX);
  });
});

describe('the count rule decides on the whole value (#60)', () => {
  // A count is kept readable only when nothing but closers follows the number: any other character glued after it
  // makes the number the start of a longer value, hidden whole as on master.
  it.each([
    [';', `prompt_tokens=40;${S}`],
    ['&', `sessions=7&${S}`],
    [')', `max_tokens: 512)${S}`],
    ['}', `sessions: 2}${S}`],
    [']', `tokens=64]${S}`],
  ])('a number followed by %j and more text is hidden whole: %j', (_delimiter, text) => hides(text));

  it.each([
    ['a list of short numbers after ;', 'tokens: 2048;9731'],
    ['a list of short numbers after &', 'sessions=31&9731'],
    ['an encoded separator, then &', 'tokens%3D12&9731'],
  ])('%s: %j is hidden whole', (_name, text) => {
    expect(redactText(text)).not.toContain('9731');
  });

  it.each([
    '(max_tokens: 4096)',
    '[sessions: 3]',
    '{"usage":{"total_tokens":12}}',
    '{"usage":{"prompt_tokens":12},"model":"m"}',
    'max_tokens: 4096, temperature 0',
    'sessions: 3) closed',
  ])('a count followed only by closers stays as it is: %j', text => keeps(text));

  it('redactValue keeps a number but hides a string glued to one', () => {
    expect(redactValue({ tokens: '12;x9', sessions: '3)', max_tokens: 12 })).toEqual({
      tokens: '<redacted>',
      sessions: '<redacted>',
      max_tokens: 12,
    });
  });
});

describe('a plural key with a sensitive qualifier stays hidden, whatever the digits (#60)', () => {
  // The qualifier words of the `…code` names (LONG_NAME): a short number under such a key is a code, not a count.
  const FAMILIES = [
    ['sms', 'sms_tokens'],
    ['verification', 'verification_tokens'],
    ['security', 'securityTokens'],
    ['reset', 'reset tokens'],
    ['access', 'access_tokens'],
    ['login', 'login-tokens'],
    ['signin', 'signin_tokens'],
    ['sign in', 'sign_in_tokens'],
    ['confirmation', 'confirmation_sessions'],
    ['recovery', 'recovery_tokens'],
    ['backup', 'backup_sessions'],
  ];

  it.each(FAMILIES)('%s: a 4-digit and a 2-digit value are hidden in text', (_family, key) => {
    expect(redactText(`${key}=3817`)).toBe(`${key}=<redacted>`);
    expect(redactText(`${key}: 27`)).toBe(`${key}: <redacted>`);
  });

  it.each(FAMILIES)('%s: a number and a numeric string are hidden by redactValue', (_family, key) => {
    expect(redactValue({ [key]: 3817 })).toEqual({ [key]: '<redacted>' });
    expect(redactValue({ [key]: '27' })).toEqual({ [key]: '<redacted>' });
  });

  it('a backup code count of at most 2 digits is still a count', () => {
    expect(redactText('backup codes: 10 remaining')).toBe('backup codes: 10 remaining');
    expect(redactValue({ recovery_codes: 8 })).toEqual({ recovery_codes: 8 });
  });

  it('a qualifier word before backup codes hides the count', () => {
    expect(redactText('sms backup codes: 10')).toBe('sms backup codes: <redacted>');
  });
});

describe('round 2 of #60: a comma after a count is followed by a member name, or the value goes on', () => {
  // Compact JSON keeps a count when the next member starts (`,"name":`); a comma then a quote and anything else makes
  // the number the start of a longer value, hidden whole as on master.
  it.each([
    `prompt_tokens: 40,"${S}"`,
    `sessions: 3,'${S}`,
    `max_tokens: 64}},"${S}`,
    `{"tokens":7,"${S}"}`,
    `{"tokens":7,"${S} x":1}`,
    `{'tokens':7,'${S}'}`,
  ])('%j hides what follows the comma', text => hides(text));

  it.each([
    '{"usage":{"prompt_tokens":12,"completion_tokens":40}}',
    '{"usage":{"prompt_tokens":12},"model":"m"}',
    "{'max_tokens': 256, 'temperature': 0}",
    '{\\"max_tokens\\":256,\\"stream\\":true}',
    'max_tokens: 4096, temperature 0',
  ])('a count followed by the next member stays as it is: %j', text => keeps(text));
});

describe('round 2 of #60: a qualifier is read in every form the key check reads', () => {
  it.each([
    ['a trailing digit', 'sms2_tokens'],
    ['a trailing digit, upper case', 'RESET2_TOKENS'],
    ['a plural', 'logins_tokens'],
    ['a plural, long word', 'verifications_sessions'],
    ['glued after another word', 'appsms_tokens'],
    ['glued, camelCase', 'QResetTokens'],
    ['camelCase with a digit', 'login2Tokens'],
  ])('%s (%s): a short number is hidden, in text and in a value', (_form, key) => {
    expect(redactText(`${key}: 3817`)).toBe(`${key}: <redacted>`);
    expect(redactText(`${key}=27`)).toBe(`${key}=<redacted>`);
    expect(redactValue({ [key]: 3817 })).toEqual({ [key]: '<redacted>' });
  });

  it.each([
    ['a slash', 'sms/tokens'],
    ['a colon', 'reset:tokens'],
    ['a slash, plural qualifier', 'logins/sessions'],
  ])('a qualifier joined by %s (%s) still qualifies the key', (_sep, key) => {
    expect(redactText(`${key}: 3817`)).not.toContain('3817');
    expect(redactText(`${key}=27`)).not.toMatch(/=27$/);
  });

  it.each(['verify_tokens: 4821', 'user_sessions=4821', 'prompt_tokens: 12', 'cached/tokens: 64', 'model:tokens=12'])(
    'a word outside the list leaves the count as it is: %j',
    text => keeps(text),
  );
});

describe('#64: a qualifier word reaches the key through any joiner, not only a slash or a colon', () => {
  const JOINERS = ['/', ':', '|', '>', ',', '+', '@', ';', '~', '#', '&', '\\', '::', '//', '/ ', ': ', '"/', '"|'];
  it.each(JOINERS)('sms%sjoined to tokens: a short number is hidden in text', joiner => {
    for (const sep of [': ', '=']) {
      const text = `sms${joiner}tokens${sep}4821`;
      expect([text, redactText(text)]).toEqual([text, expect.not.stringContaining('4821')]);
    }
    expect(redactText(`x sms${joiner}sessions: 12 y`)).not.toContain('12');
    expect(redactText(`sms${joiner}sessions: 12 y`)).not.toContain('12');
  });

  it.each(JOINERS)('the same joiner without a qualifier word keeps the count: %j', joiner => {
    keeps(`cached${joiner}tokens: 64`);
  });

  it('a qualifier word further back still counts, through several joiners (four words at most)', () => {
    for (const text of ['a/sms/tokens: 4821', 'sms/x/tokens: 4821', 'sms|x>y+tokens: 4821', 'sms/a/b/c/tokens: 4821']) {
      expect([text, redactText(text)]).toEqual([text, expect.not.stringContaining('4821')]);
    }
    // Five words back is past the bound: read as the key alone (the number is a count).
    keeps('sms/a/b/c/d/tokens: 4821');
  });

  it('a credential word joined before the key hides the count as well', () => {
    expect(redactText('password|tokens: 12')).not.toContain('12');
  });

  it.each([
    'prompt_tokens: 12, completion_tokens: 40, total_tokens: 52',
    'tokens: 12, sessions: 3',
    'step: access, tokens: 12',
    'cached_tokens: 5, tokens: 12',
    'event=login; sessions=3',
    'type=access& tokens=3',
    'login: alice, sessions: 3',
    'reset_count: 2, tokens: 12',
    '12, tokens: 5',
    '12/tokens: 5',
    '12|sessions: 5',
  ])('a comma, semicolon or ampersand followed by a blank separates fields, and a number is a value: %j', text => {
    expect(redactText(text)).toBe(text);
  });

  it('a comma, a semicolon or an ampersand glued to the key joins a qualifier', () => {
    for (const text of ['sms,tokens: 4821', 'sms;tokens: 4821', 'sms&tokens: 4821', 'x sms,,tokens=4821']) {
      expect([text, redactText(text)]).toEqual([text, expect.not.stringContaining('4821')]);
    }
  });

  it.each([
    '{"mode":"reset","tokens":12}',
    '{"mode": "sms", "tokens": 12}',
    '{"mode":"sms",\n"tokens":12}',
    'reset (tokens: 12)',
    'sms [tokens: 12]',
    'sms tokens-12',
  ])('members, quotes and brackets are not joiners: %j', text => {
    expect(redactText(text)).toBe(text);
  });

  it('a joined qualifier hides the count under redactValue strings too', () => {
    expect(redactValue({ note: 'sms|tokens: 4821' })).toEqual({ note: expect.not.stringContaining('4821') });
  });
});

describe('#69: full-width forms of the decided joiners are folded (NFKC) before the joiner walk', () => {
  // The same joiners as above, written with the full-width (and small-form) characters NFKC folds to them.
  const FULL_WIDTH = [
    '\uFF0F', // /
    '\uFF1A', // :
    '\uFF5C', // |
    '\uFF1E', // >
    '\uFF0B', // +
    '\uFF20', // @
    '\uFF5E', // ~
    '\uFF03', // #
    '\uFF3C', // \
    '\uFF0C', // ,
    '\uFF1B', // ;
    '\uFF06', // &
    '\uFF0F\uFF0F', // //
    '\uFF1A\uFF1A', // ::
    '\uFF0F ', // / then a blank
    '\uFE55', // small colon
    '\uFE5F', // small number sign
  ];
  it.each(FULL_WIDTH)('sms%jtokens: a short number is hidden, in text and in a value', joiner => {
    for (const sep of [': ', '=']) {
      const text = `sms${joiner}tokens${sep}4821`;
      expect([text, redactText(text)]).toEqual([text, expect.not.stringContaining('4821')]);
    }
    expect(redactText(`x sms${joiner}sessions: 12 y`)).not.toContain('12');
    expect(redactValue({ note: `sms${joiner}tokens: 4821` })).toEqual({ note: expect.not.stringContaining('4821') });
  });

  it.each(FULL_WIDTH)('the same joiner %j without a qualifier word keeps the count', joiner => {
    keeps(`cached${joiner}tokens: 64`);
  });

  it('a full-width comma then a blank still separates fields, as the ASCII one does', () => {
    keeps('login: alice\uFF0C sessions: 3');
    keeps('type=access\uFF06 tokens=3');
  });

  it('a surrogate pair or a character that NFKC would lengthen does not shift the words read back', () => {
    // `\u3300` folds to several characters: only a character that folds to one is replaced, so offsets stay true.
    const text = '\u3300 sms/tokens: 4821 \u{1D7D8}\u{1D7D8} cached/tokens: 64';
    expect(redactText(text)).not.toContain('4821');
    expect(redactText(text)).toContain('cached/tokens: 64');
  });
});

describe('#69: the fold reads joiners only; a word is tested as written', () => {
  // NFKC turns these characters of category `No` into one ASCII digit. They are not digits: the word they make is not
  // all-digit, so the walk goes on to the qualifier before it (as it does on master, where nothing is folded).
  it.each([
    'sms/\u2460/tokens: 4821',
    'sms/\u00B2/tokens: 4821',
    'sms|\u2083|sessions: 12',
    'reset:\u2464/sessions: 4821',
    'sms/\u00B9/tokens: 4821',
    'sms/\u2070/tokens: 4821',
    'sms/\u24EA/tokens: 4821',
    'sms/\u2089/tokens: 4821',
  ])('a word of digit-like characters is not a value: %j is hidden', text => {
    expect([text, redactText(text)]).toEqual([text, expect.not.stringMatching(/4821|: 12/)]);
  });

  it('a full-width qualifier word is not folded: the fold reads joiners only', () => {
    // Only a character that folds to a decided joiner is replaced; `\uFF53\uFF4D\uFF53` stays what it is, as on master.
    const text = '\uFF53\uFF4D\uFF53\uFF0Ftokens: 4821';
    expect(redactText(text)).toBe(redactAtMaster(text, Infinity));
  });
});

describe('#69: `!` and `^` are joiners (operator decision 2026-12-16)', () => {
  // `^` is a path-style joiner (like `~`, `#`, `@`): one or two, a blank allowed after. `!` follows `, ; &`: one or
  // two, glued to the key only, because `! ` ends a clause as `, ` separates fields.
  it.each([
    'sms^tokens', 'sms^^tokens', 'sms^ tokens', 'sms!tokens', 'sms!!tokens', 'sms\uFF3Etokens', 'sms\uFF01tokens',
    'sms\uFE15tokens', 'sms\uFE57\uFE57tokens', 'sms^/tokens', 'a^b!sms^tokens', '"sms"^tokens',
  ])('%s: a short number is hidden, in text and in a value', key => {
    for (const sep of [': ', '=']) {
      const text = `${key}${sep}4821`;
      expect([text, redactText(text)]).toEqual([text, expect.not.stringContaining('4821')]);
    }
    expect(redactText(`x ${key.replace('tokens', 'sessions')}: 12 y`)).not.toContain('12');
    expect(redactValue({ note: `${key}: 4821` })).toEqual({ note: expect.not.stringContaining('4821') });
  });

  it.each(['cached^tokens: 64', 'cached!tokens: 64', 'cached^ tokens: 64', 'cached\uFF3Etokens: 64'])(
    '%j: no qualifier word, the count is kept',
    text => keeps(text),
  );

  it('a blank after `!` separates fields, as a blank after a comma does', () => {
    keeps('login: alice! sessions: 3');
    keeps('type=access! tokens=3');
    keeps('Login! sessions: 3');
  });

  it('a blank before the joiner is not part of it', () => {
    keeps('sms ^tokens: 4821');
    keeps('sms !tokens: 4821');
  });

  it('the walk stops at an all-digit word, as for the other joiners', () => {
    keeps('sms^12^tokens: 4821');
    keeps('sms!7!tokens: 4821');
  });
});

describe('#69: `= ? * $ % <` do not join (operator decision 2026-12-16: frequent in logs, they would over-redact)', () => {
  // key=value, URL query, globs and markdown, shell variables, percent-encoding, HTML and comparisons.
  it.each(['=', '==', '?', '*', '**', '$', '%', '<', '<<'])('sms%stokens: 4821 keeps the count', joiner => {
    keeps(`sms${joiner}tokens: 4821`);
    keeps(`sms${joiner}sessions: 4821`);
  });

  it.each(['\uFF1D', '\uFF1F', '\uFF0A', '\uFF04', '\uFF05', '\uFF1C'])(
    'the full-width form %j of one of them does not join either',
    joiner => keeps(`sms${joiner}tokens: 4821`),
  );

  it('they stay unjoined in the shapes where they are frequent', () => {
    keeps('GET /v1/list?sms=1&tokens=4821');
    keeps('cost=sms*tokens: 4821');
    keeps('rate<tokens: 4821');
  });
});

describe('#69: the joiner walk stops at an all-digit word', () => {
  // `sms/12/tokens: 4821` is shown on purpose (operator decision `redaction.count-rule`: an all-digit word is a value,
  // not a word of the key): the qualifier `sms` sits past it and stays unjoined.
  it.each([
    'sms/12/tokens: 4821',
    'sms|12>tokens: 4821',
    'sms,7;tokens=4821',
    'reset:5/sessions: 4821',
    'sms/\uFF11\uFF12/tokens: 4821', // full-width digits are digits (\p{Nd})
    'sms\uFF0F12\uFF0Ftokens: 4821',
  ])('a qualifier past an all-digit word is not joined: %j', text => {
    keeps(text);
  });

  it('a qualifier before a word that is not all digits is still joined', () => {
    for (const text of ['sms/12a/tokens: 4821', 'sms/1.5/tokens: 4821', 'sms/x12/tokens: 4821']) {
      expect([text, redactText(text)]).toEqual([text, expect.not.stringContaining('4821')]);
    }
  });
});

describe('#64: a count followed by a comma, a blank and a quoted word', () => {
  // The one follower form without a test (a surviving mutant of the review of #63): a comma then a blank then a quote
  // is not the next member of an object, so the number is read as the start of a longer value and replaced (with the
  // comma that follows it), and the quoted word is left to its own rule (the same output as on master).
  it.each([
    [`tokens: 12, '${S}'`, `tokens: <redacted> '${S}'`],
    [`{"tokens": 12, "${S}"}`, `{"tokens": <redacted> "${S}"}`],
    [`tokens: 12,\n"${S}"`, `tokens: <redacted>\n"${S}"`],
  ])('%j becomes %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });
  it('a comma, a blank and an unquoted word keeps the count', () => {
    expect(redactText(`tokens: 12, ${S}`)).toBe(`tokens: 12, ${S}`);
  });
});
