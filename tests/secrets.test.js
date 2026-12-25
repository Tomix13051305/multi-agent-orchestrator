import test from 'node:test';
import assert from 'node:assert/strict';
import { redact, scanSecrets } from '../src/security/secrets.js';
import { FAKE_AI_KEY, FAKE_AWS_KEY } from './helpers.js';

const random = 'q7Rk2mZx9LpT4vBn8Wc3';
const long = `${random}${random}`;
const SECRETS = {
  'aws-access-key': FAKE_AWS_KEY,
  'ai-provider-key': FAKE_AI_KEY,
  'github-token': ['ghp', long.slice(0, 36)].join('_'),
  'github-fine-grained-token': ['github', 'pat', long].join('_'),
  'gitlab-token': ['glpat', random].join('-'),
  'slack-token': ['xoxb', '123456789012', random].join('-'),
  'slack-webhook': `https://hooks.slack.com/${'services'}/T0AB12CD3/B0EF45GH6/${random}`,
  'google-api-key': `AI${'za'}${long.slice(0, 35)}`,
  'npm-token': ['npm', long.slice(0, 36)].join('_'),
  'stripe-live-key': ['sk', 'live', random].join('_'),
  'telegram-bot-token': `123456789:${'AA'}${long.slice(0, 33)}`,
  jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', long].join('.'),
  'private-key': `-----BEGIN RSA ${'PRIVATE'} KEY-----\n${long}\n-----END RSA ${'PRIVATE'} KEY-----`,
  'url-credentials': `postgres://admin:${random}@db.example.com/app`,
  'bearer-token': `Authorization: Bearer ${long}`,
  'credential-assignment': `DB_PASSWORD="${random}"`
};

for (const [rule, value] of Object.entries(SECRETS)) {
  test(`finds and redacts: ${rule}`, () => {
    const text = `line one\nprefix ${value} suffix`;
    const findings = scanSecrets(text);
    assert.deepEqual(findings.map(({ rule: found, line }) => [found, line]), [[rule, 2]]);
    assert.ok(!JSON.stringify(findings).includes(random));
    const clean = redact(text);
    assert.match(clean, /^line one\nprefix .*\[REDACTED:/s);
    assert.match(clean, / suffix$/);
    assert.deepEqual(scanSecrets(clean), []);
  });
}

test('placeholders, code references and prose are not secrets', () => {
  const harmless = [
    'password = "changeme"', 'API_KEY=<your-token>', 'token: process.env.GITHUB_TOKEN', 'secret = os.environ["SECRET"]', 'const token = await getAccessToken(user1, scope2);',
    'password: string', 'The token: it is used for the login page.', 'api_key: ${API_KEY}', 'postgres://user:password@localhost/db', 'password = "correct horse battery staple"',
    'tokenCount: 1234567890', 'secretName: my-app-credentials', 'https://example.com/a?token=abc', 'const password = generatePassword();', 'npm_config_registry', 'sk-learn is a library'
  ];
  for (const text of harmless) assert.deepEqual(scanSecrets(text), [], text);
});

test('the same secret has the same fingerprint', () => {
  const [first, second] = scanSecrets(`${FAKE_AWS_KEY}\n${FAKE_AWS_KEY}`);
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(second.line, 2);
});

test('large hostile inputs are scanned in linear time', () => {
  for (const chunk of ['a', 'token=', 'eyJ', '-----BEGIN ', 'a_', 'x://a:', 'Bearer ', ' ']) {
    const started = performance.now();
    scanSecrets(chunk.repeat(Math.ceil(1_000_000 / chunk.length)));
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 30_000, `${JSON.stringify(chunk)} took ${elapsed.toFixed(0)} ms`);
  }
});

const KEY = `${'PRIVATE'} KEY`;
const body = `MIIEpAIBAAKCAQEA${long}`;
const VARIANTS = {
  'an encrypted key with headers and Windows line endings': `-----BEGIN RSA ${KEY}-----\r\nProc-Type: 4,ENCRYPTED\r\nDEK-Info: AES-128-CBC,AB12\r\n\r\n${body}\r\n-----END RSA ${KEY}-----`,
  'a key without its end': `-----BEGIN ${KEY}-----\n${body}\n${body}`,
  'an AWS secret access key': `AWS_SECRET_ACCESS_KEY=${random}/${random}`,
  'a camel case name': `dbPassword: "${random}"`,
  'escaped JSON': `{\\"password\\":\\"${random}\\"}`,
  'a YAML block': `password: >-\r\n  ${random}\r\n`,
  'a TypeScript annotation': `const password: string = "${random}"`,
  'an escaped quote inside': `password = "ab1\\"${random}"`,
  'brackets in an .env value': `DB_PASSWORD=Xy7!k(Lm9#p;${random}`,
  'a very long quoted value': `token="${random.repeat(30)}"`,
  'a test prefix before a random value': `API_KEY="test-${random}"`,
  'a URL without a user': `redis://:${random}@db.example.com:6379/0`,
  'an @ inside a URL password': `postgres://admin:${random}@${random}@db.example.com/app`,
  'a token after an escaped line break': `"log:\\n${SECRETS['github-token']}"`,
  'a token after a colour code': `\x1b[32m${SECRETS['github-token']}\x1b[0m`,
  'a lower case bearer header': `authorization: bearer ${long}`
};
for (const [name, text] of Object.entries(VARIANTS)) {
  test(`finds and fully redacts ${name}`, () => {
    assert.equal(scanSecrets(text).length, 1);
    const clean = redact(text);
    for (const part of [random.slice(0, 9), random.slice(-6), 'MIIE', 'Xy7']) assert.ok(!clean.includes(part), clean);
  });
}

test('line numbers are right with Windows line endings and YAML blocks', () => {
  assert.equal(scanSecrets(`a\r\nb\r\nTOKEN=${random}\r\n`)[0].line, 3);
  assert.equal(scanSecrets(`password: |\n  ${random}`)[0].line, 2);
});

test('ordinary code is not reported', () => {
  for (const text of [
    `if (text.includes('-----BEGIN ${KEY}-----')) return;`, '<div class="sk-fading-circle-container-2">', '`postgres://${user}:${encodeURIComponent(pass)}@${host}`', 'f"postgres://{user}:{password}@{host}"',
    'PWD=/home/user1/project-2.1/x', 'token = response.data2.accessToken;', 'token=getToken(user1,x2);', 'xoxb-your-bot-token-here', `ghp_${'x'.repeat(36)}`, 'if (password === confirmPassword2) return;'
  ]) assert.deepEqual(scanSecrets(text), [], text);
});

test('nested and unclosed hostile inputs are scanned in linear time', () => {
  for (const chunk of ['-eyJ', `-----BEGIN ${KEY}-----\n`, 'token=/a', 'password:a.', 'token="{{', 'x://a:b@']) {
    const started = performance.now();
    scanSecrets(chunk.repeat(Math.ceil(1_000_000 / chunk.length)));
    assert.ok(performance.now() - started < 30_000, JSON.stringify(chunk));
  }
});

test('texts that are too long to scan are refused, not trusted', () => {
  const value = `token="${'aB3dE5gH7jK9'.repeat(330_000)}"`;
  assert.equal(scanSecrets(value).length, 1);
  assert.equal(scanSecrets('a'.repeat(4_000_001))[0].rule, 'too-long-to-scan');
  assert.equal(redact('a'.repeat(4_000_001)), '[REDACTED:too-long-to-scan]');
});
