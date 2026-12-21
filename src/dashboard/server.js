import { pathToFileURL } from 'node:url';
import { log } from '../http.js';
import { createDashboard } from './app.js';
import { openDatabase } from './db.js';

export function dashboardConfig(env) {
  const required = (name, minimum = 1) => {
    const value = env[name] ?? '';
    if (value.length < minimum) {
      throw new Error(`${name} is required${minimum > 1 ? ` (at least ${minimum} characters)` : ''}.`);
    }
    return value;
  };
  const mode = env.AUTH_MODE || 'oidc';
  const host = env.DASHBOARD_HOST || '127.0.0.1';
  if (!['oidc', 'local'].includes(mode)) throw new Error('AUTH_MODE must be oidc or local.');
  if (mode === 'local' && (host !== '127.0.0.1' && host !== '200.97.162.213')) throw new Error('AUTH_MODE=local only runs on 127.0.0.1 or 200.97.162.213.');

  return {
    host,
    port: Number(env.DASHBOARD_PORT || 8080),
    databaseFile: env.DATABASE_FILE || 'data/apitest.db',
    sessionSecret: required('SESSION_SECRET', 32),
    // Longer than the worker's own limits, so the worker normally reports the outcome.
    worker: { url: required('WORKER_URL'), token: required('WORKER_TOKEN', 32), timeoutMs: 25_000 },
    auth: mode === 'local' ? {
      mode,
      accounts: [{ email: required('LOCAL_ADMIN_EMAIL'), password: required('LOCAL_ADMIN_PASSWORD', 12), role: 'owner' }],
    } : {
      mode,
      publicUrl: required('PUBLIC_URL'),
      issuer: required('OIDC_ISSUER'),
      clientId: required('OIDC_CLIENT_ID'),
      clientSecret: required('OIDC_CLIENT_SECRET'),
      scope: env.OIDC_SCOPE || 'openid email profile',
      nameClaim: env.OIDC_NAME_CLAIM || 'email',
      groupsClaim: env.OIDC_GROUPS_CLAIM || 'groups',
      adminGroup: required('ADMIN_GROUP'),
      testerGroup: required('TESTER_GROUP'),
      writerGroup: required('WRITER_GROUP'),
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { host, port, databaseFile, ...config } = dashboardConfig(process.env);
  createDashboard({ ...config, db: openDatabase(databaseFile) }).listen(port, host, (error) => {
    if (error) throw error;
    log('dashboard.started', { host, port, signIn: config.auth.mode });
  });
}
