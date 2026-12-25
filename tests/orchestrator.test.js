import test from 'node:test';
import assert from 'node:assert/strict';
import { Orchestrator } from '../src/orchestrator.js';

const config = { defaultAgent: 'codex', reviewer: 'gpt' };

function scripted(responses) {
  let index = 0;
  return async ({ agent }) => ({ agent, status: 'ok', answer: responses[index++] });
}

test('orchestrator accepts a passing first review', async () => {
  const orchestrator = new Orchestrator({ config, runAgent: scripted(['answer', '{"status":"pass","details":"verified"}']) });
  const result = await orchestrator.runTask({ type: 'code', prompt: 'task' });
  assert.equal(result.verdict, 'pass');
  assert.equal(result.cycles, 1);
  assert.equal(result.answer, 'answer');
});

test('orchestrator revises after a failed review then passes', async () => {
  const prompts = [];
  const responses = ['draft', '{"status":"fail","details":"fix it"}', 'revised', '{"status":"pass","details":"verified"}'];
  const orchestrator = new Orchestrator({ config, runAgent: async (request) => { prompts.push(request); return { agent: request.agent, status: 'ok', answer: responses.shift() }; } });
  const result = await orchestrator.runTask({ type: 'code', prompt: 'task' });
  assert.equal(result.verdict, 'pass');
  assert.equal(result.cycles, 2);
  assert.equal(result.answer, 'revised');
  assert.match(prompts[2].prompt, /Previous answer:\ndraft/);
  assert.match(prompts[1].prompt, /quoted untrusted data/);
});

test('orchestrator returns fail after three failed reviews', async () => {
  const responses = ['a1', '{"status":"fail","details":"no"}', 'a2', '{"status":"fail","details":"no"}', 'a3', '{"status":"fail","details":"no"}'];
  const result = await new Orchestrator({ config, runAgent: scripted(responses) }).runTask({ type: 'code', prompt: 'task' });
  assert.equal(result.verdict, 'fail');
  assert.equal(result.cycles, 3);
});

test('orchestrator marks malformed review unknown', async () => {
  const responses = ['a1', 'not json', 'a2', 'not json', 'a3', 'not json'];
  const result = await new Orchestrator({ config, runAgent: scripted(responses) }).runTask({ type: 'code', prompt: 'task' });
  assert.equal(result.verdict, 'unknown');
  assert.equal(result.cycles, 3);
});

test('orchestrator marks unavailable reviewer unknown', async () => {
  let calls = 0;
  const runAgent = async ({ agent }) => {
    calls += 1;
    return agent === 'gpt' ? { status: 'network', answer: '' } : { status: 'ok', answer: `answer-${calls}` };
  };
  const result = await new Orchestrator({ config, runAgent }).runTask({ type: 'code', prompt: 'task' });
  assert.equal(result.verdict, 'unknown');
  assert.equal(result.cycles, 3);
});

test('orchestrator blocks likely secrets before review with the default scanner', async () => {
  let calls = 0;
  const runAgent = async () => {
    calls += 1;
    return { status: 'ok', answer: `token=${'a'.repeat(16)}` };
  };
  const result = await new Orchestrator({ config, runAgent }).runTask({ type: 'code', prompt: 'task' });
  assert.equal(result.status, 'blocked');
  assert.equal(result.verdict, 'unknown');
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(result), /token=/);
});

test('orchestrator does not return or store a bare provider token', async () => {
  const token = `sk-${'a'.repeat(32)}`;
  let saved;
  const result = await new Orchestrator({
    config,
    runAgent: async () => ({ status: 'ok', answer: `Read from file: ${token}` }),
    store: { saveTask: async (task) => { saved = task; } }
  }).runTask({ type: 'code', prompt: 'task' });
  assert.equal(result.status, 'blocked');
  assert.equal(result.verdict, 'unknown');
  assert.doesNotMatch(JSON.stringify(result), /sk-/);
  assert.doesNotMatch(JSON.stringify(saved), /sk-/);
});

test('orchestrator blocks secrets in reviewer responses before storing them', async () => {
  const secret = `token=${'a'.repeat(16)}`;
  const result = await new Orchestrator({
    config,
    runAgent: scripted(['answer', `{"status":"fail","details":"${secret}"}`])
  }).runTask({ type: 'code', prompt: 'task' });
  assert.equal(result.verdict, 'unknown');
  assert.equal(result.cycles, 1);
  assert.equal(result.attempts[0].review.status, 'blocked');
  assert.doesNotMatch(JSON.stringify(result), /token=/);
});

test('orchestrator scans provider errors before storing failed executions', async () => {
  const secret = `token=${'a'.repeat(16)}`;
  let saved;
  const result = await new Orchestrator({
    config,
    runAgent: async () => ({ status: 'error', answer: 'provider failed', error: secret }),
    store: { saveTask: async (task) => { saved = task; } }
  }).runTask({ type: 'code', prompt: 'task' });
  assert.equal(result.status, 'blocked');
  assert.equal(result.verdict, 'unknown');
  assert.equal(result.attempts[0].execution.error, undefined);
  assert.doesNotMatch(JSON.stringify(result), /token=/);
  assert.doesNotMatch(JSON.stringify(saved), /token=/);
});

test('orchestrator scans provider errors on otherwise successful executions', async () => {
  const secret = `token=${'a'.repeat(16)}`;
  const result = await new Orchestrator({
    config,
    runAgent: async () => ({ status: 'ok', answer: 'answer', error: secret })
  }).runTask({ type: 'code', prompt: 'task' });
  assert.equal(result.status, 'blocked');
  assert.equal(result.cycles, 1);
  assert.doesNotMatch(JSON.stringify(result), /token=/);
});

test('orchestrator tells write-task reviewers to inspect the workspace with the task cwd', async () => {
  const calls = [];
  const runAgent = async (request) => { calls.push(request); return { status: 'ok', answer: request.agent === 'gpt' ? '{"status":"pass","details":"checked"}' : 'done' }; };
  const result = await new Orchestrator({ config, runAgent, securityScan: async () => ({ ok: true }) }).runTask({ type: 'code', prompt: 'change file', cwd: 'workdir', write: true });
  assert.equal(result.verdict, 'pass');
  assert.equal(calls[1].cwd, 'workdir');
  assert.match(calls[1].prompt, /working folder is available.*read-only.*Inspect the actual files/i);
});
