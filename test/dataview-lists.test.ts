import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import type { LlmRequest } from '../src/agents/llm.ts';
import { agentData, agentFields, flowColumnFields, flowData, screenFields, traceNodeFields, traceView } from '../src/agents/views/data.ts';
import { validateChanges } from '../src/core/customize.ts';
import { FIELDS, applyTreeView, applyView } from '../src/core/dataview.ts';
import type { DataChange, DataView } from '../src/core/dataview.ts';
import { defaultFlow } from '../src/core/flow.ts';
import type { StepEntry } from '../src/core/ledger.ts';
import { DEFAULT_STEPS_FILTER, buildStepsView, stepFields } from '../src/core/stepsView.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import type { ScreenEntry } from '../src/core/views.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { TreeNode } from '../src/langfuse-commands.ts';
import { NoModelLlm, settle, tempProject, workspace } from './helpers.ts';

// Part 2b: the Steps list, the Agents and Flow lists, the Screens list and the trace tree.
const dataChange = (view: DataView, target: string, prop = 'children'): DataChange => ({ op: 'data', target, prop, view });
const step = (agent: string, seconds: number, outcome: StepEntry['outcome'], time: string): StepEntry => ({
  kind: 'step',
  time,
  ended: time,
  seconds,
  spec: 's1',
  title: 'Spec',
  column: 'build',
  agent,
  harness: 'claude',
  attempt: 1,
  outcome,
  modelCalls: 2,
  tokens: { input: 100, output: 20 },
  cost: seconds / 10,
});
const entries = [
  step('a1', 30, 'done', '2026-01-01T10:00:00.000Z'),
  step('a2', 10, 'done', '2026-01-01T11:00:00.000Z'),
  step('a3', 20, 'failed', '2026-01-01T12:00:00.000Z'),
];
const leaf = (label: string, detail = '', children: TreeNode[] = []): TreeNode => ({ id: label, label, detail, children });

const published = (kind: keyof typeof FIELDS, record: Record<string, unknown>): void => {
  assert.ok(FIELDS[kind].length > 0, kind);
  for (const field of FIELDS[kind]) {
    assert.ok(field.meaning.length > 0, `${kind}.${field.name} has a meaning`);
    assert.ok(field.name in record, `${kind}.${field.name}`);
  }
};

test('every published field of a step, an agent, a flow column, a saved screen and a trace node is on a real item', () => {
  published('step', stepFields(entries[0]!));
  published('agent', agentFields(new Store(tempProject()).agents()[0]!));
  published('flowColumn', flowColumnFields(defaultFlow().columns[0]!));
  const saved: ScreenEntry = { id: 'x', name: 'N', source: 'ask', savedAt: '2026-01-01T00:00:00.000Z', components: [] };
  published('screen', screenFields(saved));
  published('traceNode', traceNodeFields(leaf('root'), 0));
});

test('a view filters, sorts and limits the Steps list, and the total and the summary follow it', () => {
  const agents = (view?: DataView): string[] => buildStepsView(entries, DEFAULT_STEPS_FILTER, 50, view).rows.map((row) => row.agent);
  assert.deepEqual(agents().sort(), ['a1', 'a2', 'a3']);
  const view: DataView = { filter: { field: 'outcome', op: 'ne', value: 'failed' }, sort: [{ field: 'seconds', direction: 'asc' }] };
  assert.deepEqual(agents(view), ['a2', 'a1']);
  assert.deepEqual(agents({ ...view, limit: 1 }), ['a2']);
  assert.deepEqual(agents({ sort: [{ field: 'cost', direction: 'desc' }], limit: 2 }), ['a1', 'a3']);
  const shown = buildStepsView(entries, DEFAULT_STEPS_FILTER, 50, view);
  assert.equal(shown.total, 2);
  assert.match(shown.summary, /^2 of /);
});

