import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { createLookup } from '../src/worker/dns.js';
import { API_SECRET, Client, registerApis, startStack } from './stack.js';

let stack;
let owner;
let tester;
let draft;

before(async () => {
  stack = await startStack();
  owner = await stack.signIn('owner');
  tester = await stack.signIn('tester');
  draft = await registerApis(stack, owner);
});
after(() => stack.stop());
beforeEach(() => {
  stack.edge.log.length = 0;
  stack.db.exec('DELETE FROM audit');
});

const staging = (method, path, extra) => draft('STAGING', method, path, extra);

test('local login rejects role selection and bad passwords', async () => {
  for (const body of [{ user: 'owner' }, { email: 'owner@example.test', password: 'wrong' }]) {
    const client = stack.client();
    assert.equal((await client.call('POST', '/api/local-signin', body)).status, 401);
    assert.equal((await client.call('GET', '/api/me')).status, 401);
  }
});

test('API errors, redirects and network failures are reported as different results', async () => {
  const broken = await tester.send(staging('GET', '/broken'));
  assert.deepEqual([broken.result, broken.status], ['API_ERROR', 500]);
  const redirect = await tester.send(staging('GET', '/redirect'));
  assert.deepEqual([redirect.result, redirect.status], ['REDIRECT_REJECTED', 302]);
  assert.equal((await tester.send(staging('GET', '/drop'))).result, 'NETWORK_ERROR');
  assert.deepEqual(stack.edge.log.map((r) => r.url), ['/broken', '/redirect', '/drop']);
});

test('a timeout is final: reads time out and writes end with an unknown outcome, without a retry', async () => {
  assert.equal((await tester.send(staging('GET', '/slow'))).result, 'TIMEOUT');
  assert.equal((await tester.send(staging('GET', '/stall'))).result, 'TIMEOUT');
  for (const path of ['/slow', '/drop']) {
    const write = await owner.send(staging('POST', path, { body: '{}', confirmed: true }));
    assert.equal(write.result, 'OUTCOME_UNKNOWN');
    assert.match(write.requestId, /^[0-9a-f-]{36}$/);
  }
  assert.equal(stack.edge.log.length, 4);
});

test('the preview is limited to 1 MB and binary bodies are not rendered', async () => {
  const large = await tester.send(staging('GET', '/large'));
  assert.deepEqual([large.result, large.truncated, large.body.length], ['OK', true, 1024 * 1024]);
  const binary = await tester.send(staging('GET', '/binary'));
  assert.deepEqual([binary.body, binary.bodyBytes], [null, 4]);
});

test('responses show safe headers only and hide an echoed credential', async () => {
  const { body: apis } = await tester.call('GET', '/api/catalog');
  assert.deepEqual(Object.keys(apis[0].credentials[0]).sort(), ['id', 'name']);
  const credentialId = apis.find((a) => a.environment === 'STAGING').credentials[0].id;
  const result = await tester.send(staging('GET', '/echo', { credentialId }));
  assert.ok(!JSON.stringify(result).includes(API_SECRET));
  assert.match(result.body, /redacted credential/);
  const names = result.headers.map((h) => h.name);
  assert.ok(names.includes('content-type') && !names.includes('set-cookie') && !names.includes('x-internal'));
});

test('the limit is 10 requests per minute per tester, even for parallel clicks', async () => {
  const results = await Promise.all(Array.from({ length: 13 }, () => tester.send(staging('GET', '/echo'))));
  assert.equal(results.filter((r) => r.result === 'OK').length, 10);
  assert.equal(results.filter((r) => r.result === 'RATE_LIMITED').length, 3);
  assert.equal(stack.edge.log.length, 10);
  assert.equal((await owner.send(staging('GET', '/echo'))).result, 'OK');
});

test('one request ID is sent once', async () => {
  const body = { requestId: randomUUID(), draft: staging('GET', '/echo') };
  const statuses = await Promise.all([1, 2, 3].map(async () => (await tester.call('POST', '/api/sends', body)).status));
  assert.deepEqual(statuses.sort(), [200, 409, 409]);
  assert.equal(stack.edge.log.length, 1);
});

