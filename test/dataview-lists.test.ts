import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import type { LlmRequest } from '../src/agents/llm.ts';
import { agentData, agentFields, flowColumnFields, flowData, flowRuleFields, historyRowFields, screenFields, traceNodeFields, traceRowFields, traceView } from '../src/agents/views/data.ts';
import { insightsSectionFields } from '../src/agents/views/insights.ts';
import type { InsightsSection } from '../src/agents/views/insights.ts';
import { validateChanges } from '../src/core/customize.ts';
import { FIELDS, applyTreeView, applyView, dataTarget } from '../src/core/dataview.ts';
import type { DataChange, DataView } from '../src/core/dataview.ts';
import { defaultFlow } from '../src/core/flow.ts';
import type { StepEntry } from '../src/core/ledger.ts';
import { DEFAULT_STEPS_FILTER, buildStepsView, stepFields } from '../src/core/stepsView.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import type { ScreenEntry } from '../src/core/views.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { TreeNode } from '../src/langfuse-commands.ts';
import type { Observation } from '../src/langfuse-read.ts';
import { createApp } from '../src/server.ts';
import { historyRow } from '../src/core/specHistory.ts';
import { FakeLangfuseReader, NoModelLlm, RecordingLangfuse, anyProgram, settle, tempProject, workspace } from './helpers.ts';
import { written } from './written.ts';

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
  const named = agentData(store, [dataChange({ sort: [{ field: 'name', direction: 'desc' }], limit: 1 }, 'agents_list')]) as Array<{ name: string }>;
  assert.equal(named.length, 1);
  assert.equal(named[0]!.name, store.agents().map((agent) => agent.name).sort().at(-1));
  const closing = store.flow.columns.filter((column) => column.closes).length;
  assert.ok(closing > 0 && closing < store.flow.columns.length);
  const viewed = flowData(store, [dataChange({ filter: { field: 'closes', op: 'eq', value: true } }, 'flow_list')]) as { columns: unknown[]; order: number[] };
  assert.equal(viewed.order.length, closing);
  // The list the buttons send back is always the whole flow.
  assert.equal(viewed.columns.length, store.flow.columns.length);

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

