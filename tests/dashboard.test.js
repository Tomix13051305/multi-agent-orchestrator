import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { startDashboard } from '../src/dashboard/server.js';
import { Store } from '../src/store.js';
import { harness, isReview, verdict } from './helpers.js';

const request = (port, target, { method = 'GET', host = `127.0.0.1:${port}` } = {}) => new Promise((resolve, reject) => {
  http.request({ host: '127.0.0.1', port, path: target, method, headers: { host } }, (response) => {
    let body = '';
    response.setEncoding('utf8').on('data', (chunk) => { body += chunk; }).on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
  }).on('error', reject).end();
});

async function dashboard(t, options) {
  const server = await startDashboard({ port: 0, ...options });
  t.after(() => server.close());
  return server;
}

test('the overview shows stored tasks, verdicts, limits and the audit check', async (t) => {
  const { orchestrator, store, dataDir, audit } = harness(t, ({ prompt }) => (isReview(prompt) ? verdict('pass') : { status: 'ok', answer: 'secret answer text' }));
  await orchestrator.runTask({ type: 'code', prompt: '<img src=x onerror=alert(1)> build it' });
  store.setProviderLimit({ provider: 'google', until: new Date(Date.now() + 60000).toISOString() });
  store.setProviderLimit({ provider: 'openai', until: new Date(Date.now() - 60000).toISOString() });
  store.createTask({ id: 'open', type: 'docs', prompt: 'still running' });
  store.startAttempt({ taskId: 'open', cycle: 1, purpose: 'execute', agent: 'gemini' });
  const { port, close } = await startDashboard({ port: 0, config: { dataDir } });
  const { body, headers } = await request(port, '/api/overview');
  assert.match(headers['content-type'], /application\/json/);
  const data = JSON.parse(body);
  assert.deepEqual(data.tasks.map(({ summary, verdict: result }) => [summary, result]), [['<img src=x onerror=alert(1)> build it', 'pass']]);
  assert.deepEqual(data.running.map(({ agent, purpose, cycle }) => [agent, purpose, cycle]), [['gemini', 'execute', 1]]);
  assert.deepEqual(data.limits.map(({ provider }) => provider), ['google']);
  assert.deepEqual(data.stats, [{ type: 'code', agent: 'codex', pass: 1, fail: 0, unknown: 0 }]);
  assert.equal(data.audit.check.ok, true);
  assert.equal(data.audit.events[0].event, 'task_finished');
  assert.ok(!body.includes('secret answer text'), 'answers are not sent to the browser');
  fs.writeFileSync(audit.file, fs.readFileSync(audit.file, 'utf8').replace('task_started', 'task_changed'));
  assert.equal(JSON.parse((await request(port, '/api/overview')).body).audit.check.ok, false);
  await close();
});

test('foreign hosts, other methods and unknown paths are refused', async (t) => {
  const { port } = await dashboard(t, { demo: true });
  assert.equal((await request(port, '/api/overview', { host: 'evil.example' })).status, 403);
  assert.equal((await request(port, '/api/overview', { host: `evil.example:${port}` })).status, 403);
  assert.equal((await request(port, '/', { method: 'POST' })).status, 405);
  for (const target of ['/../server.js', '/..%2fserver.js', '/server.js', '/%2e%2e/%2e%2e/package.json', '//etc/passwd', '/constructor']) assert.equal((await request(port, target)).status, 404, target);
  const head = await request(port, '/', { method: 'HEAD' });
  assert.deepEqual([head.status, head.body], [200, '']);
});

test('pages have a strict policy, no foreign resources and no markup from data', async (t) => {
  const { port } = await dashboard(t, { demo: true });
  const page = await request(port, '/');
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.doesNotMatch(page.headers['content-security-policy'], /unsafe/);
  assert.equal(page.headers['access-control-allow-origin'], undefined);
  assert.doesNotMatch(page.body, /https?:|style=|<script>/);
  const script = (await request(port, '/app.js')).body;
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
});

