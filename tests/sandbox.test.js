import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveConfig } from '../src/config.js';
import { runCodex } from '../src/providers/codex.js';
import { agentEnvironment, dockerInvocation, resolveSandbox, runSandboxed } from '../src/security/sandbox.js';
import { applyWorkspace, createWorkspace, diffSnapshots, isSensitivePath, scanChangedFiles, snapshot } from '../src/security/workspace.js';
import { FAKE_AWS_KEY, tempDir, writeFiles } from './helpers.js';

const docker = (settings = {}) => resolveConfig({ sandbox: { mode: 'auto', docker: { image: 'agents:1', ...settings } } });

test('agents get an allowlisted environment', () => {
  const env = agentEnvironment({ Path: '/bin', HOME: '/h', OPENAI_API_KEY: 'a', AWS_SECRET_ACCESS_KEY: 'b', DATABASE_URL: 'c', CLAUDECODE: '1' });
  assert.deepEqual(env, { Path: '/bin', HOME: '/h' });
});

test('Codex runs with the reduced environment', async () => {
  let received;
  await runCodex({ prompt: 'x', env: { PATH: '/bin', GITHUB_TOKEN: 'x' }, timeoutMs: 5 }, { config: resolveConfig({ providers: { codex: { command: '/opt/codex' } } }), run: async (options) => { received = options; return { code: 0, stdout: 'ok', stderr: '' }; } });
  assert.deepEqual(received.env, { PATH: '/bin' });
  assert.equal(received.args[received.args.indexOf('--sandbox') + 1], 'read-only');
});

test('auto mode uses Docker only when it is configured and running', async () => {
  const probe = (code) => ({ run: async () => ({ code, stdout: '', stderr: '' }) });
  assert.equal((await resolveSandbox(resolveConfig(), probe(0))).mode, 'restricted');
  assert.equal((await resolveSandbox(docker(), probe(0))).mode, 'docker');
  assert.equal((await resolveSandbox(docker(), probe(1))).mode, 'restricted');
  await assert.rejects(resolveSandbox(resolveConfig({ sandbox: { mode: 'docker', docker: { image: 'a' } } }), probe(1)), /not available/);
});

test('the Docker command is locked down', () => {
  const { command, args } = dockerInvocation({ cli: 'codex', args: ['exec', '-'], stdin: 'p' }, { cwd: '/work/project', write: false, config: docker(), name: 'n' });
  const line = args.join(' ');
  assert.equal(command, 'docker');
  for (const part of ['--cap-drop ALL', '--security-opt no-new-privileges', '--read-only', '--network none', '--pids-limit 256', '--memory 2g', '--cpus 2', '--user 1000:1000']) assert.ok(line.includes(part), part);
  assert.equal(args.filter((item) => item.startsWith('type=bind')).length, 1);
  assert.match(line, /target=\/workspace,readonly/);
  assert.ok(!line.includes('privileged '));
  assert.deepEqual(args.slice(-4), ['agents:1', 'codex', 'exec', '-']);
  assert.throws(() => docker({ user: '0:0' }), /non-root/);
});

test('a container is killed when its task times out', async () => {
  const commands = [];
  const run = async ({ args }) => { commands.push(args); return { code: null, timedOut: args[0] === 'run', stdout: '', stderr: '' }; };
  await runSandboxed({ cli: 'codex', args: [] }, { cwd: '/w', config: docker(), sandboxMode: 'docker', run, env: {} });
  assert.deepEqual(commands[1], ['kill', commands[0][commands[0].indexOf('--name') + 1]]);
});

async function workspace(t, files = { 'keep.txt': 'one', 'src/a.js': 'a' }) {
  const source = writeFiles(tempDir(t, 'source'), files);
  const dataDir = tempDir(t, 'data');
  const created = await createWorkspace({ source, dataDir, id: 'task-1' });
  return { source, dataDir, created, apply: (options) => applyWorkspace({ dataDir, id: 'task-1', dryRun: false, ...options }) };
}

test('a workspace leaves out credentials, .git and dependencies', async (t) => {
  const { created } = await workspace(t, { 'a.js': '1', '.env': 'S=1', '.env.local': 'S=1', '.env.example': 'S=', 'certs/server.key': 'k', '.git/config': 'g', 'node_modules/x/i.js': 'm', 'sub/.npmrc': 'n' });
  assert.deepEqual(Object.keys(await snapshot(created.root)), ['.env.example', 'a.js']);
  assert.equal(created.omitted, 4);
});

test('approved changes are applied, a preview writes nothing', async (t) => {
  const { source, created, apply } = await workspace(t);
  writeFiles(created.root, { 'keep.txt': 'two', 'new/b.js': 'b' });
  assert.equal((await apply({ dryRun: true })).applied, false);
  assert.equal(fs.readFileSync(path.join(source, 'keep.txt'), 'utf8'), 'one');
  assert.equal((await apply()).applied, true);
  assert.equal(fs.readFileSync(path.join(source, 'keep.txt'), 'utf8'), 'two');
  assert.equal(fs.readFileSync(path.join(source, 'new/b.js'), 'utf8'), 'b');
});

test('nothing is written when one file conflicts', async (t) => {
  const { source, created, apply } = await workspace(t);
  writeFiles(created.root, { 'keep.txt': 'agent', 'src/a.js': 'agent' });
  fs.writeFileSync(path.join(source, 'keep.txt'), 'user edit');
  const report = await apply();
  assert.equal(report.applied, false);
  assert.match(report.problems.join(), /keep\.txt: the project file changed/);
  assert.equal(fs.readFileSync(path.join(source, 'src/a.js'), 'utf8'), 'a');
});

