import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { serveMcp } from '../src/mcp-server.js';
import { Store } from '../src/store.js';
import { tempDir } from './helpers.js';

const fixture = path.join(import.meta.dirname, 'fixtures', 'mcp-server.js');

/** Talk to a real server process. Every stdout line must be a protocol message. */
function connect(t, settings = {}) {
  const dataDir = tempDir(t, 'mcp', () => { child.kill(); return closed; }); // Windows cannot delete the database while the process has it open
  const root = tempDir(t, 'root');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fixture, dataDir, root, JSON.stringify(settings)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  const loose = [];
  const looseWaiting = [];
  let buffer = '';
  let nextId = 0;
  child.stdout.setEncoding('utf8').on('data', (data) => {
    buffer += data;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      if (waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
      else if (looseWaiting.length) looseWaiting.shift()(message);
      else loose.push(message);
    }
  });
  const closed = new Promise((resolve) => { child.on('close', resolve); });
  const client = {
    child, closed, root, dataDir,
    raw: (text) => child.stdin.write(`${text}\n`),
    next: () => (loose.length ? Promise.resolve(loose.shift()) : new Promise((resolve) => { looseWaiting.push(resolve); })),
    request: (method, params, id = nextId += 1) => new Promise((resolve) => { waiting.set(id, resolve); client.raw(JSON.stringify({ jsonrpc: '2.0', id, method, params })); }),
    call: async (name, args) => (await client.request('tools/call', { name, arguments: args })).result,
    initialize: async () => { const response = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }); client.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })); return response; }
  };
  return client;
}

test('handshake, version negotiation and tool list', async (t) => {
  const client = connect(t);
  assert.equal((await client.request('tools/list')).error.code, -32002);
  assert.equal((await client.initialize()).result.protocolVersion, '2025-06-18');
  assert.equal((await client.request('initialize', { protocolVersion: '2024-11-05' })).result.protocolVersion, '2024-11-05');
  assert.equal((await client.request('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-06-18');
  const { tools } = (await client.request('tools/list')).result;
  assert.deepEqual(tools.map(({ name }) => name), ['run_task', 'get_status', 'get_history']);
  assert.deepEqual((await client.request('ping')).result, {});
});

test('a short task returns its reviewed result and appears in the history', async (t) => {
  const client = connect(t);
  await client.initialize();
  const result = await client.call('run_task', { type: 'code', prompt: 'say hello' });
  assert.equal(result.isError, false);
  assert.deepEqual([result.structuredContent.verdict, result.structuredContent.answer], ['pass', 'ответ: say hello']);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  const history = await client.call('get_history', { limit: 5 });
  assert.equal(history.structuredContent.tasks[0].id, result.structuredContent.taskId);
});

test('a long task keeps running and can be followed', async (t) => {
  const client = connect(t);
  await client.initialize();
  const { taskId, state } = (await client.call('run_task', { type: 'code', prompt: 'wait 300', wait_seconds: 0 })).structuredContent;
  assert.equal(state, 'running');
  let status;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    status = (await client.call('get_status', { taskId })).structuredContent;
    if (status.state !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual([status.state, status.verdict], ['finished', 'pass']);
});

test('wrong arguments are tool errors, wrong messages are protocol errors', async (t) => {
  const client = connect(t);
  await client.initialize();
  for (const [args, message] of [[{ type: 'code' }, /prompt is required/], [{ type: 'code', prompt: 'x', shell: 'ls' }, /Unknown argument: shell/], [{ type: 'code', prompt: 'x', agent: 'root' }, /must be one of/], [{ type: 'code', prompt: 'x', wait_seconds: 1e9 }, /between/]]) {
    const result = await client.call('run_task', args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
  }
  assert.equal((await client.call('get_status', { taskId: 'nope' })).isError, true);
  assert.equal((await client.request('tools/call', { name: 'nope' })).error.code, -32602);
  assert.equal((await client.request('resources/list')).error.code, -32601);
  client.raw('{broken');
  assert.equal((await client.next()).error.code, -32700);
  client.raw('{"id":7}');
  assert.equal((await client.next()).error.code, -32600);
});

test('folders outside the root, write tasks and skipped reviews are refused by default', async (t) => {
  const client = connect(t);
  await client.initialize();
  const text = async (args) => { const result = await client.call('run_task', { type: 'code', prompt: 'x', ...args }); assert.equal(result.isError, true); return result.content[0].text; };
  assert.match(await text({ cwd: '..' }), /outside the allowed folders/);
  assert.match(await text({ cwd: client.dataDir }), /outside the allowed folders/);
  assert.match(await text({ write: true }), /mcp\.allowWrite/);
  assert.match(await text({ review: false }), /mcp\.allowUnreviewed/);
});

test('the number of waiting tasks is limited', async (t) => {
  const client = connect(t, { maxQueued: 1 });
  await client.initialize();
  const results = await Promise.all([1, 2, 3].map(() => client.call('run_task', { type: 'code', prompt: 'wait 200', wait_seconds: 0 })));
  assert.equal(results.filter(({ isError }) => isError).length, 2);
});

test('a cancelled request stops its task and gets no response', async (t) => {
  const client = connect(t);
  await client.initialize();
  let answered = false;
  client.request('tools/call', { name: 'run_task', arguments: { type: 'code', prompt: 'wait 60000' } }, 'long').then(() => { answered = true; });
  let task;
  while (!task?.state) { [task] = (await client.call('get_history', {})).structuredContent.tasks; }
  client.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'long' } }));
  for (let attempt = 0; attempt < 100 && task.state === 'running'; attempt += 1) { await new Promise((resolve) => setTimeout(resolve, 20)); [task] = (await client.call('get_history', {})).structuredContent.tasks; }
  assert.equal(task.state, 'finished');
  assert.equal(answered, false);
});

