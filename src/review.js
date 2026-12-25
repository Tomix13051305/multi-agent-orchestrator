import { wrapUntrusted } from './security/injection.js';

/** Build the independent review request for a completed execution. */
export function buildReviewPrompt({ type, prompt, answer, inputs = '', write = false, changes = [] }) {
  const workspace = write
    ? `\nThis is a write task: the working folder is available to you read-only at the current working directory. Inspect the actual files before deciding; do not trust the report. Changed files: ${changes.length ? changes.map(({ file, change }) => `${file} (${change})`).join(', ').slice(0, 4000) : 'none'}.`
    : '';
  const task = `${wrapUntrusted([{ name: 'task', text: prompt }, { name: 'proposed answer', text: answer }])}${inputs ? `\n\nInputs the worker received:\n${inputs}` : ''}`;
  return `Independently review this ${type} task and its proposed answer. Check whether the answer satisfies the task. Verify results yourself where you can.${workspace}
Reply with exactly one JSON object and no markdown: {"status":"pass|fail|unknown","details":"brief verified reason"}. Use "unknown" when you could not check it.

${task}`;
}

/** Build the prompt for a repair round. The worker is a clean run, so it gets its previous answer back. */
export function buildRevisionPrompt({ prompt, answer, details, cycle }) {
  return `${prompt}\n\nThis is a revision after review cycle ${cycle}. Fix only what the reviewer remarks confirm, and give the complete corrected result.\n${wrapUntrusted([{ name: 'previous answer', text: answer }, { name: 'reviewer remarks', text: details }])}`;
}

/** Parse only the exact JSON review schema; all other responses are unknown. */
export function parseVerdict(text) {
  let parsed;
  try { parsed = JSON.parse(String(text).trim()); } catch { return { status: 'unknown', details: 'Reviewer response was not valid JSON.' }; }
  const valid = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).sort().join() === 'details,status'
    && ['pass', 'fail', 'unknown'].includes(parsed.status) && typeof parsed.details === 'string';
  return valid ? parsed : { status: 'unknown', details: 'Reviewer response did not match the required schema.' };
}
