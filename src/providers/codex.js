import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { classify } from './classify.js';
import { runProcess } from './process.js';
import { runSandboxed } from '../security/sandbox.js';

function executableFile(candidate, platform = process.platform) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

function pathBinary({ env = process.env, platform = process.platform } = {}) {
  const isAbsolute = platform === 'win32' ? path.win32.isAbsolute : path.isAbsolute;
  if (platform === 'win32') {
    for (const item of (env.PATH ?? '').split(path.delimiter)) {
      if (!item || !isAbsolute(item)) continue;
      const candidate = path.join(item, 'codex.exe');
      if (executableFile(candidate, platform)) return candidate;
    }
    return null;
  }
  for (const item of (env.PATH ?? '').split(path.delimiter)) {
    if (!item || !isAbsolute(item)) continue;
    const candidate = path.join(item, 'codex');
    if (executableFile(candidate, platform)) return candidate;
  }
  return null;
}

/** Find Codex: configured path, the package next to this project, then absolute PATH entries. The task folder is never searched. */
export function findCodex(config = {}, options = {}) {
  const configured = config.providers?.codex?.command;
  if (configured) return configured;
  try {
    const packaged = path.join(path.dirname(createRequire(import.meta.url).resolve('@openai/codex/package.json')), 'bin', 'codex.js');
    if (fs.existsSync(packaged)) return packaged;
  } catch { /* the optional package is not installed */ }
  return pathBinary(options);
}

/** Build the Codex CLI invocation for the codex and gpt agents. In Docker the image provides the CLI. */
export function buildCodexInvocation({ prompt, write = false, model, effort, access = 'project', config, sandboxMode = 'restricted' }) {
  const docker = sandboxMode === 'docker';
  const executable = docker ? 'codex' : findCodex(config);
  if (!executable) {
    const detail = process.platform === 'win32' ? 'Codex CLI not found. Windows .cmd shims are not supported; configure an executable path or install the package.' : 'Codex CLI not found. Configure providers.codex.command, install the package, or add codex to PATH.';
    return { error: detail };
  }
  if (process.platform === 'win32' && executable.toLowerCase().endsWith('.cmd')) {
    return { error: 'Windows .cmd Codex shims are not supported; configure an executable path or install the package.' };
  }
  const argv = ['exec', '--skip-git-repo-check', '--sandbox', write ? 'workspace-write' : 'read-only', '--color', 'never'];
  if (process.platform === 'win32' && !docker) argv.push('-c', 'windows.sandbox=unelevated');
  argv.push('-c', 'approval_policy=never');
  if (write && access === 'full') argv.push('-c', 'sandbox_workspace_write.network_access=true');
  if (model) argv.push('-m', model);
  if (effort) argv.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
  argv.push('-');
  if (docker) return { cli: 'codex', args: argv, stdin: prompt };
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
export async function runCodex(options, { config, run = runProcess } = {}) {
  const invocation = buildCodexInvocation({ ...options, config });
  if (invocation.error) return { status: 'error', answer: '', error: invocation.error };
  const result = await runSandboxed(invocation, { ...options, config, run });
  const status = classify(result);
  return { status, answer: finalMessage(result.stdout), error: status === 'ok' ? undefined : errorTail(result.stderr) };
}
