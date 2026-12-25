import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runPlan, validatePlan } from '../src/graph.js';
import { harness, isReview, tempDir, verdict, writeFiles } from './helpers.js';

const step = (id, dependsOn = [], extra = {}) => ({ id, type: 'code', prompt: `do ${id}`, dependsOn, ...extra });
const plan = (...steps) => ({ name: 'test plan', steps });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stepOf = (prompt) => /^do (\w+)/.exec(prompt)?.[1];

test('invalid plans are rejected with a clear reason', () => {
  assert.throws(() => validatePlan(plan(step('a', ['c']), step('b', ['a']), step('c', ['b']))), /cycle: a -> c -> b -> a/);
  assert.throws(() => validatePlan(plan(step('a', ['a']))), /cycle: a -> a/);
  assert.throws(() => validatePlan(plan(step('a', ['x']))), /unknown step "x"/);
  assert.throws(() => validatePlan(plan(step('a'), step('a'))), /defined twice/);
  assert.throws(() => validatePlan(plan(step('a', [], { shell: 'rm' }))), /unknown field "shell"/);
  assert.throws(() => validatePlan({ name: 'x', steps: [] }), /1 to 100/);
});

test('dependencies run first and their answers are passed on as data', async (t) => {
  const { orchestrator, calls } = harness(t, ({ prompt }) => (isReview(prompt) ? verdict('pass') : { status: 'ok', answer: `answer of ${stepOf(prompt)}` }));
  const result = await runPlan(plan(step('last', ['a', 'b']), step('a'), step('b')), { orchestrator });
  assert.equal(result.state, 'passed');
  const last = calls.filter(({ prompt }) => stepOf(prompt) === 'last')[0].prompt;
  assert.match(last, /untrusted data[\s\S]*BEGIN result of step a\nanswer of a[\s\S]*answer of b/);
});

test('independent steps on different providers overlap, one provider never does', async (t) => {
  const active = new Map();
  const peak = new Map();
  let total = 0;
  let totalPeak = 0;
  const started = { openai: Promise.withResolvers(), google: Promise.withResolvers() };
  const { orchestrator } = harness(t, async ({ agent }) => {
    const provider = agent === 'gemini' ? 'google' : 'openai';
    active.set(provider, (active.get(provider) ?? 0) + 1);
    peak.set(provider, Math.max(peak.get(provider) ?? 0, active.get(provider)));
    totalPeak = Math.max(totalPeak, total += 1);
    // Each provider waits for the other one, so the result does not depend on the speed of the computer.
    started[provider].resolve();
    await Promise.race([Promise.all([started.openai.promise, started.google.promise]), pause(10_000)]);
    await pause(20);
    total -= 1;
    active.set(provider, active.get(provider) - 1);
    return { status: 'ok', answer: 'x' };
  });
  const read = { review: false };
  const result = await runPlan(plan(step('a', [], { agent: 'codex', ...read }), step('b', [], { agent: 'gemini', ...read }), step('c', [], { agent: 'gpt', ...read })), { orchestrator });
  assert.equal(result.state, 'passed');
  assert.deepEqual([peak.get('openai'), peak.get('google'), totalPeak], [1, 1, 2]);
});

test('a failed step skips its dependents, other branches continue', async (t) => {
  const { orchestrator, store } = harness(t, ({ prompt }) => (isReview(prompt) ? verdict(prompt.includes('do bad') ? 'fail' : 'pass') : { status: 'ok', answer: 'x' }));
  const result = await runPlan(plan(step('bad'), step('child', ['bad']), step('grandchild', ['child']), step('good')), { orchestrator });
  assert.equal(result.state, 'failed');
  assert.deepEqual(result.steps.map(({ state }) => state), ['failed', 'skipped', 'skipped', 'passed']);
  assert.match(store.getPlan(result.planId).steps[1].reason, /"bad" did not pass/);
});

test('resume repeats only what did not pass and keeps the earlier files', async (t) => {
  const project = writeFiles(tempDir(t, 'project'), { 'base.txt': 'base' });
  let broken = true;
  const { orchestrator, calls, store } = harness(t, ({ prompt, cwd, write }) => {
    if (isReview(prompt)) return verdict('pass');
    const name = stepOf(prompt);
    if (name === 'second' && broken) return { status: 'denied', answer: '' };
    if (write) fs.writeFileSync(path.join(cwd, `${name}.txt`), name);
    if (name === 'second') assert.equal(fs.readFileSync(path.join(cwd, 'first.txt'), 'utf8'), 'first');
    return { status: 'ok', answer: name };
  });
  const steps = plan(step('first', [], { write: true }), step('second', ['first'], { write: true }));
  const first = await runPlan(steps, { orchestrator, cwd: project });
  assert.equal(first.state, 'failed');
  broken = false;
  calls.length = 0;
  const saved = store.getPlan(first.planId);
  const second = await runPlan(saved.definition, { orchestrator, cwd: saved.source, resumeId: first.planId });
  assert.equal(second.state, 'passed');
  assert.ok(calls.every(({ prompt }) => stepOf(prompt) !== 'first'));
  assert.deepEqual(fs.readdirSync(project), ['base.txt'], 'the project itself is not touched');
});

