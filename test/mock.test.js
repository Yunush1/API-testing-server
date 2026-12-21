import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('mock workers split 100 jobs, report failures and stop on cancellation', () => {
  const script = readFileSync('public/mock-worker.js', 'utf8');
  const queue = [];
  let active = 0;
  class Worker {
    constructor(path) {
      assert.equal(path, '/mock-worker.js');
      active++;
      this.self = { postMessage: data => this.onmessage({ data }) };
      vm.runInNewContext(script, { self: this.self, performance, setTimeout: fn => queue.push(fn) });
    }
    postMessage(data) { this.self.onmessage({ data }); }
    terminate() { active--; }
  }
  const controls = {};
  const form = {
    elements: { total: { valueAsNumber: 100 }, workers: { valueAsNumber: 10 }, errors: { checked: true } },
    querySelector: key => (controls[key] = {}),
    reportValidity: () => true,
    addEventListener: (_, fn) => { form.submit = () => fn({ preventDefault() {} }); }
  };
  vm.runInNewContext(readFileSync('public/mock.js', 'utf8'), {
    document: { getElementById: () => form }, Worker, performance
  });
  form.submit();
  assert.equal(active, 10);
  for (let i = 0; i < 100; i++) queue.shift()();
  assert.equal(queue.length, 0);
  assert.equal(active, 0);
  assert.match(controls.output.value, /Finished .*100\/100 .*90 successful .*10 failed/);
  form.elements.workers.valueAsNumber = 5;
  form.submit();
  assert.equal(active, 5);
  controls['[type=button]'].onclick();
  assert.equal(active, 0);
  queue.shift()();
  assert.match(controls.output.value, /Stopped .*0\/100/);
});
