import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validatePlan } from '../src/graph.js';
import { resolveConfig } from '../src/config.js';

const root = path.resolve(import.meta.dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const pages = ['README.md', 'SECURITY.md', 'CHANGELOG.md', ...fs.readdirSync(path.join(root, 'docs')).map((file) => `docs/${file}`)];
const help = spawnSync(process.execPath, [path.join(root, 'src/cli.js'), 'help'], { encoding: 'utf8' }).stdout;

test('relative links in the documentation exist', () => {
  for (const page of pages) {
    for (const [, target] of read(page).matchAll(/\]\((?!https?:|#)([^)#]+)[^)]*\)/g)) assert.ok(fs.existsSync(path.join(root, path.dirname(page), target)), `${page}: ${target}`);
  }
});

test('documented commands, options and npm scripts exist', () => {
  const { scripts } = JSON.parse(read('package.json'));
  for (const page of pages) {
    const text = read(page);
    for (const [, command, action] of text.matchAll(/(?:\bmao|src\/cli\.js"?,?) "?([a-z]+)(?: (validate|run|status|resume|verify)\b)?/g)) {
      assert.match(help, new RegExp(command === 'help' ? 'Usage' : `mao ${command}${action ? ` ${action}` : ''}\\b`), `${page}: mao ${command} ${action ?? ''}`);
    }
    for (const [, name] of text.matchAll(/npm run ([a-z:]+)/g)) assert.ok(scripts[name], `${page}: npm run ${name}`);
  }
  for (const [line] of read('README.md').matchAll(/node src\/cli\.js .*/g)) for (const [option] of line.replace(/"[^"]*"/g, '').matchAll(/--[a-z-]+/g)) assert.ok(help.includes(option), option);
});

test('the examples are valid', () => {
  validatePlan(JSON.parse(read('examples/plan.json')));
  resolveConfig(JSON.parse(read('config.example.json')));
});
