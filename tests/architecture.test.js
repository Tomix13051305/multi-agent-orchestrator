import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadConfig } from '../src/config.js';

test('architecture documentation matches local endpoint and security scan behavior', () => {
  const architecture = fs.readFileSync(new URL('../docs/architecture.md', import.meta.url), 'utf8');
  const config = loadConfig({ env: { LOCAL_LLM_BASE_URL: 'https://models.example.test/v1' } });

  assert.equal(config.providers.local.baseUrl, 'https://models.example.test/v1');
  assert.match(architecture, /configured OpenAI-compatible HTTP\(S\) endpoint/);
  assert.match(architecture, /sandbox, secret, and prompt-injection security scans/);
  assert.doesNotMatch(architecture, /security scanners are not implemented/i);
  assert.doesNotMatch(architecture, /loopback HTTP endpoint/i);
});
