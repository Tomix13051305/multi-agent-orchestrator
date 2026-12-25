import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redact } from './security/secrets.js';

const SCHEMA_VERSION = 2;

const ATTEMPTS_TABLE = `CREATE TABLE attempts (
  id INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), cycle INTEGER NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('execute', 'review')),
  agent TEXT, provider TEXT, model TEXT, status TEXT, verdict TEXT, details TEXT,
  started_at TEXT NOT NULL, duration_ms INTEGER
);
CREATE INDEX attempts_by_task ON attempts (task_id, cycle);`;

const TASK_TABLES = `CREATE TABLE tasks (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, prompt_summary TEXT NOT NULL,
  state TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT,
  agent TEXT, model TEXT, status TEXT, verdict TEXT, cycles INTEGER NOT NULL DEFAULT 0,
  answer TEXT, pid INTEGER, heartbeat_at TEXT
);
${ATTEMPTS_TABLE}
CREATE TABLE provider_limits (
  provider TEXT PRIMARY KEY, status TEXT NOT NULL, until TEXT, updated_at TEXT NOT NULL
);`;

const PLAN_TABLES = `CREATE TABLE plans (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, state TEXT NOT NULL, definition TEXT NOT NULL, source TEXT,
  created_at TEXT NOT NULL, finished_at TEXT, pid INTEGER
);
CREATE TABLE plan_steps (
  plan_id TEXT NOT NULL REFERENCES plans(id), step_id TEXT NOT NULL, position INTEGER NOT NULL,
  state TEXT NOT NULL, task_id TEXT, status TEXT, verdict TEXT, reason TEXT, answer TEXT,
  PRIMARY KEY (plan_id, step_id)
);`;

function now() { return new Date().toISOString(); }

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function promptSummary(prompt) {
  return redact(String(prompt ?? '')).replace(/\s+/g, ' ').trim().slice(0, 500);
}

/** Redact every string on its own: in JSON text the line breaks are escaped and some patterns would not match. */
function redactDeep(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)])) : value;
}

function plainRows(rows) { return rows.map((row) => ({ ...row })); }

