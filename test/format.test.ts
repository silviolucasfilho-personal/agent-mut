import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatCost, formatDuration, formatTokens } from '../src/core/format.ts';

test('token counts: integers under 1,000, one decimal under 10k, whole thousands up to a million, one decimal of millions', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(1500), '1.5k');
  assert.equal(formatTokens(80_000), '80k');
  assert.equal(formatTokens(1_200_000), '1.2M');
  // At the edges the rounded value picks the form.
  assert.equal(formatTokens(9960), '10k');
  assert.equal(formatTokens(999_600), '1.0M');
});

test('durations: seconds under a minute, minutes under an hour, then hours and minutes', () => {
  assert.equal(formatDuration(0), '0 s');
  assert.equal(formatDuration(45), '45 s');
  assert.equal(formatDuration(41 * 60), '41 min');
  assert.equal(formatDuration(2 * 3600 + 5 * 60), '2 h 5 min');
});

test('cost: dollars with two decimals', () => {
  assert.equal(formatCost(0), '$0.00');
  assert.equal(formatCost(4.1), '$4.10');
});
