// The request policy. The dashboard runs it before dispatch and the worker runs it again
// before sending, so a request must satisfy the same rules on both machines.

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
export const ENVIRONMENTS = ['STAGING', 'PRODUCTION'];
export const REQUEST_ID_HEADER = 'X-Request-ID';
export const MAX_BODY_BYTES = 256 * 1024;

const MAX_URL_LENGTH = 8000;
const MAX_QUERY_PAIRS = 50;
const MAX_HEADER_VALUE = 4096;

const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const SEGMENT = /^(?:[A-Za-z0-9._~:@+,=-]|\{[A-Za-z][A-Za-z0-9_]{0,49}\})+$/;
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

// Controlled by the HTTP client, or used to change what the edge believes about the request.
const TRANSPORT_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'content-length', 'transfer-encoding', 'te', 'trailer',
  'upgrade', 'expect', 'accept-encoding', REQUEST_ID_HEADER.toLowerCase(),
]);
const FORWARDING_HEADERS = new Set([
  'forwarded', 'via', 'x-real-ip', 'x-client-ip', 'x-cluster-client-ip', 'x-original-forwarded-for',
  'true-client-ip', 'cf-connecting-ip', 'cf-connecting-ipv6', 'fastly-client-ip', 'fly-client-ip',
  'x-envoy-external-address', 'x-azure-clientip', 'x-original-url', 'x-rewrite-url',
  'x-http-method-override', 'x-http-method', 'x-method-override',
]);
const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie']);

export class PolicyDenied extends Error {
  name = 'PolicyDenied';
}

const deny = (message) => { throw new PolicyDenied(message); };

const isTransport = (name) => TRANSPORT_HEADERS.has(name) || name.startsWith('proxy-');
const isForwarding = (name) => FORWARDING_HEADERS.has(name) || name.startsWith('x-forwarded-');

/** Why a tester may never type this header, or null when an administrator can permit it. */
export function headerProblem(name) {
  if (!TOKEN.test(name)) return `"${name}" is not a valid header name.`;
  const lower = name.toLowerCase();
  if (isTransport(lower)) return `${name} is set by the worker and cannot be permitted.`;
  if (isForwarding(lower)) return `${name} is a forwarding or override header and cannot be permitted.`;
  if (CREDENTIAL_HEADERS.has(lower)) return `${name} carries a credential. Register a credential instead.`;
  return null;
}

/** Headers the worker sets itself: credentials and the staging-only simulated client IP. */
export function workerHeaderProblem(name, { allowForwarding }) {
  if (!TOKEN.test(name)) return `"${name}" is not a valid header name.`;
  const lower = name.toLowerCase();
  if (isTransport(lower) || (!allowForwarding && isForwarding(lower))) {
    return `${name} cannot be used for this purpose.`;
  }
  return null;
}

export const isValidHost = (host) => HOST.test(host);

export function templateProblem(template) {
  if (typeof template !== 'string' || !template.startsWith('/') || template.length > 500) {
    return 'The path must start with / and be at most 500 characters.';
  }
  if (template === '/') return null;
  const segments = template.replace(/\/$/, '').slice(1).split('/');
  if (segments.some((s) => !SEGMENT.test(s) || s === '.' || s === '..')) {
    return 'The path can use letters, digits, . _ ~ : @ + , = - and {placeholders}. Add query values when sending.';
  }
  const names = placeholders(template);
  if (new Set(names).size !== names.length) return 'Each {placeholder} must have a different name.';
  return null;
}

export const placeholders = (template) => [...template.matchAll(PLACEHOLDER)].map((m) => m[1]);

// encodeURIComponent throws on lone surrogates, and leaves !'()* alone.
function encode(value) {
  try {
    return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  } catch {
    return deny('A path or query value contains invalid characters.');
  }
}

function buildPath(template, values) {
  const names = placeholders(template);
  if (Object.keys(values).some((name) => !names.includes(name))) deny('An unknown path value was supplied.');
  const path = template.replace(PLACEHOLDER, (_, name) => {
    const value = Object.hasOwn(values, name) ? values[name] : '';
    if (typeof value !== 'string' || value === '') deny(`Enter a value for {${name}}.`);
    // Some servers decode twice, which could turn one approved route into another.
    if (/[/\\%\u0000-\u001f\u007f]/.test(value)) deny(`{${name}} cannot contain slashes, % or control characters.`);
    return encode(value);
  });
  if (path.split('/').some((s) => s === '.' || s === '..')) deny('A path value cannot be "." or "..".');
  return path;
}

