import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate, headerProblem, PolicyDenied } from '../src/policy.js';
import { isPublicIpv4 } from '../src/worker/dns.js';
import { rolesFor } from '../src/dashboard/auth.js';
import { dashboardConfig } from '../src/dashboard/server.js';
import { workerConfig } from '../src/worker/server.js';

const api = {
  id: 1, environment: 'STAGING', host: 'api.example.com', port: 443, permittedHeaders: ['Accept', 'X-Forwarded-For'],
  simulationHeader: null, enabled: true,
};
const run = (path, draft, method = 'GET') => evaluate(
  { environment: 'STAGING', confirmed: true, ...draft },
  { api, route: { id: 1, apiId: 1, method, path, enabled: true }, productionSuspended: false },
  { name: 'a', canWrite: true },
);

test('path and query values are encoded into the approved route', () => {
  const { url } = run('/v1/orders/{id}/items', {
    pathValues: { id: 'a b?#é;' }, query: [{ name: 'q&', value: 'x=1&y' }, { name: 'empty', value: '' }],
  });
  assert.equal(url, 'https://api.example.com/v1/orders/a%20b%3F%23%C3%A9%3B/items?q%26=x%3D1%26y&empty=');
});

test('path values cannot leave the approved route', () => {
  for (const id of ['', '.', '..', 'a/b', '..\\x', '%2e%2e', 'a%2Fb', 'a\n', '\ud800', 5, undefined]) {
    assert.throws(() => run('/orders/{id}', { pathValues: { id } }), PolicyDenied, String(id));
  }
  assert.throws(() => run('/x/{a}{b}', { pathValues: { a: '.', b: '.' } }), PolicyDenied);
  assert.throws(() => run('/x', { pathValues: { extra: '1' } }), PolicyDenied);
});

test('headers, bodies and method overrides follow the policy', () => {
  for (const draft of [
    { headers: [{ name: 'X-Forwarded-For', value: '1.1.1.1' }] }, // refused even if it was somehow registered
    { headers: [{ name: 'Accept', value: 'a\r\nX-Evil: 1' }] },
    { headers: [{ name: 'Accept', value: 'a' }, { name: 'accept', value: 'b' }] },
    { headers: [{ name: 'X-Other', value: 'a' }] },
    { query: [{ name: '_METHOD', value: 'DELETE' }] },
    { body: '{}' },
  ]) assert.throws(() => run('/x', draft), PolicyDenied, JSON.stringify(draft));
  assert.throws(() => run('/x', { body: '{oops' }, 'POST'), PolicyDenied);
  assert.throws(() => run('/x', { body: `"${'a'.repeat(256 * 1024)}"` }, 'POST'), PolicyDenied);
  assert.deepEqual(run('/x', { body: '{"a": 1}' }, 'POST').headers, [['Content-Type', 'application/json']]);
});

test('forwarding, transport and credential headers can never be permitted', () => {
  for (const name of ['Forwarded', 'x-forwarded-host', 'X-Real-IP', 'True-Client-IP', 'CF-Connecting-IP', 'Via', 'Host',
    'Proxy-Authorization', 'Transfer-Encoding', 'Cookie', 'X-HTTP-Method-Override', 'X-Request-ID', 'a b', '']) {
    assert.ok(headerProblem(name), name);
  }
  assert.equal(headerProblem('Accept-Language'), null);
});

test('only public IPv4 addresses are accepted', () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.31.0.1', '192.168.1.1', '100.100.100.200',
    '168.63.129.16', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::ffff:8.8.8.8', '2606:4700::1111', 'x']) {
    assert.equal(isPublicIpv4(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '52.10.20.30']) assert.equal(isPublicIpv4(ip), true, ip);
});

test('roles come only from the configured groups', () => {
  const groups = { adminGroup: 'adm', testerGroup: 'tst', writerGroup: 'wrt' };
  assert.deepEqual(rolesFor(['tst', 'wrt', 'other'], groups), ['TESTER', 'WRITE']);
  assert.deepEqual(rolesFor('adm', groups), []);
  assert.deepEqual(rolesFor(undefined, groups), []);
});

test('unsafe configuration stops the servers from starting', () => {
  const token = 'x'.repeat(32);
  assert.throws(() => workerConfig({}), /WORKER_TOKEN/);
  assert.throws(() => workerConfig({ WORKER_TOKEN: token, GATEWAY_IP: '10.0.0.1' }), /GATEWAY_IP/);
  assert.throws(() => workerConfig({ WORKER_TOKEN: token, GATEWAY_IP: '52.1.1.1' }), /PATH_CHECK_URL/);
  assert.equal(workerConfig({ WORKER_TOKEN: token }).allowUnverifiedStaging, false);
  const local = { AUTH_MODE: 'local', SESSION_SECRET: token, WORKER_URL: 'http://127.0.0.1:1', WORKER_TOKEN: token };
  assert.throws(() => dashboardConfig({ ...local, DASHBOARD_HOST: '0.0.0.0' }), /127\.0\.0\.1/);
  assert.throws(() => dashboardConfig({ ...local, AUTH_MODE: '' }), /PUBLIC_URL/);
});
