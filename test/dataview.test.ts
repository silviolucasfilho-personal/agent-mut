import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { customizedText, previewText } from '../src/agents/views/custom.ts';
import type { Change } from '../src/core/customize.ts';
import { activityFields, specFieldsOf } from '../src/agents/views/data.ts';
import { applyChanges, describeChange, validateChanges } from '../src/core/customize.ts';
import { FIELDS, MAX_CONDITIONS, applyGraphView, applyView, describeView } from '../src/core/dataview.ts';
import type { DataChange, DataView, Filter } from '../src/core/dataview.ts';
import { defaultFlow } from '../src/core/flow.ts';
import { dependencyGraph } from '../src/core/select.ts';
import { Store } from '../src/core/store.ts';
import type { Spec } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { NoModelLlm, settle, tempProject, workspace } from './helpers.ts';

const spec = (id: string, dependencies?: string[]): Spec => ({ id, title: `Spec ${id}`, body: '', column: 'plan', dirty: false, updatedAt: '2025-01-01T00:00:00.000Z', pendingComments: [], dependencies });
const graphOf = (specs: Spec[]) => dependencyGraph(specs, defaultFlow());
const fields = FIELDS.graphNode;
const items = [
  { id: 's1', title: 'Alpha', n: 3, ok: true, note: 'x' },
  { id: 's2', title: 'beta', n: 1, ok: false, note: '' },
  { id: 's3', title: 'Gamma', n: 2, ok: true },
];
const itemFields = [
  { name: 'id', type: 'text' as const, meaning: '' },
  { name: 'title', type: 'text' as const, meaning: '' },
  { name: 'n', type: 'number' as const, meaning: '' },
  { name: 'ok', type: 'boolean' as const, meaning: '' },
  { name: 'note', type: 'text' as const, meaning: '' },
];
const ids = (view: DataView): string[] => applyView(items, view, itemFields).items.map((item) => item.id);
const dataChange = (view: DataView, target = 'dependencies_graph', prop = 'nodes'): DataChange => ({ op: 'data', target, prop, view });
const hasDependency: Filter = { any: [{ field: 'dependencyCount', op: 'gt', value: 0 }, { field: 'dependentCount', op: 'gt', value: 0 }] };

test('graph nodes count their dependencies and dependents, and every registry field is on a real node', () => {
  const { nodes } = graphOf([spec('s1', ['s2', 's9']), spec('s2'), spec('s3', ['s2'])]);
  const count = (id: string) => nodes.find((node) => node.id === id)!;
  assert.deepEqual([count('s1').dependencyCount, count('s1').dependentCount], [2, 0]);
  assert.deepEqual([count('s2').dependencyCount, count('s2').dependentCount], [0, 2]);
  assert.deepEqual([count('s9').dependencyCount, count('s9').dependentCount], [0, 1]);
  for (const field of fields) assert.ok(field.name in count('s1'), field.name);
});

test('applyView filters with all the operators, all / any / not', () => {
  assert.deepEqual(ids({ filter: { field: 'title', op: 'eq', value: 'Alpha' } }), ['s1']);
  assert.deepEqual(ids({ filter: { field: 'title', op: 'ne', value: 'Alpha' } }), ['s2', 's3']);
  assert.deepEqual(ids({ filter: { field: 'id', op: 'in', value: ['s1', 's3'] } }), ['s1', 's3']);
  assert.deepEqual(ids({ filter: { field: 'title', op: 'contains', value: 'A' } }), ['s1', 's2', 's3']);
  assert.deepEqual(ids({ filter: { field: 'title', op: 'contains', value: 'gam' } }), ['s3']);
  assert.deepEqual(ids({ filter: { field: 'n', op: 'gt', value: 1 } }), ['s1', 's3']);
  assert.deepEqual(ids({ filter: { field: 'n', op: 'gte', value: 2 } }), ['s1', 's3']);
  assert.deepEqual(ids({ filter: { field: 'n', op: 'lt', value: 3 } }), ['s2', 's3']);
  assert.deepEqual(ids({ filter: { field: 'n', op: 'lte', value: 1 } }), ['s2']);
  // `note` is filled on s1, an empty text on s2 and missing on s3: an empty text is no value.
  assert.deepEqual(ids({ filter: { field: 'note', op: 'exists' } }), ['s1']);
  assert.deepEqual(ids({ filter: { field: 'note', op: 'empty' } }), ['s2', 's3']);
  assert.deepEqual(ids({ filter: { not: { field: 'note', op: 'exists' } } }), ['s2', 's3']);
  assert.deepEqual(ids({ filter: { all: [{ field: 'ok', op: 'eq', value: true }, { field: 'n', op: 'gt', value: 2 }] } }), ['s1']);
  assert.deepEqual(ids({ filter: { any: [{ field: 'n', op: 'eq', value: 1 }, { field: 'n', op: 'eq', value: 2 }] } }), ['s2', 's3']);
  assert.deepEqual(ids({ filter: { not: { field: 'ok', op: 'eq', value: true } } }), ['s2']);
});

