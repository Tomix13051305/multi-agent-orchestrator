import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLog, verifyAudit } from '../src/audit.js';

function tempAudit(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'audit.jsonl');
}

test('audit verifies a valid chain and excludes raw prompt and answer text', async (t) => {
  const file = tempAudit(t);
  const audit = new AuditLog({ file });
  await audit.append({ event: 'task_started', taskId: 'one', agent: 'codex', prompt: 'unique prompt text', answer: 'unique answer text' });
  const report = await verifyAudit(file);
  assert.equal(report.ok, true);
  const content = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(content, /unique prompt text|unique answer text/);
  assert.match(content, /promptLength/);
  assert.match(content, /answerHash/);
});

test('audit verification detects edited, removed, and reordered middle lines', async (t) => {
  const file = tempAudit(t);
  const audit = new AuditLog({ file });
  await audit.append({ event: 'one' });
  await audit.append({ event: 'two' });
  await audit.append({ event: 'three' });
  const original = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);

  fs.writeFileSync(file, `${original[0].replace('"one"', '"edit"')}\n${original.slice(1).join('\n')}\n`);
  assert.equal((await verifyAudit(file)).ok, false);
  fs.writeFileSync(file, `${original[0]}\n${original[2]}\n`);
  assert.equal((await verifyAudit(file)).ok, false);
  fs.writeFileSync(file, `${original[1]}\n${original[0]}\n${original[2]}\n`);
  assert.equal((await verifyAudit(file)).ok, false);
});

test('audit lock preserves a valid chain for concurrent child writers', async (t) => {
  const file = tempAudit(t);
  const auditModule = new URL('../src/audit.js', import.meta.url).href;
  const script = `import { AuditLog } from ${JSON.stringify(auditModule)}; await new AuditLog({ file: process.argv[1] }).append({ event: process.argv[2] });`;
  const run = (event) => new Promise((resolve) => {
    let child;
    try { child = spawn(process.execPath, ['--input-type=module', '-e', script, file, event], { stdio: 'pipe' }); }
    catch (error) { resolve({ code: null, error, stderr: '' }); return; }
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: null, error, stderr }));
    child.on('close', (code) => resolve({ code, stderr }));
  });
  const results = await Promise.all(['one', 'two', 'three', 'four', 'five', 'six'].map(run));
  assert.deepEqual(results.map((result) => result.code), [0, 0, 0, 0, 0, 0], JSON.stringify(results));
  const report = await verifyAudit(file);
  assert.equal(report.ok, true);
  assert.equal(report.entries, 6);
});

test('verification rejects a line with duplicate keys or changed spacing', async (t) => {
  const file = tempAudit(t);
  const audit = new AuditLog({ file });
  await audit.append({ event: 'one' });
  await audit.append({ event: 'two' });
  const text = fs.readFileSync(file, 'utf8');
  for (const forged of [text.replace('"event":"one"', '"event":"forged","event":"one"'), text.replace('"event":"one"', '"event": "one"')]) {
    fs.writeFileSync(file, forged);
    assert.deepEqual([(await verifyAudit(file)).ok, (await verifyAudit(file)).line], [false, 1]);
  }
});

test('verification rejects blank lines, other line endings and an incomplete last line', async (t) => {
  const file = tempAudit(t);
  const audit = new AuditLog({ file });
  await audit.append({ event: 'one' });
  await audit.append({ event: 'two' });
  const text = fs.readFileSync(file, 'utf8');
  for (const forged of [text.replace('\n', '\n\n'), text.replaceAll('\n', '\r\n'), text.slice(0, -1)]) {
    fs.writeFileSync(file, forged);
    assert.equal((await verifyAudit(file)).ok, false);
  }
});

test('a failed write leaves no half line behind', async (t) => {
  const file = tempAudit(t);
  const audit = new AuditLog({ file });
  await audit.append({ event: 'one' });
  const { appendFile } = fs.promises;
  const mocked = t.mock.method(fs.promises, 'appendFile', async (target, data) => { await appendFile(target, data.slice(0, 10)); throw new Error('disk full'); });
  await assert.rejects(audit.append({ event: 'two' }), /disk full/);
  mocked.mock.restore();
  await audit.append({ event: 'three' });
  assert.equal((await verifyAudit(file)).entries, 2);
});
