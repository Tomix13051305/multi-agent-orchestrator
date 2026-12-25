import { createHash } from 'node:crypto';

/** Values that look like assignments of credentials but are clearly documentation or code. */
const PLACEHOLDER = /^(?:<[^>]*>|\[REDACTED:[a-z-]+\]|\$\{?[A-Z_a-z][\w.]*\}?|%\w+%|x{4,}|\*{3,}|\.{3,}|(?:your|my|example|sample|dummy|fake|test|changeme|placeholder|redacted|insert|replace|todo|null|none|undefined|true|false)(?:[-_ ].*)?)$/i;
const CODE_REFERENCE = /^(?:process\.env|import\.meta|os\.environ|os\.getenv|config|options|settings|env|this|self|args|req|request|ctx|new|get|crypto|random)[.([]|^\$\(|^[A-Za-z_$][\w.$]*\((?:.*[),;(])?$|^(?:[A-Za-z_$]+\d{0,2}\??\.)+[A-Za-z_$]+\d{0,2}$/;
const TEMPLATE = /\$\{[^{}]*\}|\{\{[^{}]*\}\}|\{[A-Za-z_][\w.]*\}|%\([A-Za-z_]\w*\)s/g;
const FILE_PATH = /^(?:~|\.{1,2}|[A-Za-z]:)?(?:[\\/][\w.@ -]{1,40}){2,}[\\/]?$/;

/** A token may also follow an escaped line break, a terminal colour code or a URL escape. */
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrt]|\x1b\[[0-9;]{0,20}m|%[0-9A-Fa-f]{2}))`;
const token = (source) => new RegExp(START + source, 'g');
const notFiller = (value) => !/([xX0*.])\1{9}/.test(value);

const SECRET_NAME = String.raw`(?:(?:api|secret|access|account|private|encryption|signing|master)[_-]?key|secret|token|password|passwd|passphrase|pwd)`;
const TYPE_ANNOTATION = String.raw`(?:[ \t]{0,4}:[ \t]{0,4}&?[A-Za-z][A-Za-z.<>|[\] ]{0,30}(?==))?`;
const YAML_BLOCK = String.raw`(?:[|>][-+]?[ \t]{0,8}\r?\n[ \t]{1,40})?`;
const SECRET_VALUE = [
  String.raw`\\{1,3}"([^"\\\r\n]{6,})\\{1,3}"`,
  String.raw`"((?:[^"\\\r\n]|\\.){6,})"`,
  String.raw`'((?:[^'\\\r\n]|\\.){6,})'`,
  '`([^`\\r\\n]{6,})`',
  // In an .env line everything up to the next space belongs to the value.
  String.raw`(?<=^[ \t]{0,20}(?:(?:export|set|-)[ \t]{1,4})?[A-Za-z0-9_]{1,80}=)([^\s"'${'`'}]\S{7,})`,
  // The closing quote may be cut off.
  String.raw`["']?([^\s"'${'`'},;(){}[\]<>]{8,1000})`
].join('|');

