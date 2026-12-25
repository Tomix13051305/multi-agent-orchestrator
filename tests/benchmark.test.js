import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkAnswer, extractCode } from '../benchmark/checkers.js';
import { buildReport, summaryTable, updateReadme, wilson } from '../benchmark/report.js';
import { runBenchmark } from '../benchmark/run.js';
import { TASKS } from '../benchmark/tasks.js';
import { isReview, tempDir, verdict } from './helpers.js';

test('there are 24 tasks with unique ids, and the logic puzzle has one solution', () => {
  assert.equal(TASKS.length, 24);
  assert.equal(new Set(TASKS.map(({ id }) => id)).size, 24);
  assert.equal(TASKS.find(({ id }) => id === 'reason-knights').solutions.length, 1);
});

for (const task of TASKS) {
  test(`checker: ${task.id}`, async () => {
    assert.equal(await checkAnswer(task, task.reference), true, 'the reference must pass');
    for (const wrong of task.wrong) assert.equal(await checkAnswer(task, wrong), false, `must fail: ${wrong.slice(0, 80)}`);
    assert.ok(!task.prompt.includes(task.reference));
  });
}

test('model-written code cannot read files, start processes or pass by ending the process early', async () => {
  const task = { kind: 'code', exportName: 'f', cases: [[[], 1]] };
  assert.equal(await checkAnswer(task, 'export const f = () => 1;'), true);
  assert.equal(await checkAnswer({ ...task, cases: [[[], []]] }, 'const names = Object.keys(process.env); export const f = () => names;'), true, 'the environment is empty');
  for (const source of [
    'import fs from "node:fs"; fs.readFileSync(process.execPath); export const f = () => 1;',
    'import { execFileSync } from "node:child_process"; execFileSync(process.execPath, ["-v"]); export const f = () => 1;',
    'process.stdout.write("ok"); process.exit(0); export const f = () => 1;'
  ]) assert.equal(await checkAnswer(task, source), false, source);
  assert.equal(extractCode('Text\n```js\nlong code here\n```\nand\n```\nx\n```'), 'long code here\n');
});

const tasks = TASKS.filter(({ id }) => ['reason-days', 'format-mails'].includes(id));
const config = { sandbox: { mode: 'restricted' }, routing: { retryDelayMs: 0 } };

test('accuracy before and after the review loop, saved and resumable', async (t) => {
  const file = path.join(tempDir(t), 'out.json');
  let calls = 0;
  const runAgent = async ({ agent, prompt }) => {
    calls += 1;
    if (isReview(prompt)) return { agent, ...verdict(prompt.includes('must be wrong') ? 'fail' : 'pass') };
    const task = tasks.find((item) => prompt.startsWith(item.prompt));
    return { agent, status: 'ok', answer: task.id === 'reason-days' && !prompt.includes('revision') ? 'must be wrong' : task.reference };
  };
  const options = { agents: ['codex'], tasks, file, config, runAgent, log: () => {} };
  const { results } = await runBenchmark(options);
  assert.deepEqual(results.map(({ task, before, after, cycles }) => [task, before, after, cycles]), [['reason-days', false, true, 2], ['format-mails', true, true, 1]]);
  const used = calls;
  await runBenchmark(options);
  assert.equal(calls, used, 'finished tasks are not repeated');
  assert.ok(!/must be wrong|[A-Z]:\\|\/home\//.test(fs.readFileSync(file, 'utf8')));
});

test('provider failures are not counted as wrong answers', async (t) => {
  const file = path.join(tempDir(t), 'out.json');
  const limited = await runBenchmark({ agents: ['codex'], tasks, file, config, runAgent: async () => ({ status: 'limit', answer: '' }), log: () => {} });
  assert.deepEqual(limited.results.map(({ measured }) => measured), [false], 'the agent stops at the limit');
  const noReviewer = await runBenchmark({ agents: ['codex'], tasks, file, config, runAgent: async ({ prompt }) => (isReview(prompt) ? { status: 'denied', answer: '' } : { status: 'ok', answer: 'x' }), log: () => {} });
  assert.ok(noReviewer.results.every(({ measured, after, status }) => !measured && after === null && status === 'denied'));
  assert.match(summaryTable(noReviewer.results), /\| codex \| .* \| - \| - \| - \| - \| 2 \|/);
});

test('the report contains exactly the numbers of the results', () => {
  const fake = (before, after, extra = {}) => ({ agent: 'codex', task: 'code-x', kind: 'code', model: 'fake-model', measured: true, before, after, verdict: 'pass', reviews: [{ reviewer: 'gpt', model: null, verdict: 'pass', correct: after }], ...extra });
  const results = [fake(true, true), fake(false, true), fake(false, false), { agent: 'codex', task: 'code-y', kind: 'code', measured: false }];
  const report = buildReport({ startedAt: '2030-01-01T00:00:00Z', results });
  assert.match(report, /\| codex \| fake-model \| 1\/3 = 33% \(6-79%\) \| 2\/3 = 67% \(21-94%\) \| 1 \| 0 \| 1 \|/);
  assert.match(report, /^2 tasks with answers that a program can check: 2 JavaScript functions with hidden tests, 0 questions/m);
  assert.match(report, /Reviews of wrong answers: 1, of which 1 were passed by mistake/);
  assert.match(buildReport({ results: [] }), /no results yet/);
  assert.equal(updateReadme('a <!-- benchmark:start -->old<!-- benchmark:end --> b', []), 'a <!-- benchmark:start -->\nNo results yet.\n<!-- benchmark:end --> b');
  assert.deepEqual(wilson(0, 0), null);
});

test('a model configured as a file path is not written to the results', async (t) => {
  const file = path.join(tempDir(t), 'out.json');
  const secretPath = ['C:', 'Users', 'someone', 'model.gguf'].join('\\');
  const run = (model) => runBenchmark({ agents: ['codex'], tasks: tasks.slice(0, 1), file, config: { ...config, agents: { codex: { model }, gpt: { model } } }, runAgent: async ({ prompt }) => (isReview(prompt) ? verdict('pass') : { status: 'ok', answer: 'x' }), log: () => {} });
  const { results: [record] } = await run(secretPath);
  assert.deepEqual([record.model, record.reviews[0].model], ['custom model', 'custom model']);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('someone'));
  fs.rmSync(file);
  assert.equal((await run('qwen/qwen3-8b')).results[0].model, 'qwen/qwen3-8b');
});
