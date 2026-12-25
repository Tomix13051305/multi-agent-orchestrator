import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runAgent as defaultRunAgent } from './agent.js';
import { AGENTS, PROVIDERS, resolveConfig } from './config.js';
import { KeyedLocks } from './locks.js';
import { buildReviewPrompt, buildRevisionPrompt, parseVerdict } from './review.js';
import { parseResetTime, rankAgents } from './router.js';
import { prepareInputs, TaskRefused } from './security/inputs.js';
import { resolveSandbox } from './security/sandbox.js';
import { describeSecrets, redact, scanSecrets } from './security/secrets.js';
import { createWorkspace, diffSnapshots, readApproval, saveApproval, scanChangedFiles, snapshot } from './security/workspace.js';

export const MAX_CYCLES = 3;

/** Coordinates routing, execution, security checks and independent review. */
export class Orchestrator {
  #sandbox;

  /**
   * @param {object} options
   * @param {object} [options.config] partial or full configuration
   * @param {Function} [options.runAgent] replaces the real providers, for example in tests
   * @param {object} [options.store] Store instance
   * @param {object} [options.audit] AuditLog instance
   * @param {KeyedLocks} [options.locks] one running call per provider
   */
  constructor({ config = {}, runAgent = defaultRunAgent, store, audit, locks, sleep = delay, now = Date.now, resolveSandbox: sandbox = resolveSandbox } = {}) {
    this.config = resolveConfig(config);
    this.store = store;
    this.audit = audit;
    this.sleep = sleep;
    this.now = now;
    this.runAgent = runAgent;
    this.locks = locks ?? new KeyedLocks({ directory: store ? path.join(path.resolve(this.config.dataDir), 'locks') : undefined });
    this.#sandbox = sandbox;
    // Side calls (the local injection check) obey the same one-call-per-provider rule.
    this.lockedRunAgent = (request, context) => this.locks.run(PROVIDERS[request.agent], () => this.runAgent(request, context), { signal: request.signal });
  }

