// Signs in through a small OpenID Connect provider that runs inside the test.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { startStack } from './stack.js';

let provider;
let stack;

async function startProvider() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'k', alg: 'RS256', use: 'sig' };
  const state = { claims: {}, request: null };
  const server = http.createServer(async (req, res) => {
    const json = (value) => res.setHeader('Content-Type', 'application/json').end(JSON.stringify(value));
    if (req.url === '/.well-known/openid-configuration') {
      return json({
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}/authorize`,
        token_endpoint: `${state.issuer}/token`,
        jwks_uri: `${state.issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
      });
    }
    if (req.url === '/jwks') return json({ keys: [jwk] });
    let form = '';
    for await (const chunk of req) form += chunk;
    const verifier = new URLSearchParams(form).get('code_verifier') ?? '';
    if (createHash('sha256').update(verifier).digest('base64url') !== state.request.get('code_challenge')) {
      res.statusCode = 400;
      return json({ error: 'invalid_grant' });
    }
    const idToken = await new SignJWT({ nonce: state.request.get('nonce'), ...state.claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer(state.issuer).setAudience('client')
      .setSubject('u1').setIssuedAt().setExpirationTime('5m').sign(privateKey);
    return json({ access_token: 'a', token_type: 'Bearer', id_token: idToken });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  state.issuer = `http://127.0.0.1:${server.address().port}`;
  state.stop = () => { server.closeAllConnections(); server.close(); };
  return state;
}

async function signIn(claims, { tamper } = {}) {
  const client = stack.client();
  const start = await client.raw('GET', '/auth/signin');
  const { searchParams } = new URL(start.headers.get('location'));
  provider.request = searchParams;
  provider.claims = claims;
  const callback = await client.raw('GET', `/auth/callback?code=c&state=${tamper ?? searchParams.get('state')}`);
  return { client, location: callback.headers.get('location') };
}

before(async () => {
  provider = await startProvider();
  stack = await startStack({
    auth: {
      mode: 'oidc', publicUrl: 'http://localhost:8080', issuer: provider.issuer, clientId: 'client',
      clientSecret: 'secret', scope: 'openid', nameClaim: 'email', groupsClaim: 'groups',
      adminGroup: 'admins', testerGroup: 'testers', writerGroup: 'writers',
    },
  });
});
after(() => {
  stack.stop();
  provider.stop();
});

test('identity provider groups become dashboard roles', async () => {
  const { client, location } = await signIn({ email: 'dev@example.com', groups: ['testers', 'writers'] });
  assert.equal(location, '/');
  const { body } = await client.call('GET', '/api/me');
  assert.deepEqual([body.name, body.roles], ['dev@example.com', ['TESTER', 'WRITE']]);
  assert.equal((await client.call('GET', '/api/admin/audit')).status, 403);
});

test('a user without a group can sign in but cannot test', async () => {
  const { client } = await signIn({ email: 'other@example.com' });
  assert.deepEqual((await client.call('GET', '/api/me')).body.roles, []);
  assert.equal((await client.call('GET', '/api/catalog')).status, 403);
});

test('a wrong state, a wrong nonce or a missing name is refused', async () => {
  for (const attempt of [
    signIn({ email: 'a@example.com' }, { tamper: 'other' }),
    signIn({ email: 'a@example.com', nonce: 'other' }),
    signIn({}),
  ]) {
    const { client, location } = await attempt;
    assert.equal(location, '/signin.html?failed');
    assert.equal((await client.call('GET', '/api/me')).status, 401);
  }
});

test('local sign-in does not exist when an identity provider is configured', async () => {
  const { status } = await stack.client().call('POST', '/api/local-signin', { user: 'owner' });
  assert.notEqual(status, 204);
});
