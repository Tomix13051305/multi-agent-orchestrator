// Starts the real MCP server with scripted agents. Used only by the tests.
import path from 'node:path';
import { AuditLog } from '../../src/audit.js';
import { serveMcp } from '../../src/mcp-server.js';
import { Orchestrator } from '../../src/orchestrator.js';
import { Store } from '../../src/store.js';

const [dataDir, root, settings = '{}'] = process.argv.slice(2);
const store = new Store({ file: path.join(dataDir, 'mao.sqlite') });
const orchestrator = new Orchestrator({
  config: { dataDir, sandbox: { mode: 'restricted' }, security: { allowedInputRoots: [dataDir] }, mcp: JSON.parse(settings) }, store, audit: new AuditLog({ file: path.join(dataDir, 'audit.jsonl') }),
  runAgent: async ({ agent, prompt, signal }) => {
    if (prompt.startsWith('Independently review')) return { agent, status: 'ok', answer: '{"status":"pass","details":"checked"}' };
    const [, delay] = /^wait (\d+)/.exec(prompt) ?? [];
    if (delay) await new Promise((resolve) => { const timer = setTimeout(resolve, Number(delay)); signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }); });
    return { agent, status: signal?.aborted ? 'error' : 'ok', answer: `ответ: ${prompt.slice(0, 20)}` };
  }
});
await serveMcp({ orchestrator, root });
store.close();
