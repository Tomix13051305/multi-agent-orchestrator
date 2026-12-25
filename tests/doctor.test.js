import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../src/config.js';
import { buildDoctorReport } from '../src/doctor.js';
import { findAgy } from '../src/providers/gemini.js';

function config(command) {
  return resolveConfig({ providers: { codex: { command }, gemini: { command }, local: { baseUrl: 'http://127.0.0.1:1/v1' } } });
}

test('doctor reports nonexistent configured CLI paths as unavailable', async () => {
  const report = await buildDoctorReport(config(path.join(os.tmpdir(), 'missing-mao-cli')));
  assert.equal(report.codex, false);
  assert.equal(report.gemini, false);
});

test('doctor recognizes a default-discovered Antigravity executable', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-agy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const executable = path.join(home, '.local', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, 'placeholder');
  if (process.platform !== 'win32') fs.chmodSync(executable, 0o755);
  const options = { home, env: { LOCALAPPDATA: '' } };
  const discovered = findAgy({ providers: { gemini: { command: null } } }, options);
  const report = await buildDoctorReport(config(null), { geminiOptions: options });
  assert.equal(discovered, executable);
  assert.equal(report.gemini, true);
});

test('doctor reports non-executable Unix files as unavailable', async (t) => {
  if (process.platform === 'win32') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, 'codex');
  fs.writeFileSync(executable, 'placeholder', { mode: 0o644 });
  const report = await buildDoctorReport(config(executable));
  assert.equal(report.codex, false);
});