test('a view filters, sorts and limits the Agents list, the Flow columns and the Screens list', () => {
  const store = new Store(tempProject());
  const named = agentData(store, new Map(), [dataChange({ sort: [{ field: 'name', direction: 'desc' }], limit: 1 }, 'agents_list')]) as Array<{ name: string }>;
  assert.equal(named.length, 1);
  assert.equal(named[0]!.name, store.agents().map((agent) => agent.name).sort().at(-1));
  const closing = store.flow.columns.filter((column) => column.closes).length;
  assert.ok(closing > 0 && closing < store.flow.columns.length);
  const columns = flowData(store, [dataChange({ filter: { field: 'closes', op: 'eq', value: true } }, 'flow_list')]).columns as unknown[];
  assert.equal(columns.length, closing);
  assert.equal((flowData(store).columns as unknown[]).length, store.flow.columns.length);

  const saved = (name: string, source: 'ask' | 'chat', savedAt: string): ScreenEntry => ({ id: name, name, source, savedAt, components: [] });
  const screens = [saved('b', 'ask', '2026-01-02T00:00:00.000Z'), saved('a', 'chat', '2026-01-03T00:00:00.000Z'), saved('c', 'ask', '2026-01-01T00:00:00.000Z')];
  const names = (view: DataView): string[] => applyView(screens.map((entry) => ({ ...screenFields(entry), entry })), view, FIELDS.screen).items.map((item) => item.entry.name);
  assert.deepEqual(names({ filter: { field: 'source', op: 'eq', value: 'the Ask box' }, sort: [{ field: 'name', direction: 'desc' }] }), ['c', 'b']);
  assert.deepEqual(names({ sort: [{ field: 'savedAt', direction: 'desc' }], limit: 1 }), ['a']);
});

const tree = (): TreeNode[] => [
  leaf('root', '', [leaf('agent', '', [leaf('generation', 'x')]), leaf('other'), leaf('zeta', '', [leaf('generation two', 'y')])]),
];
const labels = (nodes: TreeNode[]): unknown[] => nodes.map((node) => (node.children.length === 0 ? node.label : [node.label, labels(node.children)]));
const viewTree = (view: DataView, nodes = tree()): TreeNode[] => applyTreeView(nodes, view, FIELDS.traceNode, traceNodeFields).nodes;

test('a view on a tree keeps the parents of the kept items, sorts among siblings, and the limit counts only matches', () => {
  const match: DataView = { filter: { field: 'label', op: 'contains', value: 'generation' } };
  assert.deepEqual(labels(viewTree(match)), [['root', [['agent', ['generation']], ['zeta', ['generation two']]]]]);
  assert.deepEqual(labels(viewTree({ ...match, sort: [{ field: 'label', direction: 'desc' }] })), [['root', [['zeta', ['generation two']], ['agent', ['generation']]]]]);
  // The limit counts the matching items (one), not the parents kept for them (two).
  assert.deepEqual(labels(viewTree({ ...match, limit: 1 })), [['root', [['agent', ['generation']]]]]);
  assert.deepEqual(labels(viewTree({ filter: { field: 'detail', op: 'eq', value: 'y' } })), [['root', [['zeta', ['generation two']]]]]);
  assert.deepEqual(labels(viewTree({ filter: { field: 'depth', op: 'eq', value: 0 } })), ['root']);
  assert.deepEqual(viewTree({ filter: { field: 'label', op: 'eq', value: 'nothing' } }), []);
  // The input is not changed, and a view of nothing is the tree as it was.
  const original = tree();
  viewTree(match, original);
  assert.deepEqual(original, tree());
  assert.deepEqual(viewTree({}), tree());
  // Two nodes with the same id are both kept: the parents are followed by position in the tree, not by id.
  const twins = [leaf('root', '', [leaf('same', 'p'), leaf('same', 'q', [leaf('child', 'q')])])];
  assert.deepEqual(labels(viewTree({ filter: { field: 'detail', op: 'eq', value: 'q' } }, twins)), [['root', [['same', ['child']]]]]);
  assert.deepEqual(labels(viewTree({ filter: { field: 'label', op: 'eq', value: 'same' } }, twins)), [['root', ['same', 'same']]]);
});

test('traceView gives the viewed nodes for a change on the trace tree, and nothing without one', () => {
  assert.deepEqual(traceView(tree(), []), {});
  const viewed = traceView(tree(), [dataChange({ filter: { field: 'detail', op: 'eq', value: 'x' } }, 'trace_nodes', 'nodes')]) as { view: { nodes: TreeNode[] } };
  assert.deepEqual(labels(viewed.view.nodes), [['root', [['agent', ['generation']]]]]);
});

