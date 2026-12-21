import express from 'express';
import { HttpError, log } from '../http.js';
import {
  ENVIRONMENTS, headerProblem, isValidHost, METHODS, templateProblem, workerHeaderProblem,
} from '../policy.js';
import { isUniqueViolation } from './db.js';
import { parseCollection } from './postman.js';

const bad = (message) => { throw new HttpError(400, message); };
const check = (problem) => { if (problem) bad(problem); };

function text(value, label, max = 100) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    bad(`${label} is required (at most ${max} characters).`);
  }
  return value.trim();
}

function flag(value, label) {
  if (typeof value !== 'boolean') bad(`${label} must be true or false.`);
  return value;
}

function parseBaseUrl(value) {
  const url = typeof value === 'string' && URL.canParse(value.trim()) ? new URL(value.trim()) : null;
  if (url?.protocol !== 'https:') bad('The base URL must start with https://.');
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    bad('The base URL can only contain a host and port. Put the path in the route.');
  }
  if (!isValidHost(url.hostname)) bad('Use a full host name such as api.example.com, not an IP address.');
  return { host: url.hostname, port: url.port ? Number(url.port) : 443 };
}

/** Like parseBaseUrl, but for imports: a path prefix such as /api is allowed and kept. */
function parseImportBase(value) {
  const url = typeof value === 'string' && URL.canParse(value.trim()) ? new URL(value.trim()) : null;
  if (url?.protocol !== 'https:') bad('The base URL must start with https://.');
  if (url.username || url.password || url.search || url.hash) {
    bad('The base URL can only contain a host, port and path prefix.');
  }
  if (!isValidHost(url.hostname)) bad('Use a full host name such as api.example.com, not an IP address.');
  const basePath = url.pathname.replace(/\/+$/, '');
  if (basePath) check(templateProblem(basePath));
  return { host: url.hostname, port: url.port ? Number(url.port) : 443, basePath };
}

function parseSettings(input, environment) {
  const permittedHeaders = input.permittedHeaders ?? [];
  if (!Array.isArray(permittedHeaders) || permittedHeaders.length > 50) {
    bad('Permitted headers must be a list of at most 50 names.');
  }
  for (const name of permittedHeaders) check(headerProblem(String(name)));
  const simulationHeader = String(input.simulationHeader ?? '').trim() || null;
  if (simulationHeader) {
    if (environment !== 'STAGING') bad('Client IP simulation is only available in staging.');
    check(workerHeaderProblem(simulationHeader, { allowForwarding: true }));
  }
  return { name: text(input.name, 'Name'), permittedHeaders: permittedHeaders.map(String), simulationHeader };
}

const FIELD_TYPES = ['text', 'number', 'boolean', 'json'];

function parseBodyFields(input, method) {
  const fields = input ?? [];
  if (!Array.isArray(fields) || fields.length > 50) bad('Body fields must be a list of at most 50 fields.');
  if (method === 'GET' && fields.length > 0) bad('A GET route cannot have body fields.');
  const parsed = fields.map((field) => {
    if (!FIELD_TYPES.includes(field?.type)) bad('Choose a type for each body field.');
    return { name: text(field.name, 'Body field name'), type: field.type };
  });
  if (new Set(parsed.map(({ name }) => name)).size !== parsed.length) bad('Each body field needs a different name.');
  return parsed;
}

function parseRoute(input, environment) {
  if (!METHODS.includes(input?.method)) bad('Choose a method.');
  const path = text(input.path, 'Path', 500);
  check(templateProblem(path));
  // Production writes stay off until an administrator enables them on purpose.
  return {
    method: input.method,
    path,
    enabled: input.method === 'GET' || environment === 'STAGING',
    bodyFields: parseBodyFields(input.bodyFields, input.method),
  };
}

function unique(action, message) {
  try {
    return action();
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, message);
    throw error;
  }
}

function parseVariables(input) {
  if (input === null || input === undefined) return {};
  if (typeof input !== 'object' || Array.isArray(input)) bad('Variables must be a set of name and value pairs.');
  const entries = Object.entries(input);
  if (entries.length > 100) bad('Use at most 100 variables.');
  const vars = {};
  for (const [key, value] of entries) {
    if (typeof key !== 'string' || typeof value !== 'string' || key.length > 100 || value.length > 2000) {
      bad('Each variable needs a short name and a text value.');
    }
    vars[key] = value;
  }
  return vars;
}

/** Registers every parsed request, grouping routes under one API per host. Reports what was skipped. */
function importCollection(catalog, environment, parsed) {
  const summary = { apisCreated: 0, routesAdded: 0, skipped: [...parsed.skipped] };
  const byHost = new Map();
  for (const request of parsed.requests) {
    if (!byHost.has(request.host)) byHost.set(request.host, []);
    byHost.get(request.host).push(request);
  }
  const skip = (name, reason) => summary.skipped.push({ name, reason });
  const routeOf = (request) => ({
    method: request.method,
    path: request.path,
    // Writes land disabled in production, matching manual registration.
    enabled: request.method === 'GET' || environment === 'STAGING',
    bodyFields: request.bodyFields,
  });

  for (const [host, requests] of byHost) {
    const existing = catalog.apiByHost(host, environment);
    const port = requests[0].port;
    const known = new Set((existing?.routes ?? []).map((route) => `${route.method} ${route.path}`));
    const fresh = [];
    for (const request of requests) {
      const label = `${request.method} https://${host}${request.path}`;
      if (request.port !== port) skip(label, 'A different port for the same host was skipped.');
      else if (known.has(`${request.method} ${request.path}`)) skip(label, 'Already registered.');
      else {
        known.add(`${request.method} ${request.path}`);
        fresh.push(request);
      }
    }
    if (fresh.length === 0) continue;

    const permitted = [...new Set([
      ...(existing?.permittedHeaders ?? []),
      ...requests.flatMap((request) => request.headerNames),
    ])].slice(0, 50);
    try {
      if (!existing) {
        const [first, ...rest] = fresh;
        const id = catalog.addApi(
          { name: host, environment, host, port, permittedHeaders: permitted, simulationHeader: null },
          routeOf(first),
        );
        summary.apisCreated += 1;
        summary.routesAdded += 1;
        for (const request of rest) {
          catalog.addRoute(id, routeOf(request));
          summary.routesAdded += 1;
        }
      } else {
        for (const request of fresh) {
          catalog.addRoute(existing.id, routeOf(request));
          summary.routesAdded += 1;
        }
      }
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      skip(host, 'A name or route conflict stopped this host.');
    }
  }
  return summary;
}

