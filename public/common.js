import { clearPayloads } from './payloads.js';

/** Calls the dashboard API. Throws an Error with a readable message when it refuses. */
export async function api(method, url, body) {
  const response = await fetch(url, {
    method,
    headers: { 'X-Requested-By': 'dashboard', ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  }).catch(() => {
    throw new Error('Dashboard unreachable. Check the server and reload using its 127.0.0.1 address.');
  });
  if (response.status === 401 && location.pathname !== '/signin.html') {
    clearPayloads();
    location.href = '/signin.html';
    return new Promise(() => {}); // the page is leaving
  }
  const text = await response.text();
  const value = text ? JSON.parse(text) : null;
  if (!response.ok) throw Object.assign(new Error(value?.message ?? 'The dashboard refused the request.'), { status: response.status });
  return value;
}

/** Builds an element. Text is always inserted as text, never as HTML. */
export function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith('on')) element.addEventListener(name.slice(2), value);
    else if (typeof value === 'boolean' || name === 'value') element[name] = value;
    else if (value !== null && value !== undefined) element.setAttribute(name, value);
  }
  return fill(element, ...children);
}

/** Replaces an element's content, leaving out the parts that do not apply. */
export function fill(element, ...children) {
  element.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return element;
}

export function showError(element, message) {
  element.textContent = message ?? '';
  element.hidden = !message;
}

/** Runs a form's action once at a time and shows its error inside the form. */
export function onSubmit(form, action) {
  const error = form.querySelector('.form-error');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button[type=submit]');
    button.disabled = true;
    showError(error, null);
    try {
      await action(new FormData(form));
    } catch (problem) {
      showError(error, problem.message);
    } finally {
      button.disabled = false;
    }
  });
}

export const environmentTag = (environment) => h('span', {
  class: `tag ${environment === 'PRODUCTION' ? 'production' : 'staging'}`,
}, environment === 'PRODUCTION' ? 'Production' : 'Staging');

export const methodTag = (method) => h('span', { class: `method ${method === 'GET' ? 'read' : 'write'}` }, method);

const PAGES = [['/', 'Send', 'TESTER'], ['/apis', 'APIs', 'ADMIN'], ['/audit', 'Audit log', 'ADMIN']];

/** Fills the header, and returns the user or null when they lack the page's role. */
export async function startPage(role) {
  const me = await api('GET', '/api/me');
  const current = location.pathname.replace(/\.html$/, '').replace(/^\/index$/, '/');
  document.querySelector('header').append(
    h('strong', { class: 'brand' }, 'API testing'),
    h('nav', { 'aria-label': 'Pages' }, PAGES.filter(([, , needed]) => me.roles.includes(needed)).map(([href, label]) => (
      h('a', { href, 'aria-current': href === current ? 'page' : null }, label)))),
    h('span', { class: 'who' }, me.name),
    h('button', {
      class: 'link',
      onclick: async () => {
        await api('POST', '/api/signout');
        clearPayloads();
        location.href = '/signin.html';
      },
    }, 'Sign out'),
  );
  if (me.roles.includes(role)) return me;
  const page = PAGES.find(([, , needed]) => me.roles.includes(needed));
  if (page && current === '/') location.href = page[0];
  fill(document.querySelector('main'), h('div', { class: 'empty' },
    h('h1', {}, 'You do not have access to this page'),
    h('p', {}, 'Ask an administrator to add your account to the right group, then sign in again.')));
  return null;
}
