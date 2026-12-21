import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import * as oidc from 'openid-client';
import { HttpError, log } from '../http.js';

export const ADMIN = 'ADMIN';
export const TESTER = 'TESTER';
export const WRITE = 'WRITE';

const LOCAL_USERS = {
  owner: { name: 'local-owner', roles: [ADMIN, TESTER, WRITE] },
  tester: { name: 'local-tester', roles: [TESTER] },
};

/** Requires a signed-in user and, when given, one role. */
export const requireRole = (role) => (req, res, next) => {
  const { user } = req.session;
  if (!user) throw new HttpError(401, 'Sign in to continue.');
  if (role && !user.roles.includes(role)) throw new HttpError(403, 'Your account does not have access to this.');
  req.user = user;
  next();
};

// A new session ID at sign-in prevents session fixation.
const signIn = (req, user) => new Promise((resolve, reject) => {
  req.session.regenerate((error) => {
    if (error) {
      reject(error);
      return;
    }
    req.session.user = user;
    log('signin', { actor: user.name, roles: user.roles });
    req.session.save((saveError) => (saveError ? reject(saveError) : resolve()));
  });
});

export function rolesFor(groups, { adminGroup, testerGroup, writerGroup }) {
  if (!Array.isArray(groups)) return [];
  return [[ADMIN, adminGroup], [TESTER, testerGroup], [WRITE, writerGroup]]
    .filter(([, group]) => groups.includes(group))
    .map(([role]) => role);
}

export function authRoutes(auth) {
  const router = express.Router();

  router.get('/auth/mode', (req, res) => res.json({ mode: auth.mode }));
  router.post('/api/signout', (req, res, next) => {
    req.session.destroy((error) => (error ? next(error) : res.clearCookie('sid').status(204).end()));
  });

  if (auth.mode === 'local') addLocalSignIn(router, auth.accounts);
  else addOidcSignIn(router, auth);
  return router;
}

function addLocalSignIn(router, accounts) {
  const digest = value => createHash('sha256').update(value).digest();
  const users = accounts.map(({ email, password, role }) => ({
    email: email.trim().toLowerCase(), password: digest(password), user: LOCAL_USERS[role],
  }));
  router.post('/api/local-signin', async (req, res) => {
    const { email, password } = req.body;
    const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const provided = digest(typeof password === 'string' ? password : '');
    const account = users.find(entry => timingSafeEqual(entry.password, provided) && entry.email === address);
    if (!account) throw new HttpError(401, 'Incorrect email or password.');
    await signIn(req, account.user);
    res.status(204).end();
  });
}

function addOidcSignIn(router, auth) {
  const redirectUri = new URL('/auth/callback', auth.publicUrl).href;

  // Discovered on first use, so the dashboard can start while the identity provider is down.
  let discovered;
  const provider = () => {
    const issuer = new URL(auth.issuer);
    const options = issuer.hostname === '127.0.0.1' ? { execute: [oidc.allowInsecureRequests] } : undefined;
    discovered ??= oidc.discovery(issuer, auth.clientId, auth.clientSecret, undefined, options)
      .catch((error) => {
        discovered = undefined;
        throw error;
      });
    return discovered;
  };

  const failed = (res, error) => {
    log('signin.failed', { name: error.name, code: error.code });
    res.redirect('/signin.html?failed');
  };

  router.get('/auth/signin', async (req, res) => {
    let config;
    try {
      config = await provider();
    } catch (error) {
      failed(res, error);
      return;
    }
    const verifier = oidc.randomPKCECodeVerifier();
    const pending = { verifier, state: oidc.randomState(), nonce: oidc.randomNonce() };
    req.session.pending = pending;
    res.redirect(oidc.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri,
      scope: auth.scope,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state: pending.state,
      nonce: pending.nonce,
    }).href);
  });

  router.get('/auth/callback', async (req, res) => {
    const { pending } = req.session;
    delete req.session.pending;
    try {
      if (!pending) throw Object.assign(new Error('No sign-in in progress'), { code: 'NOT_PENDING' });
      const tokens = await oidc.authorizationCodeGrant(await provider(), new URL(req.originalUrl, auth.publicUrl), {
        pkceCodeVerifier: pending.verifier,
        expectedState: pending.state,
        expectedNonce: pending.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      const name = claims[auth.nameClaim];
      if (typeof name !== 'string' || !name) throw Object.assign(new Error('No name'), { code: 'NAME_CLAIM_MISSING' });
      await signIn(req, { name, roles: rolesFor(claims[auth.groupsClaim], auth) });
    } catch (error) {
      failed(res, error);
      return;
    }
    res.redirect('/');
  });
}
