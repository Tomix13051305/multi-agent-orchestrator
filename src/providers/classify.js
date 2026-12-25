/** Classify a completed provider process without performing I/O. */
export function classify({ code, stdout = '', stderr = '', timedOut = false }) {
  if (timedOut) return 'timeout';
  const output = String(stdout);
  const text = `${stdout}\n${stderr}`;
  if (code === 0 && output.trim()) {
    return output.length < 400 && /usage limit|quota (exceeded|reached)|RESOURCE_EXHAUSTED/i.test(output) ? 'limit' : 'ok';
  }
  // A model this account cannot use is a configuration error, not an exhausted limit.
  if (/not supported when using Codex with a ChatGPT account/i.test(text)) return 'error';
  if (/usage limit|rate.limit|quota|limit reached|too many requests|\b429\b/i.test(text)) return 'limit';
  if (/authentication required|not logged|not signed in|unauthorized|\b401\b|oauth|sign in/i.test(text) && code !== 0) return 'auth';
  if (/auto-denied|headless mode cannot prompt|approval request failed|Permission denied for|EPERM/i.test(text) && !output.trim()) return 'denied';
  if (/workspace routing discovery|error sending request|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|connection reset/i.test(text) && code !== 0) return 'network';
  return 'error';
}
