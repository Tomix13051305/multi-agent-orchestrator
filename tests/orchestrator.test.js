import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyWorkspace } from '../src/security/workspace.js';
import { FAKE_AI_KEY, FAKE_AWS_KEY, harness, isReview, tempDir, verdict, writeFiles } from './helpers.js';

const task = { type: 'code', prompt: 'Write a function' };

test('a passing first review ends the task after one cycle', async (t) => {
  const { orchestrator, store } = harness(t, ({ prompt }) => (isReview(prompt) ? verdict('pass') : { status: 'ok', answer: 'answer' }));
  const result = await orchestrator.runTask(task);
  assert.deepEqual([result.status, result.verdict, result.cycles, result.answer, result.agent, result.reviewer], ['ok', 'pass', 1, 'answer', 'codex', 'gpt']);
  assert.equal(store.getTask(result.taskId).verdict, 'pass');
});

test('remarks and the previous answer go back to the worker', async (t) => {
  const answers = ['draft', 'revised'];
  const verdicts = [verdict('fail', 'handle empty input'), verdict('pass')];
  const { orchestrator, calls } = harness(t, ({ prompt }) => (isReview(prompt) ? verdicts.shift() : { status: 'ok', answer: answers.shift() }));
  const result = await orchestrator.runTask(task);
  assert.deepEqual([result.verdict, result.cycles, result.answer], ['pass', 2, 'revised']);
  assert.match(calls[2].prompt, /draft/);
  assert.match(calls[2].prompt, /handle empty input/);
});

test('three failed reviews are reported as fail, never as pass', async (t) => {
  const { orchestrator, calls } = harness(t, ({ prompt }) => (isReview(prompt) ? verdict('fail') : { status: 'ok', answer: 'x' }));
  const result = await orchestrator.runTask(task);
  assert.deepEqual([result.verdict, result.cycles, calls.length], ['fail', 3, 6]);
});

test('a malformed review is unknown', async (t) => {
  const { orchestrator } = harness(t, ({ prompt }) => ({ status: 'ok', answer: isReview(prompt) ? 'Looks good, pass!' : 'x' }));
  assert.equal((await orchestrator.runTask(task)).verdict, 'unknown');
});

test('when no reviewer answers the verdict is unknown and no more cycles are spent', async (t) => {
  const { orchestrator, calls } = harness(t, ({ prompt }) => (isReview(prompt) ? { status: 'denied', answer: '' } : { status: 'ok', answer: 'x' }));
  const result = await orchestrator.runTask(task);
  assert.deepEqual([result.status, result.verdict, result.cycles, calls.length], ['ok', 'unknown', 1, 2]);
  assert.match(result.warnings.join(), /Reviewer unavailable/);
});

test('a secret in an answer is blocked and stored nowhere', async (t) => {
  const { orchestrator, calls, store, dataDir } = harness(t, () => ({ status: 'ok', answer: `found ${FAKE_AWS_KEY}` }));
  const result = await orchestrator.runTask({ ...task, prompt: `Use ${FAKE_AI_KEY} to log in` });
  assert.equal(result.status, 'blocked');
  assert.equal(calls.length, 1, 'neither a reviewer nor another agent may see it');
  store.close();
  const stored = fs.readdirSync(dataDir).filter((name) => /mao\.sqlite|audit/.test(name)).map((name) => fs.readFileSync(path.join(dataDir, name), 'latin1')).join('');
  for (const secret of [FAKE_AWS_KEY, FAKE_AI_KEY]) {
    assert.ok(!stored.includes(secret));
    assert.ok(!JSON.stringify(result).includes(secret));
  }
});

test('secrets in errors and reviews are kept out of the result and the store', async (t) => {
  const failing = harness(t, () => ({ status: 'error', answer: '', error: `bad key ${FAKE_AI_KEY}` }));
  const first = await failing.orchestrator.runTask(task);
  assert.equal(first.status, 'error');
  const leaking = harness(t, ({ prompt }) => (isReview(prompt) ? verdict('fail', `it contains ${FAKE_AWS_KEY}`) : { status: 'ok', answer: 'x' }));
  const second = await leaking.orchestrator.runTask(task);
  assert.equal(second.verdict, 'unknown');
  const everything = JSON.stringify([first, second, failing.store.getTask(first.taskId), leaking.store.getTask(second.taskId)]);
  assert.ok(!everything.includes(FAKE_AI_KEY) && !everything.includes(FAKE_AWS_KEY));
});