test('deletions need permission, protected names and secrets are refused', async (t) => {
  const { source, created, apply } = await workspace(t);
  fs.rmSync(path.join(created.root, 'keep.txt'));
  assert.match((await apply()).problems.join(), /needs --allow-delete/);
  assert.equal((await apply({ allowDelete: true })).applied, true);
  assert.equal(fs.existsSync(path.join(source, 'keep.txt')), false);
  const second = await workspace(t);
  writeFiles(second.created.root, { '.env': 'A=1', 'leak.js': FAKE_AWS_KEY });
  assert.deepEqual((await second.apply()).problems, ['.env: protected file name', 'leak.js: likely secret']);
});

test('links and foreign ids cannot lead out of the project', { skip: process.platform === 'win32' && 'creating links needs extra rights on Windows' }, async (t) => {
  const outside = tempDir(t, 'outside');
  const { source, dataDir, created, apply } = await workspace(t);
  fs.symlinkSync(outside, path.join(source, 'linked'));
  writeFiles(created.root, { 'linked/x.txt': 'x' });
  assert.match((await apply()).problems.join(), /reached through a link/);
  assert.deepEqual(fs.readdirSync(outside), []);
  await assert.rejects(applyWorkspace({ dataDir, id: '../task-1' }), /Invalid workspace id/);
});

test('paths cannot add options to the Docker mounts', () => {
  assert.throws(() => dockerInvocation({ cli: 'codex', args: [] }, { cwd: '/work', write: false, config: docker({ authDir: '/auth,readonly=false' }) }), /cannot mount/);
});

test('the docker client can find its engine', async () => {
  let received;
  await runSandboxed({ cli: 'codex', args: [] }, { cwd: '/w', config: docker(), sandboxMode: 'docker', env: { DOCKER_HOST: 'unix:///d.sock', GITHUB_TOKEN: 'x' }, run: async (options) => { received = options; return { code: 0 }; } });
  assert.deepEqual(received.env, { DOCKER_HOST: 'unix:///d.sock' });
  assert.deepEqual(agentEnvironment({ DOCKER_HOST: 'x' }), {});
});

test('other spellings of protected names are protected', () => {
  for (const file of ['.GIT/hooks/post-commit', '.git', 'sub/.git', '.git./config', 'GIT~1/config', '.ENV', '.env.', 'prod.env', '.envrc']) assert.equal(isSensitivePath(file), true, file);
  for (const file of ['.gitignore', '.github/workflows/ci.yml', '.env.example', 'src/environment.js']) assert.equal(isSensitivePath(file), false, file);
});

test('secrets in UTF-16 and binary files and a file called __proto__ are found', async (t) => {
  const { created } = await workspace(t);
  const text = `key ${FAKE_AWS_KEY}\r\n`;
  writeFiles(created.root, { 'le.txt': Buffer.from(`\uFEFF${text}`, 'utf16le'), 'x.bin': Buffer.from(`\0\x01\x02${text}`) });
  fs.writeFileSync(path.join(created.root, '__proto__'), text);
  const { findings, skipped } = await scanChangedFiles(created, diffSnapshots(created.base, await snapshot(created.root)));
  assert.deepEqual(findings.map(({ file }) => file).sort(), ['__proto__', 'le.txt', 'x.bin']);
  assert.deepEqual(skipped, [{ file: 'x.bin', reason: 'binary' }]);
});

test('a failed copy leaves nothing behind and an existing workspace is not overwritten', async (t) => {
  const { source, dataDir } = await workspace(t);
  await assert.rejects(createWorkspace({ source, dataDir, id: 'task-1' }), /already exists/);
  await assert.rejects(createWorkspace({ source: path.join(source, 'missing'), dataDir, id: 'task-2' }), /does not exist/);
  assert.equal(fs.existsSync(path.join(dataDir, 'workspaces', 'task-2')), false);
});

test('when a write fails, the changes made before it are undone', async (t) => {
  const { source, created, apply } = await workspace(t, { 'a.txt': 'one', 'gone.txt': 'g', 'z.txt': 'one' });
  fs.rmSync(path.join(created.root, 'gone.txt'));
  writeFiles(created.root, { 'a.txt': 'two', 'new/b.txt': 'b', 'z.txt': 'two' });
  const { rename } = fs.promises;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to === path.join(source, 'z.txt')) throw Object.assign(new Error('disk problem'), { code: 'EIO' });
    return rename(from, to);
  });
  await assert.rejects(apply({ allowDelete: true }), /Nothing was applied: disk problem$/);
  assert.deepEqual(fs.readdirSync(source).sort(), ['a.txt', 'gone.txt', 'z.txt']);
  assert.equal(fs.readFileSync(path.join(source, 'a.txt'), 'utf8'), 'one');
});

test('links inside the project are refused', { skip: process.platform === 'win32' && 'creating links needs extra rights on Windows' }, async (t) => {
  const { source, created, apply } = await workspace(t);
  fs.symlinkSync(path.join(source, 'src'), path.join(source, 'alias'));
  writeFiles(created.root, { 'alias/new.js': 'x' });
  assert.match((await apply()).problems.join(), /reached through a link/);
});