test('demo data is labelled and removed at the end', async () => {
  const before = new Set(fs.readdirSync((await import('node:os')).tmpdir()).filter((name) => name.startsWith('mao-dashboard-demo-')));
  const server = await startDashboard({ port: 0, demo: true });
  const data = JSON.parse((await request(server.port, '/api/overview')).body);
  assert.equal(data.demo, true);
  assert.ok(data.tasks.length > 3 && data.running.length === 1 && data.plans[0].steps.length === 4);
  await server.close();
  const after = fs.readdirSync((await import('node:os')).tmpdir()).filter((name) => name.startsWith('mao-dashboard-demo-'));
  assert.deepEqual(after.filter((name) => !before.has(name)), []);
});

test('a used port gives a clear message', async (t) => {
  const { port } = await dashboard(t, { demo: true });
  await assert.rejects(startDashboard({ port, demo: true }), /is in use/);
});

test('tasks and plans of a process that died later are shown as interrupted', async (t) => {
  const { store, dataDir } = harness(t, () => verdict('pass'));
  const { port, close } = await startDashboard({ port: 0, config: { dataDir } });
  const { pid } = spawnSync(process.execPath, ['--version']);
  const other = new Store({ file: path.join(dataDir, 'mao.sqlite'), pid });
  other.createTask({ id: 'dead', type: 'code', prompt: 'x' });
  other.createPlan({ id: 'plan', name: 'p', definition: { steps: [] }, steps: ['a', 'b'] });
  other.updatePlanStep({ planId: 'plan', stepId: 'a', state: 'running' });
  other.close();
  store.createTask({ id: 'alive', type: 'code', prompt: 'x' });
  const data = JSON.parse((await request(port, '/api/overview')).body);
  assert.deepEqual(data.running.map(({ id }) => id), ['alive']);
  assert.deepEqual(data.tasks.map(({ id, state }) => [id, state]), [['dead', 'interrupted']]);
  assert.deepEqual([data.plans[0].state, ...data.plans[0].steps.map(({ state }) => state)], ['interrupted', 'interrupted', 'pending']);
  await close();
});

test('many running tasks do not hide the finished ones', async (t) => {
  const { store, dataDir } = harness(t, () => verdict('pass'));
  store.createTask({ id: 'done', type: 'code', prompt: 'x', createdAt: '2026-01-01T00:00:00.000Z' });
  store.finishTask({ taskId: 'done', status: 'ok' });
  for (let index = 0; index < 50; index += 1) store.createTask({ id: `r${index}`, type: 'code', prompt: 'x' });
  const { port, close } = await startDashboard({ port: 0, config: { dataDir } });
  assert.deepEqual(JSON.parse((await request(port, '/api/overview')).body).tasks.map(({ id }) => id), ['done']);
  await close();
});

test('damaged audit records are reported but not sent to the page', async (t) => {
  const { audit, dataDir } = harness(t, () => verdict('pass'));
  await audit.append({ event: 'task_started' });
  fs.appendFileSync(audit.file, '{}\nnull\n{"ts":1,"event":{}}\nbroken\n');
  const { port, close } = await startDashboard({ port: 0, config: { dataDir } });
  const { check, events } = JSON.parse((await request(port, '/api/overview')).body).audit;
  assert.deepEqual([check.ok, check.line, events.length], [false, 2, 1]);
  await close();
});

test('every table can scroll by itself, also with the keyboard, and numeric headers are aligned', async (t) => {
  const { port } = await dashboard(t, { demo: true });
  const page = (await request(port, '/')).body;
  for (const id of ['running', 'limits', 'tasks', 'stats', 'events']) assert.match(page, new RegExp(`<div id="${id}" class="scroll[^>]* tabindex="0" role="region" aria-labelledby="`), id);
  assert.match((await request(port, '/app.js')).body, /className\.split\(' '\)\.includes\('number'\)/);
});
