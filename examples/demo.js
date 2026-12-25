import { Orchestrator } from '../src/orchestrator.js';
import { loadConfig } from '../src/config.js';

let calls = 0;
const fakeRunAgent = async ({ agent }) => {
  calls += 1;
  if (agent === 'gpt') return { status: 'ok', answer: calls === 2 ? '{"status":"fail","details":"The first draft is incomplete."}' : '{"status":"pass","details":"The revision satisfies the simulation."}' };
  return { status: 'ok', answer: calls === 1 ? 'first draft' : 'revised draft' };
};

const orchestrator = new Orchestrator({ config: loadConfig({ env: {} }), runAgent: fakeRunAgent });
const result = await orchestrator.runTask({ type: 'code', prompt: 'Return a simulated answer.' });
console.log('Simulation only; no provider or account was used.');
console.log(JSON.stringify({ verdict: result.verdict, cycles: result.cycles, answer: result.answer }));
