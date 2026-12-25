// A view on a list changes only what is shown: the buttons of the Flow tab keep what it hides. Requests are built as
// the browser builds them, from the button's action context and the surface's data.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderMarkdown, resolveRefs, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component, Json } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { movedColumns } from '../src/agents/actions/flow.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { FLOW_SORTED_NOTE } from '../src/agents/views/data.ts';
import type { DataChange, DataView } from '../src/core/dataview.ts';
import type { Column } from '../src/core/flow.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { settle, tempProject, workspace } from './helpers.ts';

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

/** A workspace with `columns`, one spec in each, and the Flow tab customized with `changes`. */
async function flowSpace(columns: Column[], changes: DataChange[]) {
  const dir = tempProject();
  const seed = new Store(dir);
  seed.saveAgent({ name: 'judge', description: 'Criticizes.', instructions: 'Judge it.', tools: ['read'], role: 'critic', dirty: true });
  seed.setFlow({ ...seed.flow, columns }, { dirty: true });
  for (const column of columns) seed.createSpec({ title: `In ${column.title}`, column: column.id });
  if (changes.length > 0) new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('flow', changes);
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
const linesOf = (surfaces: Surfaces): Record<string, string> => (appOf(surfaces).dataModel as unknown as { viewLines: Record<string, string> }).viewLines;

/** Presses a button: its action with the context resolved against the data, in the row of `column` for a row's button. */
async function press(space: Awaited<ReturnType<typeof flowSpace>>, button: string, column?: string): Promise<void> {
  const view = appOf(space.surfaces);
  const { event } = component(space.surfaces, button)!.action as { event: { name: string; context: Json } };
  const scope = column === undefined ? '' : `/flow/columns/${flowOf(space.surfaces).columns.findIndex((row) => row.id === column)}`;
  await space.act(event.name, resolveRefs(event.context, view.dataModel, scope) as Record<string, unknown>);
  await settle();
}

const ids = (columns: Column[]): string[] => columns.map((column) => column.id);

test('Save flow with a filter that hides half of the columns changes no column, setting or place of a spec', async () => {
  const space = await flowSpace(EIGHT, [dataChange(HALF, 'flow_list')]);
  assert.deepEqual(flowOf(space.surfaces).shown, ['b', 'd', 'f', 'g']);
  assert.deepEqual(flowOf(space.surfaces).order, [1, 3, 5, 6]);
  assert.match(linesOf(space.surfaces).flow_list!, /^Showing 4 of 8: /);
  await press(space, 'flow_save_button');
  assert.deepEqual(space.store.flow.columns, space.before);
  assert.deepEqual(space.places(), space.placedBefore);
});

test('"has an agent" hides the columns without one, and the opposite keeps only those', async () => {
  const having = await flowSpace(EIGHT, [dataChange({ filter: { field: 'agent', op: 'exists' } }, 'flow_list')]);
  assert.deepEqual(flowOf(having.surfaces).shown, ['b', 'c', 'g']);
  const without = await flowSpace(EIGHT, [dataChange({ filter: { field: 'agent', op: 'empty' } }, 'flow_list')]);
  assert.deepEqual(flowOf(without.surfaces).shown, ['a', 'd', 'e', 'f', 'h']);
});

test('a limit and a sort keep every column on Save flow, in the saved order', async () => {
  for (const view of [{ limit: 2 }, { sort: [{ field: 'title', direction: 'desc' as const }], limit: 3 }]) {
    const space = await flowSpace(EIGHT, [dataChange(view, 'flow_list')]);
    await press(space, 'flow_save_button');
    assert.deepEqual(space.store.flow.columns, space.before);
    assert.deepEqual(space.places(), space.placedBefore);
  }
});

test('Add column and Remove under a view make only their own change', async () => {
  for (const view of [HALF, { limit: 3 }, { sort: [{ field: 'title', direction: 'desc' as const }] }]) {
    const space = await flowSpace(EIGHT, [dataChange(view, 'flow_list')]);
    space.surfaces.setData(APP_SURFACE, '/flow/newTitle', 'New');
    await press(space, 'flow_add_button');
    // At the end, as with no view; a filter or a limit that hides it keeps it all the same.
    assert.deepEqual(ids(space.store.flow.columns), [...ids(space.before), 'new']);
    assert.deepEqual(space.store.flow.columns.slice(0, -1), space.before);

    await press(space, 'flow_column_remove', 'b');
    assert.deepEqual(space.store.flow.columns.slice(0, -1), space.before.filter((column) => column.id !== 'b'));
    // The fallback column is the first one, hidden or not.
    assert.deepEqual(space.places(), { ...space.placedBefore, 'In B': 'a' });
  }
});

test('↑ and ↓ move a column past the nearest shown one and keep the others in order', async () => {
  const up = await flowSpace(FOUR, [dataChange(titled('A', 'D'), 'flow_list')]);
  await press(up, 'flow_column_up', 'd');
  assert.deepEqual(ids(up.store.flow.columns), ['d', 'a', 'b', 'c']);
  assert.deepEqual(up.places(), up.placedBefore);

  const down = await flowSpace(FOUR, [dataChange(titled('A', 'D'), 'flow_list')]);
  await press(down, 'flow_column_down', 'a');
  assert.deepEqual(ids(down.store.flow.columns), ['b', 'c', 'd', 'a']);

  // With no view it is one step.
  const plain = await flowSpace(FOUR, []);
  await press(plain, 'flow_column_up', 'c');
  assert.deepEqual(ids(plain.store.flow.columns), ['a', 'c', 'b', 'd']);
  await press(plain, 'flow_column_down', 'c');
  assert.deepEqual(ids(plain.store.flow.columns), ['a', 'b', 'c', 'd']);
});

// No rule is about the order itself: a move is saved like any flow, so what refuses a flow refuses the move.
test('↑ and ↓ under a view are refused, and change nothing, when a flow rule forbids the flow', async () => {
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

test('↑ is off on the first shown column, ↓ on the last, and both under a sort, which the tab says', async () => {
  const filtered = await flowSpace(EIGHT, [dataChange(HALF, 'flow_list')]);
  const off = (space: typeof filtered, prop: 'upOff' | 'downOff'): string[] => flowOf(space.surfaces).columns.filter((row) => row[prop] === 'off').map((row) => row.id);
  assert.deepEqual([off(filtered, 'upOff'), off(filtered, 'downOff')], [['b'], ['g']]);
  assert.equal(flowOf(filtered.surfaces).sortNote, '');

  const sorted = await flowSpace(EIGHT, [dataChange({ sort: [{ field: 'title', direction: 'desc' }] }, 'flow_list')]);
  assert.deepEqual([off(sorted, 'upOff'), off(sorted, 'downOff')], [ids(EIGHT), ids(EIGHT)]);
  assert.equal(flowOf(sorted.surfaces).sortNote, FLOW_SORTED_NOTE);
  const { markdown } = renderMarkdown(appOf(sorted.surfaces), { tab: 'Flow', actions: true });
  assert.match(markdown, /\[↑ \(disabled\)\]/);
  assert.ok(markdown.indexOf('**Column:** H') < markdown.indexOf('**Column:** A'), 'drawn in the order of the view');
});

test('a view that hides every column says so, offers Show all, and saving removes nothing', async () => {
  const space = await flowSpace(EIGHT, [dataChange(titled('none'), 'flow_list'), dataChange(titled('none'), 'flow_rules_list')]);
  assert.match(linesOf(space.surfaces).flow_list_empty!, /hides all 8/);
  assert.match(linesOf(space.surfaces).flow_rules_list_empty!, /hides all 8/);
  assert.deepEqual(component(space.surfaces, 'flow_list')!.emptyText, { '@path': '/viewLines/flow_list_empty' });
  assert.ok(component(space.surfaces, 'sys_flow_list_view_button'));
  assert.ok(component(space.surfaces, 'sys_flow_rules_list_view_button'));
  await press(space, 'flow_save_button');
  assert.deepEqual(space.store.flow.columns, space.before);
  assert.deepEqual(space.places(), space.placedBefore);

  await space.act('screens.showAll', { target: 'flow_list' });
  await settle();
  assert.equal(flowOf(space.surfaces).shown.length, 8);
  assert.equal(linesOf(space.surfaces).flow_list_empty, undefined);
});

test('Save rules keeps the rules that a view of the rules list hides', async () => {
  for (const view of [titled('B'), titled('none')]) {
    const space = await flowSpace(FOUR, [dataChange(view, 'flow_rules_list')]);
    space.store.setFlow({ ...space.store.flow, rules: { allowedMoves: { a: ['b'] }, requiredConditions: { d: ['all_criteria_checked'] } } }, { dirty: true });
    await settle();
    assert.match(linesOf(space.surfaces).flow_rules_list!, /^Showing [01] of 4: /);
    const rules = structuredClone(space.store.flow.rules);
    await press(space, 'flow_rules_save');
    assert.deepEqual(space.store.flow.rules, rules);
  }
});

test('a filtered list of saved screens shows the line and Show all, and says when it hides every screen', async () => {
  const dir = tempProject();
  const views = new ViewStore(viewsDir(join(dir, '.agent-mut')));
  views.save({ name: 'Report', source: 'ask', components: [{ id: 'root', component: 'Text', text: 'A screen' }] });
  views.saveCustomization('screens', [dataChange({ filter: { field: 'name', op: 'eq', value: 'none' } }, 'screens_rows')]);
  const { surfaces } = workspace({ dir });
  await settle();
  assert.match(linesOf(surfaces).screens_rows!, /^Showing 0 of 1: /);
  assert.match(linesOf(surfaces).screens_rows_empty!, /hides all 1/);
  assert.ok(component(surfaces, 'sys_screens_rows_view_button'));
  assert.ok(component(surfaces, 'sys_screens_rows_view_empty'));
});