test('suspending production stops production sends immediately and leaves staging alone', async () => {
  const send = async (environment) => (await tester.send(draft(environment, 'GET', '/echo'))).result;
  await owner.call('PUT', '/api/admin/production-switch', { suspended: true });
  assert.equal(await send('PRODUCTION'), 'POLICY_DENIED');
  assert.equal(await send('STAGING'), 'OK');
  await owner.call('PUT', '/api/admin/production-switch', { suspended: false });
  assert.equal(await send('PRODUCTION'), 'OK');
});

test('proxy environment variables do not change the route', async (t) => {
  t.after(() => { delete process.env.HTTPS_PROXY; delete process.env.NODE_USE_ENV_PROXY; });
  process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
  process.env.NODE_USE_ENV_PROXY = '1';
  assert.equal((await tester.send(staging('GET', '/echo'))).result, 'OK');
});

test('a host that resolves to a private address is refused by the worker', async () => {
  const resolve = (host, options, callback) => callback(null, host.startsWith('echo.')
    ? [{ address: '8.8.8.8', family: 4 }] : [{ address: '8.8.4.4', family: 4 }, { address: '169.254.169.254', family: 4 }]);
  const blocked = await startStack({ worker: { gatewayIp: '', allowUnverifiedStaging: true, lookup: createLookup(resolve) } });
  try {
    const user = await blocked.signIn('owner');
    const make = await registerApis(blocked, user);
    const result = await user.send(make('STAGING', 'GET', '/echo'));
    assert.equal(result.result, 'POLICY_DENIED');
    assert.match(result.message, /private or reserved/);
    // With no gateway configured, production is refused before any lookup.
    assert.equal((await user.send(make('PRODUCTION', 'GET', '/echo'))).result, 'PATH_UNAVAILABLE');
    assert.equal(blocked.edge.log.length, 0);
  } finally {
    blocked.stop();
  }
});

test('an unavailable worker is reported and nothing is sent', async () => {
  const broken = await startStack();
  try {
    const user = await broken.signIn('owner');
    const make = await registerApis(broken, user);
    await new Promise((resolve) => { broken.workerServer.close(resolve); });
    const result = await user.send(make('STAGING', 'POST', '/orders', { body: '{}', confirmed: true }));
    assert.equal(result.result, 'NETWORK_ERROR');
    assert.match(result.message, /worker is unavailable/);
  } finally {
    broken.stop();
  }
});

test('the worker needs the shared token and repeats the policy itself', async () => {
  const post = (headers, body) => fetch(`${stack.workerUrl}/execute`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await post({}, {})).status, 401);

  const { body: apis } = await owner.call('GET', '/api/admin/apis');
  const api = apis.find((a) => a.environment === 'PRODUCTION');
  const response = await post({ Authorization: 'Bearer test-worker-token-that-is-long-enough' }, {
    requestId: randomUUID(),
    user: { name: 'local-tester', canWrite: false },
    draft: draft('PRODUCTION', 'POST', '/orders', { confirmed: true, body: '{}' }),
    records: {
      api, route: { ...api.routes.find((r) => r.method === 'POST'), enabled: true }, productionSuspended: false,
    },
  });
  assert.equal((await response.json()).result, 'POLICY_DENIED');
  assert.equal(stack.edge.log.length, 0);
});

test('access: sign-in, roles and the cross-site header are required', async () => {
  const anonymous = new Client(stack.url);
  assert.equal((await anonymous.call('GET', '/api/catalog')).status, 401);
  assert.equal((await tester.call('GET', '/api/admin/audit')).status, 403);
  assert.equal((await tester.call('POST', '/api/admin/apis', {})).status, 403);
  const forged = await tester.raw('POST', '/api/fixtures', { headers: { 'X-Requested-By': '' } });
  assert.equal(forged.status, 403);

  const leaving = await stack.signIn('tester');
  const { cookie } = leaving;
  await leaving.call('POST', '/api/signout');
  leaving.cookie = cookie;
  assert.equal((await leaving.call('GET', '/api/me')).status, 401);
});

