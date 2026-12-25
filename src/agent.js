import { buildAgentPrompt } from './rules.js';
import { runCodex } from './providers/codex.js';
import { runGemini } from './providers/gemini.js';
import { runLocal } from './providers/local.js';

const providers = { codex: 'openai', gpt: 'openai', gemini: 'google', local: 'local' };

/** Run one configured agent. Provider failures are returned rather than thrown. */
export async function runAgent({ agent, prompt, cwd = process.cwd(), write = false, model, effort, access = 'project', timeoutMs, signal }, { config, implementations = {} } = {}) {
  const provider = providers[agent];
  const started = Date.now();
  if (!provider) return { agent, provider: null, model: model ?? null, status: 'error', answer: `Unknown agent: ${agent}`, durationMs: Date.now() - started };
  try {
    const request = { prompt: buildAgentPrompt({ agent, prompt, write }), cwd, write, model, effort, access, timeoutMs: timeoutMs ?? config.timeoutMs, signal };
    const implementation = implementations[agent] ?? (agent === 'gemini' ? runGemini : agent === 'local' ? runLocal : runCodex);
    const result = await implementation(request, { config });
    return { agent, provider, model: model ?? null, status: result.status, answer: result.answer ?? '', error: result.error, durationMs: Date.now() - started };
  } catch (error) {
    return { agent, provider, model: model ?? null, status: 'error', answer: error.message, durationMs: Date.now() - started };
  }
}
