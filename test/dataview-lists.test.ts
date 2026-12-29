import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import type { StepEntry } from '../src/core/ledger.ts';
import { DEFAULT_STEPS_FILTER, buildStepsView } from '../src/core/stepsView.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Observation } from '../src/langfuse-read.ts';
import { createApp } from '../src/server.ts';
import { specHistory } from '../src/core/specHistory.ts';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import { GRAPH_EMPTY } from '../src/agents/views/data.ts';
import { FakeLangfuseReader, NoModelLlm, RecordingLangfuse, anyProgram, settle, tempProject, workspace } from './helpers.ts';
import { writeCustomization } from './owner-files.ts';
import { written } from './written.ts';

// Stored views of the lists of the tabs and panels, which nothing applies.
const dataChange = (view: Record<string, unknown>, target: string, prop = 'children') => ({ op: 'data', target, prop, view });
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

type StepsData = { steps: { rows: Array<{ agent: string }> }; viewLines?: unknown };
const stepsOf = (data: unknown): StepsData => data as StepsData;
/** A workspace of `dir` with a stored view of the screen `screen`, which nothing applies. */
const storeView = (dir: string, screen: string, ...changes: unknown[]): string => writeCustomization(join(dir, '.agent-mut'), screen, changes);

test('a stored view of the Steps list is not applied, also after a data update, with no model call, and changes no spec', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const spec = seed.createSpec({ title: 'A' });
  for (const entry of entries) seed.appendStep(entry);
  storeView(dir, 'steps', dataChange({ filter: { field: 'outcome', op: 'ne', value: 'failed' }, sort: [{ field: 'seconds', direction: 'asc' }] }, 'steps_rows'));
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces } = workspace({ dir, llm: model });
  const before = JSON.stringify(store.specs());
  const shown = (): string[] => stepsOf(surfaces.data(APP_SURFACE)).steps.rows.map((row) => row.agent);
  const all = (): string[] => buildStepsView(store.steps(), DEFAULT_STEPS_FILTER, 50).rows.map((row) => row.agent);
  assert.deepEqual(shown(), all());
  assert.equal(shown().length, 3);
  assert.equal(stepsOf(surfaces.data(APP_SURFACE)).viewLines, undefined);

  store.appendStep(step('a4', 5, 'done', '2026-01-01T13:00:00.000Z'));
  await settle();
  assert.deepEqual(shown(), all());
  assert.equal(shown().length, 4);
  assert.equal(model.calls, 0);
  assert.equal(JSON.stringify(store.specs()), before);
  assert.equal(store.getSpec(spec.id)!.title, 'A');
});

const screenComponents: Component[] = [
  { id: 'root', component: 'Column', children: ['heading'] },
  { id: 'heading', component: 'Text', text: 'A screen', variant: 'h3' },
];

test('a stored view of the Screens list is not applied: every saved screen is listed, with no model call', async () => {
  const dir = tempProject();
  const views = new ViewStore(viewsDir(join(dir, '.agent-mut')));
  for (const [name, source] of [['Review table', 'chat'], ['Backlog report', 'ask'], ['Done table', 'ask']] as const) views.save({ name, source, components: screenComponents });
  storeView(dir, 'screens', dataChange({ filter: { field: 'source', op: 'eq', value: 'the Ask box' }, sort: [{ field: 'name', direction: 'desc' }] }, 'screens_rows'));
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const { surfaces } = workspace({ dir, llm: model });
  await settle();
  const names = (): string[] => (surfaces.data(APP_SURFACE) as { screens: { rows: Array<{ name: string }> } }).screens.rows.map((row) => row.name);
  assert.equal(names().length, 3);
  assert.deepEqual(names(), views.list().map((entry) => entry.name));
  assert.equal(model.calls, 0);
});

type InsightsData = { insights: { sections: Array<{ title: string; lines: Array<{ steps: unknown[] }> }> } };