test('write routes keep body field names and types, and never values', async () => {
  const { body: { id } } = await owner.call('POST', '/api/admin/apis', {
    name: 'Login', environment: 'STAGING', baseUrl: 'https://login.apitest.test',
    route: { method: 'POST', path: '/login', bodyFields: [{ name: 'phone', type: 'text', value: 'canary' }] },
  });
  const find = async (client, url) => (await client.call('GET', url)).body.find((a) => a.id === id).routes[0];
  const route = await find(tester, '/api/catalog');
  assert.deepEqual(route.bodyFields, [{ name: 'phone', type: 'text' }]);

  const patch = (bodyFields) => owner.call('PATCH', `/api/admin/routes/${route.id}`, { bodyFields });
  for (const fields of ['x', [{ name: '', type: 'text' }], [{ name: 'a', type: 'date' }], [null],
    [{ name: 'a', type: 'text' }, { name: 'a', type: 'json' }]]) {
    assert.equal((await patch(fields)).status, 400, JSON.stringify(fields));
  }
  assert.equal((await patch([{ name: 'otp', type: 'number' }])).status, 204);
  await owner.call('PATCH', `/api/admin/routes/${route.id}`, { enabled: false });
  const saved = await find(owner, '/api/admin/apis');
  assert.deepEqual([saved.enabled, saved.bodyFields], [false, [{ name: 'otp', type: 'number' }]]);

  const get = { method: 'GET', path: '/x', bodyFields: [{ name: 'a', type: 'text' }] };
  assert.equal((await owner.call('POST', `/api/admin/apis/${id}/routes`, get)).status, 400);
  await owner.call('DELETE', `/api/admin/apis/${id}`);
});

test('a Postman collection registers routes, keeps production writes off, and skips conflicts', async () => {
  const collection = {
    info: { name: 'Imported' },
    variable: [{ key: 'baseUrl', value: 'https://imported.apitest.test' }],
    item: [
      { name: 'List', request: { method: 'GET', url: '{{baseUrl}}/things' } },
      {
        name: 'Create',
        request: {
          method: 'POST',
          url: '{{baseUrl}}/things',
          header: [{ key: 'Accept', value: 'x' }, { key: 'Authorization', value: 'secret-token' }],
          body: { mode: 'raw', raw: '{"phone": "1", "n": 2}' },
        },
      },
      { name: 'Duplicate', request: { method: 'GET', url: '{{baseUrl}}/things' } },
      { name: 'Insecure', request: { method: 'GET', url: 'http://imported.apitest.test/x' } },
    ],
  };

  const imported = await owner.call('POST', '/api/admin/import', { environment: 'PRODUCTION', collection });
  assert.equal(imported.status, 200);
  assert.deepEqual([imported.body.apisCreated, imported.body.routesAdded], [1, 2]);
  assert.equal(imported.body.skipped.length, 2);
  assert.ok(!JSON.stringify(imported.body).includes('secret-token'));

  const api = (await owner.call('GET', '/api/admin/apis')).body.find((a) => a.host === 'imported.apitest.test');
  assert.deepEqual([api.environment, api.permittedHeaders], ['PRODUCTION', ['Accept']]);
  const post = api.routes.find((r) => r.method === 'POST');
  assert.deepEqual([post.enabled, post.bodyFields], [false, [{ name: 'phone', type: 'text' }, { name: 'n', type: 'number' }]]);
  assert.equal(api.routes.find((r) => r.method === 'GET').enabled, true);

  // Re-importing into the same environment registers nothing new.
  const again = await owner.call('POST', '/api/admin/import', { environment: 'PRODUCTION', collection });
  assert.deepEqual([again.body.apisCreated, again.body.routesAdded], [0, 0]);
  assert.ok(again.body.skipped.some((s) => /Already registered/.test(s.reason)));

  // The same host may be imported into the other environment as its own registration.
  const staged = await owner.call('POST', '/api/admin/import', { environment: 'STAGING', collection });
  assert.deepEqual([staged.body.apisCreated, staged.body.routesAdded], [1, 2]);

  assert.equal((await tester.call('POST', '/api/admin/import', { environment: 'STAGING', collection })).status, 403);
  for (const a of (await owner.call('GET', '/api/admin/apis')).body.filter((x) => x.host === 'imported.apitest.test')) {
    await owner.call('DELETE', `/api/admin/apis/${a.id}`);
  }
});

