#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { findCodex } from './providers/codex.js';
import { findAgy } from './providers/gemini.js';
import { isCommandReachable } from './providers/executable.js';
import { Orchestrator } from './orchestrator.js';

function parse(args) {
  const result = { _: [] };
  const flags = new Set(['--write', '--no-review', '--json']);
  const values = new Set(['--type', '--prompt-file', '--agent', '--cwd']);
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (!item.startsWith('--')) result._.push(item);
    else if (flags.has(item)) result[item.slice(2)] = true;
    else if (values.has(item)) {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(`Option ${item} requires a value.`);
      result[item.slice(2)] = value;
    } else throw new Error(`Unknown option: ${item}`);
  }
  return result;
}

function usage() {
  return 'Usage: mao run --type code --prompt-file f [--agent a] [--cwd d] [--write] [--no-review] [--json]\n       mao doctor';
}

async function localReachable(baseUrl) {
  const url = new URL(baseUrl);
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: url.hostname, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) });
    socket.setTimeout(1000);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
  });
}

/** Build the non-secret provider reachability report used by `mao doctor`. */
export async function buildDoctorReport(config, { root = process.cwd(), geminiOptions } = {}) {
  const codex = findCodex(config, root);
  const gemini = findAgy(config, geminiOptions);
  const local = await localReachable(config.providers.local.baseUrl);
  const [major, minor] = process.versions.node.split('.').map(Number);
  return {
    node: process.version,
    nodeSupported: major > 22 || (major === 22 && minor >= 13),
    codex: isCommandReachable(codex, { rejectWindowsCmd: true }),
    gemini: isCommandReachable(gemini),
    local
  };
}

async function main() {
  const jsonRequested = process.argv.slice(2).includes('--json');
  try {
  const options = parse(process.argv.slice(2));
  const command = options._[0];
  const config = loadConfig();
  if (command === 'doctor') {
    const report = await buildDoctorReport(config);
    process.stdout.write(`${JSON.stringify(report)}\n`);
    process.exitCode = report.nodeSupported ? 0 : 1;
    return;
  }
  if (command !== 'run' || !options.type || !options['prompt-file']) throw new Error(usage());
  const promptFile = path.resolve(options['prompt-file']);
  const prompt = fs.readFileSync(promptFile, 'utf8');
  const result = await new Orchestrator({ config }).runTask({ type: options.type, prompt, agent: options.agent, cwd: options.cwd ? path.resolve(options.cwd) : process.cwd(), write: Boolean(options.write), review: !options['no-review'] });
  process.stdout.write(options.json ? `${JSON.stringify(result)}\n` : `${result.answer}\nVERDICT: ${result.verdict ?? 'not reviewed'}\nSTATUS: ${result.status}\n`);
  process.exitCode = result.status === 'ok' && (result.verdict === 'pass' || result.verdict === null) ? 0 : 1;
  } catch (error) {
    if (jsonRequested) process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
    else process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