test('applyView sorts by several fields in order, then limits; the input is not changed', () => {
  assert.deepEqual(ids({ sort: [{ field: 'n', direction: 'desc' }] }), ['s1', 's3', 's2']);
  assert.deepEqual(ids({ sort: [{ field: 'ok', direction: 'desc' }, { field: 'n', direction: 'asc' }] }), ['s3', 's1', 's2']);
  assert.deepEqual(ids({ sort: [{ field: 'n', direction: 'desc' }], limit: 2 }), ['s1', 's3']);
  assert.deepEqual(ids({ filter: { field: 'ok', op: 'eq', value: true }, sort: [{ field: 'n', direction: 'asc' }], limit: 1 }), ['s3']);
  assert.deepEqual(items.map((item) => item.id), ['s1', 's2', 's3']);
});

test('applyView skips a condition or a sort on a field that is gone, and counts it', () => {
  const result = applyView(items, { filter: { all: [{ field: 'gone', op: 'eq', value: 1 }, { field: 'n', op: 'gt', value: 2 }] }, sort: [{ field: 'gone2', direction: 'asc' }] }, itemFields);
  assert.deepEqual(result.items.map((item) => item.id), ['s1']);
  assert.equal(result.skipped, 2);
  assert.deepEqual(applyView(items, { filter: { field: 'gone', op: 'eq', value: 1 } }, itemFields), { items, skipped: 1 });
});

test('the owner\'s example: only specs with a dependency or a dependent, and the arrows between them', () => {
  const graph = graphOf([spec('s1', ['s2']), spec('s2'), spec('s3'), spec('s4', ['s2'])]);
  const shown = applyGraphView(graph, { filter: hasDependency });
  assert.deepEqual(shown.nodes.map((node) => node.id), ['s1', 's2', 's4']);
  assert.deepEqual(shown.edges.map((edge) => `${edge.from}>${edge.to}`), ['s1>s2', 's4>s2']);
  assert.equal(graph.nodes.length, 4);
});

test('a filter drops the edges that lose an end, and withNeighbors keeps the specs one step away', () => {
  const graph = graphOf([spec('s1', ['s2']), spec('s2', ['s3']), spec('s3'), spec('s4')]);
  const view: DataView = { filter: { field: 'id', op: 'eq', value: 's2' } };
  const alone = applyGraphView(graph, view);
  assert.deepEqual(alone.nodes.map((node) => node.id), ['s2']);
  assert.deepEqual(alone.edges, []);
  const near = applyGraphView(graph, { ...view, withNeighbors: true });
  assert.deepEqual(near.nodes.map((node) => node.id).sort(), ['s1', 's2', 's3']);
  assert.equal(near.edges.length, 2);
});

