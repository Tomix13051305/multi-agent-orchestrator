import { randomUUID } from 'node:crypto';
import { AGENTS } from './config.js';
import { createCheckpoint, createWorkspace, dropCheckpoint, openWorkspace, rollback } from './security/workspace.js';

const STEP_KEYS = new Set(['id', 'type', 'prompt', 'dependsOn', 'agent', 'write', 'inputs', 'review', 'model', 'effort']);
const MAX_STEPS = 100;

function findCycle(steps) {
  const dependencies = new Map(steps.map(({ id, dependsOn }) => [id, dependsOn]));
  const finished = new Set();
  const trail = [];
  const visit = (id) => {
    if (finished.has(id)) return null;
    if (trail.includes(id)) return [...trail.slice(trail.indexOf(id)), id];
    trail.push(id);
    for (const next of dependencies.get(id)) { const cycle = visit(next); if (cycle) return cycle; }
    trail.pop();
    finished.add(id);
    return null;
  };
  for (const { id } of steps) { const cycle = visit(id); if (cycle) return cycle; }
  return null;
}

/** Check a plan and fill in defaults. Throws one error that lists every problem. */
export function validatePlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object' || typeof plan.name !== 'string' || !plan.name.trim() || !Array.isArray(plan.steps)) throw new Error('A plan needs a name and a list of steps');
  if (!plan.steps.length || plan.steps.length > MAX_STEPS) throw new Error(`A plan needs 1 to ${MAX_STEPS} steps`);
  const ids = new Set();
  const steps = plan.steps.map((step, index) => {
    const label = `step ${typeof step?.id === 'string' ? `"${step.id}"` : index + 1}`;
    if (!step || typeof step !== 'object') { errors.push(`${label} must be an object`); return { id: String(index), dependsOn: [] }; }
    if (typeof step.id !== 'string' || !/^[\w-]{1,60}$/.test(step.id)) errors.push(`${label} needs an id made of letters, digits, "-" or "_"`);
    if (ids.has(step.id)) errors.push(`${label} is defined twice`);
    ids.add(step.id);
    for (const key of Object.keys(step)) if (!STEP_KEYS.has(key)) errors.push(`${label} has an unknown field "${key}"`);
    if (typeof step.type !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/i.test(step.type)) errors.push(`${label} needs a type`);
    if (typeof step.prompt !== 'string' || !step.prompt.trim()) errors.push(`${label} needs a prompt`);
    if (step.agent !== undefined && !AGENTS.includes(step.agent)) errors.push(`${label} has an unknown agent "${step.agent}"`);
    if (step.agent === 'local' && step.write) errors.push(`${label}: the local model cannot write files`);
    for (const key of ['write', 'review']) if (step[key] !== undefined && typeof step[key] !== 'boolean') errors.push(`${label}: ${key} must be true or false`);
    for (const key of ['dependsOn', 'inputs']) if (step[key] !== undefined && !Array.isArray(step[key])) errors.push(`${label}: ${key} must be a list`);
    return { write: false, review: true, ...step, dependsOn: Array.isArray(step.dependsOn) ? [...new Set(step.dependsOn)] : [], inputs: Array.isArray(step.inputs) ? step.inputs : [] };
  });
  for (const { id, dependsOn } of steps) for (const dependency of dependsOn) if (!ids.has(dependency)) errors.push(`step "${id}" depends on unknown step "${dependency}"`);
  if (errors.length) throw new Error(`Invalid plan: ${errors.join('; ')}`);
  const cycle = findCycle(steps);
  if (cycle) throw new Error(`Invalid plan: the steps depend on each other in a cycle: ${cycle.join(' -> ')}`);
  return { name: plan.name.trim(), steps };
}

/** Many readers or one writer, in arrival order. */
class ReadWriteLock {
  #readers = 0;
  #writing = false;
  #queue = [];

