import test from 'node:test';
import assert from 'node:assert/strict';
import { runRequests } from '../public/repeat.js';

test('100 responses, paced sequentially, excluding a dashboard refusal', async () => {
  let calls = 0;
  const delays = [];
  let summary;
  await runRequests(100, async () => {
    calls++;
    return { result: calls === 1 ? 'RATE_LIMITED' : calls === 5 ? 'API_ERROR' : 'OK' };
  }, new AbortController().signal, (...args) => { summary = args; }, ms => delays.push(ms));
  assert.equal(calls, 101);
  assert.deepEqual(delays, [61000, ...Array(99).fill(6100)]);
  assert.deepEqual(summary, ['Finished', 100, 1]);
});

test('stop during a request prevents further sends', async () => {
  const controller = new AbortController();
  let calls = 0;
  await runRequests(100, () => {
    calls++;
    controller.abort();
    return { result: 'OK' };
  }, controller.signal, () => {}, assert.fail);
  assert.equal(calls, 1);
});

test('uncertain outcomes, policy denials and upstream throttling stop immediately', async () => {
  for (const result of ['OUTCOME_UNKNOWN', 'POLICY_DENIED', 'NETWORK_ERROR', 'API_ERROR']) {
    await runRequests(2, () => ({ result, status: result === 'API_ERROR' ? 429 : undefined }),
      new AbortController().signal, () => {}, assert.fail);
  }
});

test('invalid counts never send', async () => {
  for (const count of [0, 101, 1.5, NaN]) await assert.rejects(runRequests(count, assert.fail), RangeError);
});
