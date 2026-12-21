const form = document.getElementById('mock');
const { total, workers, errors } = form.elements;
const start = form.querySelector('[type=submit]');
const stop = form.querySelector('[type=button]');
const bar = form.querySelector('progress');
const output = form.querySelector('output');

form.addEventListener('submit', event => {
  event.preventDefault();
  if (start.disabled || !form.reportValidity()) return;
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
    for (const control of [total, workers, errors, start]) control.disabled = false;
    stop.disabled = true;
    stop.onclick = null;
    render(state);
  }

  function assign(worker) {
    if (assigned >= count) return;
    assigned++;
    worker.postMessage(errors.checked && assigned % 10 === 0);
  }

  for (const control of [total, workers, errors, start]) control.disabled = true;
  stop.disabled = false;
  stop.onclick = () => finish('Stopped');
  render('Running');
  try {
    for (let i = 0; i < size; i++) {
      const worker = new Worker('/mock-worker.js');
      pool.push(worker);
      worker.onerror = () => finish('Mock worker failed');
      worker.onmessage = ({ data }) => {
        if (closed) return;
        done++;
        elapsed += data.ms;
        if (!data.ok) failed++;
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
