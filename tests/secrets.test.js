import test from 'node:test';
import assert from 'node:assert/strict';
import { scanSecrets } from '../src/security/secrets.js';

test('scanSecrets blocks a bare OpenAI-style token', () => {
  const token = `sk-${'a'.repeat(32)}`;
  assert.deepEqual(scanSecrets(`Read from file: ${token}`), {
    ok: false,
    details: 'Agent output contains a likely secret.'
  });
});

test('scanSecrets permits ordinary hyphenated text', () => {
  assert.deepEqual(scanSecrets('The sk-short identifier is not a token.'), { ok: true });
});
