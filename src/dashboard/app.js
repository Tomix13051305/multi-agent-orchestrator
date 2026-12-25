const REFRESH_MS = 3000;
const byId = (id) => document.getElementById(id);

/** Create an element. Text is always set with textContent, so data can never become markup. */
function element(name, { text, className, title } = {}, children = []) {
  const node = document.createElement(name);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  if (title) node.title = title;
  node.append(...children);
  return node;
}

const TONES = { pass: 'good', passed: 'good', ok: 'good', fail: 'bad', failed: 'bad', blocked: 'bad', denied: 'bad', error: 'bad', interrupted: 'bad', unknown: 'wait', running: 'wait', limit: 'wait', auth: 'wait', timeout: 'wait', network: 'wait' };
const tag = (text, title) => element('span', { text, title, className: `tag ${TONES[text] ?? ''}` });
const empty = (text) => element('p', { text, className: 'empty' });
const dateTime = (value) => new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function duration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds} s` : seconds < 3600 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

/** Columns: [title, className, cell function]. */
function table(columns, rows) {
  const head = element('tr', {}, columns.map(([text, className]) => { const cell = element('th', { text, className: className.split(' ').includes('number') ? 'number' : '' }); cell.scope = 'col'; return cell; }));
  const body = rows.map((row) => element('tr', {}, columns.map(([, className, content]) => { const value = content(row); return element('td', { className }, [value instanceof Node ? value : String(value ?? '')]); })));
  return element('table', {}, [element('thead', {}, [head]), element('tbody', {}, body)]);
}

/** Keep the scroll position while the content is replaced. */
function show(id, node) {
  const target = byId(id);
  const { scrollTop, scrollLeft } = target;
  target.replaceChildren(node);
  target.scrollTop = scrollTop;
  target.scrollLeft = scrollLeft;
}

function render(data) {
  const now = Date.parse(data.now);
  byId('demo').hidden = !data.demo;
  show('running', data.running.length ? table([
    ['Task', 'task', (task) => task.summary], ['Agent', 'nowrap', (task) => task.agent ?? 'not chosen yet'],
    ['Step', 'nowrap', (task) => (task.cycle ? `${task.purpose}, cycle ${task.cycle} of 3` : task.purpose)], ['Running for', 'number nowrap', (task) => duration(now - Date.parse(task.createdAt))]
  ], data.running) : empty('No task is running.'));
  show('limits', data.limits.length ? table([
    ['Provider', 'nowrap', (limit) => limit.provider], ['State', 'nowrap', (limit) => tag(limit.status)], ['Available again', 'nowrap', (limit) => (limit.until ? dateTime(limit.until) : 'unknown')]
  ], data.limits) : empty('All providers are available, as far as known.'));
  show('plans', data.plans.length ? element('div', {}, data.plans.map((plan) => element('div', { className: 'plan' }, [
    element('p', { text: `${plan.name} ` }, [tag(plan.state)]),
    element('ul', { className: 'steps' }, plan.steps.map((step) => element('li', { text: `${step.id}: ${step.state}`, title: step.reason ?? '', className: `tag ${TONES[step.state] ?? ''}` })))
  ]))) : empty('No plan has been run yet.'));
  show('tasks', data.tasks.length ? table([
    ['Started', 'nowrap', (task) => dateTime(task.createdAt)], ['Task', 'task', (task) => task.summary], ['Type', 'nowrap', (task) => task.type], ['Agent', 'nowrap', (task) => task.agent ?? '-'],
    ['Cycles', 'number', (task) => task.cycles], ['Status', 'nowrap', (task) => tag(task.state === 'interrupted' ? 'interrupted' : task.status)], ['Verdict', 'nowrap', (task) => tag(task.verdict ?? 'not reviewed')]
  ], data.tasks) : empty('No finished tasks yet. Start one with "mao run".'));
  show('stats', data.stats.length ? table([
    ['Type', 'nowrap', (row) => row.type], ['Agent', 'nowrap', (row) => row.agent], ['Pass', 'number', (row) => row.pass], ['Fail', 'number', (row) => row.fail], ['Unknown', 'number', (row) => row.unknown],
    ['Pass rate', 'number', (row) => `${Math.round((100 * row.pass) / (row.pass + row.fail + row.unknown))}%`]
  ], data.stats) : empty('No reviewed answers yet.'));
  const { check, events } = data.audit;
  byId('chain').replaceChildren(check.ok ? element('span', { text: `Hash chain intact, ${check.entries} entries`, className: 'tag good' }) : element('span', { text: `Hash chain broken at line ${check.line}: ${check.error}`, className: 'tag bad' }));
  show('events', events.length ? table([
    ['Time', 'nowrap', (event) => dateTime(event.ts)], ['Event', 'nowrap', (event) => event.event.replaceAll('_', ' ')], ['Agent', 'nowrap', (event) => event.agent ?? '-'],
    ['Detail', '', (event) => event.metadata?.status ?? event.metadata?.purpose ?? event.metadata?.type ?? '']
  ], events) : empty('The audit log is empty.'));
}

async function refresh() {
  const connection = byId('connection');
  let problem = 'No connection to the dashboard process.';
  try {
    const response = await fetch('/api/overview');
    problem = 'The dashboard process reported an error.';
    if (!response.ok) throw new Error(`status ${response.status}`);
    render(await response.json());
    connection.textContent = `Updated ${new Date().toLocaleTimeString()}`;
    connection.className = '';
  } catch {
    connection.textContent = `${problem} The data below is old.`;
    connection.className = 'lost';
  }
  setTimeout(refresh, REFRESH_MS);
}

refresh();
