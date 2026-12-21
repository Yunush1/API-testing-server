import test from 'node:test';
import assert from 'node:assert/strict';
import { clearPayloads, recent, updateHistory } from '../public/payloads.js';

test('payloads are scoped, deduplicated, bounded and cleared on sign-out', t => {
  const data = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => data.get(key), setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete globalThis.sessionStorage;
  });
  updateHistory('other', '{}');
  for (let i = 0; i < 7; i++) updateHistory('a', JSON.stringify({ i }));
  updateHistory('a', '{"i":4}');
  assert.deepEqual(recent('a').map(e => JSON.parse(e.body).i), [4, 6, 5, 3, 2]);
  updateHistory('a', null);
  assert.deepEqual(recent('a'), []);
  assert.equal(recent('other').length, 1);
  clearPayloads();
  assert.deepEqual(recent('other'), []);
});