test('withNeighbors goes one step only, whatever the order of the edges', () => {
  // A chain s1 > s2 > s3 > s4: only s1 matches, so only s2 joins it.
  const graph = graphOf([spec('s1', ['s2']), spec('s2', ['s3']), spec('s3', ['s4']), spec('s4')]);
  const view: DataView = { filter: { field: 'id', op: 'eq', value: 's1' }, withNeighbors: true };
  for (const edges of [graph.edges, [...graph.edges].reverse()]) {
    const near = applyGraphView({ nodes: graph.nodes, edges }, view);
    assert.deepEqual(near.nodes.map((node) => node.id).sort(), ['s1', 's2']);
    assert.deepEqual(near.edges.map((edge) => `${edge.from}>${edge.to}`), ['s1>s2']);
  }
  // From the other end of the chain: s4 matches, so only s3 joins it.
  const end = applyGraphView(graph, { filter: { field: 'id', op: 'eq', value: 's4' }, withNeighbors: true });
  assert.deepEqual(end.nodes.map((node) => node.id).sort(), ['s3', 's4']);
});

test('validateChanges refuses unknown fields and operators, a big limit, deep or big filters, and targets that cannot show a view', () => {
  const refused = (change: unknown): string => validateChanges([change])[0] ?? '';
  assert.deepEqual(validateChanges([dataChange({ filter: hasDependency, sort: [{ field: 'title', direction: 'asc' }], limit: 10, withNeighbors: true })]), []);
  assert.match(refused(dataChange({ filter: { field: 'color', op: 'eq', value: 'red' } })), /unknown field "color"/);
  assert.match(refused(dataChange({ sort: [{ field: 'color', direction: 'asc' }] })), /unknown field "color"/);
  assert.match(refused(dataChange({ filter: { field: 'title', op: 'matches', value: '.*' } as never })), /unknown operator "matches"/);
  assert.match(refused(dataChange({ limit: 501 })), /limit must be/);
  assert.match(refused(dataChange({ limit: 1.5 })), /limit must be/);
  assert.match(refused(dataChange({ filter: { field: 'title', op: 'gt', value: 'a' } })), /number and date/);
  assert.match(refused(dataChange({ filter: { field: 'cycle', op: 'contains', value: 'a' } })), /contains/);
  assert.match(refused(dataChange({ filter: { field: 'dependencyCount', op: 'eq', value: 'two' } })), /number value/);
  assert.match(refused(dataChange({ filter: { not: { not: { not: { not: { not: { field: 'cycle', op: 'eq', value: true } } } } } } })), /nested deeper/);
  const many: Filter = { any: Array.from({ length: MAX_CONDITIONS + 1 }, () => ({ field: 'cycle', op: 'eq' as const, value: true })) };
  assert.match(refused(dataChange({ filter: many })), /more than/);
  assert.match(refused(dataChange({}, 'board_column_plan', 'cards')), /shows its data through "children"/);
  assert.match(refused(dataChange({}, 'flow_tab', 'children')), /cannot show a data view/);
  assert.deepEqual(validateChanges([dataChange({ sort: [{ field: 'cost', direction: 'desc' }] }, 'board_column_plan', 'children')]), []);
  assert.match(refused(dataChange({ filter: { field: 'color', op: 'eq', value: 'red' } }, 'archived_list', 'children')), /unknown field "color"/);
  assert.match(refused(dataChange({ sort: [{ field: 'color', direction: 'asc' }] }, 'activity_list', 'children')), /unknown field "color"/);
  assert.match(refused(dataChange({}, 'dependencies_graph', 'edges')), /shows its data through "nodes"/);
  // A stored view whose field is gone is accepted, to be skipped when applied.
  assert.deepEqual(validateChanges([dataChange({ filter: { field: 'color', op: 'eq', value: 'red' } })], true), []);
});

// The end to end part: a workspace with specs that depend on each other, and a model that answers the Customize request.
const appOf = (surfaces: Surfaces): Component[] => surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!.components;
const graphComponent = (surfaces: Surfaces): Component => appOf(surfaces).find((component) => component.id === 'dependencies_graph')!;
const shownNodes = (surfaces: Surfaces): string[] => {
  const path = (graphComponent(surfaces).nodes as { '@path': string })['@path'];
  const graph = (surfaces.data(APP_SURFACE) as { graph: { nodes: Array<{ id: string }>; view?: { nodes: Array<{ id: string }> } } }).graph;
  return (path === '/graph/view/nodes' ? graph.view!.nodes : graph.nodes).map((node) => node.id);
};
const customFile = (dir: string): string => join(dir, '.agent-mut', 'views', 'custom', 'dependencies.json');

