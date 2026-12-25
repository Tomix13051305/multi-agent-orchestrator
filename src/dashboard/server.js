import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { verifyAudit } from '../audit.js';
import { Store } from '../store.js';
import { createDemoData } from './demo.js';

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8']
};
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-origin', 'cache-control': 'no-store'
};
const TAIL_BYTES = 65_536;

/** Read the newest audit events without loading the whole file. */
function latestEvents(file, count = 30) {
  let handle;
  try { handle = fs.openSync(file, 'r'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  try {
    const { size } = fs.fstatSync(handle);
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(handle, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString('utf8').split('\n').filter(Boolean);
    if (size > buffer.length) lines.shift();
    return lines.slice(-count).reverse().flatMap((line) => {
      // A damaged log is reported by the chain check; its broken records must not break the page.
      try { const { ts, event, taskId, agent, metadata } = JSON.parse(line); return typeof event === 'string' && typeof ts === 'string' ? [{ ts, event, taskId, agent, metadata }] : []; } catch { return []; }
    });
  } finally { fs.closeSync(handle); }
}

/** The chain is checked again only when the file has changed. */
function chainChecker(file) {
  let key = null;
  let report = null;
  return async () => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    const current = stat ? `${stat.size}:${stat.mtimeMs}` : 'none';
    if (current !== key) { report = await verifyAudit(file); key = current; }
    return { ok: report.ok, entries: report.entries ?? null, line: report.line ?? null, error: report.error ?? null };
  };
}

const EMPTY = { running: [], tasks: [], plans: [], limits: [], stats: [] };

function overview(store) {
  const shorten = ({ id, type, prompt_summary: summary, state, created_at: createdAt, finished_at: finishedAt, agent, model, status, verdict, cycles }) => ({ id, type, summary: summary.slice(0, 160), state, createdAt, finishedAt, agent, model, status, verdict, cycles });
  // The page only displays that a process has died; the next mao command records it.
  const current = (task) => (store.isAbandoned(task) ? { ...task, state: 'interrupted', status: 'error' } : task);
  const active = store.listTasks({ state: 'running', limit: 1000 }).map(current);
  const running = active.filter(({ state }) => state === 'running').slice(0, 50).map((task) => {
    const step = store.getTask(task.id).attempts.at(-1);
    return { ...shorten(task), agent: step?.agent ?? task.agent, cycle: step?.cycle ?? 0, purpose: step ? (step.status ? 'between steps' : step.purpose) : 'waiting' };
  });
  const describePlan = ({ id, name, state, created_at: createdAt }) => {
    const plan = store.getPlan(id);
    const interrupted = store.isAbandoned(plan);
    const shown = (value) => (interrupted && value === 'running' ? 'interrupted' : value);
    return { id, name, state: shown(state), createdAt, steps: plan.steps.map(({ step_id: step, state: stepState, reason }) => ({ id: step, state: shown(stepState), reason })) };
  };
  return {
    running,
    tasks: store.listTasks({ limit: Math.min(1000, 25 + active.length) }).map(current).filter(({ state }) => state !== 'running').slice(0, 25).map(shorten),
    plans: store.listPlans({ limit: 5 }).map(describePlan),
    limits: store.getProviderLimits().filter(({ until }) => !until || Date.parse(until) > Date.now()),
    stats: store.statsByType()
  };
}

/**
 * Start the read-only dashboard on 127.0.0.1.
 * @returns {Promise<{url: string, port: number, close: () => Promise<void>}>}
 */
export async function startDashboard({ config, port = 4317, demo = false }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('The port must be a number from 0 to 65535');
  const demoData = demo ? await createDemoData() : null;
  const dataDir = path.resolve(demo ? demoData.dataDir : config.dataDir);
  const auditFile = path.join(dataDir, 'audit.jsonl');
  const databaseFile = path.join(dataDir, 'mao.sqlite');
  let store = null;
  // Before the first task there is no database. It is opened as soon as it appears, and never written.
  const read = () => {
    if (!store && !fs.existsSync(databaseFile)) return EMPTY;
    store ??= new Store({ file: databaseFile, readOnly: true });
    return overview(store);
  };
  const checkChain = chainChecker(auditFile);
  try { read(); } catch (error) { demoData?.remove(); throw error; }

  const server = http.createServer(async (request, response) => {
    const reply = (status, type, body, extra = {}) => {
      response.writeHead(status, { ...HEADERS, 'content-type': type, 'content-length': Buffer.byteLength(body), ...extra });
      response.end(request.method === 'HEAD' ? undefined : body);
    };
    const fail = (status, message, extra) => reply(status, 'application/json; charset=utf-8', JSON.stringify({ error: message }), extra);
    try {
      // A web page on another name that resolves to 127.0.0.1 must not be able to read this data.
      const actualPort = server.address().port;
      // Browsers leave the default port 80 out of the header.
      const hosts = ['127.0.0.1', 'localhost'].flatMap((name) => (actualPort === 80 ? [name, `${name}:80`] : [`${name}:${actualPort}`]));
      if (!hosts.includes(request.headers.host)) return fail(403, 'Unknown host');
      if (request.method !== 'GET' && request.method !== 'HEAD') return fail(405, 'Only GET is allowed', { allow: 'GET, HEAD' });
      const pathname = request.url.split('?')[0];
      if (pathname === '/api/overview') {
        const data = { demo, now: new Date().toISOString(), ...read(), audit: { check: await checkChain(), events: latestEvents(auditFile) } };
        return reply(200, 'application/json; charset=utf-8', JSON.stringify(data));
      }
      if (!Object.hasOwn(FILES, pathname)) return fail(404, 'Not found');
      const [file, type] = FILES[pathname];
      return reply(200, type, fs.readFileSync(path.join(import.meta.dirname, file)));
    } catch (error) {
      process.stderr.write(`Dashboard error: ${error.message}\n`);
      return response.headersSent ? response.destroy() : fail(500, 'Internal error');
    }
  });
  const cleanUp = () => { store?.close(); demoData?.remove(); };
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }); }
  catch (error) { cleanUp(); throw error.code === 'EADDRINUSE' ? new Error(`Port ${port} is in use. Choose another one with --port.`) : error; }
  const actual = server.address().port;
  return {
    port: actual, url: `http://127.0.0.1:${actual}/`,
    close: async () => { server.closeAllConnections(); await new Promise((resolve) => { server.close(resolve); }); cleanUp(); }
  };
}
