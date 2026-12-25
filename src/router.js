import { AGENTS, PROVIDERS } from './config.js';

/** Laplace-smoothed pass rate. Unknown verdicts count as samples without a pass. */
function passRate({ pass = 0, fail = 0, unknown = 0 } = {}) {
  const samples = pass + fail + unknown;
  return { samples, rate: (pass + 1) / (samples + 2) };
}

function unavailableReason(agent, { write, needsWeb, limits, now }) {
  if (agent === 'local' && write) return 'the local model cannot edit files';
  if (agent === 'local' && needsWeb) return 'the local model cannot browse';
  const limit = limits.find(({ provider }) => provider === PROVIDERS[agent]);
  if (limit?.until && Date.parse(limit.until) > now) return `${PROVIDERS[agent]} is unavailable (${limit.status}) until ${limit.until}`;
  return null;
}

/**
 * Order agents for a task. Pure function: the same data always gives the same order.
 * The configured preference decides until an agent has `minSamples` reviewed results for this type;
 * the local model comes last unless the caller chose it.
 * @returns {{ranked: {agent: string, provider: string, rate: number, samples: number, reason: string}[], excluded: {agent: string, reason: string}[]}}
 */
export function rankAgents({ type, write = false, needsWeb = false }, { stats = [], limits = [], config, now = Date.now(), first = [] } = {}) {
  const { preferences, minSamples } = config.routing;
  const preferred = (Object.hasOwn(preferences, type) ? preferences[type] : preferences.default).filter((agent) => agent !== 'local');
  const order = [...new Set([...preferred, ...AGENTS.filter((agent) => agent !== 'local'), 'local'])];
  const ranked = [];
  const excluded = [];
  for (const agent of order) {
    const reason = unavailableReason(agent, { write, needsWeb, limits, now });
    if (reason) { excluded.push({ agent, reason }); continue; }
    const { samples, rate } = passRate(stats.find((row) => row.agent === agent));
    const measured = samples >= minSamples;
    ranked.push({
      agent, provider: PROVIDERS[agent], samples, rate, measured, position: order.indexOf(agent),
      reason: agent === 'local' ? 'last reserve' : measured ? `pass rate ${(rate * 100).toFixed(0)}% over ${samples} reviewed "${type}" results` : `preference for "${type}" (${samples} of ${minSamples} results needed for statistics)`
    });
  }
  // An unmeasured agent is placed by its preference against the neutral rate of 50%.
  const score = (item) => (item.measured ? item.rate : 0.5);
  ranked.sort((a, b) => rankOf(first, a) - rankOf(first, b) || (a.agent === 'local') - (b.agent === 'local')
    || (a.measured || b.measured ? score(b) - score(a) : 0) || a.position - b.position);
  return { ranked: ranked.map(({ measured, position, ...item }) => (first.includes(item.agent) ? { ...item, reason: 'chosen explicitly' } : item)), excluded };
}

function rankOf(first, { agent }) { return first.includes(agent) ? first.indexOf(agent) : first.length; }

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function clock(hours, minutes, half) {
  const hour = half ? (Number(hours) % 12) + (half.toLowerCase() === 'pm' ? 12 : 0) : Number(hours);
  return hour < 24 && Number(minutes) < 60 ? [hour, Number(minutes)] : null;
}

/**
 * Read the reset time from a provider message, or return null when it is missing or unclear.
 * A time without a zone is read as local time: the CLI that prints it runs on this computer for its user.
 */
export function parseResetTime(message, now = Date.now()) {
  const text = String(message ?? '').slice(0, 4000);
  if (!/try again|reset|available again|retry|until/i.test(text)) return null;
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))/.exec(text);
  let time = iso ? Date.parse(iso[1]) : NaN;
  if (Number.isNaN(time)) {
    const relative = /\b(?:in|after)\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,and]{0,6}){1,4})/i.exec(text);
    if (relative) {
      time = now;
      for (const [, amount, unit] of relative[1].matchAll(/(\d+)\s*([dhms])/gi)) time += Number(amount) * { d: 86400000, h: 3600000, m: 60000, s: 1000 }[unit.toLowerCase()];
    }
  }
  if (Number.isNaN(time)) {
    const dated = /\b([A-Z][a-z]{2})[a-z]{0,6}\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (?:at )?(\d{1,2}):(\d{2})(?: ?([AP]M))?/i.exec(text);
    const parts = dated && MONTHS.includes(dated[1].toLowerCase()) ? clock(dated[4], dated[5], dated[6]) : null;
    if (parts) time = new Date(Number(dated[3]), MONTHS.indexOf(dated[1].toLowerCase()), Number(dated[2]), ...parts).getTime();
  }
  if (Number.isNaN(time)) {
    const today = /\b(?:at|until) (\d{1,2}):(\d{2})(?: ?([AP]M))?\b/i.exec(text);
    const parts = today ? clock(today[1], today[2], today[3]) : null;
    if (parts) {
      const next = new Date(now);
      next.setHours(...parts, 0, 0);
      if (next.getTime() <= now) next.setDate(next.getDate() + 1);
      time = next.getTime();
    }
  }
  // A time in the past or more than 60 days away is a misread message.
  return time > now && time - now < 60 * 86400000 ? new Date(time).toISOString() : null;
}
