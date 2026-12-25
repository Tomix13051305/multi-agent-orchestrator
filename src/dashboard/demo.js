import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLog } from '../audit.js';
import { Store } from '../store.js';

const MINUTE = 60_000;
const TASKS = [
  ['code', 'Add input validation to the signup form', 'codex', [['fail', 'The empty string is accepted.'], ['pass', 'All cases checked.']]],
  ['docs', 'Write the installation section of the README', 'gemini', [['pass', 'Commands match package.json.']]],
  ['analysis', 'Find out why the nightly import takes 40 minutes', 'gpt', [['pass', 'The slow query is confirmed.']]],
  ['code', 'Replace the date helper with Intl.DateTimeFormat', 'codex', [['fail', 'Time zone is ignored.'], ['fail', 'Still wrong for UTC.'], ['fail', 'Test is missing.']]],
  ['research', 'Compare three SQLite backup methods', 'gemini', [['pass', 'Sources open and support the text.']]],
  ['translation', 'Translate the error messages to Latvian', 'local', [['unknown', 'The reviewer could not check the terms.']]]
];

/** Create a temporary database with invented tasks for `mao dashboard --demo`. */
export async function createDemoData() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-dashboard-demo-'));
  const store = new Store({ file: path.join(dataDir, 'mao.sqlite') });
  const audit = new AuditLog({ file: path.join(dataDir, 'audit.jsonl') });
  const start = Date.now() - 70 * MINUTE;
  const at = (minutes) => new Date(start + minutes * MINUTE).toISOString();
  const providers = { codex: 'openai', gpt: 'openai', gemini: 'google', local: 'local' };
  for (const [index, [type, prompt, agent, reviews]] of TASKS.entries()) {
    const id = `demo-${index + 1}`;
    store.createTask({ id, type, prompt, agent, createdAt: at(index * 10) });
    await audit.append({ event: 'task_started', taskId: id, agent, prompt, metadata: { type } });
    for (const [round, [verdict, details]] of reviews.entries()) {
      const cycle = round + 1;
      store.finishAttempt({ attemptId: store.startAttempt({ taskId: id, cycle, purpose: 'execute', agent, provider: providers[agent] }), status: 'ok', durationMs: 42_000 });
      store.finishAttempt({ attemptId: store.startAttempt({ taskId: id, cycle, purpose: 'review', agent: 'gpt', provider: 'openai' }), status: 'ok', verdict, details, durationMs: 18_000 });
      await audit.append({ event: 'verdict', taskId: id, agent: 'gpt', metadata: { cycle, status: verdict } });
    }
    store.finishTask({ taskId: id, status: 'ok', verdict: reviews.at(-1)[0], cycles: reviews.length, answer: 'demo', agent, finishedAt: at(index * 10 + 3 * reviews.length) });
  }
  store.createTask({ id: 'demo-7', type: 'code', prompt: 'Cache the exchange rates for one hour', agent: 'codex', createdAt: at(68) });
  store.startAttempt({ taskId: 'demo-7', cycle: 1, purpose: 'execute', agent: 'codex', provider: 'openai' });
  await audit.append({ event: 'agent_started', taskId: 'demo-7', agent: 'codex', metadata: { cycle: 1, purpose: 'execute' } });
  store.setProviderLimit({ provider: 'google', status: 'limit', until: new Date(Date.now() + 3 * 60 * MINUTE).toISOString() });
  await audit.append({ event: 'provider_limit', agent: 'gemini', metadata: { provider: 'google', status: 'limit' } });
  const steps = ['design', 'risks', 'code', 'docs'];
  store.createPlan({ id: 'demo-plan', name: 'Slugify helper', definition: { name: 'Slugify helper', steps: [] }, steps });
  ['passed', 'passed', 'running', 'pending'].forEach((state, index) => store.updatePlanStep({ planId: 'demo-plan', stepId: steps[index], state }));
  store.close();
  return { dataDir, remove: () => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }) };
}
