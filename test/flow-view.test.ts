// A stored view of the Flow tab is not applied, and a request that names only some columns or rules keeps the others.
// Requests are built as the browser builds them, from the button's action context and the surface's data.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderMarkdown, resolveRefs, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component, Json } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { movedColumns } from '../src/agents/actions/flow.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import type { DataChange, DataView } from '../src/core/dataview.ts';
import type { Column } from '../src/core/flow.ts';
import { Store } from '../src/core/store.ts';
import { settle, tempProject, workspace } from './helpers.ts';
import { writeCustomization } from './owner-files.ts';

const dataChange = (view: DataView, target: string): DataChange => ({ op: 'data', target, prop: 'children', view });
const titled = (...titles: string[]): DataView => ({ filter: { field: 'title', op: 'in', value: titles } });

const EIGHT: Column[] = [
  { id: 'a', title: 'A' },
  { id: 'b', title: 'B', agent: 'spec-writer' },
  { id: 'c', title: 'C', agent: 'planner', critics: ['judge'], criticRounds: 1 },
  { id: 'd', title: 'D' },
  { id: 'e', title: 'E', wipLimit: 3 },
  { id: 'f', title: 'F' },
  { id: 'g', title: 'G', agent: 'planner' },
  { id: 'h', title: 'H', closes: true },
];
/** Hides A, C, E and H. */
const HALF = titled('B', 'D', 'F', 'G');
const FOUR: Column[] = ['A', 'B', 'C', 'D'].map((title) => ({ id: title.toLowerCase(), title }));

/** A workspace with `columns`, one spec in each, and a stored view of the Flow tab with `changes`. */
async function flowSpace(columns: Column[], changes: DataChange[]) {
  const dir = tempProject();
  const seed = new Store(dir);
  seed.saveAgent({ name: 'judge', description: 'Criticizes.', instructions: 'Judge it.', tools: ['read'], role: 'critic', dirty: true });
  seed.setFlow({ ...seed.flow, columns }, { dirty: true });
  for (const column of columns) seed.createSpec({ title: `In ${column.title}`, column: column.id });
  if (changes.length > 0) writeCustomization(join(dir, '.agent-mut'), 'flow', changes);
  const space = workspace({ dir });
  space.dashboard.setAdmin(true);
  await settle();
  const before = structuredClone(space.store.flow.columns);
  const places = (): Record<string, string> => Object.fromEntries(space.store.specs().map((spec) => [spec.title, spec.column]));
  return { ...space, before, places, placedBefore: places() };
}

const appOf = (surfaces: Surfaces) => surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!;
const component = (surfaces: Surfaces, id: string): Component | undefined => appOf(surfaces).components.find((one) => one.id === id);
type FlowModel = { columns: Array<{ id: string; upOff: string; downOff: string }>; shown: string[]; order: number[]; sortNote: string };
const flowOf = (surfaces: Surfaces): FlowModel => (appOf(surfaces).dataModel as unknown as { flow: FlowModel }).flow;
const linesOf = (surfaces: Surfaces): unknown => (appOf(surfaces).dataModel as unknown as { viewLines?: unknown }).viewLines;

/**
 * Presses a button: its action with the context resolved against the data, in the row of `column` for a row's button.
 * `sent` replaces parts of that context.
 */
async function press(space: Awaited<ReturnType<typeof flowSpace>>, button: string, column?: string, sent: Record<string, unknown> = {}): Promise<void> {
  const view = appOf(space.surfaces);
  const { event } = component(space.surfaces, button)!.action as { event: { name: string; context: Json } };
  const scope = column === undefined ? '' : `/flow/columns/${flowOf(space.surfaces).columns.findIndex((row) => row.id === column)}`;
  await space.act(event.name, { ...(resolveRefs(event.context, view.dataModel, scope) as Record<string, unknown>), ...sent });
  await settle();
}

const ids = (columns: Column[]): string[] => columns.map((column) => column.id);

