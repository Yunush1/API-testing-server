import session from 'express-session';

function respond(callback, action) {
  let value;
  try {
    value = action();
  } catch (error) {
    return callback?.(error);
  }
  return callback?.(null, value);
}

/** Keeps sessions in SQLite, because the default store is memory-only and leaks. */
export class SqliteSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
  }

  get(id, callback) {
    respond(callback, () => {
      const row = this.db.prepare('SELECT data FROM session WHERE id = ? AND expires_at > ?').get(id, Date.now());
      return row ? JSON.parse(row.data) : null;
    });
  }

  set(id, data, callback) {
    respond(callback, () => {
      this.db.prepare('INSERT OR REPLACE INTO session (id, data, expires_at) VALUES (?, ?, ?)')
        .run(id, JSON.stringify(data), new Date(data.cookie.expires).getTime());
    });
  }

  destroy(id, callback) {
    respond(callback, () => { this.db.prepare('DELETE FROM session WHERE id = ?').run(id); });
  }

  purge() {
    this.db.prepare('DELETE FROM session WHERE expires_at < ?').run(Date.now());
  }
}