/** SQLite persistence for orchestrator tasks, attempts, and provider limits. */
export class Store {
  constructor({ file, pid = process.pid, isProcessAlive = processIsAlive, readOnly = false } = {}) {
    if (typeof file !== 'string' || !file) throw new Error('Store requires a database file path.');
    if (readOnly && !fs.existsSync(file)) throw new Error('The database does not exist yet.');
    if (!readOnly) fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file);
    this.pid = pid;
    this.isProcessAlive = isProcessAlive;
    if (readOnly) {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;');
      const version = Number(this.db.prepare('PRAGMA user_version').get().user_version);
      if (version !== SCHEMA_VERSION) { this.db.close(); throw new Error(`The database has schema version ${version}, but this program needs ${SCHEMA_VERSION}.`); }
      return;
    }
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.#migrate();
    this.markInterruptedTasks();
  }

  #migrate() {
    // The version is read inside the write transaction, so two processes cannot migrate at once.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const version = Number(this.db.prepare('PRAGMA user_version').get().user_version);
      if (version > SCHEMA_VERSION) throw new Error(`Database schema version ${version} is newer than supported version ${SCHEMA_VERSION}.`);
      if (version === 0) this.db.exec(TASK_TABLES);
      if (version === 1) this.db.exec(`ALTER TABLE attempts RENAME TO attempts_v1; ${ATTEMPTS_TABLE}
        INSERT INTO attempts (task_id, cycle, purpose, agent, provider, model, status, verdict, details, started_at, duration_ms)
          SELECT task_id, cycle, purpose, agent, provider, model, status, verdict, details, started_at, duration_ms FROM attempts_v1 ORDER BY started_at, cycle, purpose;
        DROP TABLE attempts_v1;`);
      if (version < 2) this.db.exec(`${PLAN_TABLES} PRAGMA user_version = ${SCHEMA_VERSION};`);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** True when the process that owns a running task or plan has died. */
  isAbandoned({ state, pid }) { return state === 'running' && pid !== this.pid && !this.isProcessAlive(pid); }

  /** Mark only tasks owned by dead processes as interrupted. */
  markInterruptedTasks() {
    const running = this.db.prepare('SELECT id, pid FROM tasks WHERE state = ?').all('running');
    const update = this.db.prepare('UPDATE tasks SET state = ?, status = ?, finished_at = ?, heartbeat_at = ? WHERE id = ?');
    const timestamp = now();
    for (const task of running) {
      if (task.pid !== this.pid && !this.isProcessAlive(task.pid)) update.run('interrupted', 'error', timestamp, timestamp, task.id);
    }
  }

  /** Create a running task row. */
  createTask({ id, type, prompt, agent = null, model = null, createdAt = now() }) {
    this.db.prepare(`INSERT INTO tasks
      (id, type, prompt_summary, state, created_at, agent, model, cycles, pid, heartbeat_at)
      VALUES (?, ?, ?, 'running', ?, ?, ?, 0, ?, ?)`)
      .run(id, type, promptSummary(prompt), createdAt, agent, model, this.pid, createdAt);
  }

  /** Record an attempt before its provider is invoked. Returns the attempt id. */
  startAttempt({ taskId, cycle, purpose, agent = null, provider = null, model = null, startedAt = now() }) {
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO attempts
      (task_id, cycle, purpose, agent, provider, model, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(taskId, cycle, purpose, agent, provider, model, startedAt);
    this.db.prepare('UPDATE tasks SET heartbeat_at = ? WHERE id = ? AND state = ?').run(startedAt, taskId, 'running');
    return Number(lastInsertRowid);
  }

  /** Complete one recorded attempt. Details are redacted before they are written. */
  finishAttempt({ attemptId, status, verdict = null, details = null, model = null, durationMs = null }) {
    const result = this.db.prepare(`UPDATE attempts
      SET status = ?, verdict = ?, details = ?, model = COALESCE(?, model), duration_ms = ? WHERE id = ?`)
      .run(status, verdict, redact(details), model, durationMs, attemptId);
    if (result.changes !== 1) throw new Error(`Attempt not found: ${attemptId}`);
  }

  /** Finish a task and persist its final safe result. */
  finishTask({ taskId, status, verdict = null, cycles = 0, answer = '', agent = null, model = null, state = 'finished', finishedAt = now() }) {
    const result = this.db.prepare(`UPDATE tasks
      SET state = ?, finished_at = ?, agent = ?, model = ?, status = ?, verdict = ?, cycles = ?, answer = ?, heartbeat_at = ?
      WHERE id = ?`).run(state, finishedAt, agent, model, status, verdict, cycles, redact(answer), finishedAt, taskId);
    if (result.changes !== 1) throw new Error(`Task not found: ${taskId}`);
  }

  /** Get a task with its attempts. */
  getTask(taskId) {
    const task = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!task) return null;
    return { ...task, attempts: plainRows(this.db.prepare('SELECT * FROM attempts WHERE task_id = ? ORDER BY id').all(taskId)) };
  }

  /** List task summaries, newest first. */
  listTasks({ limit = 20, type, state } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('limit must be an integer from 1 to 1000');
    const clauses = [];
    const values = [];
    if (type !== undefined) { clauses.push('type = ?'); values.push(type); }
    if (state !== undefined) { clauses.push('state = ?'); values.push(state); }
    values.push(limit);
    return plainRows(this.db.prepare(`SELECT id, type, prompt_summary, state, created_at, finished_at, agent, model, status, verdict, cycles, pid
      FROM tasks ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...values));
  }

  /**
   * Count reviewed answers per agent. An answer is judged by the last verdict of the same cycle;
   * failed calls and answers nobody reviewed say nothing about quality and are left out.
   */
  agentStats(type) {
    const filter = type === undefined ? '' : 'AND t.type = ?';
    return plainRows(this.db.prepare(`SELECT agent, SUM(verdict = 'pass') AS pass, SUM(verdict = 'fail') AS fail, SUM(verdict = 'unknown') AS unknown
      FROM (SELECT e.agent AS agent, (SELECT r.verdict FROM attempts r
          WHERE r.task_id = e.task_id AND r.cycle = e.cycle AND r.purpose = 'review' AND r.verdict IS NOT NULL ORDER BY r.id DESC LIMIT 1) AS verdict
        FROM attempts e JOIN tasks t ON t.id = e.task_id
        WHERE e.purpose = 'execute' AND e.status = 'ok' ${filter})
      WHERE verdict IS NOT NULL GROUP BY agent ORDER BY agent`).all(...(type === undefined ? [] : [type])));
  }

  /** Pass counts per task type and agent. */
  statsByType() {
    return this.db.prepare('SELECT DISTINCT type FROM tasks ORDER BY type').all().flatMap(({ type }) => this.agentStats(type).map((row) => ({ type, ...row })));
  }

  /** Persist a provider limit state. */
  setProviderLimit({ provider, status = 'limit', until = null, updatedAt = now() }) {
    this.db.prepare(`INSERT INTO provider_limits (provider, status, until, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET status = excluded.status, until = excluded.until, updated_at = excluded.updated_at`)
      .run(provider, status, until, updatedAt);
  }

  /** Return all provider limit states. */
  getProviderLimits() {
    return plainRows(this.db.prepare('SELECT provider, status, until, updated_at FROM provider_limits ORDER BY provider').all());
  }

  /** Clear a provider limit state. */
  clearProviderLimit(provider) {
    this.db.prepare('DELETE FROM provider_limits WHERE provider = ?').run(provider);
  }

  /** Store a plan with its steps in state "pending". */
  createPlan({ id, name, definition, source = null, steps, createdAt = now() }) {
    this.#transaction(() => {
      this.db.prepare("INSERT INTO plans (id, name, state, definition, source, created_at, pid) VALUES (?, ?, 'running', ?, ?, ?, ?)")
        .run(id, redact(name), JSON.stringify(redactDeep(definition)), source, createdAt, this.pid);
      const insert = this.db.prepare("INSERT INTO plan_steps (plan_id, step_id, position, state) VALUES (?, ?, ?, 'pending')");
      steps.forEach((step, position) => insert.run(id, step, position));
    });
  }

  /** Take over a stopped plan. Fails while another live process is running it. */
  claimPlan(id) {
    this.#transaction(() => {
      const plan = this.db.prepare('SELECT state, pid FROM plans WHERE id = ?').get(id);
      if (!plan) throw new Error('Plan not found.');
      if (plan.state === 'running' && plan.pid !== this.pid && this.isProcessAlive(plan.pid)) throw new Error('The plan is still running in another process.');
      this.db.prepare("UPDATE plans SET state = 'running', finished_at = NULL, pid = ? WHERE id = ?").run(this.pid, id);
    });
  }

  updatePlanStep({ planId, stepId, state, taskId = null, status = null, verdict = null, reason = null, answer = null }) {
    this.db.prepare('UPDATE plan_steps SET state = ?, task_id = ?, status = ?, verdict = ?, reason = ?, answer = ? WHERE plan_id = ? AND step_id = ?')
      .run(state, taskId, status, verdict, redact(reason), redact(answer), planId, stepId);
  }

  finishPlan({ id, state, finishedAt = now() }) {
    this.db.prepare('UPDATE plans SET state = ?, finished_at = ? WHERE id = ?').run(state, finishedAt, id);
  }

  /** Get a plan with its definition and step states. */
  getPlan(id) {
    const plan = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(id);
    if (!plan) return null;
    return { ...plan, definition: JSON.parse(plan.definition), steps: plainRows(this.db.prepare('SELECT * FROM plan_steps WHERE plan_id = ? ORDER BY position').all(id)) };
  }

  listPlans({ limit = 20 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('limit must be an integer from 1 to 1000');
    return plainRows(this.db.prepare('SELECT id, name, state, created_at, finished_at FROM plans ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit));
  }

  #transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try { action(); this.db.exec('COMMIT'); } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** Close the SQLite database. */
  close() { this.db.close(); }
}

/** Open a SQLite store at the supplied database file. */
export function openStore(options) { return new Store(options); }