test('a stored filter hides no column, and Save flow changes no column, setting or place of a spec', async () => {
  const space = await flowSpace(EIGHT, [dataChange(HALF, 'flow_list')]);
  assert.deepEqual(flowOf(space.surfaces).shown, ids(EIGHT));
  assert.deepEqual(flowOf(space.surfaces).order, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(linesOf(space.surfaces), undefined);
  await press(space, 'flow_save_button');
  assert.deepEqual(space.store.flow.columns, space.before);
  assert.deepEqual(space.places(), space.placedBefore);
});

test('stored filters on the agent of a column hide none', async () => {
  for (const op of ['exists', 'empty'] as const) {
    const space = await flowSpace(EIGHT, [dataChange({ filter: { field: 'agent', op } }, 'flow_list')]);
    assert.deepEqual(flowOf(space.surfaces).shown, ids(EIGHT), op);
  }
});

test('a stored limit and sort change nothing that is shown, and Save flow keeps the saved order', async () => {
  for (const view of [{ limit: 2 }, { sort: [{ field: 'title', direction: 'desc' as const }], limit: 3 }]) {
    const space = await flowSpace(EIGHT, [dataChange(view, 'flow_list')]);
    assert.deepEqual(flowOf(space.surfaces).shown, ids(EIGHT));
    await press(space, 'flow_save_button');
    assert.deepEqual(space.store.flow.columns, space.before);
    assert.deepEqual(space.places(), space.placedBefore);
  }
});

test('Add column and Remove with a stored view make only their own change', async () => {
  for (const view of [HALF, { limit: 3 }, { sort: [{ field: 'title', direction: 'desc' as const }] }]) {
    const space = await flowSpace(EIGHT, [dataChange(view, 'flow_list')]);
    space.surfaces.setData(APP_SURFACE, '/flow/newTitle', 'New');
    await press(space, 'flow_add_button');
    // At the end.
    assert.deepEqual(ids(space.store.flow.columns), [...ids(space.before), 'new']);
    assert.deepEqual(space.store.flow.columns.slice(0, -1), space.before);

    await press(space, 'flow_column_remove', 'b');
    assert.deepEqual(space.store.flow.columns.slice(0, -1), space.before.filter((column) => column.id !== 'b'));
    // The fallback column is the first one.
    assert.deepEqual(space.places(), { ...space.placedBefore, 'In B': 'a' });
  }
});

test('↑ and ↓ move a column past the nearest one the request names as shown, else one step', async () => {
  const up = await flowSpace(FOUR, []);
  await press(up, 'flow_column_up', 'd', { shown: ['a', 'd'] });
  assert.deepEqual(ids(up.store.flow.columns), ['d', 'a', 'b', 'c']);
  assert.deepEqual(up.places(), up.placedBefore);

  const down = await flowSpace(FOUR, []);
  await press(down, 'flow_column_down', 'a', { shown: ['a', 'd'] });
  assert.deepEqual(ids(down.store.flow.columns), ['b', 'c', 'd', 'a']);

  // A stored view names nothing: it is one step.
  const plain = await flowSpace(FOUR, [dataChange(titled('A', 'D'), 'flow_list')]);
  await press(plain, 'flow_column_up', 'c');
  assert.deepEqual(ids(plain.store.flow.columns), ['a', 'c', 'b', 'd']);
  await press(plain, 'flow_column_down', 'c');
  assert.deepEqual(ids(plain.store.flow.columns), ['a', 'b', 'c', 'd']);
});

// No rule is about the order itself: a move is saved like any flow, so what refuses a flow refuses the move.
test('↑ and ↓ are refused, and change nothing, when a flow rule forbids the flow', async () => {
  const columns: Column[] = FOUR.map((column) => (column.id === 'b' ? { ...column, agent: 'planner', critics: ['judge'] } : column));
  const space = await flowSpace(columns, [dataChange(titled('A', 'D'), 'flow_list')]);
  // The critic of B is no longer marked as one.
  space.store.saveAgent({ name: 'judge', description: 'Criticizes.', instructions: 'Judge it.', tools: ['read'], dirty: true });
  await settle();
  for (const [button, column] of [['flow_column_up', 'd'], ['flow_column_down', 'a']] as const) {
    space.dashboard.status('');
    await press(space, button, column);
    assert.match((appOf(space.surfaces).dataModel as unknown as { status: string }).status, /is not a critic/);
    assert.deepEqual(space.store.flow.columns, space.before);
    assert.deepEqual(space.places(), space.placedBefore);
  }
});

test('movedColumns has nothing to do without a shown column that way', () => {
  const shown = new Set<unknown>(['b', 'c']);
  assert.equal(movedColumns(FOUR, 'b', -1, shown), undefined);
  assert.equal(movedColumns(FOUR, 'c', 1, shown), undefined);
  assert.equal(movedColumns(FOUR, 'gone', 1), undefined);
});

test('↑ is off on the first column and ↓ on the last, also with a stored sort, which the tab does not show', async () => {
  const sorted = await flowSpace(EIGHT, [dataChange({ sort: [{ field: 'title', direction: 'desc' }] }, 'flow_list')]);
  const off = (prop: 'upOff' | 'downOff'): string[] => flowOf(sorted.surfaces).columns.filter((row) => row[prop] === 'off').map((row) => row.id);
  assert.deepEqual([off('upOff'), off('downOff')], [['a'], ['h']]);
  assert.equal(flowOf(sorted.surfaces).sortNote, '');
  const { markdown } = renderMarkdown(appOf(sorted.surfaces), { tab: 'Flow', actions: true });
  assert.match(markdown, /\[↑ \(disabled\)\]/);
  assert.ok(markdown.indexOf('**Column:** A') < markdown.indexOf('**Column:** H'), 'drawn in the order of the flow');
});

test('a stored view that would hide every column and rule hides none, and saving removes nothing', async () => {
  const space = await flowSpace(EIGHT, [dataChange(titled('none'), 'flow_list'), dataChange(titled('none'), 'flow_rules_list')]);
  assert.deepEqual(flowOf(space.surfaces).shown, ids(EIGHT));
  assert.equal(linesOf(space.surfaces), undefined);
  assert.equal(component(space.surfaces, 'sys_flow_list_view_empty'), undefined);
  await press(space, 'flow_save_button');
  assert.deepEqual(space.store.flow.columns, space.before);
  assert.deepEqual(space.places(), space.placedBefore);
});

test('Save rules keeps the rules of the columns whose rows it is not sent', async () => {
  for (const sent of [['b'], []]) {
    const space = await flowSpace(FOUR, []);
    space.store.setFlow({ ...space.store.flow, rules: { allowedMoves: { a: ['b'] }, requiredConditions: { d: ['all_criteria_checked'] } } }, { dirty: true });
    await settle();
    const rules = structuredClone(space.store.flow.rules);
    const rows = (appOf(space.surfaces).dataModel as unknown as { flow: { rules: Array<{ id: string }> } }).flow.rules;
    await press(space, 'flow_rules_save', undefined, { rows: rows.filter((row) => sent.includes(row.id)) });
    assert.deepEqual(space.store.flow.rules, rules);
  }
});
