import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { acquireFileLock, KeyedLocks } from '../src/locks.js';
import { tempDir } from './helpers.js';

const locksUrl = pathToFileURL(path.resolve(import.meta.dirname, '../src/locks.js')).href;

test('waiting calls run in arrival order', async () => {
  const locks = new KeyedLocks();
  const order = [];
  await Promise.all([1, 2, 3].map((id) => locks.run('k', async () => { order.push(id); await new Promise((resolve) => setTimeout(resolve, 5)); order.push(-id); })));
  assert.deepEqual(order, [1, -1, 2, -2, 3, -3]);
});

test('a waiting call can be cancelled and does not block the queue', async () => {
  const locks = new KeyedLocks();
  const controller = new AbortController();
  let release;
  const first = locks.run('k', () => new Promise((resolve) => { release = resolve; }));
  const second = locks.run('k', async () => 'never', { signal: controller.signal });
  const third = locks.run('k', async () => 'third');
  controller.abort();
  await assert.rejects(second, { name: 'AbortError' });
  release();
  await first;
  assert.equal(await third, 'third');
});

test('the lock file keeps separate processes apart', async (t) => {
  const directory = tempDir(t, 'locks');
  const log = path.join(directory, 'log');
  const code = `import fs from 'node:fs'; import { acquireFileLock } from ${JSON.stringify(locksUrl)};
    for (let i = 0; i < 5; i += 1) { const release = await acquireFileLock(process.argv[1], { pollMs: 2 }); fs.appendFileSync(process.argv[2], '('); await new Promise((r) => setTimeout(r, 3)); fs.appendFileSync(process.argv[2], ')'); await release(); }`;
  const codes = await Promise.all([1, 2, 3].map(() => new Promise((resolve) => { spawn(process.execPath, ['--input-type=module', '-e', code, path.join(directory, 'x.lock'), log], { stdio: 'inherit' }).on('close', resolve); })));
  assert.deepEqual(codes, [0, 0, 0]);
  assert.equal(fs.readFileSync(log, 'utf8'), '()'.repeat(15));
});

test('the lock of a dead process is taken over, a live one is not', async (t) => {
  const file = path.join(tempDir(t, 'locks'), 'x.lock');
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => { child.on('close', resolve); });
  fs.writeFileSync(file, JSON.stringify({ pid: child.pid, token: 'dead' }));
  const release = await acquireFileLock(file, { timeoutMs: 2000, pollMs: 5 });
  await assert.rejects(acquireFileLock(file, { timeoutMs: 50, pollMs: 5 }), /Timed out/);
  await release();
  assert.equal(fs.existsSync(file), false);
});

const old = new Date(Date.now() - 600_000);

test('an old lock of a live process is not taken at once, for example after the computer slept', async (t) => {
  const file = path.join(tempDir(t, 'locks'), 'x.lock');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  t.after(() => child.kill());
  fs.writeFileSync(file, JSON.stringify({ pid: child.pid, token: 'sleeping' }));
  fs.utimesSync(file, old, old);
  await assert.rejects(acquireFileLock(file, { timeoutMs: 300, pollMs: 5 }), /Timed out/);
});

test('an old lock of an earlier process with the same id is taken over', async (t) => {
  const file = path.join(tempDir(t, 'locks'), 'x.lock');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token: 'earlier' }));
  fs.utimesSync(file, old, old);
  await (await acquireFileLock(file, { timeoutMs: 1000, pollMs: 5 }))();
});

test('a lock folder without write permission is an error, not an endless wait', async (t) => {
  const file = path.join(tempDir(t, 'locks'), 'x.lock');
  t.mock.method(fs.promises, 'writeFile', async () => { throw Object.assign(new Error('no permission'), { code: 'EACCES' }); });
  await assert.rejects(acquireFileLock(file, { pollMs: 50 }), { code: 'EACCES' });
});
