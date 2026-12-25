import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig } from '../src/config.js';
import { parseResetTime, rankAgents } from '../src/router.js';

const config = resolveConfig();
const now = Date.parse('2030-05-01T12:00:00Z');
const order = (task, data = {}) => rankAgents(task, { config, now, ...data }).ranked.map(({ agent }) => agent);

test('preferences per task type decide while there are no statistics', () => {
  assert.deepEqual(order({ type: 'code' }), ['codex', 'gpt', 'gemini', 'local']);
  assert.deepEqual(order({ type: 'docs' }), ['gemini', 'gpt', 'codex', 'local']);
  assert.deepEqual(order({ type: 'something-new' }), ['codex', 'gpt', 'gemini', 'local']);
});

test('measured pass rates change the order, but only after minSamples results', () => {
  const few = [{ agent: 'codex', pass: 0, fail: 4, unknown: 0 }];
  assert.equal(order({ type: 'code' }, { stats: few })[0], 'codex');
  const enough = [{ agent: 'codex', pass: 1, fail: 5, unknown: 0 }, { agent: 'gemini', pass: 9, fail: 1, unknown: 0 }];
  assert.deepEqual(order({ type: 'code' }, { stats: enough }), ['gemini', 'gpt', 'codex', 'local']);
});

test('unknown verdicts do not count as pass', () => {
  assert.equal(order({ type: 'code' }, { stats: [{ agent: 'codex', pass: 2, fail: 0, unknown: 8 }] })[0], 'gpt');
});

test('the local model stays last with perfect statistics and is excluded for writing and browsing', () => {
  const stats = [{ agent: 'local', pass: 100, fail: 0, unknown: 0 }];
  assert.equal(order({ type: 'code' }, { stats }).at(-1), 'local');
  assert.ok(!order({ type: 'code', write: true }, { stats }).includes('local'));
  assert.match(rankAgents({ type: 'research', needsWeb: true }, { config }).excluded[0].reason, /cannot browse/);
});

test('a limit excludes every agent of the provider until it expires', () => {
  const limits = [{ provider: 'openai', status: 'limit', until: new Date(now + 1000).toISOString() }];
  assert.deepEqual(order({ type: 'code' }, { limits }), ['gemini', 'local']);
  assert.equal(order({ type: 'code' }, { limits, now: now + 2000 })[0], 'codex');
});

test('an explicit agent goes first', () => {
  assert.deepEqual(order({ type: 'code' }, { first: ['gemini'] }), ['gemini', 'codex', 'gpt', 'local']);
  assert.deepEqual(order({ type: 'code' }, { first: ['local'] }), ['local', 'codex', 'gpt', 'gemini']);
});

test('reset times are read from provider messages', () => {
  const after = (text) => { const value = parseResetTime(text, now); return value && Date.parse(value) - now; };
  assert.equal(after('Usage limit reached, try again in 2 hours 30 minutes.'), 9_000_000);
  assert.equal(after('Quota exceeded. Resets in 4d 3h.'), 356_400_000);
  assert.equal(after('Try again at 2030-05-02T12:00:00Z'), 86_400_000);
  const dated = new Date(parseResetTime('try again at May 3rd, 2030 4:05 PM', now));
  assert.deepEqual([dated.getMonth(), dated.getDate(), dated.getHours(), dated.getMinutes()], [4, 3, 16, 5]);
});

test('unclear, past and absurd reset times are ignored', () => {
  for (const text of ['Usage limit reached.', 'try again later', 'try again at 2029-01-01T00:00:00Z', 'try again in 900 days', undefined]) assert.equal(parseResetTime(text, now), null, String(text));
});
