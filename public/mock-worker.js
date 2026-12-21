self.onmessage = async ({ data: { endpoints, fail } }) => {
  const started = performance.now();
  let status = 0;
  try {
    const response = await fetch('/api/mock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-By': 'dashboard' },
      body: JSON.stringify({ endpoints, fail: fail === true }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    const body = await response.json();
    status = response.status;
    if (body.mock !== true && status === 200) status = 0;
  } catch {
    // The dashboard stops the pool when the mock cannot be reached.
  }
  self.postMessage({ ok: status === 200, status, ms: performance.now() - started });
};
