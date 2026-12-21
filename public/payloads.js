const storageKey = 'dashboard.recentPayloads';

export function clearPayloads() {
  try { sessionStorage.removeItem(storageKey); } catch { /* Storage may be disabled. */ }
}

function read() {
  try {
    const entries = JSON.parse(sessionStorage.getItem(storageKey));
    return Array.isArray(entries) ? entries.filter(e => typeof e?.body === 'string') : [];
  } catch { return []; }
}

export function recent(key) {
  return read().filter(entry => entry.key === key);
}

export function updateHistory(key, body) {
  const others = read().filter(entry => entry.key !== key);
  const entries = body ? [
    { key, body, time: Date.now() },
    ...recent(key).filter(entry => entry.body !== body).slice(0, 4),
  ] : [];
  sessionStorage.setItem(storageKey, JSON.stringify([...entries, ...others].slice(0, 20)));
}
