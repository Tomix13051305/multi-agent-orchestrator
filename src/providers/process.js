import { spawn } from 'node:child_process';

/** Run a process and return captured output; timeout termination targets its process tree. */
export function runProcess({ command, args = [], stdin = '', cwd, env = process.env, timeoutMs = 900000, signal }) {
  return new Promise((resolve) => {
    let child;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let finished = false;
    let timer;
    let abortListener;
    const finish = (code = null, spawnError) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (abortListener) signal?.removeEventListener('abort', abortListener);
      resolve({ code, stdout, stderr: spawnError ? `${stderr}\n${spawnError.message}`.trim() : stderr, timedOut, aborted });
    };
    const stopTree = () => {
      if (!child?.pid) return;
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => { try { child.kill('SIGKILL'); } catch {} });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      }
    };
    if (signal?.aborted) {
      aborted = true;
      finish();
      return;
    }
    timer = setTimeout(() => { timedOut = true; stopTree(); }, timeoutMs);
    try {
      child = spawn(command, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (data) => { stdout += data; });
      child.stderr.on('data', (data) => { stderr = (stderr + data).slice(-40000); });
      child.on('error', (error) => finish(null, error));
      child.on('close', (code) => finish(code));
      abortListener = () => { aborted = true; stopTree(); };
      signal?.addEventListener('abort', abortListener, { once: true });
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    } catch (error) { finish(null, error); }
  });
}
