const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(?:api[_-]?key|password|secret|token)\s*[:=]\s*["']?[A-Za-z0-9_\-/+=]{16,}/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/
];

/** Detect likely credentials in text that must not be returned by an agent. */
export function scanSecrets(text = '') {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text))
    ? { ok: false, details: 'Agent output contains a likely secret.' }
    : { ok: true };
}