test('a write task works on a copy, and the reviewer sees the changed files there', async (t) => {
  const project = writeFiles(tempDir(t, 'project'), { 'a.txt': 'old', '.env': 'X=1' });
  const { orchestrator, calls } = harness(t, ({ prompt, cwd, write }) => {
    if (isReview(prompt)) { assert.equal(write, false); return verdict(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8') === 'new' ? 'pass' : 'fail'); }
    assert.equal(fs.existsSync(path.join(cwd, '.env')), false);
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'new');
    return { status: 'ok', answer: 'done' };
  });
  const result = await orchestrator.runTask({ ...task, write: true, cwd: project });
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(result.sandbox.changes, [{ file: 'a.txt', change: 'modified' }]);
  assert.match(calls[1].prompt, /Inspect the actual files.*a\.txt \(modified\)/);
  assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), 'old');
});

test('a secret written to a file blocks the task and names file and line', async (t) => {
  const { orchestrator, calls } = harness(t, ({ cwd }) => { fs.writeFileSync(path.join(cwd, 'conf.js'), `// setup\nconst id = "${FAKE_AWS_KEY}";\n`); return { status: 'ok', answer: 'done' }; });
  const result = await orchestrator.runTask({ ...task, write: true });
  assert.equal(result.status, 'blocked');
  assert.match(result.answer, /aws-access-key in conf\.js line 2/);
  assert.equal(calls.length, 1);
});

test('a limit moves the task to another provider and is remembered', async (t) => {
  const { orchestrator, calls, store } = harness(t, ({ agent }) => (agent === 'gemini' ? { status: 'ok', answer: 'by gemini' } : { status: 'limit', answer: '', error: 'usage limit, try again in 3 hours' }), { now: () => Date.parse('2030-01-01T00:00:00Z') });
  const result = await orchestrator.runTask({ ...task, review: false });
  assert.equal(result.agent, 'gemini');
  assert.deepEqual(calls.map(({ agent }) => agent), ['codex', 'gemini'], 'gpt shares the limit of codex');
  assert.equal(store.getProviderLimits()[0].until, '2030-01-01T03:00:00.000Z');
  const next = await orchestrator.runTask({ ...task, review: false });
  assert.equal(calls.length, 3);
  assert.match(next.routing.excluded[0].reason, /openai is unavailable/);
});

test('network errors are retried on the same agent, then another agent takes over', async (t) => {
  const { orchestrator, calls } = harness(t, ({ agent }) => (agent === 'codex' ? { status: 'network', answer: '' } : { status: 'ok', answer: 'x' }), { config: { routing: { maxRetries: 2 } } });
  const result = await orchestrator.runTask({ ...task, review: false });
  assert.deepEqual(calls.map(({ agent }) => agent), ['codex', 'codex', 'codex', 'gpt']);
  assert.equal(result.agent, 'gpt');
});

test('denied is final, and allowFallback:false keeps the chosen agent', async (t) => {
  const denied = harness(t, () => ({ status: 'denied', answer: '' }));
  assert.equal((await denied.orchestrator.runTask(task)).status, 'denied');
  assert.equal(denied.calls.length, 1);
  const limited = harness(t, () => ({ status: 'limit', answer: '' }));
  assert.equal((await limited.orchestrator.runTask({ ...task, agent: 'gpt', allowFallback: false })).status, 'limit');
  assert.deepEqual(limited.calls.map(({ agent }) => agent), ['gpt']);
  assert.equal((await limited.orchestrator.runTask({ ...task, agent: 'gpt', allowFallback: false })).status, 'limit');
  assert.equal(limited.calls.length, 1, 'a known limit is not tried again');
});

test('the local model is the last reserve and marks its review as fallback', async (t) => {
  const { orchestrator, calls } = harness(t, ({ agent, prompt }) => (agent !== 'local' ? { status: 'limit', answer: '' } : isReview(prompt) ? verdict('pass') : { status: 'ok', answer: 'x' }));
  const result = await orchestrator.runTask(task);
  assert.deepEqual([result.agent, result.verdict, result.reviewerTier], ['local', 'pass', 'fallback']);
  const writing = await orchestrator.runTask({ ...task, write: true });
  assert.equal(writing.status, 'limit');
  assert.ok(calls.every(({ agent, write }) => !(agent === 'local' && write)));
});

test('without a configured reviewer another provider reviews', async (t) => {
  const { orchestrator } = harness(t, ({ prompt }) => (isReview(prompt) ? verdict('pass') : { status: 'ok', answer: 'x' }), { config: { reviewer: null } });
  assert.equal((await orchestrator.runTask(task)).reviewer, 'gemini');
});

test('model settings of the caller are not passed to a fallback agent', async (t) => {
  const { orchestrator, calls } = harness(t, ({ agent }) => (agent === 'codex' ? { status: 'limit', answer: '' } : { status: 'ok', answer: 'x' }), { config: { agents: { gemini: { model: 'g-model' } } } });
  await orchestrator.runTask({ ...task, agent: 'codex', model: 'special', review: false });
  assert.deepEqual(calls.map(({ model }) => model), ['special', 'g-model']);
});