class ViewLlm extends NoModelLlm {
  answer: unknown = { changes: [dataChange({ filter: hasDependency })] };
  override async json(): Promise<unknown> {
    this.calls++;
    return this.answer;
  }
}

test('"show only issues with dependency": the preview shows the filtered graph, Save stores it, a restart and a new dependency need no model', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const [a, b, c] = ['A', 'B', 'C'].map((title) => seed.createSpec({ title }));
  seed.saveSpec({ ...b!, dependencies: [a!.id] });
  const model = new ViewLlm();
  const { store, surfaces, act } = workspace({ dir, llm: model });
  assert.deepEqual(shownNodes(surfaces), [a!.id, b!.id, c!.id]);

  await act('screens.preview', { screen: 'dependencies', request: 'show only issues with dependency' });
  assert.equal(model.calls, 1);
  assert.deepEqual(shownNodes(surfaces), [a!.id, b!.id]);
  assert.equal(existsSync(customFile(dir)), false);
  await act('screens.apply', { screen: 'dependencies' });
  assert.equal(JSON.parse(readFileSync(customFile(dir), 'utf8')).changes[0].op, 'data');
  assert.deepEqual(shownNodes(surfaces), [a!.id, b!.id]);
  assert.equal(model.calls, 1);

  // A new dependency on another spec makes it appear on the next update, with no model call.
  store.saveSpec({ ...store.getSpec(c!.id)!, dependencies: [b!.id] });
  await settle();
  assert.deepEqual(shownNodes(surfaces), [a!.id, b!.id, c!.id]);
  assert.equal(model.calls, 1);
  // The full graph stays where it is for every other component.
  assert.equal((surfaces.data(APP_SURFACE) as { graph: { nodes: unknown[] } }).graph.nodes.length, 3);

  // A restart shows the view with no model call.
  const reopen = new NoModelLlm(() => assert.fail('the model was called'));
  const again = workspace({ dir, llm: reopen });
  assert.deepEqual(shownNodes(again.surfaces), [a!.id, b!.id, c!.id]);
  assert.equal(reopen.calls, 0);
});

// Part 2: the Board's columns, the Archived list and the Activity list.
type AppData = { board: Record<string, Array<{ id: string }>>; counts: Record<string, string>; archived: Array<{ id: string }>; log: { rows: Array<{ line: string }> }; status: string };
const appData = (surfaces: Surfaces): AppData => surfaces.data(APP_SURFACE) as unknown as AppData;
const storeView = (dir: string, screen: string, changes: DataChange[]): void => new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization(screen, changes);
const noModel = (): NoModelLlm => new NoModelLlm(() => assert.fail('the model was called'));

test('every published field of a spec and of an activity entry is on a real item', () => {
  const store = new Store(tempProject());
  const record = specFieldsOf(store)(store.createSpec({ title: 'A' }));
  for (const field of FIELDS.spec) assert.ok(field.name in record, field.name);
  const entry = activityFields({ time: '2025-01-01T00:00:00.000Z', agent: 'a', message: 'm', traceId: 't' });
  for (const field of FIELDS.activity) assert.ok(field.name in entry, field.name);
  assert.equal(entry.kind, 'step');
});

test('spec fields count dependencies and dependents, and read the cost of its steps', () => {
  const store = new Store(tempProject());
  const [a, b] = ['A', 'B'].map((title) => store.createSpec({ title }));
  store.saveSpec({ ...b!, dependencies: [a!.id] });
  const fieldsOf = specFieldsOf(store);
  assert.deepEqual([fieldsOf(store.getSpec(a!.id)!).dependentCount, fieldsOf(store.getSpec(a!.id)!).dependencyCount], [1, 0]);
  assert.deepEqual([fieldsOf(store.getSpec(b!.id)!).dependentCount, fieldsOf(store.getSpec(b!.id)!).dependencyCount], [0, 1]);
  assert.equal(fieldsOf(a!).cost, undefined);
});