test("the Customize request lists the screen's own targets and their fields, and stays small", async () => {
  const model = new RecordingLlm();
  const { dashboard, act } = workspace({ dir: tempProject(), llm: model });
  // Only an admin's Flow tab has the flow rules.
  dashboard.setAdmin(true);
  const targets = [
    ['steps', 'steps_rows', 'step'],
    ['agents', 'agents_list', 'agent'],
    ['flow', 'flow_list', 'flowColumn'],
    ['flow', 'flow_rules_list', 'flowRule'],
    ['screens', 'screens_rows', 'screen'],
    ['insights', 'insights_sections', 'insightsSection'],
  ] as const;
  for (const [screen, target, kind] of targets) {
    await act('screens.preview', { screen, request: 'show less' });
    const line = model.system.split('\n').find((one) => one.includes(`Component "${target}"`));
    assert.ok(line, target);
    for (const field of FIELDS[kind]) assert.ok(line.includes(`${field.name} (${field.type}: ${field.meaning})`), `${target}.${field.name}`);
    for (const [other, id] of targets) if (other !== screen) assert.equal(model.system.includes(`"${id}"`), false, `${screen}: ${id}`);
    assert.ok(model.system.length < 12000, `the request is ${model.system.length} characters`);
  }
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

// Part 2c: the Insights sections, the flow rules, the traces of a spec and its run history.
test('every published field of an Insights section, a flow rule, a trace row and a history row is on a real item', () => {
  const section: InsightsSection = { title: 'Totals', lines: ['Steps: 1'], links: [], charts: [] };
  published('insightsSection', insightsSectionFields(section));
  published('flowRule', flowRuleFields({ id: 'a', title: 'A', restrict: true, targets: ['b'], criteria: false }));
  published('issueTrace', traceRowFields({ traceId: 't1', time: '2026-01-01 10:00:00', step: 'move-card', outcome: 'done', duration: '2.0s' }));
  published('historyRow', historyRowFields(historyRow(entries[0]!)));
});

test('a view with a field the new lists do not publish is refused with a reason, and the other lists stay out', () => {
  const refused = (target: string): string => validateChanges([dataChange({ filter: { field: 'color', op: 'eq', value: 'red' } }, target)])[0] ?? '';
  assert.match(refused('insights_sections'), /unknown field "color" \(use: title, text, lineCount, linkCount\)/);
  assert.match(refused('flow_rules_list'), /unknown field "color" \(use: id, title, restrict, targetCount, criteria\)/);
  assert.match(refused('traces_list'), /unknown field "color" \(use: time, step, outcome, duration, cost, traceId\)/);
  assert.match(refused('history_rows'), /unknown field "color" \(use: time, agent, column, outcome, duration, reason, traceId\)/);
  // A field of another kind is unknown too: a section has no `outcome`.
  assert.match(validateChanges([dataChange({ sort: [{ field: 'outcome', direction: 'asc' }] }, 'insights_sections')])[0] ?? '', /unknown field "outcome"/);
  assert.deepEqual(validateChanges([dataChange({ filter: { field: 'outcome', op: 'eq', value: 'done' }, limit: 3 }, 'traces_list')]), []);
  // Left out on purpose: the health rows, the chat history, the Langfuse panel's lists and the dependency pickers.
  for (const id of ['health_rows', 'chat_history', 'langfuse_traces', 'langfuse_prompts', 'deps_candidates', 'deps_selected']) {
    assert.equal(dataTarget(id), undefined, id);
    assert.match(validateChanges([dataChange({ limit: 1 }, id)])[0] ?? '', /cannot show a data view/);
  }
});

type InsightsData = { insights: { sections: Array<{ title: string; lines: Array<{ steps: unknown[] }> }> } };

test('a view on the Insights sections is applied by the workspace, keeps the Show steps buttons, and calls no model', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  for (const entry of entries) seed.appendStep(entry);
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('insights', [
    dataChange({ filter: { field: 'title', op: 'ne', value: 'Totals' }, sort: [{ field: 'title', direction: 'asc' }], limit: 2 }, 'insights_sections'),
  ]);
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, act } = workspace({ dir, llm: model });
  await act('insights.period', { period: 'all' });
  const sections = (): InsightsData['insights']['sections'] => (surfaces.data(APP_SURFACE) as InsightsData).insights.sections;
  assert.deepEqual(sections().map((section) => section.title), ['Lead time', 'Per agent']);
  // The rows of "Per agent" keep the filter their button sets, although the section moved from the second place to the second of the view.
  const perAgent = sections()[1]!;
  assert.ok(perAgent.lines.length > 0 && perAgent.lines.every((line) => line.steps.length === 1));
  assert.equal(model.calls, 0);
  assert.equal(store.steps().length, entries.length);
});

const hideAll = (field: string, target: string): DataChange => dataChange({ filter: { field, op: 'eq', value: 'none such' } }, target);
type Lines = { viewLines: Record<string, string> };

test('a view that hides every Insights section says so, offers Show all, and Show all brings them back', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  for (const entry of entries) seed.appendStep(entry);
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('insights', [hideAll('title', 'insights_sections')]);
  const { surfaces, act } = workspace({ dir });
  await act('insights.period', { period: 'all' });
  const app = (): Lines & InsightsData => surfaces.data(APP_SURFACE) as unknown as Lines & InsightsData;
  assert.match(app().viewLines.insights_sections!, /^Showing 0 of 6: /);
  assert.match(app().viewLines.insights_sections_empty!, /hides all 6/);
  assert.ok(JSON.stringify(surfaces.snapshot()).includes('sys_insights_sections_view_button'));
  await act('screens.showAll', { target: 'insights_sections' });
  assert.equal(app().insights.sections.length, 6);
  assert.equal(app().viewLines.insights_sections_empty, undefined);
});

