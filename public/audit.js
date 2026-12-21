import { api, environmentTag, h, methodTag, startPage } from './common.js';

const PAGE_SIZE = 100;
const RESULTS = {
  PENDING: ['warn', 'No result recorded'],
  OK: ['good', 'OK'],
  API_ERROR: ['bad', 'API error'],
  REDIRECT_REJECTED: ['warn', 'Redirect not followed'],
  POLICY_DENIED: ['warn', 'Denied by policy'],
  RATE_LIMITED: ['warn', 'Limit reached'],
  PATH_UNAVAILABLE: ['bad', 'Network path unavailable'],
  TIMEOUT: ['bad', 'Timed out'],
  NETWORK_ERROR: ['bad', 'Connection failed'],
  OUTCOME_UNKNOWN: ['warn', 'Outcome unknown'],
};
const entries = document.querySelector('#entries');
const older = document.querySelector('#older');
const search = document.querySelector('#search');
let oldest;

function row(entry) {
  const [tone, label] = RESULTS[entry.result] ?? ['bad', entry.result];
  return h('tr', {},
    h('td', { class: 'nowrap' }, new Date(entry.sentAt).toLocaleString()),
    h('td', {}, entry.actor),
    h('td', {}, entry.environment ? environmentTag(entry.environment) : 'Unknown'),
    h('td', {}, entry.apiName ?? 'Not registered'),
    h('td', { class: 'mono' }, entry.route ? [methodTag(entry.method), ' ', entry.route] : 'Not registered'),
    h('td', {}, h('span', { class: `status ${tone}` }, entry.status ? `${label} · ${entry.status}` : label)),
    h('td', { class: 'number nowrap' }, entry.durationMs === null ? '' : `${entry.durationMs} ms`),
    h('td', { class: 'mono nowrap' }, entry.requestId));
}

async function load(fresh) {
  const query = new URLSearchParams({ text: search.elements.text.value });
  if (!fresh) query.set('before', oldest);
  const page = await api('GET', `/api/admin/audit?${query}`);
  if (fresh) entries.replaceChildren();
  entries.append(...page.map(row));
  if (!entries.children.length) entries.append(h('tr', {}, h('td', { colspan: '8', class: 'muted' }, 'No matching requests.')));
  oldest = page.at(-1)?.sentAt;
  older.hidden = page.length < PAGE_SIZE;
}

if (await startPage('ADMIN')) {
  search.addEventListener('submit', (event) => {
    event.preventDefault();
    load(true);
  });
  older.addEventListener('click', () => load(false));
  await load(true);
}
