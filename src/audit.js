import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireFileLock } from './locks.js';
import { redact } from './security/secrets.js';

function digest(value) { return createHash('sha256').update(value).digest('hex'); }
function canonical(value) { return JSON.stringify(value); }
function contentHash(event) { const { hash, ...withoutHash } = event; return digest(canonical(withoutHash)); }
function safeTextMetadata(text, name) {
  if (typeof text !== 'string') return {};
  return { [`${name}Length`]: text.length, [`${name}Hash`]: digest(text) };
}

function sanitizeMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const safe = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (['prompt', 'answer', 'error', 'stdout', 'stderr'].includes(key)) continue;
    if (typeof value === 'string') safe[key] = redact(value).slice(0, 512);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) safe[key] = value;
  }
  return safe;
}

const TAIL_BYTES = 65_536;

/** Read only the end of the log: one record is far smaller than the tail block. */
async function lastHash(file) {
  let handle;
  try { handle = await fs.open(file, 'r'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const { size } = await handle.stat();
    if (size === 0) return null;
    const length = Math.min(size, TAIL_BYTES);
    const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    const text = buffer.toString('utf8');
    if (!text.endsWith('\n')) throw new Error('The audit log ends with an incomplete line. Run "mao audit verify".');
    return JSON.parse(text.trimEnd().split('\n').at(-1)).hash ?? null;
  } finally { await handle.close(); }
}

/** Append-only, hash-chained JSONL audit log. */
export class AuditLog {
  constructor({ file, lockTimeoutMs = 15000 } = {}) {
    if (typeof file !== 'string' || !file) throw new Error('AuditLog requires a file path.');
    this.file = file;
    this.lockFile = `${file}.lock`;
    this.lockTimeoutMs = lockTimeoutMs;
  }

  /** Append one event without persisting raw prompt or answer text. */
  async append({ event, taskId = null, agent = null, prompt, answer, metadata } = {}) {
    if (typeof event !== 'string' || !event) throw new Error('Audit event must be a non-empty string.');
    await fs.mkdir(path.dirname(path.resolve(this.file)), { recursive: true });
    const release = await acquireFileLock(this.lockFile, { timeoutMs: this.lockTimeoutMs, pollMs: 10 });
    try {
      const prevHash = await lastHash(this.file);
      const record = {
        ts: new Date().toISOString(), event, taskId, agent,
        ...safeTextMetadata(prompt, 'prompt'), ...safeTextMetadata(answer, 'answer'),
        metadata: sanitizeMetadata(metadata), prevHash
      };
      record.hash = contentHash(record);
      const size = await fs.stat(this.file).then((stat) => stat.size, (error) => { if (error.code === 'ENOENT') return 0; throw error; });
      try { await fs.appendFile(this.file, `${canonical(record)}\n`, 'utf8'); }
      catch (error) {
        // Half a line (full disk) would block every later event.
        await fs.truncate(this.file, size).catch(() => {});
        throw error;
      }
      return record;
    } finally {
      await release();
    }
  }
}

/** Verify a hash-chained audit file. Tail truncation needs an externally retained last hash to detect. */
export async function verifyAudit(file) {
  let text;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (error) { return error.code === 'ENOENT' ? { ok: true, entries: 0 } : { ok: false, line: 0, error: error.message }; }
  const lines = text.split('\n');
  // Every record ends with a line break; blank lines and other line endings do not come from this program.
  if (lines.pop() !== '') return { ok: false, line: lines.length + 1, error: 'The last line is incomplete.' };
  let previous = null;
  for (let index = 0; index < lines.length; index += 1) {
    let event;
    try { event = JSON.parse(lines[index]); }
    catch { return { ok: false, line: index + 1, error: 'Invalid JSON.' }; }
    // The hash covers the parsed record, so the text must be exactly what we would write (no duplicate keys or extra spaces).
    if (canonical(event) !== lines[index]) return { ok: false, line: index + 1, error: 'The line was not written by this program.' };
    if (event?.prevHash !== previous) return { ok: false, line: index + 1, error: 'Previous hash does not match.' };
    if (typeof event.hash !== 'string' || event.hash !== contentHash(event) || Object.keys(event).at(-1) !== 'hash') return { ok: false, line: index + 1, error: 'Hash does not match.' };
    previous = event.hash;
  }
  return { ok: true, entries: lines.length, lastHash: previous };
}

/** Open an audit log at the supplied JSONL file. */
export function openAudit(options) { return new AuditLog(options); }