test('a view that hides every History row and trace says so in the Spec panel, and Show all brings them back', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const created = seed.createSpec({ title: 'Login' });
  seed.saveSpec({ ...created, issue: 7 });
  for (const entry of entries) seed.appendStep({ ...entry, spec: created.id });
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('spec-editor', [hideAll('agent', 'history_rows'), hideAll('step', 'traces_list')]);
  const reader = new FakeLangfuseReader();
  reader.rows.push(span('t1', 1, 'done', basename(seed.projectDir)));
  const store = new Store(dir);
  const app = createApp({ store, llm: new NoModelLlm(() => assert.fail('the model was called')), github: undefined, lookup: anyProgram, reader, langfuse: new RecordingLangfuse() });
  await settle();
  app.runtime.context.dashboard.openSpec(created.id);
  await settle();
  const panel = (): Lines & { history: { rows: unknown[] }; traces: { rows: unknown[] } } => app.surfaces.data(EDITOR_SURFACE) as never;
  assert.match(panel().viewLines.history_rows!, /^Showing 0 of 3: /);
  assert.match(panel().viewLines.history_rows_empty!, /hides all 3/);
  assert.match(panel().viewLines.traces_list!, /^Showing 0 of 1: /);
  assert.match(panel().viewLines.traces_list_empty!, /hides all 1/);
  const components = JSON.stringify(app.surfaces.snapshot());
  assert.ok(components.includes('sys_history_rows_view_button') && components.includes('sys_traces_list_view_button'));

  // What `render`, `status` and the MCP tool write does not apply the view: the trace and every step are there.
  const markdown = written({ store, dashboard: app.runtime.context.dashboard }, EDITOR_SURFACE);
  const [traces, history] = markdown.split('#### Traces')[1]!.split('#### History');
  assert.match(traces!, /move-card/);
  for (const agent of ['a1', 'a2', 'a3']) assert.match(history!, new RegExp(`\\b${agent}\\b`));

  for (const target of ['history_rows', 'traces_list']) await app.runtime.dispatch({ name: 'screens.showAll', context: { target } });
  assert.equal(panel().history.rows.length, 3);
  assert.equal(panel().traces.rows.length, 1);
  assert.equal(panel().viewLines.history_rows_empty, undefined);
  assert.equal(panel().viewLines.traces_list_empty, undefined);
});

test('a view on the graph keeps its own empty text unless it hides every spec', async () => {
  for (const [extra, expected] of [[[], 'There are no specs yet.'], [[{ op: 'set' as const, target: 'dependencies_graph', props: { emptyText: 'Nothing to draw.' } }], 'Nothing to draw.']] as const) {
    const dir = tempProject();
    new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('dependencies', [...extra, dataChange({ limit: 5 }, 'dependencies_graph', 'nodes')]);
    const { surfaces, act } = workspace({ dir });
    await settle();
    const lines = (): Record<string, string> => (surfaces.data(APP_SURFACE) as unknown as Lines).viewLines;
    assert.equal(lines().dependencies_graph_empty, expected);
    await act('screens.showAll', { target: 'dependencies_graph' });
    assert.equal(lines().dependencies_graph_empty, expected);
  }
});

