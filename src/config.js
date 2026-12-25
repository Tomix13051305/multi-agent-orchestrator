import fs from 'node:fs';
import path from 'node:path';

export const AGENTS = Object.freeze(['codex', 'gpt', 'gemini', 'local']);
/** Agents of one provider share one account limit. */
export const PROVIDERS = Object.freeze({ codex: 'openai', gpt: 'openai', gemini: 'google', local: 'local' });

function deepFreeze(value) {
  for (const child of Object.values(value)) if (child && typeof child === 'object') deepFreeze(child);
  return Object.freeze(value);
}

export const DEFAULT_CONFIG = deepFreeze({
  dataDir: '.mao',
  defaultAgent: null,
  reviewer: 'gpt',
  timeoutMs: 900000,
  providers: {
    codex: { command: null },
    gemini: { command: null },
    local: { baseUrl: 'http://localhost:1234/v1', model: null }
  },
  agents: {
    codex: { model: null, effort: null },
    gpt: { model: null, effort: null },
    gemini: { model: null, effort: null },
    local: { model: null, effort: null }
  },
  routing: {
    minSamples: 5,
    maxRetries: 2,
    retryDelayMs: 1000,
    limitCooldownMinutes: 60,
    authCooldownMinutes: 30,
    preferences: {
      default: ['codex', 'gpt', 'gemini'],
      code: ['codex', 'gpt', 'gemini'],
      architecture: ['gpt', 'gemini', 'codex'],
      analysis: ['gpt', 'gemini', 'codex'],
      review: ['gpt', 'gemini', 'codex'],
      docs: ['gemini', 'gpt', 'codex'],
      research: ['gemini', 'gpt', 'codex'],
      translation: ['gemini', 'gpt', 'codex']
    }
  },
  security: {
    allowedInputRoots: [],
    injection: { localModelCheck: false }
  },
  sandbox: {
    mode: 'auto',
    docker: { image: null, network: false, authDir: null, memory: '2g', cpus: 2, pids: 256, user: '1000:1000' }
  },
  mcp: { allowedRoots: [], allowWrite: false, allowUnreviewed: false, maxQueued: 10 }
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  return isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, clone(child)])) : value;
}

function merge(base, override) {
  const result = clone(base);
  for (const [key, value] of Object.entries(override)) {
    if (key === '__proto__') throw new Error('config contains a forbidden key');
    result[key] = isObject(value) && isObject(base[key]) ? merge(base[key], value) : clone(value);
  }
  return result;
}

function rejectUnknown(value, shape, name) {
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(shape, key)) throw new Error(`Unknown setting: ${name}.${key}`);
    if (isObject(shape[key])) {
      if (!isObject(value[key])) throw new Error(`${name}.${key} must be an object`);
      if (`${name}.${key}` !== 'config.routing.preferences') rejectUnknown(value[key], shape[key], `${name}.${key}`);
    }
  }
}

function check(condition, message) { if (!condition) throw new Error(message); }
const isAgent = (value) => AGENTS.includes(value);
const isStringOrNull = (value) => value === null || (typeof value === 'string' && value.length > 0);
const isStringList = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string' && item);

function validate(config) {
  rejectUnknown(config, DEFAULT_CONFIG, 'config');
  check(typeof config.dataDir === 'string' && config.dataDir.trim(), 'config.dataDir must be a non-empty string');
  for (const name of ['defaultAgent', 'reviewer']) check(config[name] === null || isAgent(config[name]), `config.${name} must be codex, gpt, gemini, local, or null`);
  check(Number.isFinite(config.timeoutMs) && config.timeoutMs > 0, 'config.timeoutMs must be a positive number');
  for (const name of ['codex', 'gemini']) check(isStringOrNull(config.providers[name].command), `config.providers.${name}.command must be a string or null`);
  check(isStringOrNull(config.providers.local.model), 'config.providers.local.model must be a string or null');
  let url;
  try { url = new URL(config.providers.local.baseUrl); } catch { /* reported below */ }
  check(url && ['http:', 'https:'].includes(url.protocol), 'config.providers.local.baseUrl must be an HTTP URL');
  for (const agent of AGENTS) for (const key of ['model', 'effort']) check(isStringOrNull(config.agents[agent][key]), `config.agents.${agent}.${key} must be a string or null`);
  for (const [key, minimum] of [['minSamples', 1], ['maxRetries', 0], ['retryDelayMs', 0], ['limitCooldownMinutes', 0], ['authCooldownMinutes', 0]]) {
    check(Number.isFinite(config.routing[key]) && config.routing[key] >= minimum, `config.routing.${key} must be a number of at least ${minimum}`);
  }
  for (const [type, list] of Object.entries(config.routing.preferences)) check(Array.isArray(list) && list.every(isAgent), `config.routing.preferences.${type} must be a list of agents`);
  check(isStringList(config.security.allowedInputRoots), 'config.security.allowedInputRoots must be a list of folders');
  check(typeof config.security.injection.localModelCheck === 'boolean', 'config.security.injection.localModelCheck must be true or false');
  check(['auto', 'docker', 'restricted'].includes(config.sandbox.mode), 'config.sandbox.mode must be auto, docker, or restricted');
  const { docker } = config.sandbox;
  check(isStringOrNull(docker.image) && !docker.image?.startsWith('-'), 'config.sandbox.docker.image must be an image name or null');
  check(isStringOrNull(docker.authDir), 'config.sandbox.docker.authDir must be a folder or null');
  check(typeof docker.network === 'boolean', 'config.sandbox.docker.network must be true or false');
  check(/^\d+[bkmg]?$/i.test(docker.memory), 'config.sandbox.docker.memory must look like 2g');
  check(/^\d+(?::\d+)?$/.test(docker.user) && !/^0(?::|$)/.test(docker.user), 'config.sandbox.docker.user must be a non-root uid[:gid]');
  for (const key of ['cpus', 'pids']) check(Number.isFinite(docker[key]) && docker[key] > 0, `config.sandbox.docker.${key} must be a positive number`);
  check(isStringList(config.mcp.allowedRoots), 'config.mcp.allowedRoots must be a list of folders');
  for (const key of ['allowWrite', 'allowUnreviewed']) check(typeof config.mcp[key] === 'boolean', `config.mcp.${key} must be true or false`);
  check(Number.isInteger(config.mcp.maxQueued) && config.mcp.maxQueued > 0, 'config.mcp.maxQueued must be a positive integer');
  return config;
}

/** Merge partial settings over the defaults and validate the result. */
export function resolveConfig(partial = {}) {
  if (!isObject(partial)) throw new Error('Configuration must be a JSON object');
  return validate(merge(DEFAULT_CONFIG, partial));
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
  if (env.LOCAL_LLM_BASE_URL) fileConfig = merge(fileConfig, { providers: { ...fileConfig.providers, local: { ...fileConfig.providers?.local, baseUrl: env.LOCAL_LLM_BASE_URL } } });
  const config = resolveConfig(fileConfig);
  config.dataDir = path.normalize(config.dataDir);
  return config;
}
