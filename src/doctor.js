import net from 'node:net';
import { findCodex } from './providers/codex.js';
import { isCommandReachable } from './providers/executable.js';
import { findAgy } from './providers/gemini.js';
import { resolveSandbox } from './security/sandbox.js';

function canConnect(baseUrl) {
  const url = new URL(baseUrl);
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) });
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(1000);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

/** Report what is installed and reachable. It does not log in and prints no account data. */
export async function buildDoctorReport(config, { geminiOptions, sandbox = resolveSandbox } = {}) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return {
    node: process.version,
    nodeSupported: major > 22 || (major === 22 && minor >= 13),
    codex: isCommandReachable(findCodex(config), { rejectWindowsCmd: true }),
    gemini: isCommandReachable(findAgy(config, geminiOptions)),
    local: await canConnect(config.providers.local.baseUrl),
    sandbox: await sandbox(config).catch((error) => ({ mode: null, reason: error.message }))
  };
}