test('one provider never runs two calls at once, different providers overlap', async (t) => {
  const started = { openai: Promise.withResolvers(), google: Promise.withResolvers() };
  const active = { openai: 0, google: 0 };
  const peak = { openai: 0, google: 0, total: 0 };
  const { orchestrator } = harness(t, async ({ agent }) => {
    const provider = agent === 'gemini' ? 'google' : 'openai';
    active[provider] += 1;
    peak[provider] = Math.max(peak[provider], active[provider]);
    peak.total = Math.max(peak.total, active.openai + active.google);
    // Each provider waits for the other one, so the result does not depend on the speed of the computer.
    started[provider].resolve();
    await Promise.race([Promise.all([started.openai.promise, started.google.promise]), new Promise((resolve) => setTimeout(resolve, 10_000))]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active[provider] -= 1;
    return { status: 'ok', answer: 'x' };
  });
  await Promise.all(['codex', 'gpt', 'gemini', 'codex'].map((agent) => orchestrator.runTask({ ...task, agent, review: false })));
  assert.deepEqual(peak, { openai: 1, google: 1, total: 2 });
});

test('a cancelled task stops waiting and is recorded', async (t) => {
  const controller = new AbortController();
  const { orchestrator, store } = harness(t, () => { controller.abort(); return { status: 'network', answer: '' }; });
  const result = await orchestrator.runTask({ ...task, signal: controller.signal });
  assert.equal(result.status, 'error');
  assert.match(result.answer, /cancelled/);
  assert.equal(store.getTask(result.taskId).state, 'finished');
});

test('storage failures are not hidden', async (t) => {
  const { orchestrator, store } = harness(t, () => ({ status: 'ok', answer: 'x' }));
  store.startAttempt = () => { throw new Error('disk full'); };
  await assert.rejects(orchestrator.runTask(task), /disk full/);
});

test('a read-only task sees a filtered copy that is removed afterwards', async (t) => {
  const project = writeFiles(tempDir(t, 'project'), { 'a.txt': 'text', '.env': 'X=1', 'keys/id_rsa': 'k' });
  let seen;
  const { orchestrator, dataDir } = harness(t, ({ cwd }) => { seen = [cwd, fs.readdirSync(cwd)]; return { status: 'ok', answer: 'x' }; });
  const result = await orchestrator.runTask({ ...task, cwd: project, review: false });
  assert.deepEqual(seen[1], ['a.txt']);
  assert.ok(!seen[0].startsWith(project));
  assert.match(result.warnings.join(), /2 links or credential files/);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'workspaces')), []);
});

test('an explicitly chosen local model or local reviewer is used first', async (t) => {
  const { orchestrator, calls } = harness(t, ({ prompt }) => (isReview(prompt) ? verdict('pass') : { status: 'ok', answer: 'x' }), { config: { reviewer: 'local' } });
  await orchestrator.runTask({ ...task, agent: 'local' });
  assert.deepEqual(calls.map(({ agent }) => agent), ['local', 'local'], 'nothing may be sent to a cloud agent');
});

test('files that change after the review are not applied', async (t) => {
  const project = writeFiles(tempDir(t, 'project'), { 'a.txt': 'old' });
  const { orchestrator, dataDir } = harness(t, ({ prompt, cwd }) => {
    if (isReview(prompt)) return verdict('pass');
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'reviewed');
    return { status: 'ok', answer: 'done' };
  });
  const { taskId } = await orchestrator.runTask({ ...task, write: true, cwd: project });
  const apply = () => applyWorkspace({ dataDir, id: taskId, dryRun: false, requireApproval: true });
  const copy = path.join(dataDir, 'workspaces', taskId, 'project', 'a.txt');
  fs.writeFileSync(copy, 'changed later');
  assert.deepEqual((await apply()).problems, ['a.txt: changed after the review']);
  assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), 'old');
  fs.writeFileSync(copy, 'reviewed');
  assert.equal((await apply()).applied, true);
});

test('a secret in a file name blocks the task and is not repeated', async (t) => {
  const { orchestrator, calls } = harness(t, ({ cwd }) => { fs.writeFileSync(path.join(cwd, `${FAKE_AWS_KEY}.txt`), 'x'); return { status: 'ok', answer: 'done' }; });
  const result = await orchestrator.runTask({ ...task, write: true });
  assert.deepEqual([result.status, calls.length], ['blocked', 1]);
  assert.ok(!JSON.stringify(result).includes(FAKE_AWS_KEY));
});
