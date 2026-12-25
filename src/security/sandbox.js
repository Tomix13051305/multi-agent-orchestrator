import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runProcess } from '../providers/process.js';

/** Only these variables reach an agent process; everything else in the parent environment is dropped. */
const ENV_ALLOWLIST = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'TMPDIR', 'TEMP', 'TMP',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'OS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'CODEX_HOME', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'
]);

/** Build the reduced environment for an agent process. */
export function agentEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => ENV_ALLOWLIST.has(key.toUpperCase())));
}

/** The docker client also needs to know which engine to use, for example a rootless one. None of this enters the container. */
function dockerEnvironment(env = process.env) {
  const names = new Set(['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY']);
  return { ...agentEnvironment(env), ...Object.fromEntries(Object.entries(env).filter(([key]) => names.has(key.toUpperCase()))) };
}

/** `--mount` is parsed as CSV: a comma or quote in a path would add or change mount options. */
function bindMount(folder, target, readonly) {
  const source = path.resolve(folder);
  if (/[,"\r\n]/.test(source)) throw new Error('Docker sandbox cannot mount a folder whose path contains a comma, a quote or a line break');
  return `type=bind,source=${source},target=${target}${readonly ? ',readonly' : ''}`;
}

/**
 * Decide the sandbox mode. `auto` uses Docker only when it is configured and running.
 * @returns {Promise<{mode: 'docker'|'restricted', reason: string}>}
 */
export async function resolveSandbox(config, { run = runProcess } = {}) {
  const { mode, docker } = config.sandbox;
  if (mode === 'restricted') return { mode, reason: 'restricted mode is configured' };
  if (!docker.image) {
    if (mode === 'docker') throw new Error('sandbox.mode is docker but sandbox.docker.image is not set');
    return { mode: 'restricted', reason: 'no Docker image is configured' };
  }
  const probe = await run({ command: 'docker', args: ['info', '--format', '{{.ServerVersion}}'], env: dockerEnvironment(), timeoutMs: 10000 });
  if (probe.code === 0) return { mode: 'docker', reason: 'Docker is running' };
  if (mode === 'docker') throw new Error('sandbox.mode is docker but Docker is not available');
  return { mode: 'restricted', reason: 'Docker is not available' };
}

/** Wrap a CLI invocation into a locked-down `docker run`. Only the working folder is mounted. */
export function dockerInvocation({ args, stdin, cli }, { cwd, write, config, name = `mao-${randomUUID()}` }) {
  const { docker } = config.sandbox;
  const dockerArgs = [
    'run', '--rm', '-i', '--init', '--name', name,
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--tmpfs', '/home/agent:rw,nosuid,nodev,mode=1777,size=256m', '--env', 'HOME=/home/agent',
    '--pids-limit', String(docker.pids), '--memory', docker.memory, '--cpus', String(docker.cpus), '--user', docker.user,
    '--network', docker.network ? 'bridge' : 'none', '--mount', bindMount(cwd, '/workspace', !write), '--workdir', '/workspace'
  ];
  if (docker.authDir) dockerArgs.push('--mount', bindMount(docker.authDir, '/auth', true));
  return { command: 'docker', args: [...dockerArgs, docker.image, cli, ...args], stdin, container: name };
}

/** Run an agent CLI in the selected sandbox and report which one was used. */
export async function runSandboxed(invocation, { cwd, write, config, sandboxMode = 'restricted', env, timeoutMs, signal, run = runProcess }) {
  if (sandboxMode !== 'docker') return run({ command: invocation.command, args: invocation.args, stdin: invocation.stdin, cwd, env: agentEnvironment(env), timeoutMs, signal });
  const wrapped = dockerInvocation(invocation, { cwd, write, config });
  const result = await run({ command: wrapped.command, args: wrapped.args, stdin: wrapped.stdin, cwd, env: dockerEnvironment(env), timeoutMs, signal });
  // Killing the docker client does not stop the container.
  if (result.timedOut || result.aborted) await run({ command: 'docker', args: ['kill', wrapped.container], env: dockerEnvironment(env), timeoutMs: 15000 });
  return result;
}
