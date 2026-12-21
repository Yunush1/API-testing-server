// The five release checks from the product requirements, run against live local servers.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { API_SECRET, GATEWAY_IP, registerApis, startStack } from './stack.js';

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
  stack.edge.seenIp = GATEWAY_IP;
  stack.db.exec('DELETE FROM audit'); // resets the rate limit
});

test('source privacy: one ID links the result, audit log and edge log, and no header exposes an address', async () => {
  const { body: apis } = await owner.call('GET', '/api/admin/apis');
  const credentialId = apis.find((a) => a.environment === 'PRODUCTION').credentials[0].id;
  const result = await tester.send(
    draft('PRODUCTION', 'GET', '/orders/{orderId}', {
      pathValues: { orderId: '42' }, headers: [{ name: 'X-Trace', value: 'on' }], credentialId,
    }),
    { 'X-Forwarded-For': '10.1.2.3', 'User-Agent': 'tester-browser', 'Accept-Language': 'fr' },
  );
  assert.equal(result.result, 'OK');
  assert.equal(result.networkSource, GATEWAY_IP);
  assert.equal(result.simulatedIp, null);

  const [seen, ...others] = stack.edge.log;
  assert.equal(others.length, 0);
  assert.deepEqual(Object.keys(seen.headers).sort(),
    ['authorization', 'connection', 'host', 'user-agent', 'x-request-id', 'x-trace']);
  assert.equal(seen.headers['user-agent'], 'api-testing-server');
  assert.equal(seen.headers.authorization, `Bearer ${API_SECRET}`);
  assert.equal(seen.headers['x-request-id'], result.requestId);

  const { body: [entry] } = await owner.call('GET', `/api/admin/audit?text=${result.requestId}`);
  assert.equal(entry.actor, 'local-tester');
  assert.equal(entry.route, '/orders/{orderId}');
});

test('policy denial: unapproved hosts, unauthorized writes and production simulation send nothing', async () => {
  const { body: fixture } = await owner.call('POST', '/api/fixtures');
  const approved = draft('PRODUCTION', 'GET', '/echo');
  const { routeId: writeRoute } = draft('PRODUCTION', 'POST', '/orders');
  await owner.call('PATCH', `/api/admin/routes/${writeRoute}`, { enabled: true });
  const write = { ...draft('PRODUCTION', 'POST', '/orders'), body: '{}', confirmed: true };

  const denials = [
    [tester, { ...approved, apiId: 9999 }, /not approved/],
    [tester, { ...approved, routeId: draft('STAGING', 'GET', '/echo').routeId }, /route is not approved/],
    [tester, { ...approved, environment: 'STAGING' }, /selected environment/],
    [tester, write, /write permission/],
    [owner, { ...write, confirmed: false }, /Confirm/],
    [owner, { ...draft('PRODUCTION', 'DELETE', '/orders/{orderId}'), pathValues: { orderId: '1' }, confirmed: true }, /disabled/],
    [owner, { ...approved, fixtureId: fixture.id }, /not allowed in production/],
    [tester, { ...draft('STAGING', 'GET', '/echo'), fixtureId: fixture.id }, /not one of yours/],
    [tester, { ...approved, headers: [{ name: 'X-Forwarded-For', value: '1.2.3.4' }] }, /not permitted/],
  ];
  for (const [client, attempt, reason] of denials) {
    const result = await client.send(attempt);
    assert.equal(result.result, 'POLICY_DENIED');
    assert.match(result.message, reason);
  }
  assert.equal(stack.edge.log.length, 0);

  // The same write goes through once it has permission, an enabled route and confirmation.
  assert.equal((await owner.send(write)).result, 'OK');
  assert.equal(stack.edge.log.length, 1);
});

test('IP simulation: two fixtures use separate buckets and a reused fixture returns to its bucket', async () => {
  const [first, second] = [(await tester.call('POST', '/api/fixtures')).body, (await tester.call('POST', '/api/fixtures')).body];
  assert.notEqual(first.ip, second.ip);
  const hit = (fixture) => tester.send(draft('STAGING', 'GET', '/limited', { fixtureId: fixture.id }));

  assert.equal((await hit(first)).status, 200);
  assert.equal((await hit(first)).status, 200);
  assert.equal((await hit(first)).status, 429);
  const other = await hit(second);
  assert.equal(other.status, 200);
  assert.equal(other.simulatedIp, second.ip);
  assert.equal(other.networkSource, GATEWAY_IP);
  assert.equal((await hit(first)).status, 429);
});

test('safe failure: without the approved gateway the worker reports it and sends nothing', async () => {
  stack.edge.seenIp = '198.18.0.1';
  const result = await tester.send(draft('PRODUCTION', 'GET', '/echo'));
  assert.equal(result.result, 'PATH_UNAVAILABLE');
  assert.match(result.message, /Nothing was sent/);
  assert.equal(stack.edge.log.length, 0);

  const offline = await startStack({ worker: { pathCheckUrl: 'https://echo.apitest.test:1/' } });
  try {
    const user = await offline.signIn('owner');
    const make = await registerApis(offline, user);
    assert.equal((await user.send(make('STAGING', 'GET', '/echo'))).result, 'PATH_UNAVAILABLE');
    assert.equal(offline.edge.log.length, 0);
  } finally {
    offline.stop();
  }
});

test('audit privacy: a secret in the query, path, header, body or credential is never logged or stored', async (t) => {
  const lines = [];
  for (const [stream, name] of [[console, 'log'], [console, 'error'], [console, 'warn']]) {
    t.mock.method(stream, name, (...args) => lines.push(args.join(' ')));
  }
  const canary = 'canary-91c4';
  const { body: apis } = await owner.call('GET', '/api/admin/apis');
  const credentialId = apis.find((a) => a.environment === 'STAGING').credentials[0].id;

  const sent = await owner.send(draft('STAGING', 'POST', '/orders', {
    query: [{ name: 'token', value: canary }], headers: [{ name: 'X-Trace', value: canary }],
    body: JSON.stringify({ password: canary }), confirmed: true, credentialId,
  }));
  await owner.send(draft('STAGING', 'GET', '/orders/{orderId}', { pathValues: { orderId: canary } }));
  await owner.send(draft('STAGING', 'POST', '/orders', { body: `{"broken": ${canary}`, confirmed: true }));
  const malformed = await owner.raw('POST', '/api/sends', { body: `{"requestId": "${randomUUID()}", ${canary}` });
  assert.equal(malformed.status, 400);
  assert.equal(sent.result, 'OK');
  assert.ok(stack.edge.log[0].url.includes(canary) && stack.edge.log[0].body.includes(canary));

  const tables = ['api', 'route', 'credential', 'fixture', 'audit', 'session', 'production_switch'];
  const stored = JSON.stringify(tables.map((table) => stack.db.prepare(`SELECT * FROM ${table}`).all()));
  const output = lines.join('\n');
  assert.ok(output.includes(sent.requestId));
  assert.ok(stored.includes(sent.requestId));
  for (const secret of [canary, API_SECRET]) {
    assert.ok(!output.includes(secret), 'secret found in application logs');
    assert.ok(!stored.includes(secret), 'secret found in the database');
  }
});
