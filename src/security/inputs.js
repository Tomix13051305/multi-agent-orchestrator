import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { LOCAL_CHECK_CHARACTERS, localModelOpinion, raiseLevel, scanInjection, wrapUntrusted } from './injection.js';
import { describeSecrets, scanSecrets } from './secrets.js';

const MAX_INPUT_BYTES = 1_000_000;

/** An expected refusal: becomes a task result with this status instead of a crash. */
export class TaskRefused extends Error {
  constructor(status, message) { super(message); this.name = 'TaskRefused'; this.status = status; }
}

/** True when `child` is `parent` or lies inside it. Both must already be real, absolute paths. */
export function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function readInputFile(file, roots) {
  let real;
  try { real = await fs.realpath(path.resolve(roots[0], file)); }
  catch { throw new TaskRefused('error', `Input file not found: ${path.basename(file)}`); }
  const realRoots = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => null)));
  if (!realRoots.some((root) => root && isInside(root, real))) throw new TaskRefused('denied', `Input file is outside the allowed folders: ${path.basename(file)}`);
  // The checks and the read use one handle, so the file cannot be exchanged for a link or a pipe in between.
  let handle;
  try { handle = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch { throw new TaskRefused('error', `Input is not a readable file: ${path.basename(file)}`); }
  let buffer;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new TaskRefused('error', `Input is not a file: ${path.basename(file)}`);
    if (stat.size > MAX_INPUT_BYTES) throw new TaskRefused('error', `Input file is larger than ${MAX_INPUT_BYTES} bytes: ${path.basename(file)}`);
    buffer = await handle.readFile();
  } finally { await handle.close(); }
  if (buffer.subarray(0, 8000).includes(0)) throw new TaskRefused('error', `Input file is not text: ${path.basename(file)}`);
  return buffer.toString('utf8');
}

/**
 * Read, scan and wrap task inputs. Inputs are file paths or `{name, text}` objects.
 * Files with secrets or a high injection score stop the task before any agent sees them.
 */
export async function prepareInputs(inputs, { cwd, config, runAgent, allowSuspiciousInputs = false, extraRoots = config.security.allowedInputRoots, signal }) {
  if (inputs === undefined || inputs === null) return { block: '', warnings: [], reports: [] };
  if (!Array.isArray(inputs)) throw new TaskRefused('error', 'inputs must be an array of file paths or {name, text} objects');
  const settings = config.security;
  const roots = [cwd ?? process.cwd(), ...extraRoots.map((root) => path.resolve(root))];
  const items = [];
  const warnings = [];
  const reports = [];
  for (const input of inputs) {
    const file = typeof input === 'string' ? input : input?.path;
    if (typeof file !== 'string' && (typeof input?.name !== 'string' || typeof input?.text !== 'string')) throw new TaskRefused('error', 'Each input must be a file path or {name, text}');
    const name = typeof file === 'string' ? file : input.name;
    const text = typeof file === 'string' ? await readInputFile(file, roots) : input.text;
    if (text.length > MAX_INPUT_BYTES) throw new TaskRefused('error', `Input is too large: ${name}`);
    // The name is part of the prompt too.
    if (scanSecrets(name).length) throw new TaskRefused('blocked', 'Input withheld, likely secret in the name of an input');
    const secrets = scanSecrets(text);
    if (secrets.length) throw new TaskRefused('blocked', `Input withheld, likely secret: ${describeSecrets(secrets, name)}`);
    const scan = scanInjection(text);
    const nameScan = scanInjection(name);
    let level = raiseLevel(scan.level, nameScan.level);
    if (settings.injection.localModelCheck) {
      const opinion = await localModelOpinion(text, { runAgent, config, signal });
      if (opinion.error) warnings.push(`${name}: ${opinion.error}`);
      else level = raiseLevel(level, opinion.level);
      if (text.length > LOCAL_CHECK_CHARACTERS) warnings.push(`${name}: the local model checked only the first ${LOCAL_CHECK_CHARACTERS} characters`);
    }
    const rules = [...new Set([...scan.findings, ...nameScan.findings].map(({ rule }) => rule))];
    reports.push({ name, level, score: Math.max(scan.score, nameScan.score), rules });
    if (level === 'high' && !allowSuspiciousInputs) throw new TaskRefused('blocked', `Input withheld, likely prompt injection: ${name} (${rules.join(', ') || 'local model'})`);
    const warning = level === 'none' ? undefined : `possible prompt injection: ${rules.join(', ') || 'local model'}`;
    if (warning) warnings.push(`${name}: ${warning}`);
    items.push({ name, text, warning });
  }
  return { block: items.length ? wrapUntrusted(items) : '', warnings, reports };
}
