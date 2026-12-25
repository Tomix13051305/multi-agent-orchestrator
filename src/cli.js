#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyAudit, AuditLog } from './audit.js';
import { loadConfig } from './config.js';
import { buildDoctorReport } from './doctor.js';
import { runPlan, validatePlan } from './graph.js';
import { startDashboard } from './dashboard/server.js';
import { serveMcp } from './mcp-server.js';
import { Orchestrator } from './orchestrator.js';
import { rankAgents } from './router.js';
import { applyWorkspace } from './security/workspace.js';
import { Store } from './store.js';

const FLAGS = new Set(['write', 'no-review', 'json', 'yes', 'allow-delete', 'allow-suspicious-inputs', 'no-fallback', 'demo']);
const VALUES = new Set(['type', 'prompt', 'prompt-file', 'agent', 'model', 'effort', 'cwd', 'limit', 'input', 'port']);

export const USAGE = `Usage:
  mao run --type <type> (--prompt <text> | --prompt-file <file>) [--agent codex|gpt|gemini|local] [--cwd <dir>] [--write]
          [--input <file>]... [--model <id>] [--effort <level>] [--no-review] [--no-fallback] [--allow-suspicious-inputs] [--json]
  mao apply <taskId|planId> [--yes] [--allow-delete] [--json]
  mao plan validate <plan.json>
  mao plan run <plan.json> [--cwd <dir>] [--json]
  mao plan status <planId> [--json]
  mao plan resume <planId> [--json]
  mao route --type <type> [--write] [--json]
  mao history [--limit <n>] [--type <type>] [--json]
  mao status <taskId> [--json]
  mao stats [--type <type>] [--json]
  mao audit verify [--json]
  mao dashboard [--port <n>] [--demo]
  mao mcp
  mao doctor`;

/** Parse argv strictly: unknown options and missing values are errors. */
export function parseArguments(args) {
  const options = { _: [], input: [] };
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (!item.startsWith('--')) { options._.push(item); continue; }
    const name = item.slice(2);
    if (FLAGS.has(name)) options[name] = true;
    else if (VALUES.has(name)) {
      const value = args[index += 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`Option ${item} requires a value.`);
      if (name === 'input') options.input.push(value); else options[name] = value;
    } else throw new Error(`Unknown option: ${item}`);
  }
  return options;
}

const print = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
const show = (value, options, text) => process.stdout.write(options.json ? `${JSON.stringify(value)}\n` : `${text ?? JSON.stringify(value, null, 2)}\n`);

/** Open the store and audit log that belong to this configuration. */
export function openPersistence(config) {
  const dataDir = path.resolve(config.dataDir);
  return { store: new Store({ file: path.join(dataDir, 'mao.sqlite') }), audit: new AuditLog({ file: path.join(dataDir, 'audit.jsonl') }) };
}

async function withOrchestrator(config, action) {
  const { store, audit } = openPersistence(config);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { return await action(new Orchestrator({ config, store, audit }), controller.signal); }
  finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    store.close();
  }
}

function withStore(config, action) {
  const { store } = openPersistence(config);
  try { return action(store); } finally { store.close(); }
}

const limitOption = (options) => (options.limit === undefined ? 20 : Number(options.limit));
const folder = (options) => path.resolve(options.cwd ?? process.cwd());
const readPlan = (file) => {
  if (!file) throw new Error(USAGE);
  try { return JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); } catch (error) { throw new Error(`Cannot read the plan ${file}: ${error.message}`); }
};