test('a view on a Board column filters and sorts its cards, the count says N of M shown, and the limit counts all', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const [a, b, c, d, e] = ['A', 'B', 'C', 'D', 'E'].map((title) => seed.createSpec({ title, column: 'build' }));
  const review = seed.createSpec({ title: 'R', column: 'review' });
  // The filter removes the first card (the one at position 0 in the full column).
  storeView(dir, 'board', [dataChange({ filter: { field: 'title', op: 'ne', value: 'A' }, sort: [{ field: 'title', direction: 'desc' }] }, 'board_column_build', 'children')]);
  const { store, surfaces, act } = workspace({ dir, llm: noModel() });
  const cards = (column: string): string[] => appData(surfaces).board[column]!.map((card) => card.id);
  assert.deepEqual(cards('build'), [e, d, c, b].map((one) => one!.id));
  assert.equal(appData(surfaces).counts.build, '4 of 5 shown · limit 5/3');
  // The other columns are as they were.
  assert.deepEqual(cards('review'), [review.id]);
  assert.equal(appData(surfaces).counts.review, '1');

  // A drag from the filtered column moves the real spec, not the card at a position.
  await act('spec.move', { card: e!.id, column: 'review' });
  await settle();
  assert.equal(store.getSpec(e!.id)!.column, 'review');
  assert.equal(store.getSpec(a!.id)!.column, 'build');
  assert.deepEqual(cards('build'), [d, c, b].map((one) => one!.id));
  assert.equal(appData(surfaces).counts.build, '3 of 4 shown · limit 4/3');

  // The limit is judged on the whole column (4 of 3), not on what the view shows.
  await act('spec.move', { card: review.id, column: 'build' });
  assert.match(appData(surfaces).status, /already holds its limit of 3/);
  assert.equal(store.getSpec(review.id)!.column, 'review');

  // Opening a spec from a filtered list opens that spec.
  await act('spec.open', { id: d!.id });
  assert.equal(store.getSpec(d!.id)!.title, 'D');
});

test('a drop inside a sorted column is refused with a message, a drop inside a filtered one is not', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const [a, b] = ['A', 'B'].map((title) => seed.createSpec({ title, column: 'review' }));
  storeView(dir, 'board', [dataChange({ sort: [{ field: 'title', direction: 'desc' }] }, 'board_column_review', 'children'), dataChange({ filter: { field: 'title', op: 'eq', value: 'A' } }, 'board_column_backlog', 'children')]);
  const { store, surfaces, dashboard, act } = workspace({ dir, llm: noModel() });
  await act('spec.move', { card: a!.id, column: 'review' });
  assert.match(appData(surfaces).status, /fixed by its view/);
  assert.equal(store.getSpec(a!.id)!.column, 'review');
  // Another column still takes the card.
  await act('spec.move', { card: b!.id, column: 'done' });
  assert.equal(store.getSpec(b!.id)!.column, 'done');
  await act('spec.move', { card: a!.id, column: 'backlog' });
  assert.equal(store.getSpec(a!.id)!.column, 'backlog');
  dashboard.status('Ready.');
  await act('spec.move', { card: a!.id, column: 'backlog' });
  assert.doesNotMatch(appData(surfaces).status, /fixed by its view/);
});

test('views on the Archived and Activity lists filter and sort them, and a new item shows with no model call', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  for (const title of ['A', 'B', 'C']) seed.archiveSpec(seed.createSpec({ title }).id);
  seed.log('alpha', 'first');
  seed.log('beta', 'second');
  seed.log('alpha', 'third');
  storeView(dir, 'archived', [dataChange({ filter: { field: 'title', op: 'ne', value: 'B' }, sort: [{ field: 'title', direction: 'desc' }] }, 'archived_list', 'children')]);
  storeView(dir, 'activity', [dataChange({ filter: { field: 'agent', op: 'eq', value: 'alpha' } }, 'activity_list', 'children')]);
  const model = noModel();
  const { store, surfaces } = workspace({ dir, llm: model });
  const titles = (): string[] => appData(surfaces).archived.map((item) => store.getSpec(item.id)!.title);
  assert.deepEqual(titles(), ['C', 'A']);
  assert.equal(appData(surfaces).log.rows.length, 2);
  assert.ok(appData(surfaces).log.rows.every((row) => row.line.includes('**alpha**')));

  store.archiveSpec(store.createSpec({ title: 'D' }).id);
  store.log('alpha', 'fourth');
  store.log('beta', 'fifth');
  await settle();
  assert.deepEqual(titles(), ['D', 'C', 'A']);
  assert.equal(appData(surfaces).log.rows.length, 3);
  assert.equal(model.calls, 0);
});