test('importing with a base URL registers every endpoint under that one host', async () => {
  const host = `base-${randomUUID()}.apitest.test`;
  const collection = {
    item: [
      { name: 'List', request: { method: 'GET', url: 'https://ignored.test/v1/orders' } },
      { name: 'Create', request: { method: 'POST', url: '{{x}}/v1/orders', body: { mode: 'raw', raw: '{"phone": "1"}' } } },
    ],
  };
  const res = await owner.call('POST', '/api/admin/import', { environment: 'STAGING', baseUrl: `https://${host}`, collection });
  assert.deepEqual([res.body.apisCreated, res.body.routesAdded], [1, 2]);

  const api = (await owner.call('GET', '/api/admin/apis')).body.find((a) => a.host === host);
  assert.deepEqual(api.routes.map((r) => `${r.method} ${r.path}`).sort(), ['GET /v1/orders', 'POST /v1/orders']);
  // An invalid base URL is refused outright.
  const bad = await owner.call('POST', '/api/admin/import', { environment: 'STAGING', baseUrl: 'http://nope', collection });
  assert.equal(bad.status, 400);
  await owner.call('DELETE', `/api/admin/apis/${api.id}`);
});

test('an import base URL may include a path prefix that is kept on every route', async () => {
  const host = `pref-${randomUUID()}.apitest.test`;
  const collection = {
    item: [
      { name: 'OTP', request: { method: 'POST', url: '{{local}}/auth/otp', body: { mode: 'raw', raw: '{"phone": "1"}' } } },
      { name: 'Health', request: { method: 'GET', url: '{{home}}/health' } },
    ],
  };
  const res = await owner.call('POST', '/api/admin/import', { environment: 'STAGING', baseUrl: `https://${host}/api`, collection });
  assert.deepEqual([res.body.apisCreated, res.body.routesAdded], [1, 2]);
  const api = (await owner.call('GET', '/api/admin/apis')).body.find((a) => a.host === host);
  assert.deepEqual(api.routes.map((r) => r.path).sort(), ['/api/auth/otp', '/api/health']);
  await owner.call('DELETE', `/api/admin/apis/${api.id}`);
});

test('the same host can be registered in both environments as separate APIs', async () => {
  const host = `dual-${randomUUID()}.apitest.test`;
  const make = (environment) => owner.call('POST', '/api/admin/apis', {
    name: `Dual ${environment}`, environment, baseUrl: `https://${host}`, route: { method: 'GET', path: '/ping' },
  });
  assert.deepEqual([(await make('STAGING')).status, (await make('PRODUCTION')).status], [201, 201]);

  const mine = (await owner.call('GET', '/api/admin/apis')).body.filter((a) => a.host === host);
  assert.deepEqual(mine.map((a) => a.environment).sort(), ['PRODUCTION', 'STAGING']);
  // A second registration in an environment that already has the host is still refused.
  assert.equal((await make('STAGING')).status, 409);

  for (const a of mine) await owner.call('DELETE', `/api/admin/apis/${a.id}`);
});