/** Every pattern is linear: no nested quantifiers that can match the same text twice. `group` selects the sensitive part. */
const RULES = [
  { rule: 'private-key', regex: /-----BEGIN (?:[A-Z0-9]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----(?:(?:(?!-----)[\s\S]){0,100000}-?-----END (?:[A-Z0-9]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----|(?:(?:[\s"'+,>|#*]|\\[nr]){1,60}(?:[A-Za-z-]{1,30}: [^\r\n\\]{1,100}|[A-Za-z0-9+/=]{16,}))+)?/g, check: (value) => /[A-Za-z0-9+/=]{16}/.test(value.replace(/-----[^-]{1,80}-----/g, '')) },
  { rule: 'aws-access-key', regex: token('(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}(?![A-Za-z0-9])') },
  { rule: 'github-token', regex: token('gh[pousr]_[A-Za-z0-9]{36,}'), check: notFiller },
  { rule: 'github-fine-grained-token', regex: token('github_pat_[A-Za-z0-9_]{22,}'), check: notFiller },
  { rule: 'gitlab-token', regex: token(String.raw`gl(?:pat|dt|rt|ptt)-[A-Za-z0-9_-]{20,}(?:\.[a-z0-9]{2}\.[a-z0-9]{6,12})?`), check: notFiller },
  { rule: 'slack-token', regex: token('(?:xox[a-eoprs]|xapp)-[A-Za-z0-9-]{10,}'), check: (value) => /[0-9]/.test(value) && notFiller(value) },
  { rule: 'slack-webhook', regex: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g, check: notFiller },
  { rule: 'google-api-key', regex: token('AIza[A-Za-z0-9_-]{35}'), check: notFiller },
  { rule: 'ai-provider-key', regex: token('sk-(?:ant-|proj-|svcacct-|or-)?[A-Za-z0-9_-]{20,}'), check: providerKey },
  { rule: 'npm-token', regex: token('npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])'), check: notFiller },
  { rule: 'stripe-live-key', regex: token('[rs]k_live_[A-Za-z0-9]{16,}'), check: notFiller },
  { rule: 'telegram-bot-token', regex: token('[0-9]{8,10}:AA[A-Za-z0-9_-]{33}'), check: notFiller },
  // One start per run of token characters keeps this linear.
  { rule: 'jwt', regex: /(?:(?<![A-Za-z0-9_-])|(?<=\\[nrt]|\x1b\[[0-9;]{0,20}m|%[0-9A-Fa-f]{2}))eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g },
  // The password ends at the last @ before the path, because an unescaped @ inside it is common.
  { rule: 'url-credentials', regex: /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s:/?#@'"<>]{0,100}:([^\s/?#'"<>]{3,200})@/gi, group: true, check: (value) => value.replace(TEMPLATE, '').length >= 3 && !PLACEHOLDER.test(value) && !value.startsWith('$(') && !/^(?:password|pass|pwd|secret|token)$/i.test(value) },
  { rule: 'bearer-token', regex: /\bBearer[ \t]{1,4}([A-Za-z0-9._~+/-]{20,}={0,2})/gi, group: true, check: (value) => looksRandom(value, 3) },
  { rule: 'credential-assignment', regex: new RegExp(String.raw`${SECRET_NAME}\\{0,3}["']?${TYPE_ANNOTATION}[ \t]{0,8}(?:=>|[:?]=|={1,3}|:)[ \t]{0,8}${YAML_BLOCK}(?:[brfu@$]{1,2}(?=["']))?(?:${SECRET_VALUE})`, 'gim'), group: true, check: credentialValue }
];

function entropy(value) {
  const counts = new Map();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= (count / value.length) * Math.log2(count / value.length);
  return bits;
}

function looksRandom(value, minimum) {
  return entropy(value) >= minimum && /[0-9]/.test(value) && /[A-Za-z]/.test(value);
}

/** Class names such as sk-fading-circle-container-2 share the prefix of a key. */
function providerKey(value) {
  return notFiller(value) && looksRandom(value, 3) && ((/[A-Z]/.test(value) && /[a-z]/.test(value.slice(3))) || /[A-Za-z0-9]{20}/.test(value));
}

function credentialValue(raw, previous, next) {
  const value = raw.replace(TEMPLATE, '');
  if (value.length < 6 || CODE_REFERENCE.test(value) || FILE_PATH.test(value) || /^https?:\/\//i.test(value)) return false;
  // "test-" in front of a long random part does not make it an example.
  if (PLACEHOLDER.test(value) && !(/[A-Za-z0-9]{16}/.test(value) && looksRandom(value, 3.5))) return false;
  if (!/["'`]/.test(previous) && /^[A-Za-z_$]+\d{1,2}$/.test(value)) return false;
  if (next === '(' && /^[\w.$]+$/.test(value)) return false;
  // Prose and type annotations have spaces or no digits; real secrets are dense and mixed.
  if (/\s/.test(value)) return false;
  if (/^[a-z]+(?:[-_.][a-z]+)*$/i.test(value)) return false;
  return value.length >= 16 ? looksRandom(value, 2.8) : /[0-9]/.test(value) && /[A-Za-z]/.test(value) && /[^A-Za-z0-9]/.test(value) && entropy(value) >= 2.5;
}

/** Very long unbroken values exhaust the stack of the regex engine (seen at 8 MB), so longer texts are refused instead of trusted. */
const MAX_LENGTH = 4_000_000;

function* matches(text) {
  for (const { rule, regex, group, check } of RULES) {
    regex.lastIndex = 0;
    let rejectedUntil = 0;
    let retries = 0;
    for (let match = regex.exec(text); match; match = regex.exec(text)) {
      const value = group ? match.slice(1).find((part) => part !== undefined) : match[0];
      const start = match.index + match[0].lastIndexOf(value);
      const end = start + value.length;
      if (check && !check(value, text[start - 1], text[end])) {
        // The rejected value can itself contain an assignment. The number of retries inside one value keeps this linear.
        retries = start < rejectedUntil ? retries + 1 : 0;
        rejectedUntil = Math.max(rejectedUntil, end);
        regex.lastIndex = group && retries < 4 ? start : end;
        continue;
      }
      yield { rule, value, start, end };
    }
  }
}

/** Non-reversible short identifier, so the same secret can be recognised without storing it. */
function fingerprint(value) { return createHash('sha256').update(value).digest('hex').slice(0, 12); }

/**
 * Find likely credentials. Findings never contain the value itself.
 * @param {string} text
 * @returns {{rule: string, line: number, fingerprint: string}[]}
 */
export function scanSecrets(text = '') {
  const source = String(text);
  if (source.length > MAX_LENGTH) return [{ rule: 'too-long-to-scan', line: 1, fingerprint: fingerprint(source) }];
  const found = [...matches(source)].sort((a, b) => a.start - b.start);
  const findings = [];
  let line = 1;
  let position = 0;
  let coveredUntil = -1;
  for (const item of found) {
    if (item.start < coveredUntil) continue;
    coveredUntil = item.end;
    for (let next = source.indexOf('\n', position); next !== -1 && next < item.start; next = source.indexOf('\n', position)) { line += 1; position = next + 1; }
    findings.push({ rule: item.rule, line, fingerprint: fingerprint(item.value) });
  }
  return findings;
}

/** Replace every likely credential with a labelled marker. */
export function redact(text) {
  if (typeof text !== 'string' || !text) return text;
  if (text.length > MAX_LENGTH) return '[REDACTED:too-long-to-scan]';
  const ranges = [...matches(text)].sort((a, b) => a.start - b.start || b.end - a.end);
  let output = '';
  let position = 0;
  for (const { rule, start, end } of ranges) {
    if (start < position) {
      if (end > position) position = end;
      continue;
    }
    output += `${text.slice(position, start)}[REDACTED:${rule}]`;
    position = end;
  }
  return output + text.slice(position);
}

/** One-line summary that is safe to show and store. */
export function describeSecrets(findings, name = 'answer') {
  return findings.slice(0, 5).map(({ rule, line, file }) => `${rule} in ${file ?? name} line ${line}`).join('; ');
}
