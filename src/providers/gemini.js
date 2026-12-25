import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify } from './classify.js';
import { runProcess } from './process.js';

const removed = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CLAUDECODE', 'CODEX_HOME'];
const errorTail = (stderr = '') => String(stderr).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-6).join('\n');

/** Find the configured or default Antigravity CLI path. */
export function findAgy(config = {}, { env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  if (config.providers?.gemini?.command) return config.providers.gemini.command;
  const candidates = [];
  if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
  candidates.push(path.join(home, '.local', 'bin', platform === 'win32' ? 'agy.exe' : 'agy'));
  return candidates.find((candidate) => fs.existsSync(candidate));
}

/** Build Gemini/Antigravity argv and reject oversized prompts without truncating them. */
export function buildGeminiInvocation({ prompt, write = false, model, effort, access = 'project', config }) {
  if (prompt.length > 30000) return { error: 'Gemini prompt exceeds the 30000 character argv limit.' };
  const command = findAgy(config);
  if (!command) return { error: 'Antigravity CLI (agy) not found.' };
  const home = os.homedir().replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
  const secretReads = ['.ssh', '.aws', '.codex/auth.json', '.claude/.credentials.json', '.gemini/antigravity-cli/oauth_creds.json'].map((item) => `read_file(${home}/${item})`);
  const deny = ['command(regex:git push.*)', ...secretReads];
  const allow = !write ? ['read_url(*)'] : access === 'full' ? ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)'] : ['command(regex:(node|npm|npm.cmd|npx|pnpm|yarn|python|py|pip|pytest|git|rg|dotnet|cargo|go|tsc) .*)', 'read_url(*)'];
  const args = ['-p', prompt, '--mode', write ? 'accept-edits' : 'plan', '--sandbox', '--output-format', 'text', '--settings', JSON.stringify({ permissions: { allow, deny } })];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return { command, args, stdin: '' };
}

/** Execute Gemini CLI and normalize failures. */
export async function runGemini(options, { config, run = runProcess } = {}) {
  const invocation = buildGeminiInvocation({ ...options, config });
  if (invocation.error) return { status: 'error', answer: '', error: invocation.error };
  const env = { ...(options.env ?? process.env) };
  for (const key of removed) delete env[key];
  const result = await run({ ...invocation, cwd: options.cwd, env, timeoutMs: options.timeoutMs, signal: options.signal });
  const status = classify(result);
  return { status, answer: result.stdout.trim(), error: status === 'ok' ? undefined : errorTail(result.stderr), stdout: result.stdout, stderr: result.stderr };
}
