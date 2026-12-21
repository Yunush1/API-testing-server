function pause(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

export async function runRequests(count, send, signal, progress, wait = pause) {
  if (!Number.isInteger(count) || count < 1 || count > 100) throw new RangeError('Choose 1–100 requests.');
  let completed = 0;
  let errors = 0;
  const report = (state) => progress(state, completed, errors);
  while (!signal.aborted && completed < count) {
    report('Sending');
    const result = await send();
    // Only the dashboard's refusal guarantees no outbound request was made.
    if (result.result === 'RATE_LIMITED') {
      if (signal.aborted) break;
      report('Dashboard limit reached. Waiting one minute');
      await wait(61000, signal);
      continue;
    }
    if (!['OK', 'API_ERROR'].includes(result.result)) return report('Stopped');
    completed++;
    if (result.result === 'API_ERROR') errors++;
    if (result.status === 429) return report('Stopped by API rate limit');
    if (completed < count && !signal.aborted) {
      report('Waiting');
      // Ten per rolling minute, with a small margin for timer precision.
      await wait(6100, signal);
    }
  }
  report(completed === count ? 'Finished' : 'Stopped');
}
