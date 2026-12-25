import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isInside, TaskRefused } from './inputs.js';
import { scanSecrets } from './secrets.js';

const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', '.mao', '.ssh', '.aws', '.gnupg', '.kube', '.azure']);
const SENSITIVE_FILE = /^(?:\.env(?!\.example$)(?:\..*)?|.+\.env|\.envrc|\.npmrc|\.netrc|_netrc|\.pypirc|\.pgpass|\.htpasswd|\.git-credentials|\.dockercfg|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx)|auth\.json|credentials(?:\.json)?)$/i;
const MAX_WORKSPACE_BYTES = 500_000_000;
/** On Windows a helper process of an agent can hold a folder for a moment. */
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 };
const MAX_SCANNED_BYTES = 2_000_000;

const toPosix = (value) => value.split(path.sep).join('/');
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

/**
 * The name a case-insensitive file system would open: Windows also ignores dots and spaces at the end
 * and everything after a colon, macOS ignores invisible characters.
 */
const plainName = (name) => name.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '').replace(/(?<=.):.*$/s, '').replace(/(?<=[^. ])[. ]+$/, '').toLowerCase();

/** `.git` can also be a file that points to a repository, and GIT~1 is its short name on Windows. */
const isSkippedName = (name) => SKIPPED_DIRECTORIES.has(plainName(name)) || /^git~\d+$/.test(plainName(name));

/** Files that are never given to an agent and never copied back from it. */
export function isSensitivePath(relative) {
  const parts = relative.split(/[\\/]/);
  return parts.some(isSkippedName) || SENSITIVE_FILE.test(plainName(parts.at(-1))) || /(?:^|[\\/])\.docker[\\/]config\.json$/i.test(relative);
}

/** Read a regular file. A link that replaced the file in the meantime is not followed. */
async function readRegular(file) {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`Not a regular file: ${path.basename(file)}`);
    return await handle.readFile();
  } finally { await handle.close(); }
}

/** Walk regular files without following symbolic links. */
async function* walk(root, { exclude, directory = '' } = {}) {
  const entries = await fs.readdir(path.join(root, directory), { withFileTypes: true });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const relative = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) yield { relative, kind: 'symlink' };
    else if (entry.isDirectory()) {
      if (!isSkippedName(entry.name) && path.resolve(root, relative) !== exclude) yield* walk(root, { exclude, directory: relative });
    } else if (entry.isFile()) yield { relative, kind: 'file' };
  }
}

/** Record the content hash of every file below `root`. */
export async function snapshot(root) {
  // Without a prototype, a file called __proto__ is an entry like any other.
  const files = Object.create(null);
  for await (const { relative, kind } of walk(root)) files[toPosix(relative)] = kind === 'symlink' ? 'symlink' : sha256(await readRegular(path.join(root, relative)));
  return files;
}

/** Compare two snapshots. */
export function diffSnapshots(before, after) {
  const changes = [];
  for (const file of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!Object.hasOwn(before, file)) changes.push({ file, change: 'created' });
    else if (!Object.hasOwn(after, file)) changes.push({ file, change: 'deleted' });
    else if (before[file] !== after[file]) changes.push({ file, change: 'modified' });
  }
  return changes.sort((a, b) => (a.file < b.file ? -1 : 1));
}

/** Copy a project into a separate folder where an agent may write. */
export async function createWorkspace({ source, dataDir, id }) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid workspace id');
  const home = path.join(path.resolve(dataDir), 'workspaces', id);
  if (await fs.access(path.join(home, 'manifest.json')).then(() => true, () => false)) throw new Error('A workspace with this id already exists');
  // Remains of a copy that was interrupted must not mix with the new one.
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5 });
  try { return await fillWorkspace({ source, dataDir, id, home }); }
  catch (error) {
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    throw error;
  }
}

