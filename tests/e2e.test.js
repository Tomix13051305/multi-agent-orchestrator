import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tempDir, writeFiles } from './helpers.js';

const cli = path.resolve(import.meta.dirname, '../src/cli.js');

/** A fake OpenAI-compatible server stands in for the local model; everything else is the real program. */
async function localModel(t) {
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (chunk) => { body += chunk; }).on('end', () => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/v1/models') { response.end(JSON.stringify({ data: [{ id: 'test-model' }] })); return; }
      const review = body.includes('Independently review');
      response.end(JSON.stringify({ choices: [{ message: { content: review ? '{"status":"pass","details":"checked"}' : 'the answer' } }] }));
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/v1`;
}

/** Real agent CLIs of the developer must never be started by a test. */
const settings = (baseUrl, extra = {}) => JSON.stringify({ providers: { codex: { command: path.join(import.meta.dirname, 'no-such-codex') }, gemini: { command: path.join(import.meta.dirname, 'no-such-agy') }, local: { baseUrl } }, sandbox: { mode: 'restricted' }, routing: { retryDelayMs: 0 }, ...extra });

const run = (cwd, ...args) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { cwd, env: { ...process.env, MAO_CONFIG: path.join(cwd, 'config.json') } });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});

test('plan, history, audit and dashboard work together through the real CLI', async (t) => {
  const baseUrl = await localModel(t);
  const cwd = writeFiles(tempDir(t, 'project'), {
    'config.json': settings(baseUrl, { reviewer: 'local' }),
    'plan.json': JSON.stringify({ name: 'demo', steps: [{ id: 'one', type: 'analysis', agent: 'local', prompt: 'first' }, { id: 'two', type: 'analysis', agent: 'local', prompt: 'second', dependsOn: ['one'] }] })
  });
  const plan = await run(cwd, 'plan', 'run', 'plan.json', '--json');
  assert.equal(plan.code, 0, plan.stderr + plan.stdout);
  assert.equal(JSON.parse(plan.stdout).state, 'passed');
  const history = JSON.parse((await run(cwd, 'history', '--json')).stdout);
  assert.deepEqual(history.map(({ verdict, model }) => [verdict, model]), [['pass', 'test-model'], ['pass', 'test-model']]);
  const audit = await run(cwd, 'audit', 'verify', '--json');
  assert.deepEqual([audit.code, JSON.parse(audit.stdout).ok], [0, true]);

  const dashboard = spawn(process.execPath, [cli, 'dashboard', '--port', '0'], { cwd, env: { ...process.env, MAO_CONFIG: path.join(cwd, 'config.json') } });
  const closed = new Promise((resolve) => { dashboard.on('close', resolve); });
  try {
    const url = await new Promise((resolve) => { let text = ''; dashboard.stdout.setEncoding('utf8').on('data', (data) => { text += data; const found = /http:\S+/.exec(text); if (found) resolve(found[0]); }); });
    const data = await (await fetch(`${url}api/overview`)).json();
    assert.deepEqual([data.tasks.length, data.plans[0].state, data.audit.check.ok], [2, 'passed', true]);
  } finally { dashboard.kill(); await closed; }
});

test('apply refuses unreviewed work, and wrong usage is an error', async (t) => {
  const baseUrl = await localModel(t);
  const cwd = writeFiles(tempDir(t, 'project'), { 'config.json': settings(baseUrl) });
  const { stdout } = await run(cwd, 'run', '--type', 'analysis', '--agent', 'local', '--no-review', '--prompt', 'hi', '--json');
  const task = JSON.parse(stdout);
  assert.deepEqual([task.status, task.verdict, task.answer], ['ok', null, 'the answer'], stdout);
  const apply = await run(cwd, 'apply', task.taskId, '--yes');
  assert.equal(apply.code, 2);
  assert.match(apply.stderr, /Only a task with verdict "pass"/);
  for (const args of [['run'], ['run', '--type'], ['launch'], ['run', '--type', 'code', '--prompt', 'x', '--force']]) assert.equal((await run(cwd, ...args)).code, 2, args.join(' '));
  assert.ok(!fs.existsSync(path.join(cwd, '.mao', 'workspaces')));
});