  /**
   * Run one task until a reviewer passes it, at most three cycles.
   * Expected failures are returned; only storage and programming errors are thrown.
   */
  async runTask(options) {
    const { type, prompt, agent = null, write = false, review = true, taskId = randomUUID(), model = null } = options;
    if (typeof type !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/i.test(type)) throw new Error('Task type must be a short word such as "code"');
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Task prompt must not be empty');
    if (agent !== null && !AGENTS.includes(agent)) throw new Error(`Unknown agent: ${agent}`);
    this.store?.createTask({ id: taskId, type, prompt, agent, model });
    await this.#log({ event: 'task_started', taskId, agent, prompt, metadata: { type, write, review } });
    const context = { ...options, type, prompt, agent, write, review, taskId, model, attempts: [], warnings: [], cycles: 0, unavailable: new Set(), sandbox: null };
    let outcome;
    try { outcome = await this.#cycles(context); }
    catch (error) {
      const refused = error instanceof TaskRefused || error.name === 'AbortError';
      outcome = { status: error instanceof TaskRefused ? error.status : 'error', verdict: review ? 'unknown' : null, answer: redact(error.name === 'AbortError' ? 'The task was cancelled.' : error.message) };
      if (!refused) {
        // Leave a truthful record even when the failure is ours, then report it to the caller.
        try { this.store?.finishTask({ taskId, status: 'error', verdict: outcome.verdict, cycles: context.cycles, answer: outcome.answer }); } catch { /* the original error matters more */ }
        throw error;
      }
      if (outcome.status === 'blocked') await this.#log({ event: 'security_blocked', taskId, metadata: { details: outcome.answer } });
    }
    finally {
      // The copy of a read-only task has served its purpose. A write task keeps it for "mao apply".
      if (!write && !options.workspace && context.workspaceState) {
        // On Windows a helper process of the agent can hold the folder for a moment after the agent has ended.
        try {
          await fs.rm(path.dirname(context.workspaceState.root), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
          context.sandbox.workspace = null;
        } catch (error) { context.warnings.push(`The temporary project copy could not be removed (${error.code}): workspace ${taskId}`); }
      }
    }
    const last = context.lastExecution;
    const result = {
      taskId, status: outcome.status, verdict: outcome.verdict, agent: last?.agent ?? agent, provider: last?.provider ?? null, model: last?.model ?? model,
      answer: outcome.answer, cycles: context.cycles, reviewer: context.reviewer ?? null, reviewerTier: context.reviewer ? (context.reviewer === 'local' ? 'fallback' : 'standard') : null,
      routing: context.routing ?? null, sandbox: context.sandbox, warnings: context.warnings, attempts: context.attempts
    };
    this.store?.finishTask({ taskId, status: result.status, verdict: result.verdict, cycles: result.cycles, answer: result.answer, agent: result.agent, model: result.model });
    await this.#log({ event: 'task_finished', taskId, agent: result.agent, answer: result.answer, metadata: { status: result.status, verdict: result.verdict, cycles: result.cycles } });
    return result;
  }

  async #cycles(context) {
    const { prompt, type, write, review } = context;
    const inputs = await prepareInputs(context.inputs, { cwd: context.inputRoot ?? context.cwd, config: this.config, runAgent: this.lockedRunAgent, allowSuspiciousInputs: context.allowSuspiciousInputs, extraRoots: context.extraInputRoots, signal: context.signal });
    context.warnings.push(...inputs.warnings);
    for (const report of inputs.reports.filter(({ level }) => level !== 'none')) await this.#log({ event: 'suspicious_input', taskId: context.taskId, metadata: { name: report.name, level: report.level, rules: report.rules.join(',') } });
    await this.#prepareSandbox(context);
    const basePrompt = inputs.block ? `${prompt}\n\n${inputs.block}` : prompt;
    let taskPrompt = basePrompt;
    for (let cycle = 1; cycle <= MAX_CYCLES; cycle += 1) {
      context.cycles = cycle;
      const execution = await this.#callFirstAvailable(context, { purpose: 'execute', prompt: taskPrompt });
      context.lastExecution = execution;
      if (execution.status !== 'ok') return { status: execution.status, verdict: review ? 'unknown' : null, answer: execution.answer || execution.error || `No agent finished the task (${execution.status}).` };
      if (!review) return { status: 'ok', verdict: null, answer: execution.answer };
      const reviewed = await this.#callFirstAvailable(context, { purpose: 'review', prompt: buildReviewPrompt({ type, prompt, answer: execution.answer, inputs: inputs.block, write, changes: context.sandbox.changes }) });
      const verdict = reviewed.verdict ?? { status: 'unknown', details: `Reviewer unavailable: ${reviewed.status}.` };
      if (reviewed.status === 'ok') context.reviewer = reviewed.agent;
      else context.warnings.push(verdict.details);
      if (write && verdict.status === 'pass') await saveApproval(context.workspaceState, context.after);
      // Without a review there are no remarks, so another round would only spend the limit.
      if (verdict.status === 'pass' || reviewed.status !== 'ok' || cycle === MAX_CYCLES) return { status: 'ok', verdict: verdict.status, answer: execution.answer };
      taskPrompt = buildRevisionPrompt({ prompt: basePrompt, answer: execution.answer, details: verdict.details, cycle });
    }
    throw new Error('unreachable');
  }

  async #prepareSandbox(context) {
    const { cwd, write, taskId } = context;
    const dataDir = path.resolve(this.config.dataDir);
    let mode;
    try { mode = context.sandboxMode ?? (await this.#sandbox(this.config)); } catch (error) { throw new TaskRefused('error', error.message); }
    context.sandbox = { mode: mode.mode, reason: mode.reason, workspace: null, changes: [], skipped: [] };
    if (context.workspace) context.workspaceState = context.workspace;
    else if (write || cwd) context.workspaceState = await createWorkspace({ source: cwd, dataDir, id: taskId });
    if (context.workspaceState) {
      context.sandbox.workspace = context.workspaceState.id;
      context.runDirectory = context.workspaceState.root;
      // Compared with the last approved state, so that leftovers of a failed plan step are reviewed too.
      if (write) context.before = (await readApproval(context.workspaceState)) ?? context.workspaceState.base;
      if (context.workspaceState.omitted) context.warnings.push(`${context.workspaceState.omitted} links or credential files were not copied to the workspace`);
    } else {
      // A text task gets an empty folder instead of whatever folder this process was started in.
      context.runDirectory = path.join(dataDir, 'empty');
      await fs.mkdir(context.runDirectory, { recursive: true });
    }
  }

  /** Agents for this step in the order they should be tried. */
  #candidates(context, purpose) {
    const review = purpose === 'review';
    const executor = context.lastExecution?.agent;
    const explicit = review ? this.config.reviewer : executor ?? context.agent ?? this.config.defaultAgent;
    const first = explicit ? [explicit] : [];
    const type = review ? 'review' : context.type;
    // A write task is reviewed by reading files, which the local model cannot do either.
    const ranking = rankAgents({ type, write: context.write, needsWeb: context.needsWeb }, {
      stats: review ? [] : this.store?.agentStats(type) ?? [], limits: this.store?.getProviderLimits() ?? [], config: this.config, now: this.now(), first
    });
    if (!review && context.agent && context.allowFallback === false) {
      ranking.ranked = ranking.ranked.filter(({ agent }) => agent === context.agent);
    }
    // Without a configured reviewer, prefer one from another provider than the executor's.
    if (review && !explicit) ranking.ranked.sort((a, b) => (a.agent === 'local') - (b.agent === 'local') || (a.provider === PROVIDERS[executor]) - (b.provider === PROVIDERS[executor]));
    ranking.ranked = ranking.ranked.filter(({ provider }) => !context.unavailable.has(provider));
    return ranking;
  }

  async #callFirstAvailable(context, { purpose, prompt }) {
    const { ranked, excluded } = this.#candidates(context, purpose);
    if (purpose === 'execute') context.routing = { chosen: null, ranked, excluded };
    let last = { status: 'error', agent: null, provider: null, answer: '', error: `No agent is available. ${excluded.map(({ agent, reason }) => `${agent}: ${reason}`).join('; ')}`.trim() };
    if (!ranked.length && excluded.some(({ reason }) => reason.includes('is unavailable'))) last.status = 'limit';
    for (const { agent, provider, reason } of ranked) {
      if (context.unavailable.has(provider)) continue;
      last = await this.#callWithRetries(context, { purpose, prompt, agent });
      if (purpose === 'execute') context.routing.chosen = { agent, reason };
      if (last.status === 'limit' || last.status === 'auth') context.unavailable.add(provider);
      // Success is final. A refusal by our own checks or the agent's permissions must not be worked around by another agent.
      if (['ok', 'blocked', 'denied'].includes(last.status)) return last;
    }
    return last;
  }