test('a stored view of the Insights sections is not applied: every section is there, with its Show steps buttons, and no model call', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  for (const entry of entries) seed.appendStep(entry);
  storeView(dir, 'insights', dataChange({ filter: { field: 'title', op: 'ne', value: 'Totals' }, sort: [{ field: 'title', direction: 'asc' }], limit: 2 }, 'insights_sections'));
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, act } = workspace({ dir, llm: model });
  await act('insights.period', { period: 'all' });
  const sections = (): InsightsData['insights']['sections'] => (surfaces.data(APP_SURFACE) as InsightsData).insights.sections;
  assert.equal(sections().length, 6);
  assert.deepEqual(sections().slice(0, 2).map((section) => section.title), ['Totals', 'Per agent']);
  const perAgent = sections()[1]!;
  assert.ok(perAgent.lines.length > 0 && perAgent.lines.every((line) => line.steps.length === 1));
  assert.equal(model.calls, 0);
  assert.equal(store.steps().length, entries.length);
});

const hideAll = (field: string, target: string) => dataChange({ filter: { field, op: 'eq', value: 'none such' } }, target);
type Lines = { viewLines?: unknown };

test('a stored view that would hide every Insights section hides none', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  for (const entry of entries) seed.appendStep(entry);
  storeView(dir, 'insights', hideAll('title', 'insights_sections'));
  const { surfaces, act } = workspace({ dir });
  await act('insights.period', { period: 'all' });
  const app = (): Lines & InsightsData => surfaces.data(APP_SURFACE) as unknown as Lines & InsightsData;
  assert.equal(app().insights.sections.length, 6);
  assert.equal(app().viewLines, undefined);
});

test('a stored view that would hide every History row and trace hides none in the Spec panel', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const created = seed.createSpec({ title: 'Login' });
  seed.saveSpec({ ...created, issue: 7 });
  for (const entry of entries) seed.appendStep({ ...entry, spec: created.id });
  storeView(dir, 'spec-editor', hideAll('agent', 'history_rows'), hideAll('step', 'traces_list'));
  const reader = new FakeLangfuseReader();
  reader.rows.push(span('t1', 1, 'done', basename(seed.projectDir)));
  const store = new Store(dir);
  const app = createApp({ store, llm: new NoModelLlm(() => assert.fail('the model was called')), github: undefined, lookup: anyProgram, reader, langfuse: new RecordingLangfuse() });
  await settle();
  app.runtime.context.dashboard.openSpec(created.id);
  await settle();
  const panel = (): Lines & { history: { rows: unknown[] }; traces: { rows: unknown[] } } => app.surfaces.data(EDITOR_SURFACE) as never;
  assert.equal(panel().history.rows.length, 3);
  assert.equal(panel().traces.rows.length, 1);
  assert.equal(panel().viewLines, undefined);
  // Nor does what `render`, `status` and the MCP tool write: the trace and every step are there.
  const markdown = written({ store, dashboard: app.runtime.context.dashboard }, EDITOR_SURFACE);
  const [traces, history] = markdown.split('#### Traces')[1]!.split('#### History');
  assert.match(traces!, /move-card/);
  for (const agent of ['a1', 'a2', 'a3']) assert.match(history!, new RegExp(`\\b${agent}\\b`));
});

test('a stored view or setting of the graph changes neither its empty text nor what it draws', async () => {
  const dir = tempProject();
  storeView(dir, 'dependencies', { op: 'set', target: 'dependencies_graph', props: { emptyText: 'Nothing to draw.' } }, dataChange({ limit: 5 }, 'dependencies_graph', 'nodes'));
  const { surfaces } = workspace({ dir });
  await settle();
  const graph = surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!.components.find((component) => component.id === 'dependencies_graph')!;
  assert.equal(graph.emptyText, GRAPH_EMPTY);
  assert.deepEqual(graph.nodes, { '@path': '/graph/nodes' });
});

