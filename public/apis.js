import { typeSelect } from './body.js';
import { api, environmentTag, fill, h, methodTag, onSubmit, showError, startPage } from './common.js';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const addForm = document.querySelector('#add-api');
const listError = document.querySelector('#list-error');
const open = new Set(); // cards whose settings stay open while the list refreshes

const methodOptions = () => METHODS.map((method) => h('option', { value: method }, method));
const splitHeaders = (text) => text.split(',').map((name) => name.trim()).filter(Boolean);
const formError = () => h('p', { class: 'notice bad form-error', role: 'alert', hidden: true });

async function change(action) {
  showError(listError, null);
  try {
    await action();
  } catch (error) {
    showError(listError, error.message);
  }
  await refresh();
}

const removeButton = (label, url, question) => h('button', {
  type: 'button',
  class: 'small danger',
  onclick: () => { if (confirm(question)) change(() => api('DELETE', url)); },
}, label);

const toggle = (checked, label, onchange) => h('label', { class: 'toggle' },
  h('input', { type: 'checkbox', checked, onchange }), label);

/** Edits the names and types of a route's body fields. Testers enter the values when they send. */
function fieldEditor(fields) {
  const rows = h('div', {});
  const add = ({ name = '', type = 'text' } = {}) => {
    const input = h('input', { class: 'mono name', value: name, placeholder: 'phone', 'aria-label': 'Body field name' });
    const row = h('div', { class: 'pair' }, input, typeSelect(type),
      h('button', { type: 'button', class: 'small', 'aria-label': 'Remove body field', onclick: () => row.remove() }, 'Remove'));
    rows.append(row);
    return input;
  };
  fields.forEach(add);
  return {
    element: h('div', {},
      h('div', { class: 'section-head' },
        h('small', { class: 'grow' }, 'Testers fill in these fields when they send. Only names and types are saved.'),
        h('button', { type: 'button', class: 'small', onclick: () => add().focus() }, 'Add field')),
      rows),
    read: () => [...rows.children]
      .map((row) => ({ name: row.querySelector('.name').value.trim(), type: row.querySelector('.type').value }))
      .filter(({ name }) => name),
    clear: () => fill(rows),
  };
}

function routeFields(route) {
  const editor = fieldEditor(route.bodyFields);
  const form = h('form', { class: 'stack', autocomplete: 'off' }, editor.element, formError(),
    h('div', {}, h('button', { type: 'submit' }, 'Save fields')));
  onSubmit(form, async () => {
    await api('PATCH', `/api/admin/routes/${route.id}`, { bodyFields: editor.read() });
    await refresh();
  });
  return section(`route:${route.id}`, `Body fields (${route.bodyFields.length})`, form);
}

function routeRow(route) {
  return h('li', {},
    methodTag(route.method),
    h('span', { class: 'mono grow' }, route.path),
    toggle(route.enabled, 'Enabled', (event) => change(() => api('PATCH', `/api/admin/routes/${route.id}`, { enabled: event.target.checked }))),
    removeButton('Remove', `/api/admin/routes/${route.id}`, `Remove ${route.method} ${route.path}?`),
    route.method !== 'GET' && routeFields(route));
}

function credentialRow(credential) {
  return h('li', {},
    h('span', { class: 'grow' }, credential.name, ' ',
      h('span', { class: 'mono muted' }, `${credential.headerName}: ${credential.prefix}<secrets/${credential.secretRef}>`)),
    removeButton('Remove', `/api/admin/credentials/${credential.id}`, `Remove the credential ${credential.name}?`));
}

function routeForm(item) {
  const form = h('form', { class: 'row-form' },
    h('select', { name: 'method', class: 'mono', 'aria-label': 'Method' }, methodOptions()),
    h('input', { name: 'path', class: 'mono', required: true, placeholder: '/v1/orders/{orderId}', 'aria-label': 'Route path' }),
    h('button', { type: 'submit' }, 'Add route'), formError());
  onSubmit(form, async (data) => {
    await api('POST', `/api/admin/apis/${item.id}/routes`, Object.fromEntries(data));
    await refresh();
  });
  return form;
}