  async #callWithRetries(context, { purpose, prompt, agent }) {
    const { maxRetries, retryDelayMs } = this.config.routing;
    for (let attempt = 0; ; attempt += 1) {
      const result = await this.#call(context, { purpose, prompt, agent });
      const allowed = ['network', 'timeout'].includes(result.status) ? maxRetries : result.status === 'error' ? Math.min(1, maxRetries) : 0;
      if (attempt >= allowed) return result;
      await this.sleep(retryDelayMs * 2 ** attempt, undefined, { signal: context.signal });
    }
  }

  /** One provider call: lock, run, check the output, record it. */
  async #call(context, { purpose, prompt, agent }) {
    const { taskId, cycles: cycle, signal, write } = context;
    signal?.throwIfAborted();
    const provider = PROVIDERS[agent];
    const defaults = this.config.agents[agent];
    // Model and effort given by the caller belong to the agent the caller chose.
    const own = purpose === 'execute' && (!context.agent || context.agent === agent);
    const model = (own ? context.model : null) ?? defaults.model;
    const effort = (own ? context.effort : null) ?? defaults.effort;
    const editing = write && purpose === 'execute';
    return this.locks.run(provider, async () => {
      const attemptId = this.store?.startAttempt({ taskId, cycle, purpose, agent, provider, model });
      await this.#log({ event: 'agent_started', taskId, agent, prompt, metadata: { cycle, purpose, provider, sandbox: context.sandbox.mode } });
      const raw = await this.runAgent({ agent, prompt, cwd: context.runDirectory, write: editing, model: model ?? undefined, effort: effort ?? undefined, access: 'project', timeoutMs: context.timeoutMs, signal, sandboxMode: context.sandbox.mode }, { config: this.config });
      const result = await this.#inspect(context, { agent, provider, model, ...raw }, editing);
      if (purpose === 'review' && result.status === 'ok') result.verdict = parseVerdict(result.answer);
      this.store?.finishAttempt({ attemptId, status: result.status, verdict: result.verdict?.status ?? null, details: result.verdict?.details ?? result.error ?? null, model: result.model, durationMs: result.durationMs ?? null });
      await this.#log({ event: 'agent_finished', taskId, agent, answer: result.answer, metadata: { cycle, purpose, provider, model: result.model, status: result.status, durationMs: result.durationMs ?? null } });
      if (result.status === 'blocked') await this.#log({ event: 'security_blocked', taskId, agent, metadata: { cycle, purpose, details: result.error } });
      if (result.verdict) await this.#log({ event: 'verdict', taskId, agent, metadata: { cycle, status: result.verdict.status } });
      if (result.status === 'limit' || result.status === 'auth') await this.#recordLimit(taskId, result);
      else if (result.status === 'ok' && this.store?.getProviderLimits().some((limit) => limit.provider === provider)) this.store.clearProviderLimit(provider);
      context.attempts.push({ cycle, purpose, ...result });
      return result;
    }, { signal });
  }

  /** Stop secrets before anyone else sees the output. Only rule names and positions are kept. */
  async #inspect(context, result, editing) {
    const clean = { agent: result.agent, provider: result.provider, model: result.model ?? null, status: result.status, answer: String(result.answer ?? ''), durationMs: result.durationMs };
    if (result.error) clean.error = redact(String(result.error));
    const findings = scanSecrets(clean.answer);
    if (editing) {
      context.after = await snapshot(context.runDirectory);
      context.sandbox.changes = diffSnapshots(context.before, context.after);
      const files = await scanChangedFiles(context.workspaceState, context.sandbox.changes);
      context.sandbox.changes = context.sandbox.changes.map((item) => ({ ...item, file: redact(item.file) }));
      context.sandbox.skipped = files.skipped.map((item) => ({ ...item, file: redact(item.file) }));
      findings.push(...files.findings);
    }
    if (findings.length) return { ...clean, status: 'blocked', answer: '', error: `Blocked by the output check: ${describeSecrets(findings)}` };
    return clean;
  }

  async #recordLimit(taskId, { provider, agent, status, answer, error }) {
    const { limitCooldownMinutes, authCooldownMinutes } = this.config.routing;
    const parsed = status === 'limit' ? parseResetTime(`${answer}\n${error ?? ''}`, this.now()) : null;
    const until = parsed ?? new Date(this.now() + (status === 'auth' ? authCooldownMinutes : limitCooldownMinutes) * 60000).toISOString();
    this.store?.setProviderLimit({ provider, status, until });
    await this.#log({ event: 'provider_limit', taskId, agent, metadata: { provider, status, until, source: parsed ? 'provider message' : 'default cooldown', hint: status === 'auth' ? `log in to the ${agent} CLI` : null } });
  }

  async #log(event) { await this.audit?.append(event); }
}