test('hide, set and add work inside the template of a list', () => {
  const components: Component[] = [
    { id: 'root', component: 'Column', children: ['list'] },
    { id: 'list', component: 'List', children: { path: '/rows', componentId: 'row' } },
    { id: 'row', component: 'Row', children: ['name', 'extra'] },
    { id: 'name', component: 'Text', text: { '@path': 'title' } },
    { id: 'extra', component: 'Text', text: 'extra' },
  ];
  const result = applyChanges(
    components,
    [
      { op: 'hide', target: 'extra' },
      { op: 'set', target: 'name', props: { variant: 'caption' } },
      { op: 'add', parent: 'row', index: 1, components: [{ id: 'user_note', component: 'Text', text: 'note' }] },
    ],
    'root',
  );
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.components.find((component) => component.id === 'row')!.children, ['name', 'user_note']);
  assert.equal(result.components.find((component) => component.id === 'name')!.variant, 'caption');
});

test('a refused data change previews nothing, and a stored view with a gone field is skipped with the mark saying so', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const [a, b] = ['A', 'B'].map((title) => seed.createSpec({ title }));
  const model = new ViewLlm();
  model.answer = { changes: [dataChange({ filter: { field: 'color', op: 'eq', value: 'red' } })] };
  const { surfaces, act } = workspace({ dir, llm: model });
  await act('screens.preview', { screen: 'dependencies', request: 'only red' });
  assert.equal(appOf(surfaces).find((component) => component.id === 'sys_dependencies_customize_banner'), undefined);
  assert.equal(graphComponent(surfaces).nodes && (graphComponent(surfaces).nodes as { '@path': string })['@path'], '/graph/nodes');
  model.answer = { changes: [dataChange({}, 'board_column_plan', 'cards')] };
  await act('screens.preview', { screen: 'dependencies', request: 'cards' });
  assert.equal(appOf(surfaces).find((component) => component.id === 'sys_dependencies_customize_banner'), undefined);

  // A file written by an older version, with a field that no longer exists.
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('dependencies', [dataChange({ filter: { field: 'color', op: 'eq', value: 'red' } })]);
  const stored = workspace({ dir, llm: new NoModelLlm() });
  assert.deepEqual(shownNodes(stored.surfaces), [a!.id, b!.id]);
  const mark = appOf(stored.surfaces).find((component) => component.id === 'sys_dependencies_mark_text');
  assert.equal(mark?.text, customizedText(0, 1));
});

// Part 3: the line in words, Show all and the preview banner.
const linesOf = (surfaces: Surfaces): Record<string, string> => (surfaces.data(APP_SURFACE) as unknown as { viewLines: Record<string, string> }).viewLines;
const textOfComponent = (surfaces: Surfaces, id: string): unknown => appOf(surfaces).find((component) => component.id === id)?.text;
const DEPENDS = 'dependency count is more than 0 or dependent count is more than 0';