test('a view on the flow rules is applied by the workspace, and saving the rules keeps those it hides', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const [first, second] = seed.flow.columns;
  seed.setFlow({ ...seed.flow, rules: { allowedMoves: { [first!.id]: [second!.id] }, requiredConditions: {} } }, { dirty: true });
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('flow', [
    dataChange({ filter: { field: 'restrict', op: 'eq', value: false }, sort: [{ field: 'title', direction: 'desc' }], limit: 2 }, 'flow_rules_list'),
  ]);
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, act } = workspace({ dir, llm: model });
  const rules = (): Array<{ id: string; title: string }> => (surfaces.data(APP_SURFACE) as { flow: { rules: Array<{ id: string; title: string }> } }).flow.rules;
  const expected = store.flow.columns.filter((column) => column.id !== first!.id).map((column) => column.title).sort().reverse().slice(0, 2);
  assert.deepEqual(rules().map((rule) => rule.title), expected);
  assert.ok(!rules().some((rule) => rule.id === first!.id), 'the restricted column is hidden');
  // Saving what the list shows does not erase the rule of the hidden column.
  await act('rules.save', { rows: rules().map((rule) => ({ id: rule.id, restrict: false, targets: [], criteria: false })) });
  assert.deepEqual(store.flow.rules?.allowedMoves[first!.id], [second!.id]);
  assert.equal(model.calls, 0);
});

const span = (traceId: string, minute: number, outcome: string, repo: string): Observation => ({
  id: `r_${traceId}`,
  traceId,
  name: 'move-card',
  type: 'span',
  startTime: `2026-01-01T10:0${minute}:00.000Z`,
  endTime: `2026-01-01T10:0${minute}:02.000Z`,
  metadata: { step: 'move-card', issue: '7', outcome },
  sessionId: `${repo}#7`,
});

test('a view on the traces of a spec is applied by the workspace, kept when the view changes, and calls no model', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const created = seed.createSpec({ title: 'Login' });
  seed.saveSpec({ ...created, issue: 7 });
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('spec-editor', [
    dataChange({ filter: { field: 'outcome', op: 'eq', value: 'done' }, sort: [{ field: 'time', direction: 'asc' }], limit: 1 }, 'traces_list'),
  ]);
  const reader = new FakeLangfuseReader();
  const repo = basename(seed.projectDir);
  reader.rows.push(span('t1', 1, 'done', repo), span('t2', 2, 'blocked', repo), span('t3', 3, 'done', repo));
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const app = createApp({ store: new Store(dir), llm: model, github: undefined, lookup: anyProgram, reader, langfuse: new RecordingLangfuse() });
  await settle();
  app.runtime.context.dashboard.openSpec(created.id);
  await settle();
  const rows = (): Array<{ traceId: string }> => (app.surfaces.data(EDITOR_SURFACE) as { traces: { rows: Array<{ traceId: string }> } }).traces.rows;
  assert.deepEqual(rows().map((row) => row.traceId), ['t1']);
  assert.equal(reader.queries.length, 1);
  assert.equal(model.calls, 0);
});

test('a view on the run history of a spec is applied by the workspace; the answer form still shows the newest step', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const spec = seed.createSpec({ title: 'A' });
  for (const entry of entries) seed.appendStep({ ...entry, spec: spec.id });
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('spec-editor', [
    dataChange({ filter: { field: 'outcome', op: 'ne', value: 'failed' }, sort: [{ field: 'agent', direction: 'desc' }], limit: 1 }, 'history_rows'),
  ]);
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, dashboard } = workspace({ dir, llm: model });
  const before = JSON.stringify([store.specs(), store.flow]);
  dashboard.openSpec(spec.id);
  const history = (): { rows: Array<{ agent: string }>; last: Array<{ agent: string }> } => (surfaces.data(EDITOR_SURFACE) as { history: { rows: Array<{ agent: string }>; last: Array<{ agent: string }> } }).history;
  assert.deepEqual(history().rows.map((row) => row.agent), ['a2']);
  assert.deepEqual(history().last.map((row) => row.agent), ['a3']);
  // A step that ends: the view is applied again.
  store.appendStep({ ...step('a4', 5, 'done', '2026-01-01T13:00:00.000Z'), spec: spec.id });
  await settle();
  assert.deepEqual(history().rows.map((row) => row.agent), ['a4']);
  assert.equal(model.calls, 0);
  assert.equal(JSON.stringify([store.specs(), store.flow]), before);
});
