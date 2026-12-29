import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { graphData } from '../src/agents/views/data.ts';
import { activityState, boardState } from '../src/agents/views/state.ts';
import { DEFAULT_DONE_MODE } from '../src/core/doneFilter.ts';
import { defaultFlow } from '../src/core/flow.ts';
import { dependencyGraph } from '../src/core/select.ts';
import { Store } from '../src/core/store.ts';
import type { Spec } from '../src/core/store.ts';
import { NoModelLlm, settle, tempProject, workspace } from './helpers.ts';
import { writeCustomization } from './owner-files.ts';
import { written } from './written.ts';

// A workspace with specs that depend on each other, and stored views of its lists, which nothing applies.

const spec = (id: string, dependencies?: string[]): Spec => ({ id, title: `Spec ${id}`, body: '', column: 'plan', dirty: false, updatedAt: '2025-01-01T00:00:00.000Z', pendingComments: [], dependencies });
const graphOf = (specs: Spec[]) => dependencyGraph(specs, defaultFlow());
const dataChange = (view: Record<string, unknown>, target = 'dependencies_graph', prop = 'nodes') => ({ op: 'data', target, prop, view });

test('graph nodes count their dependencies and dependents', () => {
  const { nodes } = graphOf([spec('s1', ['s2', 's9']), spec('s2'), spec('s3', ['s2'])]);
  const count = (id: string) => nodes.find((node) => node.id === id)!;
  assert.deepEqual([count('s1').dependencyCount, count('s1').dependentCount], [2, 0]);
  assert.deepEqual([count('s2').dependencyCount, count('s2').dependentCount], [0, 2]);
  assert.deepEqual([count('s9').dependencyCount, count('s9').dependentCount], [0, 1]);
});

// What the Board, Archived and Activity tabs are answered with, and the status line.
const boardOf = (store: Store) => boardState(store, DEFAULT_DONE_MODE, Date.now());
const columnOf = (store: Store, id: string) => boardOf(store).columns.find((column) => column.id === id)!;
/** Stores a view of the screen `screen`, which nothing applies. */
const storeView = (dir: string, screen: string, changes: unknown[]): string => writeCustomization(join(dir, '.agent-mut'), screen, changes);
const noModel = (): NoModelLlm => new NoModelLlm(() => assert.fail('the model was called'));

test('a stored view of a Board column hides no card, and a drag, the limit and opening a spec work on the whole column', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const [a, b, c, d, e] = ['A', 'B', 'C', 'D', 'E'].map((title) => seed.createSpec({ title, column: 'build' }));
  const review = seed.createSpec({ title: 'R', column: 'review' });
  // The filter would remove the first card (the one at position 0 in the full column).
  storeView(dir, 'board', [dataChange({ filter: { field: 'title', op: 'ne', value: 'A' }, sort: [{ field: 'title', direction: 'desc' }] }, 'board_column_build', 'children')]);
  const { store, dashboard, act } = workspace({ dir, llm: noModel() });
  const cards = (column: string): string[] => columnOf(store, column).cards.map((card) => card.id);
  assert.deepEqual(cards('build'), [a, b, c, d, e].map((one) => one!.id));
  assert.equal(columnOf(store, 'build').count, '5/3');
  assert.deepEqual(cards('review'), [review.id]);
  assert.equal(columnOf(store, 'review').count, '1');

  // A drag moves the spec of the card.
  await act('spec.move', { card: e!.id, column: 'review' });
  await settle();
  assert.equal(store.getSpec(e!.id)!.column, 'review');
  assert.equal(store.getSpec(a!.id)!.column, 'build');
  assert.deepEqual(cards('build'), [a, b, c, d].map((one) => one!.id));
  assert.equal(columnOf(store, 'build').count, '4/3');

  // The limit is judged on the whole column (4 of 3).
  await act('spec.move', { card: review.id, column: 'build' });
  assert.match(dashboard.held().status ?? '', /already holds its limit of 3/);
  assert.equal(store.getSpec(review.id)!.column, 'review');

  // Opening a card opens that spec.
  await act('spec.open', { id: d!.id });
  assert.equal(store.getSpec(d!.id)!.title, 'D');
});

test('a drop inside a column with a stored sort is not refused', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const [a, b] = ['A', 'B'].map((title) => seed.createSpec({ title, column: 'review' }));
  storeView(dir, 'board', [dataChange({ sort: [{ field: 'title', direction: 'desc' }] }, 'board_column_review', 'children'), dataChange({ filter: { field: 'title', op: 'eq', value: 'A' } }, 'board_column_backlog', 'children')]);
  const { store, dashboard, act } = workspace({ dir, llm: noModel() });
  await act('spec.move', { card: a!.id, column: 'review' });
  assert.doesNotMatch(dashboard.held().status ?? '', /fixed by its view/);
  assert.equal(store.getSpec(a!.id)!.column, 'review');
  // Another column takes a card.
  await act('spec.move', { card: b!.id, column: 'done' });
  assert.equal(store.getSpec(b!.id)!.column, 'done');
  await act('spec.move', { card: a!.id, column: 'backlog' });
  assert.equal(store.getSpec(a!.id)!.column, 'backlog');
});

test('stored views of the Archived and Activity lists are not applied, and a new item shows with no model call', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  for (const title of ['A', 'B', 'C']) seed.archiveSpec(seed.createSpec({ title }).id);
  seed.log('alpha', 'first');
  seed.log('beta', 'second');
  seed.log('alpha', 'third');
  storeView(dir, 'archived', [dataChange({ filter: { field: 'title', op: 'ne', value: 'B' }, sort: [{ field: 'title', direction: 'desc' }] }, 'archived_list', 'children')]);
  storeView(dir, 'activity', [dataChange({ filter: { field: 'agent', op: 'eq', value: 'alpha' } }, 'activity_list', 'children')]);
  const model = noModel();
  const { store } = workspace({ dir, llm: model });
  const titles = (): string[] => boardOf(store).archived.map((item) => item.title);
  const lines = (): string => activityState(store, { text: '' }).entries.map((entry) => `${entry.agent} ${entry.message}`).join('\n');
  assert.deepEqual(titles(), ['A', 'B', 'C']);
  assert.match(lines(), /beta second/);

  store.archiveSpec(store.createSpec({ title: 'D' }).id);
  store.log('alpha', 'fourth');
  store.log('beta', 'fifth');
  await settle();
  assert.deepEqual(titles(), ['A', 'B', 'C', 'D']);
  assert.match(lines(), /alpha fourth/);
  assert.match(lines(), /beta fifth/);
  assert.equal(model.calls, 0);
});

test('a stored view with a gone field puts no mark on the screen and writes nothing to the log', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const [a, b] = ['A', 'B'].map((title) => seed.createSpec({ title }));

  // A file written by an older version, with a field that no longer exists.
  storeView(dir, 'dependencies', [dataChange({ filter: { field: 'color', op: 'eq', value: 'red' } })]);
  const stored = workspace({ dir, llm: new NoModelLlm() });
  const { nodes } = graphData(stored.store) as unknown as { nodes: Array<{ id: string }> };
  assert.deepEqual(nodes.map((node) => node.id), [a!.id, b!.id]);
  // Nothing is said of the view, on the tab or anywhere else in the app.
  assert.doesNotMatch(written(stored, APP_SURFACE, { actions: true }), /\bcolor\b|stored view/i);
  assert.deepEqual(stored.store.activity().filter((entry) => entry.agent === 'screens' || entry.agent === 'views'), []);
});
