import test from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../src/providers/classify.js';

test('classify keeps successful output ok even when it quotes a network error', () => {
  assert.equal(classify({ code: 0, stdout: 'The source mentions ECONNREFUSED, but this is an answer.' }), 'ok');
});

test('classify recognizes provider failure classes', () => {
  assert.equal(classify({ code: 1, stderr: '429 quota exceeded' }), 'limit');
  assert.equal(classify({ code: 1, stderr: 'authentication required' }), 'auth');
  assert.equal(classify({ code: 1, stderr: 'ECONNREFUSED' }), 'network');
  assert.equal(classify({ code: 1, stderr: 'anything', timedOut: true }), 'timeout');
});
