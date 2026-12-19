import assert from 'node:assert/strict';
import { test } from 'node:test';
import { completionTime, filterDone } from '../src/core/doneFilter.ts';
import { boardData, countData } from '../src/agents/views/data.ts';
import { normalizeFlow } from '../src/core/flow.ts';
import { Store } from '../src/core/store.ts';
import type { Spec } from '../src/core/store.ts';
import { tempProject, workspace } from './helpers.ts';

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

/** A store with Todo, Doing and Done (closing), and `count` specs in Done, the first `recent` of them completed within 7 days of NOW. */
function storeWithDone(count: number, recent: number): { store: Store; dir: string } {
  const dir = tempProject();
  const store = new Store(dir);
  store.setFlow(normalizeFlow({ columns: [{ title: 'Todo' }, { title: 'Doing' }, { id: 'done', title: 'Done', closes: true }] }), { dirty: true });
  for (const spec of done(count, recent)) {
    const created = store.createSpec({ title: spec.title, column: 'done' });
    store.saveSpec({ ...created, completedAt: spec.completedAt });
  }
  return { store, dir };
}

test('saveSpec stamps completedAt on entering a closing column and clears it on leaving', () => {
  const dir = tempProject();
  const store = new Store(dir);
  store.setFlow(normalizeFlow({ columns: [{ title: 'Todo' }, { title: 'Doing' }, { id: 'done', title: 'Done', closes: true }] }), { dirty: true });
  const spec = store.createSpec({ title: 'A' });
  assert.equal(spec.completedAt, undefined);
  store.saveSpec({ ...spec, column: 'doing' });
  assert.equal(store.getSpec(spec.id)!.completedAt, undefined);
  const before = Date.now();
  store.saveSpec({ ...store.getSpec(spec.id)!, column: 'done' });
  const stamped = store.getSpec(spec.id)!.completedAt;
  assert.ok(stamped && Date.parse(stamped) >= before);
  // Saving again in Done keeps the time.
  store.saveSpec({ ...store.getSpec(spec.id)!, title: 'B' });
  assert.equal(store.getSpec(spec.id)!.completedAt, stamped);
  // It survives a reload from disk.
  assert.equal(new Store(dir).getSpec(spec.id)!.completedAt, stamped);
  store.saveSpec({ ...store.getSpec(spec.id)!, column: 'doing' });
  assert.equal(store.getSpec(spec.id)!.completedAt, undefined);
  assert.equal(new Store(dir).getSpec(spec.id)!.completedAt, undefined);
});

test('countData says "shown of total" for the closing column and leaves the others as they were', () => {
  const { store } = storeWithDone(200, 10);
  store.createSpec({ title: 'Open', column: 'todo' });
  const counts = countData(store, 'default', NOW);
  assert.equal(counts.done, '50 of 200');
  assert.equal(counts.todo, '1');
  assert.equal(counts.doing, '0');
  assert.equal(countData(store, '7days', NOW).done, '10 of 200');
  assert.equal(countData(store, 'all', NOW).done, '200 of 200');
});

test('countData keeps the WIP format of a column with a limit', () => {
  const store = new Store(tempProject());
  store.setFlow(normalizeFlow({ columns: [{ title: 'Todo', wipLimit: 3 }, { id: 'done', title: 'Done', closes: true }] }), { dirty: true });
  store.createSpec({ title: 'A', column: 'todo' });
  assert.equal(countData(store, 'default', NOW).todo, '1/3');
});

test('boardData filters only the closing column and leaves the store unchanged', () => {
  const { store } = storeWithDone(100, 70);
  const todo = store.createSpec({ title: 'Open', column: 'todo' });
  const before = JSON.stringify(store.specs().sort((a, b) => a.id.localeCompare(b.id)));
  const board = boardData(store, 'default', NOW) as Record<string, Array<{ id: string; title: string }>>;
  assert.equal(board.done!.length, 70);
  assert.deepEqual(board.todo!.map((c) => c.id), [todo.id]);
  assert.equal(board.doing!.length, 0);
  // Newest first: Spec 1 is the newest done spec.
  assert.equal(board.done![0]!.title, 'Spec 1');
  assert.equal((boardData(store, '50', NOW) as typeof board).done!.length, 50);
  assert.equal((boardData(store, 'all', NOW) as typeof board).done!.length, 100);
  // Hidden specs are still in the store and found by id.
  assert.equal(store.specs().filter((s) => s.column === 'done').length, 100);
  assert.ok(store.getSpec('s100'));
  assert.equal(JSON.stringify(store.specs().sort((a, b) => a.id.localeCompare(b.id))), before);
});

test('the spec.doneFilter action takes a string or a one-item list and rejects an invalid mode', async () => {
  const { surfaces, act } = workspace();
  const data = (): { doneFilter: string[]; status: string } => surfaces.data('app') as never;
  assert.deepEqual(data().doneFilter, ['default']);
  await act('spec.doneFilter', { mode: 'all' });
  assert.deepEqual(data().doneFilter, ['all']);
  await act('spec.doneFilter', { mode: ['7days'] });
  assert.deepEqual(data().doneFilter, ['7days']);
  await act('spec.doneFilter', { mode: 'bogus' });
  assert.deepEqual(data().doneFilter, ['7days']);
  assert.match(data().status, /Pick a filter/);
});

test('filtering does not change the specs or their input list', () => {
  const specs = done(60, 5);
  const before = JSON.stringify(specs);
  filterDone(specs, 'default', NOW);
  assert.equal(JSON.stringify(specs), before);
});
