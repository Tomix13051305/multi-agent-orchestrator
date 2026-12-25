import fs from 'node:fs';

/** Verify that an explicitly supplied working directory exists and is a directory. */
export function scanSandbox({ cwd } = {}) {
  if (cwd === undefined) return { ok: true };
  try {
    return fs.statSync(cwd).isDirectory()
      ? { ok: true }
      : { ok: false, details: 'Working directory is not a directory.' };
  } catch {
    return { ok: false, details: 'Working directory is not accessible.' };
  }
}
