import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { FAKE_AWS_KEY } from './helpers.js';

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'mao.sqlite');
}

test('store persists tasks and attempts across reopen', (t) => {
  const file = tempStore(t);
  const first = new Store({ file, pid: 101, isProcessAlive: () => true });
  first.createTask({ id: 'task-1', type: 'code', prompt: 'Implement a small change', agent: 'codex', model: 'model-a' });
  first.finishAttempt({ attemptId: first.finishAttempt({ attemptId: first.startAttempt({ taskId: 'task-1', cycle: 1, purpose: 'execute', agent: 'codex', provider: 'openai', model: 'model-a' }), status: 'ok', durationMs: 12 }), attemptId: first.startAttempt({ taskId: 'task-1', cycle: 1, purpose: 'review', agent: 'gpt', provider: 'openai' }), status: 'ok', verdict: 'pass', details: 'checked', durationMs: 5 });
  first.finishTask({ taskId: 'task-1', status: 'ok', verdict: 'pass', cycles: 1, answer: 'done', agent: 'codex', model: 'model-a' });
  first.setProviderLimit({ provider: 'google', until: '2030-01-01T00:00:00.000Z' });
  first.close();

  const reopened = new Store({ file, pid: 102, isProcessAlive: () => true });
  const task = reopened.getTask('task-1');
  assert.equal(task.answer, 'done');
  assert.equal(task.attempts.length, 2);
  assert.deepEqual(reopened.getProviderLimits().map(({ provider, status, until }) => ({ provider, status, until })), [{ provider: 'google', status: 'limit', until: '2030-01-01T00:00:00.000Z' }]);
  reopened.close();
});

test('store computes stats from the review verdict for the matching execution cycle', (t) => {
  const store = new Store({ file: tempStore(t), pid: 111, isProcessAlive: () => true });
  for (const [id, verdict] of [['one', 'pass'], ['two', 'fail'], ['three', 'unknown']]) {
    store.createTask({ id, type: 'code', prompt: id, agent: 'codex' });
    store.finishAttempt({ attemptId: store.finishAttempt({ attemptId: store.startAttempt({ taskId: id, cycle: 1, purpose: 'execute', agent: 'codex', provider: 'openai' }), status: 'ok' }), attemptId: store.startAttempt({ taskId: id, cycle: 1, purpose: 'review', agent: 'gpt', provider: 'openai' }), status: 'ok', verdict });
  }
  assert.deepEqual(store.agentStats('code'), [{ agent: 'codex', pass: 1, fail: 1, unknown: 1 }]);
  store.close();
});

test('store only interrupts tasks whose owners are dead', (t) => {
  const file = tempStore(t);
  const owner = new Store({ file, pid: 200, isProcessAlive: () => true });
  owner.createTask({ id: 'dead', type: 'code', prompt: 'x' });
  owner.close();
  const reopened = new Store({ file, pid: 201, isProcessAlive: (pid) => pid === 200 ? false : true });
  assert.equal(reopened.getTask('dead').state, 'interrupted');
  reopened.close();
});

test('store records the model that was really used', (t) => {
  const store = new Store({ file: tempStore(t) });
  store.createTask({ id: 'a', type: 'code', prompt: 'x' });
  const attemptId = store.startAttempt({ taskId: 'a', cycle: 1, purpose: 'execute', agent: 'local', provider: 'local' });
  store.finishAttempt({ attemptId, status: 'ok', model: 'found-model' });
  assert.equal(store.getTask('a').attempts[0].model, 'found-model');
  store.close();
});

test('stats leave out failed calls and answers without a review', (t) => {
  const store = new Store({ file: tempStore(t) });
  store.createTask({ id: 'a', type: 'code', prompt: 'x' });
  const add = (cycle, purpose, agent, result) => store.finishAttempt({ attemptId: store.startAttempt({ taskId: 'a', cycle, purpose, agent }), ...result });
  add(1, 'execute', 'codex', { status: 'limit' });
  add(1, 'execute', 'gemini', { status: 'ok' });
  add(1, 'review', 'gpt', { status: 'network' });
  add(1, 'review', 'gpt', { status: 'ok', verdict: 'fail' });
  add(2, 'execute', 'gemini', { status: 'ok' });
  assert.deepEqual(store.agentStats('code'), [{ agent: 'gemini', pass: 0, fail: 1, unknown: 0 }]);
  store.close();
});

test('a version 1 database is migrated without losing attempts', (t) => {
  const file = tempStore(t);
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, type TEXT NOT NULL, prompt_summary TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT,
      agent TEXT, model TEXT, status TEXT, verdict TEXT, cycles INTEGER NOT NULL DEFAULT 0, answer TEXT, pid INTEGER, heartbeat_at TEXT);
    CREATE TABLE attempts (task_id TEXT NOT NULL, cycle INTEGER NOT NULL, purpose TEXT NOT NULL, agent TEXT, provider TEXT, model TEXT, status TEXT, verdict TEXT, details TEXT,
      started_at TEXT NOT NULL, duration_ms INTEGER, PRIMARY KEY (task_id, cycle, purpose), FOREIGN KEY (task_id) REFERENCES tasks(id));
    CREATE TABLE provider_limits (provider TEXT PRIMARY KEY, status TEXT NOT NULL, until TEXT, updated_at TEXT NOT NULL);
    INSERT INTO tasks (id, type, prompt_summary, state, created_at) VALUES ('t', 'code', 'p', 'finished', '2030-01-01');
    INSERT INTO attempts (task_id, cycle, purpose, agent, status, started_at) VALUES ('t', 1, 'execute', 'codex', 'ok', '2030-01-01T00:00:01'), ('t', 1, 'review', 'gpt', 'ok', '2030-01-01T00:00:02');
    PRAGMA user_version = 1;`);
  old.close();
  const store = new Store({ file });
  assert.deepEqual(store.getTask('t').attempts.map(({ purpose }) => purpose), ['execute', 'review']);
  assert.deepEqual(store.listPlans(), []);
  store.close();
  new Store({ file }).close();
});

test('secrets in plan names, prompts and multi-line text are not stored', (t) => {
  const store = new Store({ file: tempStore(t) });
  const password = ['x(9)Kd8', 'vQ2;mZ7p'].join('&');
  const definition = { name: `deploy ${FAKE_AWS_KEY}`, steps: [{ id: 'a', type: 'code', prompt: `Use this .env:\nDB_PASSWORD=${password}\nthen deploy` }] };
  store.createPlan({ id: 'p', name: definition.name, definition, steps: ['a'] });
  const saved = JSON.stringify([store.getPlan('p'), store.listPlans()]);
  assert.ok(!saved.includes(FAKE_AWS_KEY) && !saved.includes(password));
  assert.match(store.getPlan('p').definition.steps[0].prompt, /then deploy$/);
  store.close();
});

test('a read-only store never changes the database', (t) => {
  const file = tempStore(t);
  assert.throws(() => new Store({ file, readOnly: true }), /does not exist/);
  const owner = new Store({ file, pid: 200 });
  owner.createTask({ id: 'dead', type: 'code', prompt: 'x' });
  owner.close();
  const reader = new Store({ file, readOnly: true, isProcessAlive: () => false });
  assert.equal(reader.getTask('dead').state, 'running');
  assert.throws(() => reader.createTask({ id: 'new', type: 'code', prompt: 'x' }), /readonly/);
  reader.close();
});
