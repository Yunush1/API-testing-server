import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS api (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    environment TEXT NOT NULL CHECK (environment IN ('STAGING', 'PRODUCTION')),
    -- A host may be registered once per environment, so staging and production can share a host
    -- but each stays separately labelled, with its own routes and safeguards.
    host TEXT NOT NULL,
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
    permitted_headers TEXT NOT NULL DEFAULT '[]',
    simulation_header TEXT CHECK (simulation_header IS NULL OR environment = 'STAGING'),
    enabled INTEGER NOT NULL DEFAULT 1,
    UNIQUE (environment, name),
    UNIQUE (environment, host)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS route (
    id INTEGER PRIMARY KEY,
    api_id INTEGER NOT NULL REFERENCES api (id) ON DELETE CASCADE,
    method TEXT NOT NULL CHECK (method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')),
    path TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    -- Names and types that fill in the body form. Values are never stored.
    body_fields TEXT NOT NULL DEFAULT '[]',
    UNIQUE (api_id, method, path)
  ) STRICT;
  -- Holds the name of a secret on the worker, never the secret itself.
  CREATE TABLE IF NOT EXISTS credential (
    id INTEGER PRIMARY KEY,
    api_id INTEGER NOT NULL REFERENCES api (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    secret_ref TEXT NOT NULL,
    header_name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    UNIQUE (api_id, name)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS fixture (
    id INTEGER PRIMARY KEY,
    owner TEXT NOT NULL,
    ip TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (owner, ip)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS production_switch (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    suspended INTEGER NOT NULL,
    changed_by TEXT,
    changed_at INTEGER
  ) STRICT;
  INSERT OR IGNORE INTO production_switch (id, suspended) VALUES (1, 0);
  CREATE TABLE IF NOT EXISTS audit (
    request_id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    environment TEXT,
    api_name TEXT,
    route TEXT,
    method TEXT,
    result TEXT NOT NULL,
    status INTEGER,
    duration_ms INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS audit_actor ON audit (actor, sent_at);
  CREATE INDEX IF NOT EXISTS audit_time ON audit (sent_at);
  CREATE TABLE IF NOT EXISTS session (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
`;

export function openDatabase(file) {
  if (file !== ':memory:') mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  // Databases created before body fields existed
  if (!db.prepare('PRAGMA table_info(route)').all().some((column) => column.name === 'body_fields')) {
    db.exec("ALTER TABLE route ADD COLUMN body_fields TEXT NOT NULL DEFAULT '[]'");
  }
  // Databases where host was unique across all environments: rebuild to make it unique per environment.
  if (hasGlobalHostUnique(db)) rebuildApiHostUnique(db);
  return db;
}

/** True when the api table still carries a single-column UNIQUE index on host alone (old schema). */
function hasGlobalHostUnique(db) {
  for (const index of db.prepare('PRAGMA index_list(api)').all()) {
    if (!index.unique) continue;
    const columns = db.prepare(`PRAGMA index_info('${index.name}')`).all().map((column) => column.name);
    if (columns.length === 1 && columns[0] === 'host') return true;
  }
  return false;
}

/** Rebuilds the api table so a host is unique per environment, keeping every row, route and credential. */
function rebuildApiHostUnique(db) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    db.exec(`
      CREATE TABLE api_new (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        environment TEXT NOT NULL CHECK (environment IN ('STAGING', 'PRODUCTION')),
        host TEXT NOT NULL,
        port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
        permitted_headers TEXT NOT NULL DEFAULT '[]',
        simulation_header TEXT CHECK (simulation_header IS NULL OR environment = 'STAGING'),
        enabled INTEGER NOT NULL DEFAULT 1,
        UNIQUE (environment, name),
        UNIQUE (environment, host)
      ) STRICT;
      INSERT INTO api_new (id, name, environment, host, port, permitted_headers, simulation_header, enabled)
        SELECT id, name, environment, host, port, permitted_headers, simulation_header, enabled FROM api;
      DROP TABLE api;
      ALTER TABLE api_new RENAME TO api;
    `);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.exec('PRAGMA foreign_keys = ON');
    throw error;
  }
  db.exec('PRAGMA foreign_keys = ON');
}

// SQLITE_CONSTRAINT_UNIQUE and SQLITE_CONSTRAINT_PRIMARYKEY
export const isUniqueViolation = (error) => error.errcode === 2067 || error.errcode === 1555;

const toApi = (row) => ({
  id: row.id,
  name: row.name,
  environment: row.environment,
  host: row.host,
  port: row.port,
  permittedHeaders: JSON.parse(row.permitted_headers),
  simulationHeader: row.simulation_header,
  enabled: row.enabled === 1,
});
const toRoute = (row) => ({
  id: row.id,
  apiId: row.api_id,
  method: row.method,
  path: row.path,
  enabled: row.enabled === 1,
  bodyFields: JSON.parse(row.body_fields),
});
const toCredential = (row) => ({
  id: row.id,
  apiId: row.api_id,
  name: row.name,
  secretRef: row.secret_ref,
  headerName: row.header_name,
  prefix: row.prefix,
});
const toFixture = (row) => ({ id: row.id, owner: row.owner, ip: row.ip });

/** Registered APIs with their routes and credential references. */
export function createCatalog(db) {
  const finder = (table, map) => {
    const query = db.prepare(`SELECT * FROM ${table} WHERE id = ?`);
    return (id) => {
      const row = Number.isInteger(id) ? query.get(id) : undefined;
      return row ? map(row) : null;
    };
  };
  const api = finder('api', toApi);
  const route = finder('route', toRoute);
  // One API with its routes, found by host within an environment. The importer attaches routes to it.
  const apiByHost = (host, environment) => {
    const row = db.prepare('SELECT * FROM api WHERE host = ? AND environment = ?').get(host, environment);
    if (!row) return null;
    const item = toApi(row);
    item.routes = db.prepare('SELECT * FROM route WHERE api_id = ?').all(item.id).map(toRoute);
    return item;
  };
  const credential = finder('credential', toCredential);
  const fixture = finder('fixture', toFixture);

  const productionSwitch = () => {
    const row = db.prepare('SELECT * FROM production_switch').get();
    return { suspended: row.suspended === 1, changedBy: row.changed_by, changedAt: row.changed_at };
  };

  const addRoute = (apiId, item) => db
    .prepare('INSERT INTO route (api_id, method, path, enabled, body_fields) VALUES (?, ?, ?, ?, ?)')
    .run(apiId, item.method, item.path, Number(item.enabled), JSON.stringify(item.bodyFields));

  return {
    api,
    route,
    credential,
    apiByHost,
    productionSwitch,
    addRoute,

    list() {
      const routes = db.prepare('SELECT * FROM route ORDER BY path, method').all().map(toRoute);
      const credentials = db.prepare('SELECT * FROM credential ORDER BY name').all().map(toCredential);
      return db.prepare('SELECT * FROM api ORDER BY environment DESC, name').all().map(toApi).map((item) => ({
        ...item,
        routes: routes.filter((r) => r.apiId === item.id),
        credentials: credentials.filter((c) => c.apiId === item.id),
      }));
    },

    /** Everything the policy needs to judge a draft. */
    recordsFor: (draft) => ({
      api: api(draft.apiId),
      route: route(draft.routeId),
      credential: credential(draft.credentialId),
      fixture: fixture(draft.fixtureId),
      productionSuspended: productionSwitch().suspended,
    }),

    addApi(item, firstRoute) {
      db.exec('BEGIN');
      try {
        const { lastInsertRowid: id } = db.prepare(`
          INSERT INTO api (name, environment, host, port, permitted_headers, simulation_header)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .run(item.name, item.environment, item.host, item.port,
            JSON.stringify(item.permittedHeaders), item.simulationHeader);
        addRoute(id, firstRoute);
        db.exec('COMMIT');
        return id;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    updateApi: (id, item) => db.prepare(`
      UPDATE api SET name = ?, permitted_headers = ?, simulation_header = ?, enabled = ? WHERE id = ?`)
      .run(item.name, JSON.stringify(item.permittedHeaders), item.simulationHeader, Number(item.enabled), id),

    updateRoute: (id, item) => db
      .prepare('UPDATE route SET enabled = ?, body_fields = ? WHERE id = ?')
      .run(Number(item.enabled), JSON.stringify(item.bodyFields), id),

    addCredential: (apiId, item) => db.prepare(`
      INSERT INTO credential (api_id, name, secret_ref, header_name, prefix) VALUES (?, ?, ?, ?, ?)`)
      .run(apiId, item.name, item.secretRef, item.headerName, item.prefix),

    /** @param {'api' | 'route' | 'credential'} table */
    remove: (table, id) => db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id),

    setProductionSuspended: (suspended, actor) => db
      .prepare('UPDATE production_switch SET suspended = ?, changed_by = ?, changed_at = ?')
      .run(Number(suspended), actor, Date.now()),
  };
}

// Documentation ranges (RFC 5737): valid addresses that can never belong to a real client.
const SIMULATED_IPS = ['192.0.2', '198.51.100', '203.0.113']
  .flatMap((prefix) => Array.from({ length: 254 }, (_, i) => `${prefix}.${i + 1}`));

export function createFixtures(db) {
  const list = (owner) => db.prepare('SELECT id, ip FROM fixture WHERE owner = ? ORDER BY id DESC').all(owner);
  return {
    list,
    /** Picks a random address this tester has not used yet, or null when all are taken. */
    create(owner) {
      const used = new Set(list(owner).map((f) => f.ip));
      const free = SIMULATED_IPS.filter((ip) => !used.has(ip));
      if (free.length === 0) return null;
      const ip = free[Math.floor(Math.random() * free.length)];
      const { lastInsertRowid } = db
        .prepare('INSERT INTO fixture (owner, ip, created_at) VALUES (?, ?, ?)').run(owner, ip, Date.now());
      return { id: lastInsertRowid, ip };
    },
  };
}

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 60_000;
export const REQUESTS_PER_MINUTE = 10;

/** Stores route templates and outcomes only. Values, raw paths, bodies and credentials never reach it. */
export function createAudit(db) {
  return {
    /** Written before dispatch, so a crash leaves a PENDING row instead of no trace. */
    begin: ({ requestId, actor, api, route, result }) => db.prepare(`
      INSERT INTO audit (request_id, actor, sent_at, environment, api_name, route, method, result)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(requestId, actor, Date.now(), api?.environment ?? null, api?.name ?? null,
        route?.path ?? null, route?.method ?? null, result),

    finish: ({ requestId, result, status, durationMs }) => db
      .prepare('UPDATE audit SET result = ?, status = ?, duration_ms = ? WHERE request_id = ?')
      .run(result, status ?? null, durationMs ?? null, requestId),

    exists: (requestId) => db.prepare('SELECT 1 FROM audit WHERE request_id = ?').get(requestId) !== undefined,

    overLimit: (actor) => db.prepare(`
      SELECT count(*) AS n FROM audit
      WHERE actor = ? AND sent_at > ? AND result NOT IN ('POLICY_DENIED', 'RATE_LIMITED')`)
      .get(actor, Date.now() - RATE_WINDOW_MS).n >= REQUESTS_PER_MINUTE,

    /** Newest first. Matches an exact request ID or part of the actor's name. */
    search: ({ text, before }) => db.prepare(`
      SELECT request_id AS requestId, actor, sent_at AS sentAt, environment, api_name AS apiName, route, method,
             result, status, duration_ms AS durationMs
      FROM audit
      WHERE sent_at < ? AND (? = '' OR request_id = lower(?) OR instr(lower(actor), lower(?)) > 0)
      ORDER BY sent_at DESC LIMIT 100`).all(before, text, text, text),

    purge: () => db.prepare('DELETE FROM audit WHERE sent_at < ?').run(Date.now() - RETENTION_MS),
  };
}
