const form = document.getElementById('mock');
const { total, workers, errors } = form.elements;
const start = form.querySelector('[type=submit]');
const stop = form.querySelector('[type=button]');
const bar = form.querySelector('progress');
const output = form.querySelector('output');

form.addEventListener('submit', event => {
  event.preventDefault();
  if (start.disabled || !form.reportValidity()) return;
  const options = [...form.querySelectorAll('[name="mockEndpoint"]')];
  const endpoints = options.filter(option => option.checked).map(option => option.value);
  if (!endpoints.length) {
    output.value = 'Select at least one mock endpoint.';
    return;
  }
  const controls = [total, workers, errors, start, ...options];
  const count = total.valueAsNumber;
  const size = Math.min(workers.valueAsNumber, count);
  const pool = [];
  const started = performance.now();
  let assigned = 0, done = 0, failed = 0, elapsed = 0;
  let closed = false;
  bar.max = count;

  function render(state) {
    bar.value = done;
    const average = done ? Math.round(elapsed / done) + ' ms' : '—';
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    output.value = `${state} · ${done}/${count} · ${done - failed} successful · ${failed} failed · Average ${average} · Total ${seconds} s`;
  }

  function finish(state) {
    if (closed) return;
    closed = true;
    for (const worker of pool) worker.terminate();
    for (const control of controls) control.disabled = false;
    stop.disabled = true;
    stop.onclick = null;
    render(state);
  }

  function assign(worker) {
    if (assigned >= count) return;
    assigned++;
    worker.postMessage({ endpoints, fail: errors.checked && assigned % 10 === 0 });
  }

  for (const control of controls) control.disabled = true;
  stop.disabled = false;
  stop.onclick = () => finish('Stopped');
  render('Running');
  try {
    for (let i = 0; i < size; i++) {
      const worker = new Worker('/mock-worker.js');
      pool.push(worker);
      worker.onerror = () => finish('Could not load the mock worker. Reopen the dashboard using the address printed by the server');
      worker.onmessage = ({ data }) => {
        if (closed) return;
        done++;
        elapsed += data.ms;
        if (!data.ok) failed++;
        if (data.status === 401) return finish('Sign in again');
        if (data.status !== 200 && data.status !== 503) return finish('Mock API unavailable');
        if (done === count) return finish('Finished');
        render('Running');
        assign(worker);
      };
      assign(worker);
    }
  } catch {
    finish('Unable to start mock workers');
  }
});