  async run(write, action) {
    await new Promise((resolve) => { this.#queue.push({ write, resolve }); this.#next(); });
    try { return await action(); }
    finally { if (write) this.#writing = false; else this.#readers -= 1; this.#next(); }
  }

  #next() {
    while (this.#queue.length && !this.#writing && !(this.#queue[0].write && this.#readers)) {
      const { write, resolve } = this.#queue.shift();
      if (write) this.#writing = true; else this.#readers += 1;
      resolve();
    }
  }
}

const isDone = (step, result) => result.status === 'ok' && (step.review ? result.verdict === 'pass' : true);

/**
 * Run a plan. Steps start as soon as their dependencies are done; the orchestrator allows one running call per provider.
 * With `resumeId`, steps that already passed are not repeated.
 * @returns {Promise<{planId: string, state: 'passed'|'failed'|'cancelled', workspace: string|null, steps: object[]}>}
 */
export async function runPlan(plan, { orchestrator, cwd, signal, maxParallel = 4, resumeId, planId = resumeId ?? randomUUID(), onStep = () => {} }) {
  if (!Number.isInteger(maxParallel) || maxParallel < 1) throw new Error('maxParallel must be a positive integer');
  const { store, config } = orchestrator;
  const { name, steps } = validatePlan(plan);
  const results = new Map();
  if (resumeId) {
    if (!store) throw new Error('Resuming a plan needs the task store');
    store.claimPlan(resumeId);
    for (const saved of store.getPlan(resumeId).steps) if (saved.state === 'passed') results.set(saved.step_id, { state: 'passed', taskId: saved.task_id, status: saved.status, verdict: saved.verdict, answer: saved.answer, reason: null });
  } else store?.createPlan({ id: planId, name, definition: { name, steps }, source: cwd ?? null, steps: steps.map(({ id }) => id) });

  const lock = new ReadWriteLock();
  const running = new Map();
  let failure = null;
  const finish = (step, result) => {
    results.set(step.id, result);
    store?.updatePlanStep({ planId, stepId: step.id, ...result });
    onStep({ planId, stepId: step.id, ...result });
  };
  let workspace = null;

  const execute = async (step) => {
    const inputs = [...step.inputs, ...step.dependsOn.map((id) => ({ name: `result of step ${id}`, text: results.get(id).answer }))];
    const taskId = randomUUID();
    store?.updatePlanStep({ planId, stepId: step.id, state: 'running', taskId });
    onStep({ planId, stepId: step.id, state: 'running', taskId });
    const { id, dependsOn, ...task } = step;
    if (step.write) await createCheckpoint(workspace);
    const result = await orchestrator.runTask({ ...task, agent: step.agent ?? null, model: step.model ?? null, taskId, inputs, cwd, workspace, signal });
    const done = isDone(step, result);
    if (step.write) await (done ? dropCheckpoint : rollback)(workspace);
    finish(step, { state: done ? 'passed' : signal?.aborted ? 'cancelled' : 'failed', taskId, status: result.status, verdict: result.verdict, answer: result.answer, reason: done ? null : `status ${result.status}, verdict ${result.verdict}` });
  };

  try {
    // One shared copy for the whole plan, so that later steps see the files of earlier ones.
    if (steps.some(({ write }) => write)) workspace = resumeId ? await openWorkspace({ source: cwd, dataDir: config.dataDir, id: planId }) : await createWorkspace({ source: cwd, dataDir: config.dataDir, id: planId });
    // A checkpoint that still exists means that the last run was cut off in the middle of a step.
    if (workspace) await rollback(workspace);
    while (results.size < steps.length && !failure) {
      let changed = false;
      for (const step of steps) {
        if (results.has(step.id) || running.has(step.id)) continue;
        const failedDependency = step.dependsOn.find((id) => results.has(id) && results.get(id).state !== 'passed');
        if (signal?.aborted || failedDependency) {
          finish(step, { state: signal?.aborted ? 'cancelled' : 'skipped', reason: signal?.aborted ? 'the plan was cancelled' : `step "${failedDependency}" did not pass` });
          changed = true;
        } else if (running.size < maxParallel && step.dependsOn.every((id) => results.has(id))) {
          const work = workspace ? lock.run(step.write, () => execute(step)) : execute(step);
          running.set(step.id, work.catch((error) => { failure ??= error; }).finally(() => running.delete(step.id)));
        }
      }
      if (!changed && running.size) await Promise.race(running.values());
    }
    await Promise.all(running.values());
    if (failure) throw failure;
  } catch (error) {
    await Promise.all(running.values());
    store?.finishPlan({ id: planId, state: 'failed' });
    throw error;
  }
  const list = steps.map(({ id }) => ({ id, ...results.get(id) }));
  const state = list.every((step) => step.state === 'passed') ? 'passed' : signal?.aborted ? 'cancelled' : 'failed';
  store?.finishPlan({ id: planId, state });
  return { planId, state, workspace: workspace?.id ?? null, steps: list };
}
