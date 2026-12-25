import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { AGENTS, loadConfig } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import { checkAnswer } from './checkers.js';
import { TASKS } from './tasks.js';

/** Model ids are saved, but a local model can be configured with a file path, which must not end up in published results. */
const publicModel = (model) => (typeof model === 'string' && !/^[\w.:@-]{1,80}(?:\/[\w.:@-]{1,80})?$/.test(model) ? 'custom model' : model ?? null);

/** Turn one orchestrator result into a benchmark record. Only these fields are saved. */
export async function measure(task, agent, result) {
  const executions = result.attempts.filter(({ purpose, status }) => purpose === 'execute' && status === 'ok');
  const base = { task: task.id, kind: task.id.split('-')[0], agent, model: publicModel(executions[0]?.model ?? result.model), status: result.status, verdict: result.verdict, cycles: result.cycles, durationMs: result.attempts.reduce((sum, { durationMs }) => sum + (durationMs ?? 0), 0) };
  if (!executions.length) return { ...base, measured: false };
  const correct = [];
  for (const { answer } of executions) correct.push(await checkAnswer(task, answer));
  const reviews = [];
  for (const { purpose, verdict, cycle, model, agent: reviewer } of result.attempts) {
    if (purpose !== 'review' || !verdict) continue;
    const reviewed = executions.findIndex((execution) => execution.cycle === cycle);
    reviews.push({ reviewer, model: publicModel(model), verdict: verdict.status, correct: correct[reviewed] });
  }
  // "After" exists only when the loop really ran to its end.
  const complete = result.status === 'ok' && reviews.length === executions.length;
  // The task itself can be ok while the reviewer hit a limit; the record must name the real cause.
  const failed = result.attempts.findLast(({ status }) => status !== 'ok');
  const status = !complete && failed ? failed.status : result.status;
  return { ...base, status, measured: complete, before: correct[0], after: complete ? correct.at(-1) : null, answers: correct, reviews };
}

/** Run all missing tasks. Results are saved after every task, so an interrupted run can go on later. */
export async function runBenchmark({ agents, tasks, file, config, runAgent, log = console.log, now = () => new Date() }) {
  let data = { version: 1, startedAt: now().toISOString(), results: [] };
  try { data = JSON.parse(await fs.readFile(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  // Failed measurements are repeated on the next run.
  data.results = data.results.filter(({ measured }) => measured);
  const done = new Set(data.results.map(({ agent, task }) => `${agent}/${task}`));
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-benchmark-'));
  const orchestrator = new Orchestrator({ config: { ...config, dataDir: workDir }, runAgent });
  let saving = Promise.resolve();
  const save = () => {
    saving = saving.then(async () => {
      const temporary = `${file}.tmp`;
      await fs.mkdir(path.dirname(path.resolve(file)), { recursive: true });
      await fs.writeFile(temporary, `${JSON.stringify(data, null, 1)}\n`);
      await fs.rename(temporary, file);
    });
    return saving;
  };
  try {
    await Promise.all(agents.map(async (agent) => {
      for (const task of tasks) {
        if (done.has(`${agent}/${task.id}`)) continue;
        const result = await orchestrator.runTask({ type: task.type, prompt: task.prompt, agent, allowFallback: false });
        const record = await measure(task, agent, result);
        data.results.push(record);
        data.finishedAt = now().toISOString();
        await save();
        log(`${agent} ${task.id}: ${record.measured ? `before ${record.before ? 'right' : 'wrong'}, after ${record.after ? 'right' : 'wrong'}, ${record.cycles} cycle(s)` : `not measured (${record.status}, ${record.verdict})`}`);
        if (['limit', 'auth'].includes(result.status)) { log(`${agent}: stopped, ${result.status}`); break; }
      }
    }));
  } finally { await fs.rm(workDir, { recursive: true, force: true, maxRetries: 5 }); }
  return data;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { agents: { type: 'string', default: 'codex,local' }, tasks: { type: 'string', default: 'all' }, out: { type: 'string', default: 'benchmark/results/latest.json' } } });
  const agents = values.agents.split(',');
  const unknown = agents.filter((agent) => !AGENTS.includes(agent));
  const ids = values.tasks.split(',');
  const tasks = values.tasks === 'all' ? TASKS : TASKS.filter(({ id }) => ids.includes(id));
  if (unknown.length || !tasks.length || (values.tasks !== 'all' && tasks.length !== ids.length)) throw new Error(`Unknown agent or task. Tasks: ${TASKS.map(({ id }) => id).join(', ')}`);
  await runBenchmark({ agents, tasks, file: values.out, config: loadConfig() });
}
