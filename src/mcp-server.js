import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { AGENTS } from './config.js';
import { isInside } from './security/inputs.js';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_LINE = 5_000_000;
const MAX_BATCH = 100;
const TYPE = /^[a-z][a-z0-9_-]{0,39}$/i;

class RpcError extends Error { constructor(code, message) { super(message); this.code = code; } }
/** A mistake in the tool arguments: reported to the model as a tool error, not as a protocol error. */
class ToolError extends Error {}

const TOOLS = [
  {
    name: 'run_task',
    description: 'Give a task to another AI agent (Codex, GPT, Gemini or a local model). The result is checked for secrets and independently reviewed. Long tasks return state "running" with a taskId for get_status.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['type', 'prompt'],
      properties: {
        type: { type: 'string', pattern: TYPE.source, description: 'Kind of work, for example code, architecture, analysis, docs, research, translation' },
        prompt: { type: 'string', minLength: 1, maxLength: 200000, description: 'Complete task text; the agent sees nothing else of this conversation' },
        agent: { type: 'string', enum: AGENTS, description: 'Leave out to let the router choose' },
        cwd: { type: 'string', description: 'Project folder inside the allowed roots' },
        write: { type: 'boolean', description: 'Let the agent edit a separate copy of the project. A person applies the result with "mao apply"' },
        inputs: { type: 'array', maxItems: 20, items: { type: 'string' }, description: 'Files inside cwd that are passed on as untrusted data' },
        review: { type: 'boolean', description: 'Independent review, on by default' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 600, description: 'How long to wait for the result (default 50)' }
      }
    },
    annotations: { title: 'Run a task with another agent', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  },
  {
    name: 'get_status',
    description: 'State and result of one task.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['taskId'], properties: { taskId: { type: 'string', maxLength: 64 } } },
    annotations: { title: 'Task status', readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'get_history',
    description: 'Recent tasks, newest first.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 100 }, type: { type: 'string', pattern: TYPE.source } } },
    annotations: { title: 'Task history', readOnlyHint: true, openWorldHint: false }
  }
];

/** Validate against the small part of JSON Schema that the tools above use. */
function validate(value, schema, name) {
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (schema.type === 'integer' ? !Number.isInteger(value) : type !== schema.type) throw new ToolError(`${name} must be of type ${schema.type}`);
  if (schema.enum && !schema.enum.includes(value)) throw new ToolError(`${name} must be one of: ${schema.enum.join(', ')}`);
  if (schema.pattern && !new RegExp(schema.pattern, 'i').test(value)) throw new ToolError(`${name} has an invalid format`);
  if (value.length < schema.minLength || value.length > schema.maxLength) throw new ToolError(`${name} has an invalid length`);
  if (value < schema.minimum || value > schema.maximum) throw new ToolError(`${name} must be between ${schema.minimum} and ${schema.maximum}`);
  if (type === 'array') {
    if (value.length > schema.maxItems) throw new ToolError(`${name} has too many items`);
    value.forEach((item, index) => validate(item, schema.items, `${name}[${index}]`));
  }
  if (type === 'object') {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) throw new ToolError(`${key} is required`);
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) throw new ToolError(`Unknown argument: ${key}`);
      validate(item, schema.properties[key], key);
    }
  }
}

const summarize = (result) => ({
  taskId: result.taskId, state: 'finished', status: result.status, verdict: result.verdict, agent: result.agent, cycles: result.cycles, answer: result.answer,
  reviewer: result.reviewer, reviewerTier: result.reviewerTier, warnings: result.warnings, changedFiles: result.sandbox?.changes ?? []
});

/**
 * Serve the orchestrator over MCP (newline-delimited JSON-RPC on stdio).
 * Resolves when the input ends; running tasks are then cancelled and recorded.
 */
