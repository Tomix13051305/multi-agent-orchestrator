import fs from 'node:fs';
import path from 'node:path';

function deepFreeze(value) {
  for (const child of Object.values(value)) if (child && typeof child === 'object') deepFreeze(child);
  return Object.freeze(value);
}

export const DEFAULT_CONFIG = deepFreeze({
  dataDir: '.mao',
  defaultAgent: 'codex',
  reviewer: 'gpt',
  timeoutMs: 900000,
  providers: {
    codex: { command: null },
    gemini: { command: null },
    local: { baseUrl: 'http://localhost:1234/v1', model: null }
  }
});

const AGENTS = new Set(['codex', 'gpt', 'gemini', 'local']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function merge(base, override) {
  const result = {};
  for (const [key, value] of Object.entries(base)) result[key] = isObject(value) ? merge(value, {}) : value;
  for (const [key, value] of Object.entries(override)) {
    result[key] = isObject(value) && isObject(base[key]) ? merge(base[key], value) : value;
  }
  return result;
}

function validate(config) {
  if (typeof config.dataDir !== 'string' || !config.dataDir.trim()) throw new Error('config.dataDir must be a non-empty string');
  if (!AGENTS.has(config.defaultAgent)) throw new Error('config.defaultAgent must be codex, gpt, gemini, or local');
  if (!AGENTS.has(config.reviewer)) throw new Error('config.reviewer must be codex, gpt, gemini, or local');
  if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) throw new Error('config.timeoutMs must be a positive number');
  if (!isObject(config.providers) || !isObject(config.providers.local)) throw new Error('config.providers.local must be an object');
  for (const name of ['codex', 'gemini']) {
    if (!isObject(config.providers[name]) || (config.providers[name].command !== null && typeof config.providers[name].command !== 'string')) {
      throw new Error(`config.providers.${name}.command must be a string or null`);
    }
  }
  if (typeof config.providers.local.baseUrl !== 'string') throw new Error('config.providers.local.baseUrl must be an HTTP URL');
  if (config.providers.local.model !== null && typeof config.providers.local.model !== 'string') throw new Error('config.providers.local.model must be a string or null');
  try {
    const url = new URL(config.providers.local.baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('invalid protocol');
  } catch { throw new Error('config.providers.local.baseUrl must be an HTTP URL'); }
  return config;
}

/** Load, merge, and validate configuration without creating any files. */
export function loadConfig({ path: configPath, env = process.env } = {}) {
  const selected = configPath ?? env.MAO_CONFIG ?? 'config.json';
  let fileConfig = {};
  if (fs.existsSync(selected)) {
    try { fileConfig = JSON.parse(fs.readFileSync(selected, 'utf8')); }
    catch (error) { throw new Error(`Cannot parse configuration ${selected}: ${error.message}`); }
    if (!isObject(fileConfig)) throw new Error(`Configuration ${selected} must contain a JSON object`);
  } else if (configPath || env.MAO_CONFIG) {
    throw new Error(`Configuration file not found: ${selected}`);
  }
  const config = merge(DEFAULT_CONFIG, fileConfig);
  if (env.LOCAL_LLM_BASE_URL) config.providers.local.baseUrl = env.LOCAL_LLM_BASE_URL;
  config.dataDir = path.normalize(config.dataDir);
  return validate(config);
}