async function runCommand(options, config) {
  if (!options.type || (options.prompt === undefined) === (options['prompt-file'] === undefined)) throw new Error(USAGE);
  const prompt = options.prompt ?? fs.readFileSync(path.resolve(options['prompt-file']), 'utf8');
  const result = await withOrchestrator(config, (orchestrator, signal) => orchestrator.runTask({
    type: options.type, prompt, agent: options.agent ?? null, model: options.model ?? null, effort: options.effort ?? null, write: Boolean(options.write),
    // Without --cwd a text task does not get the current folder; only a write task needs a project.
    cwd: options.cwd || options.write ? folder(options) : undefined, inputs: options.input, inputRoot: folder(options), review: !options['no-review'], allowFallback: !options['no-fallback'], allowSuspiciousInputs: Boolean(options['allow-suspicious-inputs']), signal
  }));
  const skipped = result.sandbox.skipped.map(({ file, reason }) => `${file} was not fully scanned for secrets (${reason})`);
  const notes = [...result.warnings, ...skipped].map((warning) => `WARNING: ${warning}\n`).join('');
  const next = options.write && result.verdict === 'pass' ? `\nThe changes are in a separate copy. Review and apply them with: mao apply ${result.taskId}` : '';
  show(result, options, `${result.answer}\n\n${notes}TASK: ${result.taskId}\nAGENT: ${result.agent ?? 'none'}\nVERDICT: ${result.verdict ?? 'not reviewed'}\nSTATUS: ${result.status}${next}`);
  return result.status === 'ok' && (result.verdict === 'pass' || result.verdict === null) ? 0 : 1;
}

function requireApproved(store, id) {
  const task = store.getTask(id);
  const plan = task ? null : store.getPlan(id);
  if (!task && !plan) throw new Error('No task or plan has this id.');
  if (task && !(task.status === 'ok' && task.verdict === 'pass')) throw new Error(`Only a task with verdict "pass" can be applied (this one: ${task.verdict ?? 'not reviewed'}).`);
  if (plan) {
    const writing = plan.steps.filter(({ step_id: stepId }) => plan.definition.steps.find(({ id: known }) => known === stepId)?.write);
    if (!writing.length || !writing.every(({ state, verdict }) => state === 'passed' && verdict === 'pass')) throw new Error('A plan can be applied only when every writing step has verdict "pass".');
  }
}

async function applyCommand(options, config) {
  const id = options._[1];
  if (!id) throw new Error(USAGE);
  withStore(config, (store) => requireApproved(store, id));
  const { audit, store } = openPersistence(config);
  store.close();
  // Logged before the first write, so that no change to a project can happen without a trace.
  if (options.yes) await audit.append({ event: 'apply_started', taskId: id });
  const report = await applyWorkspace({ dataDir: config.dataDir, id, dryRun: !options.yes, allowDelete: Boolean(options['allow-delete']), requireApproval: true });
  if (options.yes) await audit.append({ event: report.applied ? 'changes_applied' : 'apply_refused', taskId: id, metadata: { files: report.changes.length, problems: report.problems.length } });
  const lines = report.changes.map(({ file, change }) => `${change}: ${file}`);
  if (report.unscanned.length) lines.push(`Binary files, only their plain text was scanned for secrets: ${report.unscanned.join(', ')}`);
  if (report.problems.length) lines.push('Nothing was written:', ...report.problems);
  else lines.push(report.applied ? 'Applied.' : report.changes.length ? 'Preview only. Add --yes to write these files.' : 'No changes.');
  show(report, options, lines.join('\n'));
  return report.problems.length ? 1 : 0;
}

