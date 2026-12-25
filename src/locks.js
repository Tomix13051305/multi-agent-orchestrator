import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const HEARTBEAT_MS = 10_000;
const STALE_MS = 60_000;
/** How long a waiting process watches an old lock of a live process before it takes the lock over. */
const WATCH_MS = HEARTBEAT_MS + 2_000;
const MAX_DENIED_MS = 5_000;

/** Tokens of the locks this process holds, to recognise a lock left by an earlier process with the same id. */
const held = new Set();

function abortError() { return Object.assign(new Error('Aborted while waiting for a lock'), { name: 'AbortError' }); }

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Windows reports a file that is just being deleted as EPERM/EACCES/EBUSY. */
const isBusy = (error) => ['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code);

async function readOwner(file) {
  try {
    const [text, stat] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
    let owner = {};
    try { owner = JSON.parse(text); } catch { /* being written right now, or damaged: only age counts */ }
    return { ...owner, age: Date.now() - stat.mtimeMs, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (isBusy(error)) return { busy: true, age: 0 };
    throw error;
  }
}

/**
 * A lock is abandoned when its process is gone, or when nobody has renewed it for a long time.
 * After the computer slept, every lock looks old for a moment. So the lock of a live process
 * must also stay unchanged while this process watches it (`watchedMs`).
 */
function isStale(owner, watchedMs) {
  if (!owner || owner.busy) return false;
  if (!Number.isInteger(owner.pid)) return owner.age > STALE_MS;
  if (!processIsAlive(owner.pid)) return true;
  if (owner.age <= STALE_MS) return false;
  return (owner.pid === process.pid && !held.has(owner.token)) || watchedMs >= WATCH_MS;
}

const sameLock = (a, b) => a?.token === b?.token && a?.mtimeMs === b?.mtimeMs;

/** Remove an abandoned lock. A second lock makes sure that only one process does it. */
async function removeStale(file, seen) {
  const guard = `${file}.steal`;
  try { await fs.writeFile(guard, '', { flag: 'wx' }); }
  catch (error) {
    if (!isBusy(error)) throw error;
    const stat = await fs.stat(guard).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > STALE_MS) await fs.rm(guard, { force: true }).catch(() => {});
    return;
  }
  // The lock may have been released and taken again since it was judged.
  try { if (sameLock(await readOwner(file), seen)) await fs.rm(file, { force: true }); }
  catch (error) { if (!isBusy(error)) throw error; /* open in another process on Windows: the caller tries again */ }
  finally { await fs.rm(guard, { force: true }).catch(() => {}); }
}

/**
 * Take a lock file shared by all processes on this computer. Returns the release function.
 * @param {string} file
 * @param {{signal?: AbortSignal, timeoutMs?: number, pollMs?: number}} [options]
 */
export async function acquireFileLock(file, { signal, timeoutMs = Infinity, pollMs = 100 } = {}) {
  await fs.mkdir(path.dirname(path.resolve(file)), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let watched = { owner: null, ms: 0, at: performance.now() };
  let deniedSince = null;
  for (;;) {
    if (signal?.aborted) throw abortError();
    try { await fs.writeFile(file, JSON.stringify({ pid: process.pid, token }), { flag: 'wx' }); break; }
    catch (error) {
      if (!isBusy(error)) throw error;
      const owner = await readOwner(file);
      // Without a lock file this is not a queue but a folder without write permission.
      if (owner || error.code === 'EEXIST') deniedSince = null;
      else if (performance.now() - (deniedSince ??= performance.now()) > MAX_DENIED_MS) throw error;
      const now = performance.now();
      // One step counts at most a second, so that time asleep is not counted as watching.
      watched = { owner, ms: owner && sameLock(owner, watched.owner) ? watched.ms + Math.min(now - watched.at, 1000) : 0, at: now };
      if (isStale(owner, watched.ms)) await removeStale(file, owner);
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for the lock ${path.basename(file)}`);
      await wait(pollMs, signal);
    }
  }
  held.add(token);
  const heartbeat = setInterval(() => { const now = new Date(); fs.utimes(file, now, now).catch(() => {}); }, HEARTBEAT_MS);
  heartbeat.unref();
  return async () => {
    clearInterval(heartbeat);
    for (let attempt = 0; ; attempt += 1) {
      const owner = await readOwner(file);
      if (!owner?.busy) {
        if (owner?.token !== token) { held.delete(token); return; }
        try { await fs.unlink(file); held.delete(token); return; } catch (error) { if (error.code === 'ENOENT') { held.delete(token); return; } if (!isBusy(error)) throw error; }
      }
      if (attempt >= 200) throw new Error(`Cannot remove the lock ${path.basename(file)}`);
      await wait(10);
    }
  };
}

/** First-in, first-out lock per key inside this process, plus an optional lock file across processes. */
export class KeyedLocks {
  #queues = new Map();
  #directory;

  constructor({ directory } = {}) { this.#directory = directory; }

  async #enter(key, signal) {
    if (signal?.aborted) throw abortError();
    const queue = this.#queues.get(key);
    if (!queue) { this.#queues.set(key, []); return; }
    await new Promise((resolve, reject) => {
      const entry = { resume: () => { signal?.removeEventListener('abort', onAbort); resolve(); } };
      const onAbort = () => { queue.splice(queue.indexOf(entry), 1); reject(abortError()); };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(entry);
    });
  }

  #leave(key) {
    const next = this.#queues.get(key).shift();
    if (next) next.resume(); else this.#queues.delete(key);
  }

  /** Run `action` while holding the lock for `key`. */
  async run(key, action, { signal } = {}) {
    await this.#enter(key, signal);
    try {
      const release = this.#directory ? await acquireFileLock(path.join(this.#directory, `${key}.lock`), { signal }) : null;
      try { return await action(); } finally { await release?.(); }
    } finally { this.#leave(key); }
  }
}
