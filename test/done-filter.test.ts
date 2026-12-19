import assert from 'node:assert/strict';
import { test } from 'node:test';
import { completionTime, filterDone } from '../src/core/doneFilter.ts';
import type { Spec } from '../src/core/store.ts';

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

/** `count` done specs; the first `recent` completed within the last 7 days, the others earlier, each an hour apart. */
function done(count: number, recent: number): Spec[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `s${i + 1}`,
    title: `Spec ${i + 1}`,
    body: '',
    column: 'done',
    dirty: false,
    updatedAt: '2020-01-01T00:00:00.000Z',
    pendingComments: [],
    // i = 0 is the newest; the first `recent` are inside the 7 days, the rest start 8 days back.
    completedAt: new Date(NOW - (i < recent ? i * 3_600_000 : 8 * DAY + i * 3_600_000)).toISOString(),
  }));
}

const ids = (specs: Spec[]): string[] => specs.map((s) => s.id);

test('default: 200 done, 10 recent, shows 50', () => {
  const { shown, total } = filterDone(done(200, 10), 'default', NOW);
  assert.equal(shown.length, 50);
  assert.equal(total, 200);
});

test('default: 100 done, 70 recent, shows those 70', () => {
  const { shown, total } = filterDone(done(100, 70), 'default', NOW);
  assert.equal(shown.length, 70);
  assert.equal(total, 100);
});

test('7days shows only what completed within 7 days', () => {
  assert.equal(filterDone(done(200, 10), '7days', NOW).shown.length, 10);
  assert.equal(filterDone(done(100, 70), '7days', NOW).shown.length, 70);
});

test('50 shows the 50 newest, or all when fewer exist', () => {
  assert.equal(filterDone(done(100, 70), '50', NOW).shown.length, 50);
  assert.equal(filterDone(done(12, 3), '50', NOW).shown.length, 12);
  assert.equal(filterDone(done(12, 3), 'default', NOW).shown.length, 12);
});

test('all shows every done spec', () => {
  assert.equal(filterDone(done(200, 10), 'all', NOW).shown.length, 200);
});

test('the list is sorted newest completion first, whatever the input order', () => {
  const specs = done(5, 5).reverse();
  assert.deepEqual(ids(filterDone(specs, 'all', NOW).shown), ['s1', 's2', 's3', 's4', 's5']);
});

test('the 7-day boundary is inclusive, and a fixed now makes it exact', () => {
  const [spec] = done(1, 0);
  const at = (time: number): Spec => ({ ...spec!, completedAt: new Date(time).toISOString() });
  assert.equal(filterDone([at(NOW - 7 * DAY)], '7days', NOW).shown.length, 1);
  assert.equal(filterDone([at(NOW - 7 * DAY - 1)], '7days', NOW).shown.length, 0);
});

test('without completedAt the last update is the completion time; an unreadable one counts as oldest', () => {
  const [spec] = done(1, 0);
  assert.equal(completionTime({ ...spec!, completedAt: undefined, updatedAt: '2026-12-18T00:00:00.000Z' }), Date.parse('2026-12-18T00:00:00.000Z'));
  assert.equal(completionTime({ ...spec!, completedAt: 'nope' }), 0);
});

test('filtering does not change the specs or their input list', () => {
  const specs = done(60, 5);
  const before = JSON.stringify(specs);
  filterDone(specs, 'default', NOW);
  assert.equal(JSON.stringify(specs), before);
});