function buildQuery(pairs) {
  if (!Array.isArray(pairs) || pairs.length > MAX_QUERY_PAIRS) deny(`Use at most ${MAX_QUERY_PAIRS} query values.`);
  return pairs.map(({ name, value }) => {
    if (typeof name !== 'string' || typeof value !== 'string' || !name) deny('Each query value needs a name.');
    if (name.toLowerCase() === '_method') deny('Method overrides are not allowed.');
    return `${encode(name)}=${encode(value)}`;
  }).join('&');
}

function buildHeaders(pairs, api, credential) {
  if (!Array.isArray(pairs)) deny('Headers must be a list.');
  const permitted = new Set(api.permittedHeaders.map((h) => h.toLowerCase()));
  const seen = new Set([credential?.headerName, api.simulationHeader].filter(Boolean).map((h) => h.toLowerCase()));
  return pairs.map(({ name, value }) => {
    if (typeof name !== 'string' || typeof value !== 'string') deny('Each header needs a name and a value.');
    const lower = name.toLowerCase();
    if (headerProblem(name) || !permitted.has(lower)) deny('A header is not permitted for this API.');
    if (seen.has(lower)) deny(`${name} is already set for this request.`);
    if (value.length > MAX_HEADER_VALUE || !/^[\x20-\x7e]*$/.test(value)) {
      deny(`${name} must be plain text of at most ${MAX_HEADER_VALUE} characters.`);
    }
    seen.add(lower);
    return [name, value];
  });
}

function checkBody(method, body) {
  if (body === null || body === undefined || body === '') return null;
  if (typeof body !== 'string') deny('The body must be JSON text.');
  if (method === 'GET') deny('A GET request cannot have a body.');
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) deny('The body is larger than 256 KB.');
  try {
    JSON.parse(body);
  } catch {
    deny('The body is not valid JSON.');
  }
  return body;
}

/**
 * Decides whether a draft may be sent, and returns exactly what would be sent.
 *
 * @param draft  what the tester entered
 * @param records  registered rows: { api, route, credential, fixture, productionSuspended }
 * @param user  { name, canWrite }
 * @throws PolicyDenied with a message that is safe to show the tester
 */
export function evaluate(draft, records, user) {
  const { api, route, credential, fixture, productionSuspended } = records;

  if (!api?.enabled || !isValidHost(api.host)) deny('This API is not approved.');
  if (!ENVIRONMENTS.includes(api.environment) || api.environment !== draft.environment) {
    deny('This API is not registered for the selected environment.');
  }
  const production = api.environment === 'PRODUCTION';
  if (production && productionSuspended !== false) deny('An administrator has suspended production requests.');

  if (!route || route.apiId !== api.id || !METHODS.includes(route.method) || templateProblem(route.path)) {
    deny('This route is not approved.');
  }
  if (!route.enabled) deny('This route is disabled.');
  if (route.method !== 'GET') {
    if (user.canWrite !== true) deny(`You need write permission to send ${route.method} requests.`);
    if (draft.confirmed !== true) deny(`Confirm the ${route.method} request before sending it.`);
  }

  if (draft.credentialId != null && (!credential || credential.apiId !== api.id)) {
    deny('This credential is not registered for the selected API.');
  }

  let simulatedIp = null;
  if (draft.fixtureId != null) {
    if (production) deny('Client IP simulation is not allowed in production.');
    if (!api.simulationHeader) deny('Client IP simulation is not set up for this API.');
    if (!fixture || fixture.owner !== user.name) deny('This simulated IP is not one of yours.');
    simulatedIp = fixture.ip;
  }

  const headers = buildHeaders(draft.headers ?? [], api, credential);
  const body = checkBody(route.method, draft.body);
  if (body !== null && !headers.some(([name]) => name.toLowerCase() === 'content-type')) {
    headers.push(['Content-Type', 'application/json']);
  }

  const query = buildQuery(draft.query ?? []);
  const path = buildPath(route.path, draft.pathValues ?? {});
  const port = api.port === 443 ? '' : `:${api.port}`;
  const url = `https://${api.host}${port}${path}${query && `?${query}`}`;
  if (url.length > MAX_URL_LENGTH) deny('The URL is too long.');

  return { url, method: route.method, headers, body, simulatedIp };
}
