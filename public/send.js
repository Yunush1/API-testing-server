import { runRequests } from './repeat.js';
import { recent, updateHistory } from './payloads.js';
import { createBodyEditor } from './body.js';
import { api, environmentTag, fill, h, methodTag, startPage } from './common.js';

const $ = (id) => document.getElementById(id);
const form = $('draft');
const RESULTS = {
  OK: ['good', 'The API answered'],
  API_ERROR: ['bad', 'API error'],
  REDIRECT_REJECTED: ['warn', 'Redirect not followed'],
  POLICY_DENIED: ['warn', 'Denied by policy'],
  RATE_LIMITED: ['warn', 'Request limit reached'],
  PATH_UNAVAILABLE: ['bad', 'Network path unavailable'],
  TIMEOUT: ['bad', 'Timed out'],
  NETWORK_ERROR: ['bad', 'Connection failed'],
  OUTCOME_UNKNOWN: ['warn', 'Outcome unknown'],
};

let me;
let catalog = [];
let sending = false;
let bulkEndpoints = [];

const bodyEditor = createBodyEditor({
  rows: $('body-fields'),
  text: $('body'),
  help: $('body-help'),
  error: $('body-error'),
  addButton: $('add-field'),
  modeButton: $('body-mode'),
  onChange: clearReview,
});

const environment = () => form.elements.environment.value;
const selectedApi = () => catalog.find((item) => item.id === Number($('api').value));
const selectedRoute = () => selectedApi()?.routes
  .find((route) => route.path === $('route').value && route.method === $('method').value);
const option = (value, label) => h('option', { value }, label);

function clearReview() {
  if (!sending) $('review').hidden = true;
}

function showEnvironment() {
  resetSearch();
  bulkEndpoints = [];
  renderBulkEndpoints();
  const production = environment() === 'PRODUCTION';
  document.body.classList.toggle('in-production', production);
  $('production-label').hidden = !production;

  const apis = catalog.filter((item) => item.environment === environment() && item.routes.length > 0);
  fill($('api'), ...apis.map((item) => option(item.id, `${item.name} (${item.host})`)));
  $('fields').hidden = apis.length === 0;
  $('no-apis').hidden = apis.length > 0;
  fill($('no-apis'),
    `No ${production ? 'production' : 'staging'} API is available yet. `,
    me.roles.includes('ADMIN') ? h('a', { href: '/apis' }, 'Add an API') : 'Ask an administrator to add one.',
  );
  if (apis.length > 0) showApi();
}

function resetSearch() {
  $('endpoint-search').value = '';
  $('endpoint-results').hidden = true;
  fill($('endpoint-matches'));
}

function searchEndpoints() {
  const query = $('endpoint-search').value.trim().toLowerCase();
  $('endpoint-results').hidden = !query;
  if (!query) return;
  const terms = query.split(/\s+/);
  const matches = [];
  for (const item of catalog) {
    if (item.environment !== environment()) continue;
    for (const route of item.routes) {
      const label = `${route.method} https://${item.host}${item.port && item.port !== 443 ? ':' + item.port : ''}${route.path} — ${item.name}`;
      const text = label.toLowerCase();
      if (terms.every(term => text.includes(term))) matches.push({ item, route, label });
    }
  }
  $('endpoint-count').textContent = matches.length
    ? `${matches.length} matching endpoint(s) in ${environment().toLowerCase()}`
    : 'No matching endpoints in this environment.';
  const select = $('endpoint-matches');
  select.hidden = !matches.length;
  fill(select, ...matches.map(({ label }, i) => option(i, label)));
  select.onchange = updateEndpointButtons;
  $('use-endpoint').onclick = () => {
    if (select.selectedOptions.length !== 1) return;
    useEndpoint(matches[Number(select.selectedOptions[0].value)]);
  };
  $('add-bulk-endpoints').onclick = () => {
    const selected = [...select.selectedOptions].map(({ value }) => matches[Number(value)]);
    for (const endpoint of selected) {
      if (!bulkEndpoints.some(({ route }) => route.id === endpoint.route.id)) bulkEndpoints.push(endpoint);
    }
    renderBulkEndpoints();
    resetSearch();
  };
  updateEndpointButtons();
}

function updateEndpointButtons() {
  const selected = $('endpoint-matches').selectedOptions.length;
  $('use-endpoint').disabled = selected !== 1;
  $('add-bulk-endpoints').disabled = selected === 0;
}

function useEndpoint({ item, route }) {
  clearReview();
  const changed = selectedApi().id !== item.id;
  $('api').value = item.id;
  if (changed) showApi(route);
  else {
    $('route').value = route.path;
    showRoute(route.method);
  }
  resetSearch();
  $('route').focus();
}

