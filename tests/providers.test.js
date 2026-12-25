import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCodexInvocation, findCodex, runCodex } from '../src/providers/codex.js';
import { buildGeminiInvocation, findAgy, runGemini } from '../src/providers/gemini.js';
import { runLocal } from '../src/providers/local.js';
import { runAgent } from '../src/agent.js';
import { resolveConfig } from '../src/config.js';

const config = resolveConfig({ providers: { codex: { command: '/tmp/codex.js' }, gemini: { command: '/tmp/agy' }, local: { baseUrl: 'http://127.0.0.1:1/v1' } } });

test('buildCodexInvocation includes requested sandbox and model options', () => {
  const result = buildCodexInvocation({ prompt: 'task', write: true, model: 'model-x', effort: 'high', access: 'full', config });
  assert.equal(result.command, process.execPath);
  assert.deepEqual(result.args.slice(0, 3), ['/tmp/codex.js', 'exec', '--skip-git-repo-check']);
  assert.ok(result.args.includes('sandbox_workspace_write.network_access=true'));
  assert.ok(result.args.includes('model-x'));
});

test('buildGeminiInvocation rejects oversized prompts and builds readonly argv', () => {
  assert.match(buildGeminiInvocation({ prompt: 'a'.repeat(30001), config }).error, /30000/);
  const result = buildGeminiInvocation({ prompt: 'task', write: false, model: 'gem', config });
  assert.equal(result.command, '/tmp/agy');
  assert.equal(result.args[result.args.indexOf('--mode') + 1], 'plan');
  assert.ok(result.args.includes('gem'));
});

test('findAgy does not search a relative Windows path when LOCALAPPDATA is unset', (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-agy-project-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-agy-home-'));
  const original = process.cwd();
  t.after(() => {
    process.chdir(original);
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(project, 'agy', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(project, 'agy', 'bin', 'agy.exe'), 'placeholder');
  process.chdir(project);
  assert.equal(findAgy({ providers: { gemini: { command: null } } }, { env: {}, home, platform: 'win32' }), undefined);
});

test('CLI providers retain agent text separately from useful failure stderr', async () => {
  const failed = { code: 1, stdout: '', stderr: 'one\n\ntwo\nthree\nfour\nfive\nsix\nseven' };
  const codex = await runCodex({ prompt: 'task' }, { config, run: async () => failed });
  const gemini = await runGemini({ prompt: 'task' }, { config, run: async () => failed });
  assert.equal(codex.answer, '');
  assert.equal(gemini.answer, '');
  assert.equal(codex.error, 'two\nthree\nfour\nfive\nsix\nseven');
  assert.equal(gemini.error, 'two\nthree\nfour\nfive\nsix\nseven');
});

test('findCodex skips a non-executable PATH entry on Unix', (t) => {
  if (process.platform === 'win32') return;
  const first = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-codex-first-'));
  const second = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-codex-second-'));
  t.after(() => { fs.rmSync(first, { recursive: true, force: true }); fs.rmSync(second, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(first, 'codex'), 'placeholder', { mode: 0o644 });
  fs.writeFileSync(path.join(second, 'codex'), 'placeholder', { mode: 0o755 });
  assert.equal(findCodex({ providers: { codex: { command: null } } }, { env: { PATH: `${first}${path.delimiter}${second}` } }), path.join(second, 'codex'));
});

test('findCodex does not load a Codex package planted in the agent working directory', (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-codex-project-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const planted = path.join(project, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(planted), { recursive: true });
  fs.writeFileSync(planted, 'placeholder');
  const found = findCodex({ providers: { codex: { command: null } } }, { env: { PATH: '' } });
  assert.notEqual(found, planted);
});

test('runLocal sends a loopback request and removes reasoning markup', async (t) => {
  let received;
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      received = JSON.parse(body);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: '<think>hidden</think>visible', reasoning_content: 'hidden separately' } }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const result = await runLocal({ prompt: 'hello', timeoutMs: 1000, model: 'chosen' }, { config: { timeoutMs: 1000, providers: { local: { baseUrl: `http://127.0.0.1:${address.port}/v1`, model: null } } } });
  assert.equal(result.status, 'ok');
  assert.equal(result.answer, 'visible');
  assert.equal(received.messages[0].content, 'hello');
  assert.equal(received.model, 'chosen');
});

test('runAgent records the model selected by the local provider', async () => {
  const result = await runAgent({ agent: 'local', prompt: 'hello' }, {
    config: { timeoutMs: 1000, providers: { local: { baseUrl: 'http://127.0.0.1:1/v1', model: null } } },
    implementations: { local: async () => ({ status: 'ok', answer: 'done', model: 'discovered-model' }) }
  });
  assert.equal(result.model, 'discovered-model');
});

test('runLocal selects a configured or discovered non-embedding model and rejects non-text content', async (t) => {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    response.setHeader('content-type', 'application/json');
    if (request.url === '/v1/models') return response.end(JSON.stringify({ data: [{ id: 'embed-model' }, { id: 'text-model' }] }));
    response.end(JSON.stringify({ choices: [{ message: { content: { text: 'not text' } } }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const result = await runLocal({ prompt: 'hello', timeoutMs: 1000 }, { config: { timeoutMs: 1000, providers: { local: { baseUrl: `http://127.0.0.1:${address.port}/v1`, model: null } } } });
  assert.equal(result.status, 'error');
  assert.match(result.answer, /non-text/);
  assert.deepEqual(requests, ['/v1/models', '/v1/chat/completions']);
});

test('runLocal honors an already aborted caller signal', async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await runLocal({ prompt: 'hello', signal: controller.signal }, { config: { timeoutMs: 1000, providers: { local: { baseUrl: 'http://127.0.0.1:1/v1', model: 'local' } } } });
  assert.equal(result.status, 'error');
  assert.match(result.answer, /aborted/);
});

test('runLocal refuses write access', async () => {
  const result = await runLocal({ prompt: 'hello', write: true }, { config: { providers: { local: { baseUrl: 'http://127.0.0.1:1/v1' } } } });
  assert.equal(result.status, 'denied');
});

test('runLocal reports malformed successful responses as provider errors', async (t) => {
  const server = http.createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end('{invalid');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const result = await runLocal({ prompt: 'hello', timeoutMs: 1000 }, {
    config: { timeoutMs: 1000, providers: { local: { baseUrl: `http://127.0.0.1:${address.port}/v1` } } }
  });
  assert.equal(result.status, 'error');
  assert.equal(result.answer, 'Local provider returned invalid JSON.');
});
