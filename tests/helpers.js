import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLog } from '../src/audit.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';

/** Secrets are assembled at runtime so that the repository itself contains none. */
export const FAKE_AWS_KEY = ['AKIA', 'QWERTYUIOPASDFGH'].join('');
export const FAKE_AI_KEY = ['sk', '-proj-', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('');

export function tempDir(t, name = 'test', beforeRemoval = () => {}) {
  // The native version also expands short Windows names such as RUNNER~1.
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `mao ${name} ё-`)));
  t.after(async () => { await beforeRemoval(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); });
  return directory;
}

export const verdict = (status, details = 'checked') => ({ status: 'ok', answer: JSON.stringify({ status, details }) });
export const isReview = (prompt) => prompt.startsWith('Independently review');

/** Orchestrator with real storage and scripted agents. `script(request)` returns the provider result. */
export function harness(t, script, { config = {}, ...options } = {}) {
  let store;
  // Windows cannot delete a database file that is still open.
  const dataDir = path.join(tempDir(t, 'data', () => { try { store.close(); } catch { /* closed by the test */ } }), 'state');
  store = new Store({ file: path.join(dataDir, 'mao.sqlite') });
  const audit = new AuditLog({ file: path.join(dataDir, 'audit.jsonl') });
  const calls = [];
  const orchestrator = new Orchestrator({
    config: { dataDir, sandbox: { mode: 'restricted' }, ...config }, store, audit, sleep: async () => {},
    runAgent: async (request) => { calls.push(request); return { agent: request.agent, model: request.model ?? 'fake', durationMs: 1, ...(await script(request, calls.length)) }; },
    ...options
  });
  return { orchestrator, store, audit, calls, dataDir };
}

export function writeFiles(root, files) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}