test('registration rejects unsafe APIs, routes, headers and credentials', async () => {
  const add = (extra) => owner.call('POST', '/api/admin/apis', {
    name: `API ${randomUUID()}`, environment: 'STAGING', baseUrl: 'https://new.apitest.test',
    route: { method: 'GET', path: '/a' }, ...extra,
  });
  for (const extra of [
    { baseUrl: 'http://new.apitest.test' }, { baseUrl: 'https://10.0.0.1' }, { baseUrl: 'https://localhost' },
    { baseUrl: 'https://[::1]' }, { baseUrl: 'https://user@new.apitest.test' }, { baseUrl: 'https://new.apitest.test/v1' },
    { environment: 'OTHER' }, { permittedHeaders: ['X-Forwarded-For'] }, { permittedHeaders: ['Authorization'] },
    { permittedHeaders: ['Host'] }, { environment: 'PRODUCTION', simulationHeader: 'X-Test-Client-IP' },
    { route: { method: 'TRACE', path: '/a' } }, { route: { method: 'GET', path: '/../a' } },
    { route: { method: 'GET', path: '/a?b=c' } }, { route: { method: 'GET', path: '/{a}/{a}' } },
  ]) assert.equal((await add(extra)).status, 400, JSON.stringify(extra));

  const { status, body: { id } } = await add();
  assert.equal(status, 201);
  // The same host and environment cannot be registered twice.
  assert.equal((await add()).status, 409);
  const credential = { name: 'c', secretRef: '../.env', headerName: 'Authorization' };
  assert.equal((await owner.call('POST', `/api/admin/apis/${id}/credentials`, credential)).status, 400);
  assert.equal((await owner.call('PATCH', `/api/admin/apis/${id}`, { name: 'Renamed', enabled: false })).status, 204);
  assert.ok(!(await tester.call('GET', '/api/catalog')).body.some((a) => a.id === id));
  assert.equal((await owner.call('DELETE', `/api/admin/apis/${id}`)).status, 204);
});

test('mock API requires login and responds locally to concurrent requests', async () => {
  assert.equal((await stack.client().call('POST', '/api/mock', {})).status, 401);
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    tester.call('POST', '/api/mock', { fail: i === 9 })));
  assert.deepEqual(results.map(r => r.status), [...Array(9).fill(200), 503]);
  assert.ok(results.every(r => r.body.mock));
  assert.equal(stack.edge.log.length, 0);
});

test('mock API sends selected endpoint IDs in bulk', async () => {
  const response = await tester.call('POST', '/api/mock', {
    endpoints: ['users-list', 'orders-create'],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    mock: true,
    ok: true,
    results: [
      { endpoint: 'users-list', ok: true, status: 200 },
      { endpoint: 'orders-create', ok: true, status: 200 },
    ],
  });
  const failed = await tester.call('POST', '/api/mock', { endpoints: ['users-list'], fail: true });
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.body.results, [{ endpoint: 'users-list', ok: false, status: 503 }]);
  assert.equal((await tester.call('POST', '/api/mock', { endpoints: [] })).status, 400);
  assert.equal((await tester.call('POST', '/api/mock', { endpoints: [42] })).status, 400);
});

test('sends API sends selected endpoint IDs in bulk', async () => {
  const echo = staging('GET', '/echo');
  const order = staging('GET', '/orders/{orderId}');
  const response = await tester.call('POST', '/api/sends', {
    requestId: randomUUID(),
    endpoints: [String(echo.routeId), String(order.routeId)],
    draft: { ...echo, pathValues: { orderId: 'bulk' } },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.results.length, 2);
  assert.deepEqual(response.body.results.map(({ endpoint }) => endpoint),
    [String(echo.routeId), String(order.routeId)]);
  assert.ok(response.body.results.every(({ status }) => status === 200), JSON.stringify(response.body));
  assert.equal((await tester.call('POST', '/api/sends', {
    requestId: randomUUID(),
    endpoints: [],
    draft: echo,
  })).status, 400);
  assert.equal((await tester.call('POST', '/api/sends', {
    requestId: randomUUID(),
    endpoints: ['missing'],
    draft: echo,
  })).status, 400);
});
