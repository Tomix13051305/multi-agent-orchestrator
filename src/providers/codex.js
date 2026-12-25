import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { classify } from './classify.js';
import { runProcess } from './process.js';

const REMOVED_ENV = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CLAUDECODE', 'CODEX_HOME'];

function cleanEnv(env) {
  const safe = { ...env };
  for (const key of REMOVED_ENV) delete safe[key];
  return safe;
}

function executableFile(candidate, platform = process.platform) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

function pathBinary({ env = process.env, platform = process.platform } = {}) {
  if (platform === 'win32') {
    for (const item of (env.PATH ?? '').split(path.delimiter)) {
      const candidate = path.join(item, 'codex.exe');
      if (executableFile(candidate, platform)) return candidate;
    }
    return null;
  }
  for (const item of (env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(item, 'codex');
    if (executableFile(candidate, platform)) return candidate;
  }
  return null;
}

/** Find a safe Codex executable using the configured path, package, then PATH. */
export function findCodex(config = {}, root = process.cwd(), options = {}) {
  const configured = config.providers?.codex?.command;
  if (configured) return configured;
  const candidates = [path.join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')];
  try {
    const require = createRequire(import.meta.url);
    candidates.push(path.join(path.dirname(require.resolve('@openai/codex/package.json')), 'bin', 'codex.js'));
  } catch {}
  if (candidates.some((candidate) => fs.existsSync(candidate))) return candidates.find((candidate) => fs.existsSync(candidate));
  return pathBinary(options);
}

/** Build the Codex CLI invocation for Codex or GPT roles. */
export function buildCodexInvocation({ prompt, write = false, model, effort, access = 'project', config, root = process.cwd() }) {
  const executable = findCodex(config, root);
  if (!executable) {
    const detail = process.platform === 'win32' ? 'Codex CLI not found. Windows .cmd shims are not supported; configure an executable path or install the package.' : 'Codex CLI not found. Configure providers.codex.command, install the package, or add codex to PATH.';
    return { error: detail };
  }
  if (process.platform === 'win32' && executable.toLowerCase().endsWith('.cmd')) {
    return { error: 'Windows .cmd Codex shims are not supported; configure an executable path or install the package.' };
  }
  const argv = ['exec', '--skip-git-repo-check', '--sandbox', write ? 'workspace-write' : 'read-only', '--color', 'never'];
  if (process.platform === 'win32') argv.push('-c', 'windows.sandbox=unelevated');
  argv.push('-c', 'approval_policy=never');
  if (write && access === 'full') argv.push('-c', 'sandbox_workspace_write.network_access=true');
  if (model) argv.push('-m', model);
  if (effort) argv.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
  argv.push('-');
  return executable.endsWith('.js') ? { command: process.execPath, args: [executable, ...argv], stdin: prompt } : { command: executable, args: argv, stdin: prompt };
}

function finalMessage(output) {
  const index = output.lastIndexOf('\ncodex\n');
  return index >= 0 ? output.slice(index + 7).trim() : output.trim();
}

function errorTail(stderr = '') {
  return String(stderr).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-6).join('\n');
}

/** Execute Codex CLI and normalize provider failures into a result object. */
export async function runCodex(options, { config, run = runProcess, root = process.cwd() } = {}) {
  const invocation = buildCodexInvocation({ ...options, config, root });
  if (invocation.error) return { status: 'error', answer: '', error: invocation.error };
  const result = await run({ ...invocation, cwd: options.cwd, env: cleanEnv(options.env ?? process.env), timeoutMs: options.timeoutMs, signal: options.signal });
  const status = classify(result);
  return { status, answer: finalMessage(result.stdout), error: status === 'ok' ? undefined : errorTail(result.stderr), stdout: result.stdout, stderr: result.stderr };
}
