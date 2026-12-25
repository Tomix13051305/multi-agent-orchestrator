import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { runProcess } from '../src/providers/process.js';

/** Take the code out of a Markdown answer. With several blocks the longest one is the solution. */
export function extractCode(answer) {
  const blocks = [...answer.matchAll(/```[a-zA-Z]*[ \t]*\r?\n([\s\S]*?)```/g)].map((match) => match[1]);
  return blocks.length ? blocks.reduce((longest, block) => (block.length > longest.length ? block : longest)) : answer;
}

const HARNESS = `
import { isDeepStrictEqual } from 'node:util';
for (const name of Object.keys(process.env)) delete process.env[name];
const check = (actual, expected) => { if (!isDeepStrictEqual(actual, expected)) throw new Error('wrong result'); };
`;

/**
 * Run model-written code in a separate Node process without file, process or worker permissions,
 * with a time limit and an empty environment. (Windows adds system variables to every process; they are removed before the code is loaded.) This limits accidents; it is not a strong sandbox,
 * and network access is not blocked.
 */
async function runIsolated(program) {
  const marker = randomUUID();
  const result = await runProcess({
    command: process.execPath, args: ['--permission', '--no-warnings', '--max-old-space-size=256', '--input-type=module', '-'],
    stdin: `${HARNESS}${program}\nprocess.stdout.write(${JSON.stringify(`\n${marker}\n`)});process.exit(0);`,
    cwd: os.tmpdir(), env: {}, timeoutMs: 10000
  });
  return result.code === 0 && result.stdout.endsWith(`\n${marker}\n`);
}

const asModule = (source) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

/** Decide whether an answer solves the task. The same answer always gives the same result. */
export async function checkAnswer(task, answer) {
  if (typeof answer !== 'string' || !answer.trim()) return false;
  if (task.kind === 'text') return task.check(answer);
  if (task.kind === 'regex') {
    const pattern = answer.trim().replace(/^```[a-z]*\n?|\n?```$/gi, '').replace(/^`|`$/g, '').trim();
    return runIsolated(`const regex = new RegExp(${JSON.stringify(pattern)});
for (const text of ${JSON.stringify(task.accept)}) check(regex.test(text), true);
for (const text of ${JSON.stringify(task.reject)}) check(regex.test(text), false);`);
  }
  return runIsolated(`const { ${task.exportName} } = await import(${JSON.stringify(asModule(extractCode(answer)))});
for (const [args, expected] of ${JSON.stringify(task.cases)}) check(${task.exportName}(...args), expected);
${task.extra ?? ''}`);
}
