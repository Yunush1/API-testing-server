import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCollection } from '../src/dashboard/postman.js';

const request = (name, method, url, extra = {}) => ({ name, request: { method, url, ...extra } });

test('a collection is read into hosts, routes, path placeholders and body fields', () => {
  const collection = {
    info: { name: 'Shop' },
    variable: [{ key: 'baseUrl', value: 'https://api.shop.test' }],
    item: [
      request('List', 'GET', '{{baseUrl}}/v1/orders?limit=10'),
      {
        name: 'Order folder',
        item: [
          request('Get one', 'GET', '{{baseUrl}}/v1/orders/:orderId'),
          request('Create', 'POST', '{{baseUrl}}/v1/orders', {
            header: [{ key: 'Accept', value: 'application/json' }, { key: 'Authorization', value: 'Bearer SECRET' }],
            body: { mode: 'raw', raw: '{"phone": "123", "count": 2, "ok": true, "meta": {"a": 1}, "token": "{{tok}}"}' },
          }),
        ],
      },
    ],
  };

  const { requests, skipped } = parseCollection(collection);
  assert.equal(skipped.length, 0);
  assert.deepEqual(requests.map((r) => `${r.method} ${r.host}${r.path}`), [
    'GET api.shop.test/v1/orders',
    'GET api.shop.test/v1/orders/{orderId}',
    'POST api.shop.test/v1/orders',
  ]);

  const create = requests[2];
  assert.deepEqual(create.bodyFields, [
    { name: 'phone', type: 'text' }, { name: 'count', type: 'number' },
    { name: 'ok', type: 'boolean' }, { name: 'meta', type: 'json' }, { name: 'token', type: 'text' },
  ]);
  // Header names are kept but a credential header is dropped, and no value is ever carried.
  assert.deepEqual(create.headerNames, ['Accept']);
  assert.ok(!JSON.stringify(requests).includes('SECRET'));
});

test('unsafe or unresolved requests are skipped with a reason, not imported', () => {
  const { requests, skipped } = parseCollection({
    item: [
      request('Plain http', 'GET', 'http://api.test/x'),
      request('Raw IP', 'GET', 'https://10.0.0.1/x'),
      request('Localhost', 'GET', 'https://localhost/x'),
      request('Missing var', 'GET', '{{gateway}}/x'),
      request('Bad method', 'TRACE', 'https://api.test/x'),
      request('Good', 'GET', 'https://api.test/x'),
    ],
  });
  assert.deepEqual(requests.map((r) => r.name), ['Good']);
  assert.deepEqual(skipped.map((s) => s.name), ['Plain http', 'Raw IP', 'Localhost', 'Missing var', 'Bad method']);
  assert.match(skipped[3].reason, /gateway/);
});

test('a target base URL keeps only the endpoints and ignores the hosts in the file', () => {
  const { requests, skipped } = parseCollection({
    item: [
      { name: 'A', request: { method: 'GET', url: 'https://whatever.test/v1/orders?limit=5' } },
      { name: 'B', request: { method: 'GET', url: '{{baseUrl}}/v1/orders/:id' } },
      { name: 'C', request: { method: 'POST', url: 'http://insecure.test/v1/login', body: { mode: 'raw', raw: '{"phone": "1"}' } } },
    ],
  }, { target: { host: 'api.contactastro.com', port: 443 } });
  assert.equal(skipped.length, 0);
  assert.deepEqual(requests.map((r) => `${r.method} ${r.host}:${r.port}${r.path}`), [
    'GET api.contactastro.com:443/v1/orders',
    'GET api.contactastro.com:443/v1/orders/{id}',
    'POST api.contactastro.com:443/v1/login',
  ]);
  assert.deepEqual(requests[2].bodyFields, [{ name: 'phone', type: 'text' }]);
});

test('a base URL path prefix is added in front of every endpoint, without doubling it', () => {
  const { requests } = parseCollection({
    item: [
      { name: 'OTP', request: { method: 'POST', url: '{{local}}/auth/login-via-otp' } },
      { name: 'Already prefixed', request: { method: 'GET', url: 'https://x.test/api/health' } },
      { name: 'Root', request: { method: 'GET', url: '{{home}}' } },
    ],
  }, { target: { host: 'api.contactastro.com', port: 443, basePath: '/api' } });
  assert.deepEqual(requests.map((r) => r.path), ['/api/auth/login-via-otp', '/api/health', '/api']);
});

test('a trailing-slash base URL that doubles the slash still imports', () => {
  const { requests, skipped } = parseCollection({
    item: [{ name: 'Login', request: { method: 'GET', url: '{{baseUrl}}/api/login' } }],
  }, { variables: { baseUrl: 'https://api.contactastro.com/' } });
  assert.equal(skipped.length, 0);
  assert.deepEqual([requests[0].host, requests[0].path], ['api.contactastro.com', '/api/login']);
});

test('a file that is not a collection is rejected', () => {
  assert.throws(() => parseCollection(null), /not a Postman collection/);
  assert.throws(() => parseCollection({ info: {} }), /no requests/);
});