async function fillWorkspace({ source, dataDir, id, home }) {
  const root = path.join(home, 'project');
  await fs.mkdir(root, { recursive: true });
  let realSource = null;
  let omitted = 0;
  let bytes = 0;
  if (source) {
    try { realSource = await fs.realpath(source); } catch { throw new TaskRefused('error', 'The project folder does not exist'); }
    if (!(await fs.stat(realSource)).isDirectory()) throw new TaskRefused('error', 'The project path is not a folder');
    const exclude = await fs.realpath(dataDir);
    if (isInside(exclude, realSource)) throw new TaskRefused('error', 'The project folder must not be inside the data folder');
    for await (const { relative, kind } of walk(realSource, { exclude })) {
      if (kind === 'symlink' || isSensitivePath(relative)) { omitted += 1; continue; }
      bytes += (await fs.stat(path.join(realSource, relative))).size;
      if (bytes > MAX_WORKSPACE_BYTES) throw new TaskRefused('error', `The project is larger than ${MAX_WORKSPACE_BYTES} bytes`);
      const target = path.join(root, relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(path.join(realSource, relative), target);
    }
  }
  const base = await snapshot(root);
  const manifest = path.join(home, 'manifest.json');
  await fs.writeFile(`${manifest}.tmp`, JSON.stringify({ id, source: realSource, base }), 'utf8');
  await fs.rename(`${manifest}.tmp`, manifest);
  return { id, root, source: realSource, base, omitted };
}

async function readManifest(dataDir, id) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Invalid workspace id');
  const home = path.join(path.resolve(dataDir), 'workspaces', id);
  try { return { home, manifest: JSON.parse(await fs.readFile(path.join(home, 'manifest.json'), 'utf8')) }; }
  catch { throw new Error('No workspace is stored for this id'); }
}

/** Open an existing workspace, or create it when the earlier run stopped before that. */
export async function openWorkspace({ dataDir, id, source }) {
  let stored;
  try { stored = await readManifest(dataDir, id); } catch { return createWorkspace({ source, dataDir, id }); }
  return { id, root: path.join(stored.home, 'project'), source: stored.manifest.source, base: stored.manifest.base, omitted: 0 };
}

/** Windows tools often write UTF-16, which contains a zero byte in every Latin character. */
function decodeText(buffer) {
  const sample = buffer.subarray(0, 8000);
  if (!sample.includes(0)) return { text: buffer.toString('utf8'), binary: false };
  let even = 0;
  let odd = 0;
  sample.forEach((byte, index) => { if (byte === 0) { if (index % 2) odd += 1; else even += 1; } });
  const bom = sample.length > 1 ? sample.readUInt16BE(0) : 0;
  if (bom === 0xFFFE || (even === 0 && odd > sample.length / 8)) return { text: buffer.toString('utf16le'), binary: false };
  if (bom === 0xFEFF || (odd === 0 && even > sample.length / 8)) return { text: Buffer.from(buffer.subarray(0, buffer.length & ~1)).swap16().toString('utf16le'), binary: false };
  return { text: buffer.toString('latin1'), binary: true };
}

const approvalFile = (root) => path.join(path.dirname(root), 'approved.json');

/**
 * Keep a copy of the workspace, so that a step that does not pass leaves nothing behind for later agents and reviewers.
 * A copy that already exists belongs to a step that was cut off; `rollback` brings it back.
 */
export async function createCheckpoint(workspace) {
  const target = path.join(path.dirname(workspace.root), 'checkpoint');
  await fs.rm(`${target}.tmp`, REMOVE);
  await fs.cp(workspace.root, `${target}.tmp`, { recursive: true, verbatimSymlinks: true });
  await fs.rename(`${target}.tmp`, target);
}

/** The step passed: its files stay. */
export async function dropCheckpoint(workspace) {
  await fs.rm(path.join(path.dirname(workspace.root), 'checkpoint'), REMOVE);
}

/** Return to the state before the step. Does nothing without a checkpoint. */
export async function rollback(workspace) {
  const checkpoint = path.join(path.dirname(workspace.root), 'checkpoint');
  if (!(await fs.stat(checkpoint).catch(() => null))) return;
  await fs.rm(workspace.root, REMOVE);
  await fs.rename(checkpoint, workspace.root);
}