test('a view with a field the kind of item does not publish is refused with a reason', () => {
  const refused = (change: DataChange): string => validateChanges([change])[0] ?? '';
  const unknown: DataView = { filter: { field: 'color', op: 'eq', value: 'red' } };
  assert.match(refused(dataChange(unknown, 'steps_rows')), /unknown field "color" \(use: time, agent, spec/);
  assert.match(refused(dataChange({ sort: [{ field: 'color', direction: 'asc' }] }, 'agents_list')), /unknown field "color"/);
  assert.match(refused(dataChange(unknown, 'flow_list')), /unknown field "color"/);
  assert.match(refused(dataChange(unknown, 'screens_rows')), /unknown field "color"/);
  assert.match(refused(dataChange(unknown, 'trace_nodes', 'nodes')), /unknown field "color" \(use: label, detail, depth, childCount\)/);
  // A field of another kind is unknown too: a step has no `label`.
  assert.match(refused(dataChange({ filter: { field: 'label', op: 'eq', value: 'x' } }, 'steps_rows')), /unknown field "label"/);
  assert.deepEqual(validateChanges([dataChange({ filter: { field: 'outcome', op: 'eq', value: 'done' } }, 'steps_rows'), dataChange({ limit: 3 }, 'trace_nodes', 'nodes')]), []);
  assert.match(refused(dataChange({}, 'trace_nodes', 'children')), /shows its data through "nodes"/);
});

type StepsData = { steps: { rows: Array<{ agent: string }> }; viewLines: Record<string, string> };
const stepsOf = (data: unknown): StepsData => data as StepsData;

test('a view on the Steps list stays applied on every data update, with no model call, and changes no spec', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const spec = seed.createSpec({ title: 'A' });
  for (const entry of entries) seed.appendStep(entry);
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('steps', [
    dataChange({ filter: { field: 'outcome', op: 'ne', value: 'failed' }, sort: [{ field: 'seconds', direction: 'asc' }] }, 'steps_rows'),
  ]);
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces } = workspace({ dir, llm: model });
  const before = JSON.stringify(store.specs());
  assert.deepEqual(stepsOf(surfaces.data(APP_SURFACE)).steps.rows.map((row) => row.agent), ['a2', 'a1']);
  assert.match(stepsOf(surfaces.data(APP_SURFACE)).viewLines.steps_rows!, /^Showing 2 of 3: outcome is not failed, sorted by seconds/);

  // A new step arrives: the view is applied again, newest data included.
  store.appendStep(step('a4', 5, 'done', '2026-01-01T13:00:00.000Z'));
  await settle();
  assert.deepEqual(stepsOf(surfaces.data(APP_SURFACE)).steps.rows.map((row) => row.agent), ['a4', 'a2', 'a1']);
  assert.match(stepsOf(surfaces.data(APP_SURFACE)).viewLines.steps_rows!, /^Showing 3 of 4/);
  assert.equal(model.calls, 0);
  assert.equal(JSON.stringify(store.specs()), before);
  assert.equal(store.getSpec(spec.id)!.title, 'A');
});

class RecordingLlm extends NoModelLlm {
  system = '';
  override async json(request: LlmRequest): Promise<unknown> {
    this.calls++;
    this.system = request.system;
    return { changes: [], reason: 'nothing to change' };
  }
}

test('the Customize request lists the new targets and their fields, and stays small', async () => {
  const model = new RecordingLlm();
  const { act } = workspace({ dir: tempProject(), llm: model });
  await act('screens.preview', { screen: 'steps', request: 'show the 10 newest steps' });
  assert.equal(model.calls, 1);
  const lines = model.system.split('\n');
  for (const [target, kind] of [['steps_rows', 'step'], ['agents_list', 'agent'], ['flow_list', 'flowColumn'], ['screens_rows', 'screen'], ['trace_nodes', 'traceNode']] as const) {
    const line = lines.find((one) => one.includes(`Component "${target}"`));
    assert.ok(line, target);
    for (const field of FIELDS[kind]) assert.ok(line.includes(`${field.name} (${field.type}: ${field.meaning})`), `${target}.${field.name}`);
  }
  assert.match(lines.find((one) => one.includes('"trace_nodes"'))!, /a tree: a kept item keeps its parents/);
  assert.ok(model.system.length < 12000, `the request is ${model.system.length} characters`);
});

const screenComponents: Component[] = [
  { id: 'root', component: 'Column', children: ['heading'] },
  { id: 'heading', component: 'Text', text: 'A screen', variant: 'h3' },
];

test('a view on the Screens list is applied by the workspace to the saved screens, with no model call', async () => {
  const dir = tempProject();
  const views = new ViewStore(viewsDir(join(dir, '.agent-mut')));
  for (const [name, source] of [['Review table', 'chat'], ['Backlog report', 'ask'], ['Done table', 'ask']] as const) views.save({ name, source, components: screenComponents });
  views.saveCustomization('screens', [dataChange({ filter: { field: 'source', op: 'eq', value: 'the Ask box' }, sort: [{ field: 'name', direction: 'desc' }] }, 'screens_rows')]);
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const { surfaces } = workspace({ dir, llm: model });
  await settle();
  const names = (): string[] => (surfaces.data(APP_SURFACE) as { screens: { rows: Array<{ name: string }> } }).screens.rows.map((row) => row.name);
  assert.deepEqual(names(), ['Done table', 'Backlog report']);
  assert.equal(model.calls, 0);
});
