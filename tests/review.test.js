import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict } from '../src/review.js';

test('parseVerdict accepts only the strict review schema', () => {
  assert.deepEqual(parseVerdict('{"status":"pass","details":"checked"}'), { status: 'pass', details: 'checked' });
  assert.equal(parseVerdict('```json\n{"status":"pass","details":"checked"}\n```').status, 'unknown');
  assert.equal(parseVerdict('before\n```json\n{"status":"pass","details":"checked"}\n```').status, 'unknown');
  assert.equal(parseVerdict('{"status":"pass","details":"x","extra":true}').status, 'unknown');
});