/** Remember exactly which file contents a reviewer has passed. */
export async function saveApproval(workspace, files) {
  await fs.writeFile(approvalFile(workspace.root), JSON.stringify(files), 'utf8');
}

/** The last approved state, or null when nothing in this workspace has passed a review yet. */
export async function readApproval(workspace) {
  try { return JSON.parse(await fs.readFile(approvalFile(workspace.root), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/** Findings of one file, without the secrets that the project file already contained. */
async function scanContent(workspace, file, buffer) {
  const { text, binary } = decodeText(buffer);
  const known = new Set();
  let findings = scanSecrets(text);
  if (findings.length && workspace.source && Object.hasOwn(workspace.base, file)) {
    const original = await readRegular(path.join(workspace.source, file)).catch(() => Buffer.alloc(0));
    for (const { fingerprint } of scanSecrets(decodeText(original).text)) known.add(fingerprint);
  }
  findings = findings.filter(({ fingerprint }) => !known.has(fingerprint)).map((finding) => ({ ...finding, file }));
  return { findings, binary };
}

/** Scan files an agent created or changed. A secret that was already in the project file is not reported again. */
export async function scanChangedFiles(workspace, changes) {
  const findings = [];
  const skipped = [];
  for (const { file, change } of changes) {
    if (change === 'deleted') continue;
    // The name itself is shown to reviewers and stored, so it must not contain a secret either.
    findings.push(...scanSecrets(file).map((finding) => ({ ...finding, line: 0, file: 'a file name' })));
    const full = path.join(workspace.root, file);
    let buffer;
    try {
      const stat = await fs.lstat(full);
      if (stat.isSymbolicLink()) { findings.push({ rule: 'symlink-created', line: 0, file }); continue; }
      if (stat.size > MAX_SCANNED_BYTES) { skipped.push({ file, reason: 'too large' }); continue; }
      buffer = await readRegular(full);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      skipped.push({ file, reason: 'no longer exists' });
      continue;
    }
    const scan = await scanContent(workspace, file, buffer);
    findings.push(...scan.findings);
    // Plain text inside a binary file was scanned, compressed content was not.
    if (scan.binary) skipped.push({ file, reason: 'binary' });
  }
  return { findings, skipped };
}

async function currentHash(file) {
  try {
    const stat = await fs.lstat(file);
    return stat.isFile() ? sha256(await readRegular(file)) : 'not-a-file';
  } catch (error) {
    // ENOTDIR: a parent of the new file is still a file that will be deleted.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/** The deepest existing parent must be the same folder inside the project: no links, no other name for a protected folder. */
async function parentIsInside(source, target) {
  let parent = path.dirname(target);
  for (;;) {
    try {
      const real = await fs.realpath(parent);
      // Only upper and lower case may differ, for file systems that ignore it.
      const same = real.normalize('NFC').toLowerCase() === parent.normalize('NFC').toLowerCase();
      return same && isInside(source, real) && (real === source || !isSensitivePath(path.relative(source, real)));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      if (parent === path.dirname(parent)) return false;
      parent = path.dirname(parent);
    }
  }
}

/** Windows refuses to replace or delete a file while an editor or virus scanner has it open. */
async function retryBusy(action) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await action(); }
    catch (error) {
      if (attempt >= 9 || process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await delay(20 * (attempt + 1));
    }
  }
}

/** Replace a file in one step, so that a crash leaves either the old or the new content. */
async function replaceFile(target, content, mode, isCurrent = async () => true) {
  const temporary = `${target}.mao-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, content, { flag: 'wx', mode });
    await fs.chmod(temporary, mode);
    if (!(await isCurrent())) throw new Error(`${path.basename(target)} changed while the changes were being applied`);
    await retryBusy(() => fs.rename(temporary, target));
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Write all planned changes. If one fails, the earlier ones are undone and the error is thrown. */
async function writeChanges(source, planned) {
  const undo = [];
  try {
    // Deletions first: a file may be replaced by a folder with the same name.
    for (const { file, change, before, content } of [...planned].sort((a, b) => (b.change === 'deleted') - (a.change === 'deleted'))) {
      const target = path.resolve(source, file);
      const isCurrent = async () => (await parentIsInside(source, target)) && (await currentHash(target)) === before;
      if (!(await isCurrent())) throw new Error(`${file} changed while the changes were being applied`);
      const original = before === null ? null : { content: await readRegular(target), mode: (await fs.stat(target)).mode & 0o777 };
      if (change === 'deleted') {
        await retryBusy(() => fs.unlink(target));
        undo.push(() => replaceFile(target, original.content, original.mode));
        continue;
      }
      const createdFolder = await fs.mkdir(path.dirname(target), { recursive: true });
      // Windows returns this path with the prefix \\\\?\\.
      if (createdFolder) undo.push(() => removeEmptyFolders(path.dirname(target), createdFolder.replace(/^\\\\\?\\/, '')));
      await replaceFile(target, content, original?.mode ?? 0o644, isCurrent);
      undo.push(async () => {
        // Somebody else's newer edit stays.
        if ((await currentHash(target)) !== sha256(content)) return;
        if (original) await replaceFile(target, original.content, original.mode);
        else await retryBusy(() => fs.unlink(target));
      });
    }
  } catch (error) {
    let failed = 0;
    for (const step of undo.reverse()) await step().catch(() => { failed += 1; });
    throw new Error(`Nothing was applied: ${error.message}${failed ? `. ${failed} changes could not be undone, please check the project` : ''}`, { cause: error });
  }
}

async function removeEmptyFolders(folder, top) {
  for (let current = folder; isInside(top, current); current = path.dirname(current)) await fs.rmdir(current);
}

/**
 * Copy approved workspace changes back to the original project.
 * Everything is checked before the first write; with `dryRun` nothing is written.
 */
export async function applyWorkspace({ dataDir, id, dryRun = true, allowDelete = false, requireApproval = false }) {
  const { home, manifest } = await readManifest(dataDir, id);
  if (!manifest.source) throw new Error('This workspace has no source project to apply changes to');
  const root = path.join(home, 'project');
  const source = await fs.realpath(manifest.source);
  if (source !== manifest.source) throw new Error('The project folder was replaced by a link');
  const after = await snapshot(root);
  const changes = diffSnapshots(manifest.base, after);
  const problems = [];
  const planned = [];
  const unscanned = [];
  if (requireApproval) {
    const approved = await readApproval({ root });
    if (!approved) throw new Error('No reviewer has approved this workspace');
    for (const { file } of diffSnapshots(approved, after)) problems.push(`${file}: changed after the review`);
  }
  for (const { file, change } of changes) {
    const target = path.resolve(source, file);
    const before = Object.hasOwn(manifest.base, file) ? manifest.base[file] : null;
    if (!isInside(source, target) || target === source) { problems.push(`${file}: outside the project`); continue; }
    if (scanSecrets(file).length) { problems.push('a file name contains a likely secret'); continue; }
    if (isSensitivePath(file)) { problems.push(`${file}: protected file name`); continue; }
    if (!(await parentIsInside(source, target))) { problems.push(`${file}: reached through a link`); continue; }
    if ((await currentHash(target)) !== before) { problems.push(`${file}: the project file changed after the copy was made`); continue; }
    if (change === 'deleted') {
      if (!allowDelete) problems.push(`${file}: deletion needs --allow-delete`);
      planned.push({ file, change, before });
      continue;
    }
    if (after[file] === 'symlink') { problems.push(`${file}: not a regular file`); continue; }
    // Exactly the bytes that are scanned here are written later.
    const content = await readRegular(path.join(root, file)).catch(() => null);
    if (!content || sha256(content) !== after[file]) { problems.push(`${file}: changed while it was being read`); continue; }
    const scan = await scanContent({ source, base: manifest.base }, file, content);
    if (scan.findings.length) { problems.push(`${file}: likely secret`); continue; }
    if (scan.binary) unscanned.push(file);
    planned.push({ file, change, before, content });
  }
  if (problems.length || dryRun) return { applied: false, changes, problems, unscanned };
  await writeChanges(source, planned);
  return { applied: true, changes, problems, unscanned };
}
