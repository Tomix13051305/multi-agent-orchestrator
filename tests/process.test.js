import test from 'node:test';
import assert from 'node:assert/strict';
import { runProcess } from '../src/providers/process.js';

function skipSpawnRestriction(t, result) {
  if (result.code === null && /spawn EPERM/.test(result.stderr)) {
    t.skip('The current sandbox forbids nested child processes.');
    return true;
  }
  return false;
}

test('runProcess captures output', async (t) => {
  const result = await runProcess({ command: process.execPath, args: ['-e', 'console.log("captured")'], timeoutMs: 2000 });
  if (skipSpawnRestriction(t, result)) return;
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), 'captured');
  assert.equal(result.timedOut, false);
});

test('runProcess terminates a timed out process', async (t) => {
  const result = await runProcess({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], timeoutMs: 100 });
  if (skipSpawnRestriction(t, result)) return;
  assert.equal(result.timedOut, true);
  assert.notEqual(result.code, 0);
});

test('runProcess decodes split UTF-8 data and distinguishes abort from timeout', async (t) => {
  const split = await runProcess({ command: process.execPath, args: ['-e', "const b=Buffer.from('Привет');process.stdout.write(b.subarray(0,3));setTimeout(()=>process.stdout.write(b.subarray(3)),10)"], timeoutMs: 2000 });
  if (skipSpawnRestriction(t, split)) return;
  assert.equal(split.stdout, 'Привет');
  const controller = new AbortController();
  controller.abort();
  const aborted = await runProcess({ command: process.execPath, args: ['-e', 'process.exit(0)'], signal: controller.signal });
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.timedOut, false);
});
