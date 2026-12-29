// A stored view of the Flow tab is not applied, and a request that names only some columns or rules keeps the others.
// Requests are built as the browser builds them: every column and every rule row, from what the store holds.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { movedColumns } from '../src/agents/actions/flow.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { flowData } from '../src/agents/views/data.ts';
import type { Column } from '../src/core/flow.ts';
import { Store } from '../src/core/store.ts';
import { settle, tempProject, workspace } from './helpers.ts';
import { writeCustomization } from './owner-files.ts';
import { written } from './written.ts';

const dataChange = (view: Record<string, unknown>, target: string) => ({ op: 'data', target, prop: 'children', view });
const titled = (...titles: string[]): Record<string, unknown> => ({ filter: { field: 'title', op: 'in', value: titles } });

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
async function flowSpace(columns: Column[], changes: unknown[]) {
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

type Space = Awaited<ReturnType<typeof flowSpace>>;

const flowTab = (space: Space): string => written(space, APP_SURFACE, { tab: 'Flow', actions: true });
/** The titles of the columns that the Flow tab draws, in its order. */
const drawn = (space: Space): string[] => [...flowTab(space).matchAll(/\*\*Column:\*\* (\w+)/g)].map((match) => match[1]!);

/** Every column as the buttons of the Flow tab send it. */
const columnsSent = (space: Space): unknown[] =>
  space.store.flow.columns.map((column) => ({
    id: column.id,
    title: column.title,
    agentSel: [column.agent ?? 'none'],
    wip: String(column.wipLimit ?? ''),
    closes: column.closes === true,
    criticSel: [...(column.critics ?? [])],
    criticRoundsText: String(column.criticRounds ?? ''),
  }));

/** Presses a button of the columns; `sent` adds to what it sends or replaces parts of it. */
async function press(space: Space, action: string, sent: Record<string, unknown> = {}): Promise<void> {
  await space.act(action, { fromTab: true, columns: columnsSent(space), ...sent });
  await settle();
}

const ids = (columns: Column[]): string[] => columns.map((column) => column.id);
const titles = (columns: Column[]): string[] => columns.map((column) => column.title);

test('a stored filter hides no column, and Save flow changes no column, setting or place of a spec', async () => {
  const space = await flowSpace(EIGHT, [dataChange(HALF, 'flow_list')]);
  assert.deepEqual(drawn(space), titles(EIGHT));
  await press(space, 'flow.save');
  assert.deepEqual(space.store.flow.columns, space.before);
  assert.deepEqual(space.places(), space.placedBefore);
});

test('stored filters on the agent of a column hide none', async () => {
  for (const op of ['exists', 'empty'] as const) {
    const space = await flowSpace(EIGHT, [dataChange({ filter: { field: 'agent', op } }, 'flow_list')]);
    assert.deepEqual(drawn(space), titles(EIGHT), op);
  }
});

test('a stored limit and sort change nothing that is shown, and Save flow keeps the saved order', async () => {
  for (const view of [{ limit: 2 }, { sort: [{ field: 'title', direction: 'desc' as const }], limit: 3 }]) {
    const space = await flowSpace(EIGHT, [dataChange(view, 'flow_list')]);
    assert.deepEqual(drawn(space), titles(EIGHT));
    await press(space, 'flow.save');
    assert.deepEqual(space.store.flow.columns, space.before);
    assert.deepEqual(space.places(), space.placedBefore);
  }
});

test('Add column and Remove with a stored view make only their own change', async () => {
  for (const view of [HALF, { limit: 3 }, { sort: [{ field: 'title', direction: 'desc' as const }] }]) {
    const space = await flowSpace(EIGHT, [dataChange(view, 'flow_list')]);
    await press(space, 'flow.add', { title: 'New' });
    // At the end.
    assert.deepEqual(ids(space.store.flow.columns), [...ids(space.before), 'new']);
    assert.deepEqual(space.store.flow.columns.slice(0, -1), space.before);

    await press(space, 'flow.remove', { id: 'b' });
    assert.deepEqual(space.store.flow.columns.slice(0, -1), space.before.filter((column) => column.id !== 'b'));
    // The fallback column is the first one.
    assert.deepEqual(space.places(), { ...space.placedBefore, 'In B': 'a' });
  }
});

test('↑ and ↓ move a column past the nearest one the request names as shown, else one step', async () => {
  const up = await flowSpace(FOUR, []);
  await press(up, 'flow.up', { id: 'd', shown: ['a', 'd'] });
  assert.deepEqual(ids(up.store.flow.columns), ['d', 'a', 'b', 'c']);
  assert.deepEqual(up.places(), up.placedBefore);

  const down = await flowSpace(FOUR, []);
  await press(down, 'flow.down', { id: 'a', shown: ['a', 'd'] });
  assert.deepEqual(ids(down.store.flow.columns), ['b', 'c', 'd', 'a']);

  // A stored view names nothing: it is one step.
  const plain = await flowSpace(FOUR, [dataChange(titled('A', 'D'), 'flow_list')]);
  await press(plain, 'flow.up', { id: 'c' });
  assert.deepEqual(ids(plain.store.flow.columns), ['a', 'c', 'b', 'd']);
  await press(plain, 'flow.down', { id: 'c' });
  assert.deepEqual(ids(plain.store.flow.columns), ['a', 'b', 'c', 'd']);
});

// No rule is about the order itself: a move is saved like any flow, so what refuses a flow refuses the move.
test('↑ and ↓ are refused, and change nothing, when a flow rule forbids the flow', async () => {
  const columns: Column[] = FOUR.map((column) => (column.id === 'b' ? { ...column, agent: 'planner', critics: ['judge'] } : column));
  const space = await flowSpace(columns, [dataChange(titled('A', 'D'), 'flow_list')]);
  // The critic of B is no longer marked as one.
  space.store.saveAgent({ name: 'judge', description: 'Criticizes.', instructions: 'Judge it.', tools: ['read'], dirty: true });
  await settle();
  for (const [action, id] of [['flow.up', 'd'], ['flow.down', 'a']] as const) {
    space.dashboard.status('');
    await press(space, action, { id });
    assert.match(space.dashboard.held().status ?? '', /is not a critic/);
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
  const markdown = flowTab(sorted);
  assert.deepEqual(drawn(sorted), titles(EIGHT), 'drawn in the order of the flow');
  const at = (text: string): number => markdown.indexOf(text);
  assert.equal(markdown.match(/\[↑ \(disabled\)\]/g)?.length, 1);
  assert.ok(at('[↑ (disabled)]') > at('**Column:** A') && at('[↑ (disabled)]') < at('**Column:** B'), markdown);
  assert.equal(markdown.match(/\[↓ \(disabled\)\]/g)?.length, 1);
  assert.ok(at('[↓ (disabled)]') > at('**Column:** H'), markdown);
});

test('a stored view that would hide every column and rule hides none, and saving removes nothing', async () => {
  const space = await flowSpace(EIGHT, [dataChange(titled('none'), 'flow_list'), dataChange(titled('none'), 'flow_rules_list')]);
  assert.deepEqual(drawn(space), titles(EIGHT));
  for (const column of EIGHT) assert.ok(flowTab(space).includes(`**${column.title}**`), `the rules of ${column.title}`);
  await press(space, 'flow.save');
  assert.deepEqual(space.store.flow.columns, space.before);
  assert.deepEqual(space.places(), space.placedBefore);
});

test('Save rules keeps the rules of the columns whose rows it is not sent', async () => {
  for (const sent of [['b'], []]) {
    const space = await flowSpace(FOUR, []);
    space.store.setFlow({ ...space.store.flow, rules: { allowedMoves: { a: ['b'] }, requiredConditions: { d: ['all_criteria_checked'] } } }, { dirty: true });
    await settle();
    const rules = structuredClone(space.store.flow.rules);
    const rows = (flowData(space.store) as unknown as { rules: Array<{ id: string }> }).rules;
    await space.act('rules.save', { rows: rows.filter((row) => sent.includes(row.id)) });
    await settle();
    assert.deepEqual(space.store.flow.rules, rules);
  }
});