function renderBulkEndpoints() {
  const panel = $('bulk-selection');
  panel.hidden = bulkEndpoints.length === 0;
  fill($('bulk-endpoints'), ...bulkEndpoints.map(({ item, route }, index) =>
    h('div', { class: 'inline' },
      h('span', { class: 'mono grow' }, `${route.method} ${route.path} — ${item.name}`),
      h('button', {
        type: 'button',
        class: 'small',
        'aria-label': `Remove ${route.method} ${route.path}`,
        onclick: () => {
          bulkEndpoints.splice(index, 1);
          renderBulkEndpoints();
        },
      }, 'Remove'))));
  const write = bulkEndpoints.some(({ route }) => route.method !== 'GET');
  $('bulk-confirm-label').hidden = !write;
  if (!write) $('bulk-confirm').checked = false;
  $('bulk-send').disabled = bulkEndpoints.length === 0 || (write && !$('bulk-confirm').checked);
}

function showApi(target) {
  const item = selectedApi();
  const previous = target?.path ?? $('route').value;
  const paths = [...new Set(item.routes.map((route) => route.path))];
  fill($('route'), ...paths.map((path) => option(path, path)));
  if (paths.includes(previous)) $('route').value = previous;
  fill($('credential'), option('', 'None'), ...item.credentials.map((c) => option(c.id, c.name)));
  fill($('headers'));
  $('headers-section').hidden = item.permittedHeaders.length === 0;
  $('simulation').hidden = !item.simulationHeader;
  $('fixture').value = '';
  showRoute(target?.method);
}

