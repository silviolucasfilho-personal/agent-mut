import assert from 'node:assert/strict';
import { test } from 'node:test';
import { until } from './helpers.ts';

test('until resolves once the check turns true', async () => {
  let ready = false;
  setTimeout(() => (ready = true), 20);
  await until(() => ready);
  assert.equal(ready, true);
});

test('until rejects at the time limit with a message that names until and the limit', async () => {
  const started = performance.now();
  await assert.rejects(until(() => false, { timeoutMs: 50 }), { name: 'Error', message: 'until: condition not met within 50 ms' });
  assert.ok(performance.now() - started >= 50);
});