test('describeView says the filter, the sort in order with direction, the limit and the neighbors', () => {
  assert.equal(describeView({ filter: { field: 'dependencyCount', op: 'gt', value: 0 }, sort: [{ field: 'title', direction: 'asc' }] }), 'dependency count is more than 0, sorted by title');
  assert.equal(describeView({ filter: hasDependency }), DEPENDS);
  assert.equal(describeView({ sort: [{ field: 'cost', direction: 'desc' }, { field: 'title', direction: 'asc' }], limit: 10 }), 'sorted by cost descending, then title, first 10');
  assert.equal(
    describeView({ filter: { all: [{ field: 'inCycle', op: 'eq', value: false }, { any: [{ field: 'column', op: 'in', value: ['Review', 'Done'] }, { not: { field: 'issue', op: 'empty' } }] }] }, withNeighbors: true }),
    'not in cycle and (column is one of Review, Done or not (issue is empty)), with the specs next to them',
  );
  assert.equal(describeView({}), 'no filter');
});

test('the preview banner lists each change in words, data changes included', () => {
  const changes: Change[] = [{ op: 'hide', target: 'dependencies_help' }, dataChange({ filter: hasDependency }), { op: 'set', target: 'x', props: { text: 'Hi' } }];
  // One line for each change (the banner's card shows them under its heading); a data change in the words of its list's line.
  assert.deepEqual(changes.map((change) => describeChange(change)), ['Hidden: dependencies help', `Shown differently: dependencies graph: ${DEPENDS}`, 'Set: x, text to "Hi"']);
  assert.equal(previewText(0), 'Preview, not saved');
  assert.equal(previewText(1), 'Preview, not saved · 1 change could not be applied');
});

test('the line shows N of M and the view in words; Show all shows the full data, stores nothing, and Back to the view restores it', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const [a, b, c] = ['A', 'B', 'C'].map((title) => seed.createSpec({ title }));
  seed.saveSpec({ ...b!, dependencies: [a!.id] });
  const model = new ViewLlm();
  const { surfaces, act } = workspace({ dir, llm: model });
  // No view: no line.
  assert.equal(textOfComponent(surfaces, 'sys_dependencies_graph_view_text'), undefined);

  await act('screens.preview', { screen: 'dependencies', request: 'only with dependency' });
  assert.deepEqual(linesOf(surfaces), { dependencies_graph: `Showing 2 of 3: ${DEPENDS}` });
  assert.deepEqual(textOfComponent(surfaces, 'sys_dependencies_graph_view_text'), { '@path': '/viewLines/dependencies_graph' });
  assert.equal(textOfComponent(surfaces, 'sys_dependencies_customize_banner'), 'Preview, not saved');
  assert.equal(textOfComponent(surfaces, 'sys_dependencies_customize_line_1'), `Shown differently: the dependency graph: ${DEPENDS}`);
  await act('screens.apply', { screen: 'dependencies' });
  const stored = readFileSync(customFile(dir), 'utf8');
  assert.deepEqual(shownNodes(surfaces), [a!.id, b!.id]);

  await act('screens.showAll', { target: 'dependencies_graph' });
  assert.deepEqual(shownNodes(surfaces), [a!.id, b!.id, c!.id]);
  assert.equal(linesOf(surfaces).dependencies_graph, `Showing all 3 (not applied: ${DEPENDS})`);
  assert.equal(textOfComponent(surfaces, 'sys_dependencies_graph_view_label'), 'Back to the view');
  assert.equal(readFileSync(customFile(dir), 'utf8'), stored);
  assert.equal(model.calls, 1);

  await act('screens.showView', { target: 'dependencies_graph' });
  assert.deepEqual(shownNodes(surfaces), [a!.id, b!.id]);
  assert.equal(linesOf(surfaces).dependencies_graph, `Showing 2 of 3: ${DEPENDS}`);
  assert.equal(textOfComponent(surfaces, 'sys_dependencies_graph_view_label'), 'Show all');

  // A reload (a new dashboard) shows the view again, not all.
  await act('screens.showAll', { target: 'dependencies_graph' });
  const again = workspace({ dir, llm: noModel() });
  assert.deepEqual(shownNodes(again.surfaces), [a!.id, b!.id]);
  assert.equal(textOfComponent(again.surfaces, 'sys_dependencies_graph_view_label'), 'Show all');
  // A list with no view is refused: the status says so, as for every refused action.
  await act('screens.showAll', { target: 'nowhere' });
  assert.match((surfaces.data(APP_SURFACE) as { status: string }).status, /no view to show all of/);
});
