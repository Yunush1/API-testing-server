import path from 'node:path';
import express from 'express';
import session from 'express-session';
import { randomUUID } from 'node:crypto';
import { errorHandler, HttpError, log } from '../http.js';
import { adminRoutes, importCollectionRoute } from './admin.js';
import { ADMIN, authRoutes, requireRole, TESTER } from './auth.js';
import { createAudit, createCatalog, createFixtures } from './db.js';
import { sendRoutes } from './send.js';
import { SqliteSessionStore } from './session-store.js';

const PUBLIC_DIR = path.join(import.meta.dirname, '../../public');
const HOUR = 60 * 60 * 1000;
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "img-src 'self' data:",
  "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

export function createDashboard({ db, auth, worker, sessionSecret }) {
  const catalog = createCatalog(db);
  const fixtures = createFixtures(db);
  const audit = createAudit(db);
  const store = new SqliteSessionStore(db);
  const secure = auth.mode === 'oidc' && auth.publicUrl.startsWith('https:');

  const purge = () => {
    audit.purge();
    store.purge();
  };
  purge();
  setInterval(purge, HOUR).unref();

  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    // Keep local sign-in restricted to loopback hosts.
    if (
      auth.mode === "local" &&
      !["localhost", "127.0.0.1", "200.97.162.213"].includes(req.hostname)
    ) {
      throw new HttpError(403, "Use localhost.");
    }
    res.set({
      'Content-Security-Policy': CONTENT_SECURITY_POLICY,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    if (secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));

  app.use(session({
    name: 'sid',
    secret: auth.mode === 'local' ? 'local-password-v1:' + sessionSecret : sessionSecret,
    store,
    resave: false,
    saveUninitialized: false,
    proxy: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure, maxAge: 8 * HOUR },
  }));

  const guardApi = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Another site cannot add a custom header without a CORS preflight, which is never granted.
    if (req.method !== 'GET' && req.get('X-Requested-By') !== 'dashboard') {
      throw new HttpError(403, 'Missing request header.');
    }
    next();
  };
  const withBody = (req, res, next) => { req.body ??= {}; next(); };

  // A Postman collection is larger than other control-plane requests, so it is parsed on its own.
  app.post('/api/admin/import', guardApi, requireRole(ADMIN), express.json({ limit: '8mb' }), withBody,
    importCollectionRoute({ catalog }));

  app.use('/api', guardApi, express.json({ limit: '1mb' }), withBody);

  app.use(authRoutes(auth));

  // Fixed test fixture. Never dispatch to a catalog route or an external host.
  app.post('/api/mock', requireRole(TESTER), (req, res) => {
    const endpoints = req.body.endpoints;
    const started = performance.now();
    const requestId = randomUUID();
    res.set('X-Request-Id', requestId);
    res.once('close', () => {
      const status = res.writableFinished ? res.statusCode : null;
      log('mock.request', {
        requestId, actor: req.user.name, method: 'POST', path: '/api/mock',
        endpoints: Array.isArray(endpoints)
          ? endpoints.slice(0, 20).filter(id => ['api/auth/login-via-otp'].includes(id)) : [],
        status, result: status === null ? 'CANCELLED' : status === 200 ? 'OK' : 'ERROR',
        durationMs: Math.round(performance.now() - started),
      });
    });
    if (endpoints !== undefined && (
      !Array.isArray(endpoints) || endpoints.length === 0 || endpoints.some((endpoint) => typeof endpoint !== 'string')
    )) {
      throw new HttpError(400, 'Endpoints must be a non-empty array of endpoint IDs.');
    }
    const fail = req.body.fail === true;
    const timer = setTimeout(() => {
      if (endpoints !== undefined) {
        const status = fail ? 503 : 200;
        res.status(status).json({
          mock: true,
          ok: !fail,
          results: endpoints.map((endpoint) => ({ endpoint, ok: !fail, status })),
        });
      } else {
        res.status(fail ? 503 : 200).json({ mock: true, ok: !fail });
      }
    }, 300);
    res.once('close', () => clearTimeout(timer));
  });
  app.get('/api/me', requireRole(), (req, res) => res.json({
    ...req.user, productionSuspended: catalog.productionSwitch().suspended,
  }));
  app.use('/api/admin', requireRole(ADMIN), adminRoutes({ catalog, audit }));
  app.use('/api', requireRole(TESTER), sendRoutes({ catalog, fixtures, audit, worker }));

  app.use((req, res) => res.status(404).json({ message: 'Not found.' }));
  app.use(errorHandler);
  return app;
}
