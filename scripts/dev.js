// Runs the dashboard and worker together on this computer: npm run dev
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { randomBytes } from 'node:crypto';
import { createDashboard } from '../src/dashboard/app.js';
import { openDatabase } from '../src/dashboard/db.js';
import { dashboardConfig } from '../src/dashboard/server.js';
import { createWorker } from '../src/worker/app.js';
import { workerConfig } from '../src/worker/server.js';

const local = existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')) : {};
const env = {
  LOCAL_ADMIN_EMAIL: local.LOCAL_ADMIN_EMAIL,
  LOCAL_ADMIN_PASSWORD: local.LOCAL_ADMIN_PASSWORD,
  // Set GATEWAY_IP and PATH_CHECK_URL to try production mode. Without them only staging can send.
  ALLOW_UNVERIFIED_STAGING: 'true',
  ...process.env,
  AUTH_MODE: 'local',
  DASHBOARD_HOST: '127.0.0.1',
  WORKER_TOKEN: randomBytes(32).toString('hex'),
  SESSION_SECRET: randomBytes(32).toString('hex'),
};

const listen = (app, port) => new Promise((resolve, reject) => {
  const server = app.listen(port, '127.0.0.1', (error) => (error ? reject(error) : resolve(server.address().port)));
});

const workerPort = await listen(createWorker(workerConfig(env)), 0);
const { port, databaseFile, ...config } = dashboardConfig({ ...env, WORKER_URL: `http://127.0.0.1:${workerPort}` });
await listen(createDashboard({ ...config, db: openDatabase(databaseFile) }), port);
console.log(`\n  Dashboard: http://127.0.0.1:${port}\n  Database:  ${databaseFile}\n`);