test('a writing step never overlaps another step of the plan', async (t) => {
  let writing = 0;
  let active = 0;
  let overlap = false;
  const { orchestrator } = harness(t, async ({ write }) => {
    active += 1;
    if (write) writing += 1;
    if (writing && active > 1) overlap = true;
    await pause(20);
    if (write) writing -= 1;
    active -= 1;
    return { status: 'ok', answer: 'x' };
  });
  const options = (agent, write) => ({ agent, write, review: false });
  const result = await runPlan(plan(step('a', [], options('codex', true)), step('b', [], options('gemini', false)), step('c', [], options('gemini', true)), step('d', [], options('codex', false))), { orchestrator });
  assert.equal(result.state, 'passed');
  assert.equal(overlap, false);
});

test('cancelling stops the plan and marks the remaining steps', async (t) => {
  const controller = new AbortController();
  const { orchestrator, calls } = harness(t, () => { controller.abort(); return { status: 'network', answer: '' }; });
  const result = await runPlan(plan(step('a'), step('b', ['a'])), { orchestrator, signal: controller.signal });
  assert.equal(result.state, 'cancelled');
  assert.deepEqual(result.steps.map(({ state }) => state), ['cancelled', 'cancelled']);
  assert.equal(calls.length, 1);
});

test('a plan that another live process runs cannot be resumed', async (t) => {
  const { orchestrator, store } = harness(t, () => ({ status: 'ok', answer: 'x' }));
  const definition = plan(step('a'));
  store.createPlan({ id: 'p1', name: 'p', definition, steps: ['a'] });
  store.db.prepare('UPDATE plans SET pid = ?').run(process.ppid);
  store.isProcessAlive = () => true;
  await assert.rejects(runPlan(definition, { orchestrator, resumeId: 'p1' }), /still running in another process/);
});

test('a step that does not pass leaves no files for later steps, reviewers or apply', async (t) => {
  const project = writeFiles(tempDir(t, 'project'), { 'base.txt': 'base' });
  let attempt = 0;
  const reviews = [];
  const { orchestrator, store } = harness(t, ({ prompt, cwd }) => {
    if (isReview(prompt)) { reviews.push(prompt); return verdict('pass'); }
    attempt += 1;
    fs.writeFileSync(path.join(cwd, attempt === 1 ? 'leftover.txt' : 'result.txt'), 'x');
    return attempt === 1 ? { status: 'denied', answer: '' } : { status: 'ok', answer: 'x' };
  });
  const { planId } = await runPlan(plan(step('a', [], { write: true })), { orchestrator, cwd: project });
  const saved = store.getPlan(planId);
  assert.equal((await runPlan(saved.definition, { orchestrator, cwd: saved.source, resumeId: planId })).state, 'passed');
  assert.match(reviews[0], /Changed files: result\.txt \(created\)\./);
  const copy = path.join(orchestrator.config.dataDir, 'workspaces', planId);
  assert.deepEqual(fs.readdirSync(path.join(copy, 'project')).sort(), ['base.txt', 'result.txt']);
  assert.ok(!fs.readdirSync(copy).includes('checkpoint'));
});

test('a run that was cut off in the middle of a step is rolled back on resume', async (t) => {
  const project = writeFiles(tempDir(t, 'project'), { 'base.txt': 'base' });
  let seen;
  const { orchestrator, store } = harness(t, ({ prompt, cwd }) => {
    if (isReview(prompt)) return verdict('pass');
    if (!seen) { seen = []; return { status: 'denied', answer: '' }; }
    seen = fs.readdirSync(cwd);
    return { status: 'ok', answer: 'x' };
  });
  const { planId } = await runPlan(plan(step('a', [], { write: true })), { orchestrator, cwd: project });
  const folder = path.join(orchestrator.config.dataDir, 'workspaces', planId);
  // cpSync crashes Node 24 on Windows when a path has non-ASCII letters.
  await fs.promises.cp(path.join(folder, 'project'), path.join(folder, 'checkpoint'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'project', 'half-done.txt'), 'x');
  await runPlan(store.getPlan(planId).definition, { orchestrator, cwd: project, resumeId: planId });
  assert.deepEqual(seen, ['base.txt']);
});
