// Syntax check of every JavaScript file, then the test suite.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const files = ['src', 'tests', 'benchmark', 'examples', 'scripts'].flatMap((folder) => fs.readdirSync(path.join(root, folder), { recursive: true }).filter((name) => name.endsWith('.js')).map((name) => path.join(folder, name)));
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' }).status;
const broken = files.filter((file) => node('--check', file) !== 0);
if (broken.length) { console.error(`Syntax errors in: ${broken.join(', ')}`); process.exit(1); }
console.log(`Syntax of ${files.length} files is fine.`);
process.exit(node('--test') ?? 1);
