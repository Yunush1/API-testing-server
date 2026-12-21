import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createDashboard } from '../src/dashboard/app.js';
import { openDatabase } from '../src/dashboard/db.js';
import { createWorker } from '../src/worker/app.js';

const fixture = (name) => readFileSync(path.join(import.meta.dirname, 'fixtures', name));
const TOKEN = 'test-worker-token-that-is-long-enough';

export const GATEWAY_IP = '52.10.20.30';
export const STAGING_HOST = 'staging-api.apitest.test';
export const PRODUCTION_HOST = 'production-api.apitest.test';
export const API_SECRET = 'credential-canary-7f3a';

const listen = (server) => new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

/** A live HTTPS server standing in for the API edge. It logs every request it receives. */
function createEdge() {
  const edge = { log: [], seenIp: GATEWAY_IP };
  const buckets = new Map();
  edge.server = https.createServer({ key: fixture('tls-key.pem'), cert: fixture('tls-cert.pem') }, async (req, res) => {
    if (req.headers.host.startsWith('echo.')) {
      res.end(`${edge.seenIp}\n`);
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { pathname } = new URL(req.url, 'https://edge');
    edge.log.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });

    const json = (status, value, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(value));
    };
    if (pathname === '/redirect') json(302, {}, { Location: `https://${STAGING_HOST}/elsewhere` });
    else if (pathname === '/slow') return; // never answers
    else if (pathname === '/stall') res.write('partial');
    else if (pathname === '/drop') req.socket.destroy();
    else if (pathname === '/large') res.end('x'.repeat(1024 * 1024 + 500));
    else if (pathname === '/binary') res.end(Buffer.from([0xff, 0xfe, 0x00, 0x01]));
    else if (pathname === '/echo') json(200, req.headers, { 'Set-Cookie': 'a=b', 'X-Internal': 'hidden' });
    else if (pathname === '/limited') {
      const key = req.headers['x-test-client-ip'];
      const count = (buckets.get(key) ?? 0) + 1;
      buckets.set(key, count);
      json(count > 2 ? 429 : 200, { bucket: key, count });
    } else if (pathname === '/broken') json(500, { error: 'boom' });
    else json(200, { ok: true });
  });
  return edge;
}

/** Runs the edge, worker and dashboard on this computer with real HTTP between them. */
const testAccounts = ['owner', 'tester'].map(role => ({ role, email: role + '@example.test', password: role + '-test-password' }));
export async function startStack({ worker: workerOverrides = {}, auth = { mode: 'local', accounts: testAccounts } } = {}) {
  const edge = createEdge();
  const edgePort = await listen(edge.server);

  const secretsDir = mkdtempSync(path.join(os.tmpdir(), 'apitest-secrets-'));
  writeFileSync(path.join(secretsDir, 'orders_token'), `${API_SECRET}\n`);

  const workerServer = http.createServer(createWorker({
    token: TOKEN,
    gatewayIp: GATEWAY_IP,
    pathCheckUrl: `https://echo.apitest.test:${edgePort}/`,
    allowUnverifiedStaging: false,
    secretsDir,
    timeoutMs: 700,
    pathCheckTimeoutMs: 700,
    previewBytes: 1024 * 1024,
    // The edge runs on this computer, so tests replace the public-address check and the trusted CA.
    lookup: (hostname, options, callback) => (options.all
      ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4)),
    ca: fixture('tls-cert.pem'),
    ...workerOverrides,
  }));
  const workerUrl = `http://127.0.0.1:${await listen(workerServer)}`;

  const db = openDatabase(':memory:');
  const dashboardServer = http.createServer(createDashboard({
    db, auth, sessionSecret: 'x'.repeat(32), worker: { url: workerUrl, token: TOKEN, timeoutMs: 5000 },
  }));
  const url = `http://127.0.0.1:${await listen(dashboardServer)}`;

  return {
    db,
    edge,
    edgePort,
    url,
    workerUrl,
    workerServer,
    client: () => new Client(url),
    async signIn(user) {
      const client = new Client(url);
      const { email, password } = testAccounts.find(account => account.role === user);
      await client.call('POST', '/api/local-signin', { email, password });
      return client;
    },
    stop() {
      for (const server of [edge.server, workerServer, dashboardServer]) {
        server.closeAllConnections();
        server.close();
      }
      rmSync(secretsDir, { recursive: true });
      db.close();
    },
  };
}

/** A browser stand-in that keeps the session cookie. */
export class Client {
  constructor(url) {
    this.url = url;
    this.cookie = '';
  }

  async raw(method, target, { body, headers = {} } = {}) {
    const response = await fetch(new URL(target, this.url), {
      method,
      redirect: 'manual',
      headers: { 'X-Requested-By': 'dashboard', 'Content-Type': 'application/json', Cookie: this.cookie, ...headers },
      body,
    });
    const cookie = response.headers.getSetCookie().find((c) => c.startsWith('sid='));
    if (cookie) this.cookie = cookie.split(';')[0];
    return response;
  }

  async call(method, target, value, headers) {
    const response = await this.raw(method, target, { body: value && JSON.stringify(value), headers });
    const content = await response.text();
    return { status: response.status, body: content ? JSON.parse(content) : null };
  }

  async send(draft, headers) {
    const { body } = await this.call('POST', '/api/sends', { requestId: randomUUID(), draft }, headers);
    return body;
  }
}

/** Registers one staging and one production API and returns a function that builds drafts for them. */
export async function registerApis(stack, owner) {
  const add = async (environment, host, extra, routes) => {
    const { status, body } = await owner.call('POST', '/api/admin/apis', {
      name: 'Orders', environment, baseUrl: `https://${host}:${stack.edgePort}`, permittedHeaders: ['Accept', 'X-Trace'],
      route: routes[0], ...extra,
    });
    if (status !== 201) throw new Error(JSON.stringify(body));
    for (const route of routes.slice(1)) await owner.call('POST', `/api/admin/apis/${body.id}/routes`, route);
    await owner.call('POST', `/api/admin/apis/${body.id}/credentials`, {
      name: 'Orders token', secretRef: 'orders_token', headerName: 'Authorization', prefix: 'Bearer ',
    });
    return body.id;
  };
  const get = (...paths) => paths.map((p) => ({ method: 'GET', path: p }));
  await add('STAGING', STAGING_HOST, { simulationHeader: 'X-Test-Client-IP' }, [
    ...get('/orders/{orderId}', '/redirect', '/slow', '/stall', '/drop', '/large', '/binary', '/echo', '/limited', '/broken'),
    { method: 'POST', path: '/orders' }, { method: 'POST', path: '/slow' }, { method: 'POST', path: '/drop' },
  ]);
  await add('PRODUCTION', PRODUCTION_HOST, {}, [
    ...get('/orders/{orderId}', '/echo'), { method: 'POST', path: '/orders' }, { method: 'DELETE', path: '/orders/{orderId}' },
  ]);

  const { body: apis } = await owner.call('GET', '/api/admin/apis');
  return (environment, method, routePath, extra = {}) => {
    const api = apis.find((a) => a.environment === environment);
    const route = api.routes.find((r) => r.method === method && r.path === routePath);
    return { environment, apiId: api.id, routeId: route.id, credentialId: null, fixtureId: null, ...extra };
  };
}