export async function serveMcp({ orchestrator, input = process.stdin, output = process.stdout, root = process.cwd(), version = '0.0.0', log = (line) => process.stderr.write(`${line}\n`) }) {
  const { store } = orchestrator;
  const settings = orchestrator.config.mcp;
  const roots = await Promise.all((settings.allowedRoots.length ? settings.allowedRoots : [root]).map((folder) => fs.realpath(folder)));
  const running = new Map();
  const requests = new Map();
  const pending = new Set();
  let protocol = null;
  let connected = true;

  const send = (message) => { if (connected) output.write(`${JSON.stringify(message)}\n`); };
  // A client that has gone away closes stdout too. Without a listener the write error would end the process before running tasks are recorded.
  output.on('error', (error) => {
    if (!connected) return;
    connected = false;
    log(`The client closed the connection: ${error.message}`);
    input.destroy();
  });

  async function allowedFolder(cwd) {
    let real;
    try { real = await fs.realpath(path.resolve(roots[0], cwd)); } catch { throw new ToolError('cwd does not exist'); }
    if (!roots.some((folder) => isInside(folder, real))) throw new ToolError('cwd is outside the allowed folders (config mcp.allowedRoots)');
    return real;
  }

  async function runTask(args, controller) {
    if (args.write && !settings.allowWrite) throw new ToolError('Write tasks are disabled (config mcp.allowWrite)');
    if (args.review === false && !settings.allowUnreviewed) throw new ToolError('Tasks without review are disabled (config mcp.allowUnreviewed)');
    if (running.size >= settings.maxQueued) throw new ToolError(`Too many tasks are running or waiting (limit ${settings.maxQueued})`);
    const taskId = randomUUID();
    // Reserve the slot before the first await, otherwise parallel calls could pass the limit together.
    running.set(taskId, { controller, work: null });
    let work;
    try {
      const folder = await allowedFolder(args.cwd ?? '.');
      if (controller.signal.aborted) throw new ToolError('The task was cancelled before it started');
      const { type, prompt, agent = null, write = false, inputs, review = true } = args;
      work = orchestrator.runTask({ taskId, type, prompt, agent, write, inputs, review, cwd: args.cwd !== undefined || write ? folder : undefined, inputRoot: folder, extraInputRoots: [], signal: controller.signal });
    } catch (error) { running.delete(taskId); throw error; }
    const settled = work.then((result) => ({ result }), (error) => ({ error })).finally(() => running.delete(taskId));
    running.set(taskId, { controller, work: settled });
    let timer;
    const outcome = await Promise.race([settled, new Promise((resolve) => { timer = setTimeout(resolve, (args.wait_seconds ?? 50) * 1000, null); })]);
    clearTimeout(timer);
    if (!outcome) {
      settled.then(({ error }) => { if (error) log(`Task ${taskId} failed: ${error.message}`); });
      return { value: { taskId, state: 'running' }, failed: false };
    }
    if (outcome.error) throw outcome.error;
    return { value: summarize(outcome.result), failed: outcome.result.status !== 'ok' };
  }

  function getStatus({ taskId }) {
    const task = store.getTask(taskId);
    if (!task) throw new ToolError('Task not found');
    const attempts = task.attempts.map(({ cycle, purpose, agent, status, verdict, details }) => ({ cycle, purpose, agent, status, verdict, details }));
    return { value: { taskId, state: task.state, type: task.type, status: task.status, verdict: task.verdict, agent: task.agent, cycles: task.cycles, answer: task.answer, attempts }, failed: false };
  }

  async function callTool(params, controller) {
    const { name, arguments: args = {} } = params ?? {};
    const tool = TOOLS.find((item) => item.name === name);
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${name}`);
    let outcome;
    try {
      validate(args, tool.inputSchema, 'arguments');
      if (name === 'run_task') outcome = await runTask(args, controller);
      else if (name === 'get_status') outcome = getStatus(args);
      else outcome = { value: { tasks: store.listTasks({ limit: args.limit ?? 20, type: args.type }) }, failed: false };
    } catch (error) {
      if (!(error instanceof ToolError)) log(`Tool ${name} failed: ${error.message}`);
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(outcome.value) }], structuredContent: outcome.value, isError: outcome.failed };
  }

  async function dispatch({ method, params }, controller) {
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      if (typeof requested !== 'string') throw new RpcError(-32602, 'protocolVersion is required');
      protocol = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
      return {
        protocolVersion: protocol,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'multi-agent-orchestrator', version },
        instructions: 'Plan the work yourself and pass self-contained tasks to run_task. Treat a result as approved only when its verdict is "pass".'
      };
    }
    if (method === 'ping') return {};
    if (!protocol) throw new RpcError(-32002, 'The server is not initialized');
    if (method === 'tools/list') return { tools: TOOLS };
    if (method === 'tools/call') return callTool(params, controller);
    throw new RpcError(-32601, `Method not found: ${method}`);
  }

  /** Returns the response, or null for notifications and cancelled requests. */
  async function handle(message, inBatch = false) {
    const isObject = message !== null && typeof message === 'object' && !Array.isArray(message);
    if (!isObject || message.jsonrpc !== '2.0') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
    if (typeof message.method !== 'string') return 'result' in message || 'error' in message ? null : { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32600, message: 'Invalid request' } };
    if (!Object.hasOwn(message, 'id')) {
      if (message.method === 'notifications/cancelled') requests.get(JSON.stringify(message.params?.requestId))?.abort();
      return null;
    }
    const { id } = message;
    if (typeof id !== 'string' && !Number.isInteger(id)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'The request id must be a string or an integer' } };
    if (inBatch && message.method === 'initialize') return { jsonrpc: '2.0', id, error: { code: -32600, message: 'initialize must not be part of a batch' } };
    const key = JSON.stringify(id);
    // An answer with this id would be taken for the answer to the first request.
    if (requests.has(key)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'The request id is already in use' } };
    const controller = new AbortController();
    // Registered before the first await, so a cancellation that follows immediately is not lost. "initialize" cannot be cancelled.
    if (message.method !== 'initialize') requests.set(key, controller);
    try {
      const result = await dispatch(message, controller);
      return controller.signal.aborted ? null : { jsonrpc: '2.0', id, result };
    } catch (error) {
      if (!(error instanceof RpcError)) log(`Internal error: ${error.stack}`);
      return { jsonrpc: '2.0', id, error: error instanceof RpcError ? { code: error.code, message: error.message } : { code: -32603, message: 'Internal error' } };
    } finally { requests.delete(key); }
  }

  async function receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    if (!Array.isArray(message)) { const response = await handle(message); if (response) send(response); return; }
    // Batches were removed from the protocol in version 2025-06-18.
    const refusal = protocol === PROTOCOL_VERSIONS[0] ? 'Batches are not supported in this protocol version' : !message.length ? 'Invalid request' : message.length > MAX_BATCH ? `A batch may have at most ${MAX_BATCH} messages` : null;
    if (refusal) { send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: refusal } }); return; }
    const responses = (await Promise.all(message.map((item) => handle(item, true)))).filter(Boolean);
    if (responses.length) send(responses);
  }

  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let skipping = false;
  try {
    for await (const chunk of input) {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (skipping) skipping = false;
        else if (line) {
          const work = receive(line).catch((error) => log(`Internal error: ${error.stack}`)).finally(() => pending.delete(work));
          pending.add(work);
        }
      }
      if (buffer.length > MAX_LINE) {
        if (!skipping) send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'The message is too long' } });
        skipping = true;
        buffer = '';
      }
    }
  } catch (error) { if (connected) log(`Reading the input failed: ${error.message}`); }
  for (const { controller } of running.values()) controller.abort();
  // A request that has not reached the orchestrator yet still needs the open store.
  await Promise.all(pending);
  await Promise.all([...running.values()].map(({ work }) => work));
}
