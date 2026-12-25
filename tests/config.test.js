import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, loadConfig } from '../src/config.js';

test('loadConfig deep merges a JSON file and environment override', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-config-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ providers: { codex: { command: '/bin/codex' } }, reviewer: 'gemini' }));
  const config = loadConfig({ path: file, env: { LOCAL_LLM_BASE_URL: 'http://127.0.0.1:9999/v1' } });
  assert.equal(config.providers.codex.command, '/bin/codex');
  assert.equal(config.providers.local.baseUrl, 'http://127.0.0.1:9999/v1');
  assert.equal(config.reviewer, 'gemini');
});

test('loadConfig reports invalid configuration values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-config-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ defaultAgent: 'other' }));
  assert.throws(() => loadConfig({ path: file, env: {} }), /defaultAgent/);
});

test('loadConfig rejects non-HTTP local provider URLs', () => {
  for (const baseUrl of ['file:///tmp/x', 'ftp://host']) {
    assert.throws(() => loadConfig({ env: { LOCAL_LLM_BASE_URL: baseUrl } }), /HTTP URL/);
  }
});

test('loadConfig does not mutate nested defaults through environment overrides', () => {
  const config = loadConfig({ env: { LOCAL_LLM_BASE_URL: 'http://127.0.0.1:7777/v1' } });
  assert.equal(config.providers.local.baseUrl, 'http://127.0.0.1:7777/v1');
  assert.equal(DEFAULT_CONFIG.providers.local.baseUrl, 'http://localhost:1234/v1');
  assert.ok(Object.isFrozen(DEFAULT_CONFIG.providers.local));
});