/** The POST /api/admin/import handler, mounted on its own so a large collection has room. */
export function importCollectionRoute({ catalog }) {
  return (req, res) => {
    const { environment } = req.body;
    if (!ENVIRONMENTS.includes(environment)) bad('Choose an environment.');
    const variables = parseVariables(req.body.variables);
    // When given, every endpoint is registered under this host (and path prefix); the hosts in the file are ignored.
    const target = req.body.baseUrl?.trim() ? parseImportBase(req.body.baseUrl) : null;
    let parsed;
    try {
      parsed = parseCollection(req.body.collection, { variables, target });
    } catch (error) {
      bad(error.message);
    }
    const summary = importCollection(catalog, environment, parsed);
    log('catalog.imported', {
      actor: req.user.name, environment, apis: summary.apisCreated, routes: summary.routesAdded, skipped: summary.skipped.length,
    });
    res.status(200).json(summary);
  };
}

export function adminRoutes({ catalog, audit }) {
  const router = express.Router();
  const find = (kind, req) => {
    const item = catalog[kind](Number(req.params.id));
    if (!item) throw new HttpError(404, 'Not found.');
    return item;
  };
  const changed = (req, change, id) => log('catalog.changed', { actor: req.user.name, change, id });

  router.get('/apis', (req, res) => res.json(catalog.list()));

  router.post('/apis', (req, res) => {
    const { environment } = req.body;
    if (!ENVIRONMENTS.includes(environment)) bad('Choose an environment.');
    const item = { environment, ...parseSettings(req.body, environment), ...parseBaseUrl(req.body.baseUrl) };
    const route = parseRoute(req.body.route, environment);
    const id = unique(() => catalog.addApi(item, route),
      'An API with this name or host is already registered in this environment. Add the route to that API instead.');
    changed(req, 'api.added', id);
    res.status(201).json({ id });
  });

  router.patch('/apis/:id', (req, res) => {
    const current = find('api', req);
    const merged = { ...current, ...req.body };
    const item = { ...parseSettings(merged, current.environment), enabled: flag(merged.enabled, 'Enabled') };
    unique(() => catalog.updateApi(current.id, item), 'Another API in this environment has this name.');
    changed(req, 'api.updated', current.id);
    res.status(204).end();
  });

  router.post('/apis/:id/routes', (req, res) => {
    const api = find('api', req);
    const route = parseRoute(req.body, api.environment);
    unique(() => catalog.addRoute(api.id, route), 'This route is already registered.');
    changed(req, 'route.added', api.id);
    res.status(201).end();
  });

  router.patch('/routes/:id', (req, res) => {
    const route = find('route', req);
    const merged = { ...route, ...req.body };
    const enabled = flag(merged.enabled, 'Enabled');
    catalog.updateRoute(route.id, { enabled, bodyFields: parseBodyFields(merged.bodyFields, route.method) });
    const change = enabled === route.enabled ? 'route.updated' : enabled ? 'route.enabled' : 'route.disabled';
    changed(req, change, route.id);
    res.status(204).end();
  });

  router.post('/apis/:id/credentials', (req, res) => {
    const api = find('api', req);
    const name = text(req.body.name, 'Name');
    const headerName = text(req.body.headerName, 'Header');
    check(workerHeaderProblem(headerName, { allowForwarding: false }));
    const secretRef = text(req.body.secretRef, 'Secret file name');
    if (!/^[A-Za-z0-9_-]+$/.test(secretRef)) bad('The secret file name can use letters, digits, _ and -.');
    const prefix = req.body.prefix ?? '';
    if (typeof prefix !== 'string' || !/^[\x20-\x7e]{0,20}$/.test(prefix)) {
      bad('The prefix must be at most 20 plain characters.');
    }
    unique(() => catalog.addCredential(api.id, { name, secretRef, headerName, prefix }),
      'This API already has a credential with this name.');
    changed(req, 'credential.added', api.id);
    res.status(201).end();
  });

  for (const kind of ['api', 'route', 'credential']) {
    router.delete(`/${kind}s/:id`, (req, res) => {
      const { id } = find(kind, req);
      catalog.remove(kind, id);
      changed(req, `${kind}.removed`, id);
      res.status(204).end();
    });
  }

  router.get('/production-switch', (req, res) => res.json(catalog.productionSwitch()));
  router.put('/production-switch', (req, res) => {
    const suspended = flag(req.body.suspended, 'Suspended');
    catalog.setProductionSuspended(suspended, req.user.name);
    changed(req, suspended ? 'production.suspended' : 'production.resumed');
    res.json(catalog.productionSwitch());
  });

  router.get('/audit', (req, res) => {
    const before = Number(req.query.before) || Date.now() + 1;
    res.json(audit.search({ text: String(req.query.text ?? '').trim(), before }));
  });

  return router;
}
