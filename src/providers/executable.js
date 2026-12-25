import fs from 'node:fs';
import path from 'node:path';

function existingFile(candidate) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

/** Check whether a command resolves to a regular file that this process may spawn. */
export function isCommandReachable(command, { rejectWindowsCmd = false, env = process.env } = {}) {
  if (typeof command !== 'string' || !command) return false;
  if (rejectWindowsCmd && process.platform === 'win32' && command.toLowerCase().endsWith('.cmd')) return false;
  if (path.isAbsolute(command) || command.includes(path.sep) || command.includes('/')) return existingFile(command);
  return (env.PATH ?? '').split(path.delimiter).some((entry) => existingFile(path.join(entry, command)));
}