function showRoute(previous = $('method').value) {
  const methods = selectedApi().routes.filter((route) => route.path === $('route').value).map((route) => route.method);
  fill($('method'), ...methods.map((method) => option(method, method)));
  if (methods.includes(previous)) $('method').value = previous;

  const typed = Object.fromEntries([...$('path-values').querySelectorAll('input')].map((input) => [input.name, input.value]));
  const names = [...$('route').value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
  fill($('path-values'), ...names.map((name) => h('label', { class: 'field' },
    h('span', {}, `Path value: ${name}`),
    h('input', { name, class: 'mono', required: true, value: typed[name] ?? '' }))));
  showMethod();
}

let bodyKey;
function showMethod() {
  const route = selectedRoute();
  $('body-section').hidden = route.method === 'GET';
  const item = selectedApi();
  const key = JSON.stringify([me.name, item.environment, item.id, item.host, item.port, route.id, route.method, route.path]);
  if (bodyKey !== key) $('remember-body').checked = false;
  bodyKey = key;
  bodyEditor.setRoute(route, key);
  showHistory();
}

function showHistory() {
  const panel = $('recent-bodies');
  const entries = recent(bodyKey);
  panel.hidden = !entries.length;
  fill(panel, h('div', { class: 'section-head' }, h('h3', {}, 'Recent payloads'),
    h('button', { type: 'button', class: 'small', onclick: () => saveHistory(null) }, 'Clear history')),
    ...entries.map(({ body, time }, i) => h('details', {},
      h('summary', {}, `${i === 0 ? 'Latest' : 'Earlier'} · ${new Date(time).toLocaleString()}`),
      h('pre', { class: 'response' }, body),
      h('button', { type: 'button', onclick: () => bodyEditor.loadJson(body) }, 'Replace body with this payload'))));
}

function saveHistory(body) {
  try {
    updateHistory(bodyKey, body);
    showHistory();
  } catch {
    $('recent-bodies').hidden = false;
    fill($('recent-bodies'), h('p', { class: 'notice warn' }, 'Could not update payload history. Check browser storage.'));
  }
}

function addRow(container, nameField, label) {
  const row = h('div', { class: 'pair' }, nameField, h('input', { class: 'mono value', 'aria-label': `${label} value`, placeholder: 'Value' }),
    h('button', {
      type: 'button',
      class: 'small',
      'aria-label': `Remove ${label.toLowerCase()}`,
      onclick: () => {
        row.remove();
        clearReview();
      },
    }, 'Remove'));
  container.append(row);
  nameField.focus();
}

const readRows = (container) => [...container.querySelectorAll('.pair')]
  .map((row) => ({ name: row.querySelector('.name').value.trim(), value: row.querySelector('.value').value }))
  .filter((pair) => pair.name);

function readDraft() {
  const route = selectedRoute();
  return {
    environment: environment(),
    apiId: selectedApi().id,
    routeId: route.id,
    pathValues: Object.fromEntries([...$('path-values').querySelectorAll('input')].map((i) => [i.name, i.value])),
    query: readRows($('query')),
    headers: readRows($('headers')),
    body: route.method === 'GET' ? null : bodyEditor.toJson(),
    credentialId: Number($('credential').value) || null,
    fixtureId: selectedApi().simulationHeader ? Number($('fixture').value) || null : null,
    confirmed: false,
  };
}

async function review() {
  const draft = readDraft();
  const count = $('repeat-count').valueAsNumber;
  const credential = $('credential').selectedOptions[0].textContent;
  const preview = await api('POST', '/api/preview', { draft });
  const panel = $('review');
  panel.hidden = false;
  if (!preview.allowed) {
    fill(panel, h('h2', {}, 'Review'),
      h('p', { class: 'notice warn' }, h('strong', {}, 'Denied by policy. '), preview.message));
    return;
  }

  const production = preview.environment === 'PRODUCTION';
  const write = preview.method !== 'GET';
  const confirm = h('input', { type: 'checkbox' });
  const send = h('button', { type: 'button', class: 'primary send', disabled: write },
    `Send ${preview.method} to ${production ? 'production' : 'staging'}${count > 1 ? ' × ' + count : ''}`);
  const status = h('p', { role: 'status', hidden: true });
  const stop = h('button', { type: 'button', hidden: true }, 'Stop');
  confirm.addEventListener('change', () => { send.disabled = !confirm.checked || sending; });
  send.addEventListener('click', async () => {
    if (sending) return;
    sending = true;
    send.disabled = true;
    const controller = new AbortController();
    form.inert = true;
    confirm.disabled = true;
    stop.hidden = count === 1;
    stop.disabled = false;
    stop.onclick = () => {
      controller.abort();
      stop.disabled = true;
      status.textContent = 'Stopping after any current request…';
    };
    const label = send.textContent;
    send.textContent = 'Sending…';
    try {
      const request = { ...draft, confirmed: confirm.checked };
      const sendRequest = async () => {
        const result = await sendOnce(request, write);
        if (request.body && $('remember-body').checked && result.status) {
          $('remember-body').checked = false;
          saveHistory(request.body);
        }
        return result;
      };
      if (count === 1) await sendRequest();
      else {
        status.hidden = false;
        await runRequests(count, sendRequest, controller.signal,
          (state, completed, errors) => {
            status.textContent = `${state} · ${completed} of ${count} responses · ${errors} API errors`;
          });
      }
    } finally {
      sending = false;
      form.inert = false;
      stop.hidden = true;
      confirm.disabled = false;
      confirm.checked = false;
      send.disabled = write;
      send.textContent = label;
    }
  });

  fill(panel,
    h('h2', {}, 'Review'),
    h('p', { class: 'destination mono' }, methodTag(preview.method), ' ', preview.url),
    h('dl', { class: 'facts' },
      fact('Environment', environmentTag(preview.environment)),
      fact('Credential', credential),
      fact('Headers', preview.headers.length ? preview.headers.map(([name, value]) => h('div', { class: 'mono' }, `${name}: ${value}`)) : 'None'),
      preview.simulatedIp && fact('Simulated client IP', h('span', { class: 'mono' }, preview.simulatedIp)),
      write && fact('Body', draft.body ? h('pre', {}, draft.body) : 'None')),
    write && h('label', { class: 'confirm' }, confirm,
      `I confirm ${count} ${preview.method} request(s). Each can change ${production ? 'live' : 'staging'} data.`),
    send, stop, status,
  );
  (write ? confirm : send).focus();
}

const fact = (name, value) => [h('dt', {}, name), h('dd', {}, value)];

async function sendOnce(draft, write) {
  const requestId = crypto.randomUUID();
  fill($('result'), h('h2', {}, 'Result'), h('p', { class: 'muted' }, 'Waiting for the API…'));
  try {
    const result = await api('POST', '/api/sends', { requestId, draft });
    showResult(result, draft.environment);
    return result;
  } catch (error) {
    const refused = error.status !== undefined && error.status < 500;
    const result = {
      requestId,
      result: write && !refused ? 'OUTCOME_UNKNOWN' : 'NETWORK_ERROR',
      message: refused ? error.message : write
        ? 'The dashboard stopped responding. Look up the request ID before sending again.'
        : 'The dashboard stopped responding.',
    };
    showResult(result, draft.environment);
    return result;
  }
}

async function sendBulk() {
  if (sending || bulkEndpoints.length === 0) return;
  sending = true;
  form.inert = true;
  $('bulk-send').disabled = true;
  fill($('result'), h('h2', {}, 'Result'), h('p', { class: 'muted' }, 'Waiting for the APIs…'));
  try {
    const draft = { ...readDraft(), confirmed: $('bulk-confirm').checked };
    const result = await api('POST', '/api/sends', {
      requestId: crypto.randomUUID(),
      endpoints: bulkEndpoints.map(({ route }) => String(route.id)),
      draft,
    });
    fill($('result'), h('h2', {}, 'Bulk result'),
      ...result.results.map(({ endpoint, result: outcome, status, message }) =>
        h('article', {},
          h('h3', { class: 'mono' }, endpoint),
          h('p', { class: `notice ${RESULTS[outcome]?.[0] ?? 'bad'}` },
            h('strong', {}, RESULTS[outcome]?.[1] ?? outcome),
            status ? ` · HTTP ${status}` : '',
            message ? ` · ${message}` : ''))));
  } catch (error) {
    showProblem(error);
  } finally {
    sending = false;
    form.inert = false;
    renderBulkEndpoints();
  }
}

function formatBody(result) {
  const type = result.headers?.find((header) => header.name === 'content-type')?.value ?? '';
  if (/json/i.test(type) && !result.truncated) {
    try {
      return JSON.stringify(JSON.parse(result.body), null, 2);
    } catch { /* show the original text */ }
  }
  return result.body;
}

function showResult(result, sentTo) {
  const [tone, title] = RESULTS[result.result] ?? ['bad', result.result];
  const bodyNote = result.body === null ? `Binary content, ${result.bodyBytes} bytes. Not shown.`
    : result.body === '' ? 'Empty body.' : null;
  fill($('result'),
    h('div', { class: 'section-head' },
      h('h2', {}, 'Result'),
      result.status && h('span', { class: `status ${tone}` }, `HTTP ${result.status}`)),
    h('p', { class: `notice ${tone}` }, h('strong', {}, result.message ? `${title}. ` : title), result.message),
    h('dl', { class: 'facts' },
      fact('Environment', environmentTag(sentTo)),
      fact('Request ID', h('span', { class: 'mono' }, result.requestId)),
      result.durationMs !== undefined && fact('Elapsed time', `${result.durationMs} ms`),
      result.networkSource !== undefined && fact('Network source', result.networkSource
        ? [h('span', { class: 'mono' }, result.networkSource), ' (approved gateway)'] : 'Not verified. No gateway is configured.'),
      result.simulatedIp && fact('Simulated client IP', [h('span', { class: 'mono' }, result.simulatedIp), ' (test header only)'])),
    result.headers && h('details', {}, h('summary', {}, `Response headers (${result.headers.length})`),
      h('pre', {}, result.headers.map(({ name, value }) => `${name}: ${value}`).join('\n'))),
    result.status && h('h3', {}, 'Response body'),
    result.truncated && h('p', { class: 'muted' }, 'Only the first 1 MB is shown.'),
    result.status && (bodyNote ? h('p', { class: 'muted' }, bodyNote) : h('pre', { class: 'response', tabindex: '0' }, formatBody(result))),
  );
}

function showFixtures(fixtures, selected = '') {
  fill($('fixture'), option('', 'None'), ...fixtures.map((f) => option(f.id, f.ip)));
  $('fixture').value = selected;
}

me = await startPage('TESTER');
if (me) {
  let fixtures;
  [catalog, fixtures] = await Promise.all([api('GET', '/api/catalog'), api('GET', '/api/fixtures')]);
  form.reset(); // some browsers restore the last environment on reload
  showFixtures(fixtures);
  showEnvironment();

  form.addEventListener('input', clearReview);
  for (const radio of form.elements.environment) radio.addEventListener('change', showEnvironment);
  $('endpoint-search').addEventListener('input', searchEndpoints);
  $('endpoint-search').addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (!$('endpoint-results').hidden) $('endpoint-matches').focus();
  });
  $('bulk-confirm').addEventListener('change', renderBulkEndpoints);
  $('bulk-send').addEventListener('click', sendBulk);
  $('api').addEventListener('change', () => { resetSearch(); showApi(); });
  $('route').addEventListener('change', () => showRoute());
  $('method').addEventListener('change', showMethod);
  $('add-query').addEventListener('click', () => addRow($('query'),
    h('input', { class: 'mono name', 'aria-label': 'Query name', placeholder: 'Name' }), 'Query'));
  $('add-header').addEventListener('click', () => addRow($('headers'),
    h('select', { class: 'mono name', 'aria-label': 'Header name' }, selectedApi().permittedHeaders.map((name) => option(name, name))), 'Header'));
  $('new-fixture').addEventListener('click', async () => {
    try {
      const fixture = await api('POST', '/api/fixtures');
      fixtures.unshift(fixture);
      showFixtures(fixtures, fixture.id);
      clearReview();
    } catch (error) {
      showProblem(error);
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (sending || form.inert) return;
    form.inert = true;
    clearReview();
    try {
      await review();
    } catch (error) {
      showProblem(error);
    } finally {
      form.inert = false;
    }
  });
}

function showProblem(error) {
  $('review').hidden = false;
  fill($('review'), h('h2', {}, 'Review'), h('p', { class: 'notice bad' }, error.message));
}