async function planCommand(options, config) {
  const [, action, target] = options._;
  if (action === 'validate') {
    const { name, steps } = validatePlan(readPlan(target));
    show({ valid: true, name, steps: steps.length }, options, `Valid plan "${name}" with ${steps.length} steps.`);
    return 0;
  }
  if (action === 'status') {
    const plan = target && withStore(config, (store) => store.getPlan(target));
    if (!plan) throw new Error('Plan not found.');
    show(plan, options, [`${plan.name}: ${plan.state}`, ...plan.steps.map((step) => `  ${step.step_id}: ${step.state}${step.reason ? ` (${step.reason})` : ''}`)].join('\n'));
    return 0;
  }
  if (action !== 'run' && action !== 'resume') throw new Error(USAGE);
  const result = await withOrchestrator(config, (orchestrator, signal) => {
    const onStep = options.json ? undefined : ({ stepId, state, reason }) => process.stderr.write(`${stepId}: ${state}${reason ? ` (${reason})` : ''}\n`);
    if (action === 'run') return runPlan(readPlan(target), { orchestrator, cwd: folder(options), signal, onStep });
    const saved = target && orchestrator.store.getPlan(target);
    if (!saved) throw new Error('Plan not found.');
    return runPlan(saved.definition, { orchestrator, cwd: saved.source ?? undefined, signal, resumeId: target, onStep });
  });
  show(result, options, [`PLAN: ${result.planId}`, `STATE: ${result.state}`, ...(result.state === 'passed' ? result.steps.map(({ id, answer }) => `\n[${id}]\n${answer}`) : [`Continue later with: mao plan resume ${result.planId}`])].join('\n'));
  return result.state === 'passed' ? 0 : 1;
}

function routeCommand(options, config) {
  if (!options.type) throw new Error(USAGE);
  const ranking = withStore(config, (store) => rankAgents({ type: options.type, write: Boolean(options.write) }, { stats: store.agentStats(options.type), limits: store.getProviderLimits(), config }));
  show(ranking, options, [...ranking.ranked.map(({ agent, reason }, index) => `${index + 1}. ${agent}: ${reason}`), ...ranking.excluded.map(({ agent, reason }) => `-  ${agent}: skipped, ${reason}`)].join('\n'));
  return 0;
}

async function mcpCommand(options, config) {
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const { store, audit } = openPersistence(config);
  // Ending the input makes the server cancel and record its running tasks.
  const stop = () => process.stdin.destroy();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { await serveMcp({ orchestrator: new Orchestrator({ config, store, audit }), version }); } finally { store.close(); }
  return 0;
}

async function dashboardCommand(options, config) {
  const port = options.port === undefined ? 4317 : Number(options.port);
  const dashboard = await startDashboard({ port, ...(options.demo ? { demo: true } : { config }) });
  print(`Dashboard${options.demo ? ' with DEMO data' : ''}: ${dashboard.url}\nPress Ctrl+C to stop.`);
  await new Promise((resolve) => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  await dashboard.close();
  return 0;
}

const COMMANDS = {
  mcp: mcpCommand,
  dashboard: dashboardCommand,
  run: runCommand,
  apply: applyCommand,
  plan: planCommand,
  route: routeCommand,
  history: (options, config) => { show(withStore(config, (store) => store.listTasks({ limit: limitOption(options), type: options.type })), options); return 0; },
  status: (options, config) => {
    const task = options._[1] && withStore(config, (store) => store.getTask(options._[1]));
    if (!task) throw new Error('Task not found.');
    show(task, options);
    return 0;
  },
  stats: (options, config) => { show(withStore(config, (store) => store.agentStats(options.type)), options); return 0; },
  audit: async (options, config) => {
    if (options._[1] !== 'verify') throw new Error(USAGE);
    const report = await verifyAudit(path.join(path.resolve(config.dataDir), 'audit.jsonl'));
    show(report, options);
    return report.ok ? 0 : 1;
  },
  doctor: async (options, config) => {
    const report = await buildDoctorReport(config);
    show(report, options);
    return report.nodeSupported ? 0 : 1;
  }
};

async function main(args) {
  try {
    if (!args.length || args[0] === 'help' || args.includes('--help')) { print(USAGE); return args.length ? 0 : 2; }
    const options = parseArguments(args);
    const command = options._[0];
    if (!Object.hasOwn(COMMANDS, command)) throw new Error(USAGE);
    return await COMMANDS[command](options, loadConfig());
  } catch (error) {
    if (args.includes('--json')) process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
    else process.stderr.write(`${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