function credentialForm(item) {
  const field = (label, props) => h('label', { class: 'field' }, h('span', {}, label), h('input', { required: true, ...props }));
  const form = h('form', { class: 'grid-form', autocomplete: 'off' },
    field('Name shown to testers', { name: 'name', placeholder: 'Read-only token' }),
    field('Secret file name on the worker', { name: 'secretRef', class: 'mono', placeholder: 'orders_token' }),
    field('Header', { name: 'headerName', class: 'mono', value: 'Authorization' }),
    field('Text before the secret', { name: 'prefix', class: 'mono', value: 'Bearer ', required: false }),
    h('p', { class: 'muted wide' }, 'Save the secret itself in a file with this name in the worker’s secrets folder. It is never stored here.'),
    formError(), h('button', { type: 'submit' }, 'Add credential'));
  onSubmit(form, async (data) => {
    await api('POST', `/api/admin/apis/${item.id}/credentials`, Object.fromEntries(data));
    await refresh();
  });
  return form;
}

function settingsForm(item) {
  const form = h('form', { class: 'grid-form', autocomplete: 'off' },
    h('label', { class: 'field' }, h('span', {}, 'Name'), h('input', { name: 'name', required: true, value: item.name })),
    h('label', { class: 'field' }, h('span', {}, 'Headers testers can add'),
      h('input', { name: 'permittedHeaders', class: 'mono', value: item.permittedHeaders.join(', ') })),
    item.environment === 'STAGING' && h('label', { class: 'field' }, h('span', {}, 'Simulated client IP header'),
      h('input', { name: 'simulationHeader', class: 'mono', value: item.simulationHeader ?? '' })),
    formError(), h('button', { type: 'submit' }, 'Save settings'));
  onSubmit(form, async (data) => {
    await api('PATCH', `/api/admin/apis/${item.id}`, {
      name: data.get('name'),
      permittedHeaders: splitHeaders(data.get('permittedHeaders')),
      simulationHeader: data.get('simulationHeader'),
    });
    await refresh();
  });
  return form;
}

function section(key, title, ...content) {
  return h('details', {
    open: open.has(key),
    ontoggle: (event) => (event.target.open ? open.add(key) : open.delete(key)),
  }, h('summary', {}, title), ...content);
}

function card(item) {
  const port = item.port === 443 ? '' : `:${item.port}`;
  return h('article', { class: `panel api ${item.enabled ? '' : 'off'}` },
    h('div', { class: 'section-head' },
      h('h3', {}, item.name), environmentTag(item.environment),
      h('span', { class: 'grow' }),
      toggle(item.enabled, 'Enabled', (event) => change(() => api('PATCH', `/api/admin/apis/${item.id}`, { enabled: event.target.checked }))),
      removeButton('Remove', `/api/admin/apis/${item.id}`, `Remove ${item.name} with all its routes and credentials?`)),
    h('p', { class: 'mono muted' }, `https://${item.host}${port}`),
    h('ul', { class: 'rows' }, item.routes.map(routeRow)),
    routeForm(item),
    section(`credentials:${item.id}`, `Credentials (${item.credentials.length})`,
      h('ul', { class: 'rows' }, item.credentials.map(credentialRow)), credentialForm(item)),
    section(`settings:${item.id}`, 'Settings', settingsForm(item)));
}

async function refresh() {
  const apis = await api('GET', '/api/admin/apis');
  document.querySelector('#apis').replaceChildren(...(apis.length ? apis.map(card) : [
    h('p', { class: 'panel muted' }, 'Nothing is registered yet. Add your first API with the form.')]));
}

/** Reads "name=value" lines into an object, ignoring blank lines and lines without an "=". */
function parseVariables(text) {
  const vars = {};
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    const name = at > 0 ? line.slice(0, at).trim() : '';
    if (name) vars[name] = line.slice(at + 1).trim();
  }
  return vars;
}

