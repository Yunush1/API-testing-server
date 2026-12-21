// Reads a Postman collection (v2.0 / v2.1) into the plain shape the catalog registers.
// It takes only the host, method, path and the names and types of top-level JSON body fields.
// Header values, tokens, auth and bodies are never read, so a collection cannot smuggle a secret in.

import { headerProblem, isValidHost, METHODS, templateProblem } from '../policy.js';

const MAX_REQUESTS = 300;
const MAX_FIELDS = 50;

/** Replaces {{name}} with a provided variable, leaving unknown ones in place to be caught later. */
const substitute = (text, vars) => String(text)
  .replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, key) => (Object.hasOwn(vars, key) ? vars[key] : whole));

/** Builds a lookup from a collection's or the caller's variable list. */
function variableMap(list) {
  const map = {};
  if (Array.isArray(list)) {
    for (const item of list) {
      if (item && typeof item.key === 'string' && !item.disabled && typeof item.value === 'string') {
        map[item.key] = item.value;
      }
    }
  }
  return map;
}

/** Turns a Postman path into a route template: :id and {{id}} both become {id}. */
function toTemplate(rawPath) {
  const path = (rawPath || '/').split(/[?#]/, 1)[0] || '/';
  const withBraces = path
    .replace(/\{\{\s*([A-Za-z][\w]*)\s*\}\}/g, '{$1}')
    .replace(/:([A-Za-z][\w]*)/g, '{$1}')
    // A trailing-slash {{baseUrl}} leaves a // where it joins the path; collapse such repeats.
    .replace(/\/{2,}/g, '/');
  return withBraces.startsWith('/') ? withBraces : `/${withBraces}`;
}

/** Reads the host, port and route template out of a raw URL, or returns a reason it was skipped. */
function parseUrl(raw) {
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(raw.trim());
  if (!match) return { error: 'The URL is not a full https:// address.' };
  const [, scheme, authority, rawPath] = match;
  if (scheme.toLowerCase() !== 'https') return { error: 'Only https:// APIs can be imported.' };
  if (authority.includes('{{')) return { error: 'The host comes from a variable that was not provided.' };
  let host;
  let port;
  try {
    const url = new URL(`https://${authority}`);
    if (url.username || url.password) return { error: 'The URL must not contain a username or password.' };
    host = url.hostname;
    port = url.port ? Number(url.port) : 443;
  } catch {
    return { error: 'The host could not be read.' };
  }
  if (!isValidHost(host)) return { error: `"${host}" is not a domain name. Register a named host, not an IP.` };
  const path = toTemplate(rawPath);
  const problem = templateProblem(path);
  if (problem) return { error: problem };
  return { host, port, path };
}

/** The route template from a URL, ignoring its host. Used when a target base URL replaces every host. */
function pathFrom(raw) {
  let rest = raw.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(rest);
  if (scheme) rest = rest.slice(scheme[0].length); // drop scheme://host[:port]
  else rest = rest.replace(/^\{\{[^{}]*\}\}/, ''); // or a leading {{baseUrl}} that stood for the host
  const path = toTemplate(rest || '/');
  const problem = templateProblem(path);
  if (problem) return { error: problem };
  return { path };
}

const fieldType = (value) => {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'text';
  return 'json';
};

/** Field names and types from a raw JSON body. Values are discarded; {{variables}} become placeholders. */
function bodyFields(method, request, vars) {
  const body = request.body;
  if (method === 'GET' || !body || body.mode !== 'raw' || typeof body.raw !== 'string' || !body.raw.trim()) {
    return [];
  }
  let value;
  try {
    // Replace any remaining {{token}} with 0, which is valid whether it stood quoted or bare,
    // so templated JSON still parses and we can read its field names.
    value = JSON.parse(substitute(body.raw, vars).replace(/\{\{[^{}]*\}\}/g, '0'));
  } catch {
    return [];
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  return Object.keys(value)
    .filter((name) => name && name.length <= 100)
    .slice(0, MAX_FIELDS)
    .map((name) => ({ name, type: fieldType(value[name]) }));
}

/** Safe header names only (never values). Drops auth, forwarding, transport and invalid names. */
function headerNames(request) {
  const list = Array.isArray(request.header) ? request.header : [];
  const names = list
    .filter((item) => item && !item.disabled && typeof item.key === 'string')
    .map((item) => item.key.trim())
    .filter((name) => name && name.length <= 100 && !headerProblem(name));
  return [...new Set(names)];
}

function parseRequest(node, vars, target) {
  const name = (typeof node.name === 'string' && node.name.trim() ? node.name.trim() : 'Unnamed request').slice(0, 100);
  const request = typeof node.request === 'string' ? { url: node.request } : (node.request ?? {});
  const method = String(request.method ?? 'GET').toUpperCase();
  if (!METHODS.includes(method)) return { name, error: `The ${method} method cannot be sent from here.` };

  let raw = typeof request.url === 'string' ? request.url : request.url?.raw;
  if (!raw && request.url && Array.isArray(request.url.host)) {
    const authority = request.url.host.join('.') + (request.url.port ? `:${request.url.port}` : '');
    const segments = Array.isArray(request.url.path) ? request.url.path.join('/') : '';
    raw = `${request.url.protocol ?? 'https'}://${authority}/${segments}`;
  }
  if (typeof raw !== 'string' || !raw.trim()) return { name, error: 'This request has no URL.' };

  const resolved = substitute(raw, vars);
  const endpoint = { bodyFields: bodyFields(method, request, vars), headerNames: headerNames(request) };

  if (target) {
    // Keep only the endpoint; the base URL is the sole target host, and its path prefix
    // (such as /api) goes in front of every route — unless the route already carries it.
    const located = pathFrom(resolved);
    if (located.error) return { name, error: located.error };
    const base = target.basePath || '';
    const joined = base && !`${located.path}/`.startsWith(`${base}/`) ? `${base}${located.path}` : located.path;
    const normalized = toTemplate(joined);
    const path = normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
    const problem = templateProblem(path);
    if (problem) return { name, error: problem };
    return { name, method, host: target.host, port: target.port, path, ...endpoint };
  }

  if (resolved.includes('{{')) {
    const unknown = /\{\{\s*([^{}]+?)\s*\}\}/.exec(resolved)?.[1] ?? 'a variable';
    return { name, error: `It uses "${unknown}", which was not provided as a variable.` };
  }
  const url = parseUrl(resolved);
  if (url.error) return { name, error: url.error };
  return { name, method, host: url.host, port: url.port, path: url.path, ...endpoint };
}

function walk(items, visit) {
  for (const node of items) {
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node.item)) walk(node.item, visit);
    else if (node.request !== undefined) visit(node);
  }
}

/**
 * Parses a collection into { requests, skipped }.
 * @param collection  the parsed collection JSON
 * @param variables  extra {{name}} values supplied by the administrator
 * @param target  { host, port } to register every endpoint under, ignoring the hosts in the file
 * @throws Error when the file is not a usable collection
 */
export function parseCollection(collection, { variables = {}, target = null } = {}) {
  if (!collection || typeof collection !== 'object' || Array.isArray(collection)) {
    throw new Error('That is not a Postman collection file.');
  }
  if (!Array.isArray(collection.item)) {
    throw new Error('This file has no requests. Export a collection (v2.1) from Postman.');
  }
  const vars = { ...variableMap(collection.variable), ...variables };
  const requests = [];
  const skipped = [];
  let seen = 0;
  walk(collection.item, (node) => {
    if (seen >= MAX_REQUESTS) return;
    seen += 1;
    const parsed = parseRequest(node, vars, target);
    if (parsed.error) skipped.push({ name: parsed.name, reason: parsed.error });
    else requests.push(parsed);
  });
  if (requests.length === 0 && skipped.length === 0) {
    throw new Error('No requests were found in the collection.');
  }
  return { requests, skipped };
}