test('a stored view of the flow rules is not applied, and saving some rows keeps the rules of the others', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const [first, second] = seed.flow.columns;
  seed.setFlow({ ...seed.flow, rules: { allowedMoves: { [first!.id]: [second!.id] }, requiredConditions: {} } }, { dirty: true });
  storeView(dir, 'flow', dataChange({ filter: { field: 'restrict', op: 'eq', value: false }, sort: [{ field: 'title', direction: 'desc' }], limit: 2 }, 'flow_rules_list'));
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, act } = workspace({ dir, llm: model });
  const rules = (): Array<{ id: string; title: string }> => (surfaces.data(APP_SURFACE) as { flow: { rules: Array<{ id: string; title: string }> } }).flow.rules;
  assert.deepEqual(rules().map((rule) => rule.title), store.flow.columns.map((column) => column.title));
  // Saving rows that leave a column out does not erase its rule.
  await act('rules.save', { rows: rules().filter((rule) => rule.id !== first!.id).map((rule) => ({ id: rule.id, restrict: false, targets: [], criteria: false })) });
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

test('a stored view of the traces of a spec is not applied, and reading them calls no model', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const created = seed.createSpec({ title: 'Login' });
  seed.saveSpec({ ...created, issue: 7 });
  storeView(dir, 'spec-editor', dataChange({ filter: { field: 'outcome', op: 'eq', value: 'done' }, sort: [{ field: 'time', direction: 'asc' }], limit: 1 }, 'traces_list'));
  const reader = new FakeLangfuseReader();
  const repo = basename(seed.projectDir);
  reader.rows.push(span('t1', 1, 'done', repo), span('t2', 2, 'blocked', repo), span('t3', 3, 'done', repo));
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const app = createApp({ store: new Store(dir), llm: model, github: undefined, lookup: anyProgram, reader, langfuse: new RecordingLangfuse() });
  await settle();
  app.runtime.context.dashboard.openSpec(created.id);
  await settle();
  const rows = (): Array<{ traceId: string }> => (app.surfaces.data(EDITOR_SURFACE) as { traces: { rows: Array<{ traceId: string }> } }).traces.rows;
  assert.deepEqual(rows().map((row) => row.traceId), ['t3', 't2', 't1']);
  assert.equal(reader.queries.length, 1);
  assert.equal(model.calls, 0);
});

test('a stored view of the run history of a spec is not applied; the answer form still shows the newest step', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const spec = seed.createSpec({ title: 'A' });
  for (const entry of entries) seed.appendStep({ ...entry, spec: spec.id });
  storeView(dir, 'spec-editor', dataChange({ filter: { field: 'outcome', op: 'ne', value: 'failed' }, sort: [{ field: 'agent', direction: 'desc' }], limit: 1 }, 'history_rows'));
  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, dashboard } = workspace({ dir, llm: model });
  const before = JSON.stringify([store.specs(), store.flow]);
  dashboard.openSpec(spec.id);
  const history = (): { rows: Array<{ agent: string }>; last: Array<{ agent: string }> } => (surfaces.data(EDITOR_SURFACE) as { history: { rows: Array<{ agent: string }>; last: Array<{ agent: string }> } }).history;
  const all = (): string[] => specHistory(store.steps(), spec.id).rows.map((row) => row.agent);
  assert.equal(history().rows.length, 3);
  assert.deepEqual(history().rows.map((row) => row.agent), all());
  assert.deepEqual(history().last.map((row) => row.agent), ['a3']);
  // A step that ends: the history follows, in full.
  store.appendStep({ ...step('a4', 5, 'done', '2026-01-01T13:00:00.000Z'), spec: spec.id });
  await settle();
  assert.equal(history().rows.length, 4);
  assert.deepEqual(history().rows.map((row) => row.agent), all());
  assert.deepEqual(history().last.map((row) => row.agent), ['a4']);
  assert.equal(model.calls, 0);
  assert.equal(JSON.stringify([store.specs(), store.flow]), before);
});