function showImport(summary) {
  const { apisCreated, routesAdded, skipped } = summary;
  fill(document.querySelector('#import-result'),
    h('p', { class: `notice ${routesAdded ? 'good' : ''}` },
      routesAdded
        ? `Imported ${routesAdded} route${routesAdded === 1 ? '' : 's'} across ${apisCreated} new API${apisCreated === 1 ? '' : 's'}.`
        : 'Nothing new was imported.'),
    skipped.length > 0 && h('details', { open: true },
      h('summary', {}, `Skipped ${skipped.length}`),
      h('ul', { class: 'rows' }, skipped.map((item) => h('li', {},
        h('span', { class: 'mono grow' }, item.name), h('small', { class: 'muted' }, item.reason))))));
}

function showSwitch({ suspended, changedBy, changedAt }) {
  fill(document.querySelector('#switch'),
    h('h2', {}, 'Production requests'),
    h('p', { class: `notice ${suspended ? 'bad' : 'good'}` },
      h('strong', {}, suspended ? 'Suspended. ' : 'Allowed. '),
      suspended ? 'Nobody can send to production.' : 'Testers can send to enabled production routes.'),
    changedBy && h('p', { class: 'muted' }, `Changed by ${changedBy} on ${new Date(changedAt).toLocaleString()}`),
    h('button', {
      type: 'button',
      class: suspended ? '' : 'danger',
      onclick: async (event) => {
        event.target.disabled = true;
        showSwitch(await api('PUT', '/api/admin/production-switch', { suspended: !suspended }));
      },
    }, suspended ? 'Resume production requests' : 'Suspend production requests'));
}

if (await startPage('ADMIN')) {
  addForm.elements.method.append(...methodOptions());
  const firstFields = fieldEditor([]);
  const firstFieldsBox = document.querySelector('#first-route-fields');
  firstFieldsBox.append(firstFields.element);
  const showFirstFields = () => { firstFieldsBox.hidden = addForm.elements.method.value === 'GET'; };
  addForm.elements.method.addEventListener('change', showFirstFields);
  addForm.elements.baseUrl.addEventListener('change', ({ target }) => {
    const [, base, path] = /^(https?:\/\/[^/?#]+)(\/[^?#]*)?/i.exec(target.value.trim()) ?? [];
    if (!path) return;
    target.value = base;
    if (path !== '/') addForm.elements.path.value = path;
  });
  for (const radio of addForm.elements.environment) {
    radio.addEventListener('change', () => {
      document.querySelector('#simulation-field').hidden = addForm.elements.environment.value === 'PRODUCTION';
    });
  }
  onSubmit(addForm, async (data) => {
    const environment = data.get('environment');
    await api('POST', '/api/admin/apis', {
      name: data.get('name'),
      environment,
      baseUrl: data.get('baseUrl'),
      permittedHeaders: splitHeaders(data.get('permittedHeaders')),
      simulationHeader: environment === 'STAGING' ? data.get('simulationHeader') : null,
      route: {
        method: data.get('method'),
        path: data.get('path'),
        bodyFields: data.get('method') === 'GET' ? [] : firstFields.read(),
      },
    });
    addForm.reset();
    firstFields.clear();
    showFirstFields();
    document.querySelector('#simulation-field').hidden = false;
    await refresh();
  });
  const importForm = document.querySelector('#import');
  onSubmit(importForm, async (data) => {
    const file = data.get('file');
    if (!file || !file.name) throw new Error('Choose a collection file first.');
    const text = await file.text();
    let collection;
    try {
      collection = JSON.parse(text);
    } catch {
      throw new Error('That file is not valid JSON. Export a collection (v2.1) from Postman.');
    }
    const summary = await api('POST', '/api/admin/import', {
      environment: data.get('environment'),
      baseUrl: data.get('baseUrl'),
      variables: parseVariables(data.get('variables') ?? ''),
      collection,
    });
    importForm.reset();
    showImport(summary);
    await refresh();
  });

  showSwitch(await api('GET', '/api/admin/production-switch'));
  await refresh();
}