test('closing the input ends the process and records running tasks', async (t) => {
  const client = connect(t);
  await client.initialize();
  const { taskId } = (await client.call('run_task', { type: 'code', prompt: 'wait 60000', wait_seconds: 0 })).structuredContent;
  client.child.stdin.end();
  assert.equal(await client.closed, 0);
  const store = new Store({ file: path.join(client.dataDir, 'mao.sqlite') });
  assert.equal(store.getTask(taskId).state, 'finished');
  store.close();
});

test('a cancellation that directly follows its request is not lost', async (t) => {
  const client = connect(t);
  await client.initialize();
  let answered = false;
  const params = { name: 'run_task', arguments: { type: 'code', prompt: 'wait 60000', cwd: '.' } };
  client.request('tools/call', params, 'fast').then(() => { answered = true; });
  client.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'fast' } }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const { tasks } = (await client.call('get_history', {})).structuredContent;
  assert.deepEqual(tasks.filter(({ state }) => state === 'running'), []);
  assert.equal(answered, false);
});

test('a request id that is still in use is refused and the first request goes on', async (t) => {
  const client = connect(t);
  await client.initialize();
  const first = client.request('tools/call', { name: 'run_task', arguments: { type: 'code', prompt: 'wait 200' } }, 'same');
  client.raw('{"jsonrpc":"2.0","id":"same","method":"ping"}');
  const refused = await client.next();
  assert.deepEqual([refused.id, refused.error.code], [null, -32600]);
  assert.equal((await first).result.structuredContent.verdict, 'pass');
});

test('batches follow the negotiated version and are limited', async (t) => {
  const client = connect(t);
  const ping = (id) => ({ jsonrpc: '2.0', id, method: 'ping' });
  const batch = async (items) => { client.raw(JSON.stringify(items)); return client.next(); };
  assert.equal((await batch([{ jsonrpc: '2.0', id: 'i', method: 'initialize', params: { protocolVersion: '2025-03-26' } }]))[0].error.code, -32600);
  await client.request('initialize', { protocolVersion: '2025-03-26' });
  assert.deepEqual((await batch([ping('a'), { jsonrpc: '2.0', method: 'notifications/x' }, ping('b')])).map(({ id }) => id), ['a', 'b']);
  assert.equal((await batch([])).error.code, -32600);
  assert.equal((await batch(Array(101).fill(1))).error.code, -32600);
  await client.initialize();
  assert.equal((await batch([ping('c')])).error.code, -32600);
});

test('missing parameters, a file as cwd and an oversized message get clear errors', async (t) => {
  const client = connect(t);
  await client.initialize();
  assert.equal((await client.request('tools/call', null)).error.code, -32602);
  fs.writeFileSync(path.join(client.root, 'file.txt'), 'x');
  const result = await client.call('run_task', { type: 'code', prompt: 'x', cwd: 'file.txt' });
  assert.match(result.content[0].text, /not a folder/);
  client.raw('x'.repeat(5_200_000));
  assert.match((await client.next()).error.message, /too long/);
  assert.deepEqual((await client.request('ping')).result, {});
});

test('a link inside the root cannot lead out of it', async (t) => {
  const client = connect(t);
  await client.initialize();
  fs.symlinkSync(client.dataDir, path.join(client.root, 'link'), 'junction');
  assert.match((await client.call('run_task', { type: 'code', prompt: 'x', cwd: 'link' })).content[0].text, /outside the allowed folders/);
});

test('the server does not end while a request is still starting', async (t) => {
  let ended = false;
  const started = [];
  const orchestrator = { store: {}, config: { mcp: { allowedRoots: [], allowWrite: false, allowUnreviewed: false, maxQueued: 10 } }, runTask: async ({ signal }) => { started.push({ ended, aborted: signal.aborted }); return { status: 'error' }; } };
  const lines = [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { id: 2, method: 'tools/call', params: { name: 'run_task', arguments: { type: 'code', prompt: 'x' } } }];
  const input = Readable.from([lines.map((line) => `${JSON.stringify({ jsonrpc: '2.0', ...line })}\n`).join('')]);
  await serveMcp({ orchestrator, input, output: new PassThrough().resume(), root: tempDir(t, 'root'), log: () => {} });
  ended = true;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(started.filter((call) => call.ended || !call.aborted), []);
});

test('a client that closes both pipes does not crash the server', async (t) => {
  const client = connect(t);
  await client.initialize();
  const { taskId } = (await client.call('run_task', { type: 'code', prompt: 'wait 60000', wait_seconds: 0 })).structuredContent;
  client.child.stdout.destroy();
  client.raw('{"jsonrpc":"2.0","id":"x","method":"ping"}');
  assert.equal(await client.closed, 0);
  const store = new Store({ file: path.join(client.dataDir, 'mao.sqlite') });
  assert.deepEqual([store.getTask(taskId).state, store.getTask(taskId).answer], ['finished', 'The task was cancelled.']);
  store.close();
});

test('inputs must be inside the MCP roots even when the configuration allows other input folders', async (t) => {
  const client = connect(t);
  await client.initialize();
  // The fixture lists dataDir in security.allowedInputRoots.
  const result = await client.call('run_task', { type: 'code', prompt: 'x', inputs: [path.join(client.dataDir, 'audit.jsonl')] });
  assert.equal(result.structuredContent.status, 'denied');
});
