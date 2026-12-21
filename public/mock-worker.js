// No URL, credentials or request data enter the simulation.
self.onmessage = ({ data: fail }) => {
  const started = performance.now();
  setTimeout(() => {
    self.postMessage({ ok: !fail, ms: performance.now() - started });
  }, 300);
};
