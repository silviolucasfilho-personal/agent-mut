import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import { Builder } from '../src/a2ui/protocol.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import type { ServerMessage } from '../src/a2ui/protocol.ts';
import { NOTHING_WORKED_OUT } from '../src/agents/customize-eval.ts';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { appComponents } from '../src/agents/views/app.ts';
import { customizedText } from '../src/agents/views/custom.ts';
import { HISTORY_SECTION, answerComponents, chatComponents, confirmArchiveComponents, editorComponents, healthComponents, langfuseComponents, settingsComponents, treeComponents } from '../src/agents/views/panels.ts';
import { createApp } from '../src/server.ts';
import { Store } from '../src/core/store.ts';
import { applyChanges, parseAnswer, validateChanges } from '../src/core/customize.ts';
import type { Change } from '../src/core/customize.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { NoModelLlm, settle, tempProject, workspace } from './helpers.ts';

// Customizations of the built-in tabs: changes on top of the default tab, stored in `.agent-mut/views/custom/`,
// shown without the model.

const hideIteration: Change[] = [{ op: 'hide', target: 'iteration_row' }];
const appOf = (surfaces: Surfaces): Component[] => surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!.components;
const byId = (components: Component[], id: string): Component | undefined => components.find((component) => component.id === id);
const childrenOf = (components: Component[], id: string): unknown[] => (byId(components, id)?.children as unknown[] | undefined) ?? [];
const customFile = (dir: string, screen: string): string => join(dir, '.agent-mut', 'views', 'custom', `${screen}.json`);
const storeOf = (dir: string): ViewStore => new ViewStore(viewsDir(join(dir, '.agent-mut')));
const COUNTER_ID = /^[a-z]+_[a-z]+_\d+$/;
/** The kinds of component that a person uses or that hold the data: each needs an id that is not a counter. */
const TARGETABLE = new Set(['Button', 'TextField', 'ChoicePicker', 'CheckBox', 'Tree', 'DependencyGraph', 'KanbanColumn', 'KanbanCard']);
/** The ids of two builds of one screen with different data are equal, unique, and none of a targetable kind is a counter id. */
function assertStableIds(name: string, first: Component[], second: Component[]): void {
  const ids = (components: Component[]): string[] => components.map((component) => component.id);
  // A component that is there only for some data is allowed: each id that is in both builds is the same component kind.
  const kindOf = (components: Component[], id: string): string | undefined => components.find((component) => component.id === id)?.component;
  for (const id of ids(first)) if (ids(second).includes(id)) assert.equal(kindOf(second, id), kindOf(first, id), `${name}: ${id}`);
  assert.equal(new Set(ids(second)).size, second.length, `${name}: ids are unique`);
  for (const component of second) assert.ok(!TARGETABLE.has(component.component) || !COUNTER_ID.test(component.id), `${name}: ${component.component} ${component.id} has a counter id`);
  assert.equal(new Set(ids(first)).size, first.length, `${name}: ids are unique`);
  for (const component of first) assert.ok(!TARGETABLE.has(component.component) || !COUNTER_ID.test(component.id), `${name}: ${component.component} ${component.id} has a counter id`);
}

const sample: Component[] = [
  { id: 'root', component: 'Column', children: ['a', 'b', 'c'] },
  { id: 'a', component: 'Text', text: 'A' },
  { id: 'b', component: 'Row', children: ['b1'] },
  { id: 'b1', component: 'Text', text: { '@path': '/x' } },
  { id: 'c', component: 'Text', text: 'C' },
];

test('Builder gives a component the id it is given, and a counter id otherwise', () => {
  const ui = new Builder('t');
  assert.equal(ui.text('x', 'caption', 'fixed'), 'fixed');
  assert.equal(ui.add('Text', { text: 'y' }, 'other'), 'other');
  assert.equal(ui.text('z'), 't_text_1');
  assert.equal(ui.text('w'), 't_text_2');
});

test('the ids of the app surface are the same across builds with different data, unique, and none of a targetable kind is a counter id', async () => {
  const plain = workspace();
  const busy = workspace();
  busy.store.createSpec({ title: 'Login' });
  const build = (w: typeof plain): Component[] => appComponents({ store: w.store, admin: true, apiKeySet: false });
  // The column ids come from the flow itself, one per column: they are the per-item keys.
  const withoutColumns = (components: Component[]): Component[] => components.filter((component) => !component.id.startsWith('board_column_'));
  const first = build(plain);
  await busy.act('flow.add', { columns: busy.store.flow.columns.map((c) => ({ id: c.id, title: c.title, agentSel: ['none'], wip: '', closes: false })), title: 'QA' });
  await settle();
  const second = build(busy);
  assert.ok(second.some((component) => component.id === 'board_column_qa'));
  assertStableIds('app', withoutColumns(first), withoutColumns(second));
  // Each tab has its top component, which the customization is applied inside.
  for (const tab of ['board', 'flow', 'agents', 'activity', 'steps', 'archived', 'dependencies', 'insights', 'screens']) assert.ok(first.some((component) => component.id === `${tab}_tab`), tab);
});

test('the ids of every modal are the same across builds with different data, unique, and none of a targetable kind is a counter id', async () => {
  const plain = workspace();
  const busy = workspace();
  const one = plain.store.createSpec({ title: 'Login', body: 'Short' });
  const two = busy.store.createSpec({ title: 'Signup', body: 'Longer text\n\n- a\n- b' });
  for (const [w, spec, option] of [[plain, one, 'Yes'], [busy, two, 'Maybe']] as const) {
    w.store.setHumanNeeded(spec.id, 'Unsure', { askedBy: 'agent', askedAt: '2026-01-01T00:00:00Z', questions: [{ id: 'q1', text: 'Which?', kind: 'one', options: [option, 'No'] }] });
  }
  await busy.act('flow.add', { columns: busy.store.flow.columns.map((c) => ({ id: c.id, title: c.title, agentSel: ['none'], wip: '', closes: false })), title: 'QA' });
  await settle();
  const answers = (w: typeof plain, id: string): Component[] => answerComponents(w.store, w.store.getSpec(id)!);
  assertStableIds('answers', answers(plain, one.id), answers(busy, two.id));
  assertStableIds('spec editor', editorComponents(plain.store, undefined, one.id), editorComponents(busy.store, undefined, two.id));
  assertStableIds('archive', confirmArchiveComponents(plain.store.getSpec(one.id)!), confirmArchiveComponents(busy.store.getSpec(two.id)!));
  assertStableIds('chat', chatComponents(), chatComponents());
  assertStableIds('trace tree', treeComponents(), treeComponents());
  assertStableIds('health', healthComponents(), healthComponents());
  assertStableIds('settings', settingsComponents(false), settingsComponents(true));
  assertStableIds('langfuse', langfuseComponents(true), langfuseComponents(true));
  // The History section is found by its role, not by the spec: one customization fits every spec.
  assert.ok(editorComponents(busy.store, undefined, two.id).some((component) => component.id === HISTORY_SECTION));
});

test('the rows inside the column card and the rule card have ids of their own, also with more columns', () => {
  const { store } = workspace();
  const rows = (): unknown[] => {
    const components = appComponents({ store, admin: true, apiKeySet: false });
    const rulesRow = byId(components, 'rules_row_fields');
    return [byId(components, 'flow_row')?.child, byId(components, 'rules_row')?.child, (rulesRow?.children as unknown[] | undefined)?.[0]];
  };
  const expected = ['flow_row_fields', 'rules_row_fields', 'rules_title'];
  assert.deepEqual(rows(), expected);
  store.setFlow({ ...store.flow, columns: [{ id: 'first', title: 'First' }, ...store.flow.columns] }, { dirty: true });
  assert.deepEqual(rows(), expected);
});

test('the counter ids of the components built after the Flow tab did not shift', () => {
  const { store } = workspace();
  const components = appComponents({ store, admin: true, apiKeySet: false });
  // The literal id this Row has on main, before the three rows above got fixed ids: `Builder.skip` keeps it.
  // A saved customization aimed at a component built after the Flow tab still finds it.
  assert.equal(byId(components, 'agent_row')?.child, 'app_row_23');
});

test('agent-mut render shows the customized Board tab, from the files and with no model call', () => {
  const dir = tempProject();
  const shown = (): string => {
    const model = new NoModelLlm();
    const app = createApp({ store: new Store(dir), llm: model, github: undefined });
    const view = surfacesOf(app.surfaces.snapshot()).find((item) => item.surfaceId === APP_SURFACE)!;
    assert.equal(model.calls, 0);
    return renderMarkdown(view, { tab: 'Board' }).markdown;
  };
  assert.match(shown(), /Iteration/);
  storeOf(dir).saveCustomization('board', hideIteration);
  const customized = shown();
  assert.doesNotMatch(customized, /\*\*Iteration:\*\*/);
  assert.match(customized, /Customized/);
});

test('validateChanges rejects an unknown op, an action or binding change, the Customize and Reset controls, a cycle and a disallowed action', () => {
  assert.deepEqual(validateChanges([...hideIteration, { op: 'set', target: 'a', props: { text: 'New', variant: 'caption' } }]), []);
  assert.deepEqual(validateChanges([{ op: 'add', parent: 'root', index: 0, components: [{ id: 'user_b', component: 'Button', child: 'user_t', action: { event: { name: 'sync.run', context: {} } } }, { id: 'user_t', component: 'Text', text: 'Sync' }] }]), []);
  const rejected: Array<[string, unknown]> = [
    ['not a list', { op: 'hide' }],
    ['unknown op', [{ op: 'delete', target: 'a' }]],
    ['action', [{ op: 'set', target: 'a', props: { action: { event: { name: 'sync.run' } } } }]],
    ['binding', [{ op: 'set', target: 'a', props: { text: { '@path': '/x' } } }]],
    ['value', [{ op: 'set', target: 'a', props: { value: 'x' } }]],
    ['sys hide', [{ op: 'hide', target: 'sys_board_reset' }]],
    ['sys move', [{ op: 'move', target: 'sys_board_mark', parent: 'root', index: 0 }]],
    ['sys into', [{ op: 'move', target: 'a', parent: 'sys_board_mark', index: 0 }]],
    ['sys set', [{ op: 'set', target: 'sys_board_reset_label', props: { text: 'x' } }]],
    ['into itself', [{ op: 'move', target: 'a', parent: 'a', index: 0 }]],
    ['cycle', [{ op: 'move', target: 'a', parent: 'b', index: 0 }, { op: 'move', target: 'b', parent: 'a', index: 0 }]],
    ['index', [{ op: 'move', target: 'a', parent: 'b', index: -1 }]],
    ['action outside the list', [{ op: 'add', parent: 'root', index: 0, components: [{ id: 'user_b', component: 'Button', child: 'user_t', action: { event: { name: 'run.start', context: {} } } }, { id: 'user_t', component: 'Text', text: 'Run' }] }]],
    ['id without prefix', [{ op: 'add', parent: 'root', index: 0, components: [{ id: 'a2', component: 'Text', text: 'x' }] }]],
    ['not in the catalog', [{ op: 'add', parent: 'root', index: 0, components: [{ id: 'user_x', component: 'Script', text: 'x' }] }]],
  ];
  for (const [name, changes] of rejected) assert.notDeepEqual(validateChanges(changes), [], name);
});

test('applyChanges hides, moves, sets and adds, and skips what has no target; the input is not changed', () => {
  const before = structuredClone(sample);
  const hidden = applyChanges(sample, [{ op: 'hide', target: 'a' }], 'root');
  assert.deepEqual(byId(hidden.components, 'root')!.children, ['b', 'c']);
  assert.equal(hidden.skipped, 0);

  const moved = applyChanges(sample, [{ op: 'move', target: 'c', parent: 'root', index: 0 }, { op: 'move', target: 'a', parent: 'b', index: 5 }], 'root');
  assert.deepEqual(byId(moved.components, 'root')!.children, ['c', 'b']);
  assert.deepEqual(byId(moved.components, 'b')!.children, ['b1', 'a']);

  const set = applyChanges(sample, [{ op: 'set', target: 'a', props: { text: 'Hello', variant: 'h3' } }], 'root');
  assert.deepEqual(byId(set.components, 'a'), { id: 'a', component: 'Text', text: 'Hello', variant: 'h3' });

  const added = applyChanges(sample, [{ op: 'add', parent: 'b', index: 0, components: [{ id: 'user_t', component: 'Text', text: 'New' }] }], 'root');
  assert.deepEqual(byId(added.components, 'b')!.children, ['user_t', 'b1']);
  assert.equal(byId(added.components, 'user_t')!.text, 'New');

  const skipped = applyChanges(
    sample,
    [
      { op: 'hide', target: 'gone' },
      { op: 'move', target: 'a', parent: 'gone', index: 0 },
      { op: 'move', target: 'b', parent: 'b1', index: 0 },
      { op: 'set', target: 'b1', props: { text: 'literal over a binding' } },
      { op: 'add', parent: 'gone', index: 0, components: [{ id: 'user_t', component: 'Text', text: 'x' }] },
      { op: 'hide', target: 'root' },
    ],
    'root',
  );
  assert.equal(skipped.skipped, 6);
  assert.deepEqual(skipped.components, sample);
  assert.deepEqual(sample, before);
  // A change that leaves the screen (a target outside `root`) is skipped as well.
  assert.equal(applyChanges(sample, [{ op: 'hide', target: 'a' }], 'b').skipped, 1);
});

test('the store saves, reads and deletes a customization, and refuses a broken file with a note and one log line', () => {
  const dir = join(tempProject(), '.agent-mut', 'views');
  const lines: string[] = [];
  const views = new ViewStore(dir, (line) => lines.push(line));
  assert.deepEqual(views.customization('board'), { changes: [] });
  views.saveCustomization('board', hideIteration);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'custom', 'board.json'), 'utf8')), { screenId: 'board', changes: hideIteration });
  assert.deepEqual(new ViewStore(dir).customization('board'), { changes: hideIteration });
  assert.throws(() => views.saveCustomization('board', [{ op: 'hide', target: 'sys_board_reset' }]), /cannot be saved/);
  assert.equal(views.deleteCustomization('board'), true);
  assert.equal(views.deleteCustomization('board'), false);
  assert.equal(existsSync(join(dir, 'custom', 'board.json')), false);

  writeFileSync(join(dir, 'custom', 'flow.json'), '{ not json');
  writeFileSync(join(dir, 'custom', 'agents.json'), JSON.stringify({ screenId: 'agents', changes: [{ op: 'set', target: 'agents_name', props: { action: 'x' } }] }));
  assert.match(views.customization('flow').note ?? '', /The saved customization could not be read\./);
  assert.match(views.customization('agents').note ?? '', /Only texts, labels and style can be set\./);
  views.customization('flow');
  assert.equal(lines.length, 2);
});

test('a stored customization hides the iteration row after a restart, with no model call, and the Customized mark says so', async () => {
  const dir = tempProject();
  const first = workspace({ dir });
  assert.ok(childrenOf(appOf(first.surfaces), 'board_tab').includes('iteration_row'));
  storeOf(dir).saveCustomization('board', hideIteration);

  const model = new NoModelLlm(() => assert.fail('the model was called'));
  const again = workspace({ dir, llm: model });
  const components = appOf(again.surfaces);
  assert.ok(!childrenOf(components, 'board_tab').includes('iteration_row'));
  assert.equal(childrenOf(components, 'board_tab')[0], 'sys_board_mark');
  assert.equal(byId(components, 'sys_board_mark_text')!.text, customizedText(0));
  assert.equal(byId(components, 'sys_board_reset') !== undefined, true);
  assert.equal(byId(components, 'sys_flow_mark'), undefined);
  assert.equal(model.calls, 0);
});

test('with a Board customization, a new column still appears and the iteration row stays hidden; a missing target is counted', async () => {
  const dir = tempProject();
  storeOf(dir).saveCustomization('board', [...hideIteration, { op: 'hide', target: 'gone_row' }]);
  const { store, surfaces, act } = workspace({ dir });
  assert.equal(byId(appOf(surfaces), 'sys_board_mark_text')!.text, customizedText(1));
  assert.equal(
    customizedText(1),
    'Customized · Part of the customization of this screen was not applied. 1 customized part is not on the screen right now. The rest of the customization is shown. Open the screen again once it has what is missing, or reset it to the default.',
  );
  await act('flow.add', { columns: store.flow.columns.map((c) => ({ id: c.id, title: c.title, agentSel: ['none'], wip: '', closes: false })), title: 'QA' });
  await settle();
  const components = appOf(surfaces);
  assert.ok(childrenOf(components, 'board_row').includes('board_column_qa'));
  assert.ok(!childrenOf(components, 'board_tab').includes('iteration_row'));
});

test('a missing component and an old counter id are reported and stay stored through a save; a filter and a hide on the empty Screens list are not', async () => {
  const dir = tempProject();
  const gone: Change[] = [
    { op: 'hide', target: 'gone_row' },
    { op: 'set', target: 'board_text_9999', props: { variant: 'h1' } },
  ];
  storeOf(dir).saveCustomization('board', gone);
  // The Screens list is empty, and the stored filter leaves nothing of it.
  storeOf(dir).saveCustomization('screens', [
    { op: 'data', target: 'screens_rows', prop: 'children', view: { filter: { field: 'name', op: 'eq', value: 'none such' } } },
    { op: 'hide', target: 'screens_rows' },
  ]);
  const { surfaces, act } = workspace({ dir });
  const textOfMark = (screen: string): unknown => byId(appOf(surfaces), `sys_${screen}_mark_text`)!.text;
  assert.equal(textOfMark('board'), customizedText(2));
  assert.ok(byId(appOf(surfaces), 'sys_board_reset'));
  assert.equal(textOfMark('screens'), customizedText(0));

  await act('screens.apply', { screen: 'board', changes: hideIteration });
  assert.deepEqual(storeOf(dir).customization('board').changes, [...gone, ...hideIteration]);
  assert.equal(textOfMark('board'), customizedText(2));
  assert.ok(!childrenOf(appOf(surfaces), 'board_tab').includes('iteration_row'));

  await act('screens.reset', { screen: 'board', confirm: true });
  assert.equal(byId(appOf(surfaces), 'sys_board_mark'), undefined);
});

test('a hand-written hide of an empty list, and a hide of a part that a saved filter removes, show no notice', () => {
  const dir = tempProject();
  const seed = workspace({ dir });
  const one = seed.store.createSpec({ title: 'Login' });
  // Nothing depends on the spec, so the list of blocked specs is not built.
  storeOf(dir).saveCustomization('spec-editor', [{ op: 'hide', target: 'deps_blocks', list: 'blocked specs' }]);
  // The Screens list has a row, and the stored filter removes it.
  seed.dashboard.views.save({ name: 'Notes', source: 'ask', components: [{ id: 'root', component: 'Column', children: ['note'] }, { id: 'note', component: 'Text', text: 'Old' }] });
  storeOf(dir).saveCustomization('screens', [
    { op: 'data', target: 'screens_rows', prop: 'children', view: { filter: { field: 'name', op: 'eq', value: 'none such' } } },
    { op: 'hide', target: 'screens_rows' },
  ]);
  const { surfaces, dashboard } = workspace({ dir });
  dashboard.openEditor(one.id);
  assert.equal(byId(viewOf(surfaces, EDITOR_SURFACE), 'sys_spec_editor_mark_text')!.text, customizedText(0));
  assert.equal(byId(appOf(surfaces), 'sys_screens_mark_text')!.text, customizedText(0));
});

test('a part absent only in the current state is reported, stays stored and applies again', () => {
  const dir = tempProject();
  const seed = workspace({ dir });
  const one = seed.store.createSpec({ title: 'Login' });
  const two = seed.store.createSpec({ title: 'Logout' });
  const editor = () => {
    const space = workspace({ dir });
    space.dashboard.openEditor(one.id);
    return space;
  };
  const textOfMark = (surfaces: Surfaces): unknown => byId(viewOf(surfaces, EDITOR_SURFACE), 'sys_spec_editor_mark_text')!.text;
  const blocks = (on: boolean): void => workspace({ dir }).store.saveSpec({ ...two, dependencies: on ? [one.id] : [] });

  // Written by hand, with no list name: the list of blocked specs is not built while there is none.
  storeOf(dir).saveCustomization('spec-editor', [{ op: 'hide', target: 'deps_blocks' }]);
  assert.equal(textOfMark(editor().surfaces), customizedText(1, 0, ['the blocked specs list']));
  blocks(true);
  const back = editor().surfaces;
  assert.equal(textOfMark(back), customizedText(0));
  assert.ok(!viewOf(back, EDITOR_SURFACE).some((component) => (component.children as unknown[] | undefined)?.includes?.('deps_blocks')));
  assert.deepEqual(storeOf(dir).customization('spec-editor').changes, [{ op: 'hide', target: 'deps_blocks' }]);
});

test('a hide saved on a list records the list name, and emptying the list shows no notice', async () => {
  const dir = tempProject();
  const seed = workspace({ dir });
  const one = seed.store.createSpec({ title: 'Login' });
  const two = seed.store.createSpec({ title: 'Logout' });
  seed.store.saveSpec({ ...two, dependencies: [one.id] });
  const first = workspace({ dir });
  first.dashboard.openEditor(one.id);
  await first.act('screens.apply', { screen: 'spec-editor', changes: [{ op: 'hide', target: 'deps_blocks', list: 'anything' }] });
  assert.deepEqual(storeOf(dir).customization('spec-editor').changes, [{ op: 'hide', target: 'deps_blocks', list: 'blocked specs' }]);

  workspace({ dir }).store.saveSpec({ ...two, dependencies: [] });
  const again = workspace({ dir });
  again.dashboard.openEditor(one.id);
  assert.equal(byId(viewOf(again.surfaces, EDITOR_SURFACE), 'sys_spec_editor_mark_text')!.text, customizedText(0));
});

test('a customization the checks refuse is ignored: the default tab, a one-line note and one log line; the app starts', () => {
  const dir = tempProject();
  mkdirSync(join(dir, '.agent-mut', 'views', 'custom'), { recursive: true });
  writeFileSync(customFile(dir, 'board'), '{ broken');
  // A hand-edited file with a button that sends an action a screen may not send.
  const button = { id: 'user_b', component: 'Button', child: 'user_t', action: { event: { name: 'run.start', context: {} } } };
  writeFileSync(customFile(dir, 'flow'), JSON.stringify({ screenId: 'flow', changes: [{ op: 'add', parent: 'flow_tab', index: 0, components: [button, { id: 'user_t', component: 'Text', text: 'Run' }] }] }));
  writeFileSync(customFile(dir, 'agents'), JSON.stringify({ screenId: 'agents', changes: [{ op: 'hide', target: 'sys_agents_reset' }] }));
  // Changes that pass the change checks but leave components the catalog refuses.
  writeFileSync(customFile(dir, 'activity'), JSON.stringify({ screenId: 'activity', changes: [{ op: 'set', target: 'activity_count', props: { variant: 'huge' } }] }));
  const { store, surfaces } = workspace({ dir });
  const components = appOf(surfaces);
  for (const tab of ['board', 'flow', 'agents', 'activity']) {
    const note = String(byId(components, `sys_${tab}_note`)?.text);
    assert.match(note, /^(The request was refused\.|The screen ".*" could not be built\.) .* Nothing was changed, and the screen is shown without its customization\. /, tab);
    assert.equal(byId(components, `sys_${tab}_mark`), undefined);
    assert.ok(store.activity().some((entry) => entry.message === note), tab);
  }
  assert.ok(childrenOf(components, 'board_tab').includes('iteration_row'));
  assert.equal(byId(components, 'user_b'), undefined);
  assert.equal(store.activity().filter((entry) => entry.agent === 'views').length, 4);
});

test('screens.apply with a list of changes saves it without the model, with the checks of a model-written one', async () => {
  const dir = tempProject();
  const model = new NoModelLlm();
  const { surfaces, act } = workspace({ dir, llm: model });
  const status = (): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
  await act('screens.apply', { screen: 'board', changes: [] });
  assert.match(status(), /^⚠ .*no change could be worked out/);
  await act('screens.apply', { screen: 'board', changes: [{ op: 'hide', target: 'gone_row' }] });
  assert.match(status(), /^⚠ .*A part that the request names is not on this screen/);
  await act('screens.apply', { screen: 'board', changes: [{ op: 'hide', target: 'sys_board_reset' }] });
  assert.match(status(), /^⚠ /);
  assert.equal(existsSync(customFile(dir, 'board')), false);
  await act('screens.apply', { screen: 'board', changes: hideIteration });
  assert.deepEqual(JSON.parse(readFileSync(customFile(dir, 'board'), 'utf8')).changes, hideIteration);
  assert.ok(!childrenOf(appOf(surfaces), 'board_tab').includes('iteration_row'));
  assert.equal(model.calls, 0);
  await act('screens.reset', { screen: 'board', confirm: true });
  assert.equal(existsSync(customFile(dir, 'board')), false);
});

/** A model that answers every Customize request with `changes`, or fails with `error`. */
class ChangesLlm extends NoModelLlm {
  answer: unknown = { changes: hideIteration };
  failure: string | undefined;
  override async json(): Promise<unknown> {
    this.calls++;
    if (this.failure) throw new Error(this.failure);
    return this.answer;
  }
}

test('Customize previews, Discard and Try again store nothing, Save appends and a restart shows it without the model', async () => {
  const dir = tempProject();
  const model = new ChangesLlm();
  const { surfaces, act } = workspace({ dir, llm: model });
  await act('screens.customize', { screen: 'board' });
  assert.ok(byId(appOf(surfaces), 'sys_board_customize_request'));
  await act('screens.preview', { screen: 'board', request: 'hide the iteration row' });
  assert.equal(model.calls, 1);
  assert.ok(!childrenOf(appOf(surfaces), 'board_tab').includes('iteration_row'));
  assert.match(String(byId(appOf(surfaces), 'sys_board_customize_banner')!.text), /Preview, not saved/);
  assert.equal(existsSync(customFile(dir, 'board')), false);

  await act('screens.retry');
  assert.ok(byId(appOf(surfaces), 'sys_board_customize_request'));
  assert.ok(childrenOf(appOf(surfaces), 'board_tab').includes('iteration_row'));
  await act('screens.preview', { screen: 'board', request: 'hide the iteration row' });
  await act('screens.discard');
  assert.ok(childrenOf(appOf(surfaces), 'board_tab').includes('iteration_row'));
  assert.equal(existsSync(customFile(dir, 'board')), false);

  await act('screens.preview', { screen: 'board', request: 'hide the iteration row' });
  await act('screens.apply', { screen: 'board' });
  assert.deepEqual(JSON.parse(readFileSync(customFile(dir, 'board'), 'utf8')).changes, hideIteration);
  // Customizing again starts from the stored changes, and Save appends.
  const more: Change[] = [{ op: 'hide', target: 'board_new_row' }];
  model.answer = { changes: more };
  await act('screens.preview', { screen: 'board', request: 'more' });
  await act('screens.apply', { screen: 'board' });
  assert.deepEqual(JSON.parse(readFileSync(customFile(dir, 'board'), 'utf8')).changes, [...hideIteration, ...more]);

  const restart = new NoModelLlm();
  const again = workspace({ dir, llm: restart });
  assert.ok(!childrenOf(appOf(again.surfaces), 'board_tab').includes('iteration_row'));
  assert.equal(restart.calls, 0);
});

test('a failed model call and refused changes store nothing', async () => {
  const dir = tempProject();
  const model = new ChangesLlm();
  const { surfaces, act } = workspace({ dir, llm: model });
  // An action never throws: a failure is the status line (the pill) of the app.
  const status = (): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
  model.failure = 'model down';
  await act('screens.preview', { screen: 'board', request: 'hide it' });
  assert.equal(model.calls, 1);
  assert.match(String(byId(appOf(surfaces), 'sys_board_customize_answer')?.text), /^Something went wrong\. /);
  assert.equal(byId(appOf(surfaces), 'sys_board_customize_banner'), undefined);
  assert.equal(existsSync(customFile(dir, 'board')), false);

  model.failure = undefined;
  const sneaky = [{ op: 'add', parent: 'board_tab', index: 0, components: [{ id: 'user_b', component: 'Button', child: 'user_t', action: { event: { name: 'run.start', context: {} } } }, { id: 'user_t', component: 'Text', text: 'Run' }] }];
  model.answer = { changes: sneaky };
  await act('screens.preview', { screen: 'board', request: 'add a run button' });
  assert.equal(model.calls, 2);
  assert.match(String(byId(appOf(surfaces), 'sys_board_customize_answer')?.text), /^The request was refused\. A new part cannot be added/);
  assert.equal(byId(appOf(surfaces), 'user_b'), undefined);
  assert.equal(existsSync(customFile(dir, 'board')), false);
  await act('screens.apply', { screen: 'board' });
  assert.match(status(), /^⚠ The preview was not found\./);
  assert.equal(existsSync(customFile(dir, 'board')), false);
});

test('parseAnswer reads the changes with and without a reason', () => {
  assert.deepEqual(parseAnswer({ changes: hideIteration }), { changes: hideIteration });
  assert.deepEqual(parseAnswer({ changes: [], reason: ' cannot filter ' }), { changes: [], reason: 'cannot filter' });
  assert.deepEqual(parseAnswer({ changes: [], reason: 3 }), { changes: [] });
  assert.deepEqual(parseAnswer('nope'), { changes: undefined });
});

test('an empty answer is not a preview: the field keeps its text, the status names the reason, and nothing can be saved', async () => {
  const dir = tempProject();
  const model = new ChangesLlm();
  const { surfaces, act } = workspace({ dir, llm: model });
  const status = (): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
  await act('screens.customize', { screen: 'dependencies' });
  surfaces.setData(APP_SURFACE, '/customize/request', 'show only issues with dependency');
  model.answer = { changes: [], reason: 'this screen cannot filter its data' };
  await act('screens.preview', { screen: 'dependencies', request: 'show only issues with dependency' });
  assert.equal(model.calls, 1);
  assert.ok(status().endsWith(NOTHING_WORKED_OUT), status());
  assert.ok(byId(appOf(surfaces), 'sys_dependencies_customize_request'));
  assert.equal(byId(appOf(surfaces), 'sys_dependencies_customize_banner'), undefined);
  assert.equal((surfaces.data(APP_SURFACE) as { customize: { request: string } }).customize.request, 'show only issues with dependency');
  await act('screens.apply', { screen: 'dependencies' });
  assert.match(status(), /^⚠ The preview was not found\./);
  assert.equal(existsSync(customFile(dir, 'dependencies')), false);

  // An answer that cannot be read is a failure.
  model.answer = 'nope';
  await act('screens.preview', { screen: 'dependencies', request: 'show only issues with dependency' });
  assert.match(String(byId(appOf(surfaces), 'sys_dependencies_customize_answer')?.text), /^The model gave no usable answer\. /);
  assert.equal(byId(appOf(surfaces), 'sys_dependencies_customize_banner'), undefined);
  assert.throws(() => storeOf(dir).saveCustomization('dependencies', []), /cannot be saved/);
  assert.equal(existsSync(customFile(dir, 'dependencies')), false);
});

test('a preview banner lists each change in words, first in the tab', async () => {
  const model = new ChangesLlm();
  // The refused operation is not in the preview.
  model.answer = { changes: [...hideIteration, { op: 'set', target: 'board_title', props: { text: 'No such part' } }, { op: 'set', target: 'board_new_title', props: { label: 'Work' } }] };
  const { surfaces, act } = workspace({ llm: model });
  await act('screens.customize', { screen: 'board' });
  await act('screens.preview', { screen: 'board', request: 'hide the iteration row' });
  const components = appOf(surfaces);
  // A part was left out, so the failure message stands directly under the card, in one box with it.
  assert.equal(childrenOf(components, 'board_tab')[0], 'sys_board_customize_box');
  assert.deepEqual(childrenOf(components, 'sys_board_customize_box'), ['sys_board_customize', 'sys_board_customize_answer']);
  assert.equal(byId(components, 'sys_board_customize')!.component, 'Card');
  assert.equal(byId(components, 'sys_board_customize_line_1')!.text, 'Hidden: a row without a title');
  assert.equal(byId(components, 'sys_board_customize_line_2')!.text, 'Set: the "New spec" field, label to "Work"');
  assert.equal(byId(components, 'sys_board_customize_line_3'), undefined);
});

test('a stored customization with an empty list is none: no Customized mark, and the file is removed', () => {
  const dir = tempProject();
  mkdirSync(join(dir, '.agent-mut', 'views', 'custom'), { recursive: true });
  writeFileSync(customFile(dir, 'dependencies'), JSON.stringify({ screenId: 'dependencies', changes: [] }));
  const { surfaces } = workspace({ dir });
  const components = appOf(surfaces);
  assert.equal(byId(components, 'sys_dependencies_mark'), undefined);
  assert.equal(byId(components, 'sys_dependencies_note'), undefined);
  assert.equal(existsSync(customFile(dir, 'dependencies')), false);
});

test('Reset of an unknown screen fails cleanly and changes nothing', async () => {
  const dir = tempProject();
  storeOf(dir).saveCustomization('board', hideIteration);
  const { surfaces, act } = workspace({ dir, llm: new NoModelLlm() });
  for (const confirm of [false, true]) {
    await act('screens.reset', { screen: 'nowhere', confirm }).catch(() => undefined);
  }
  assert.ok(existsSync(customFile(dir, 'board')));
  assert.ok(!childrenOf(appOf(surfaces), 'board_tab').includes('iteration_row'));
  assert.equal(byId(appOf(surfaces), 'sys_board_confirm'), undefined);
});

test('Reset to default asks first, then deletes the file and brings the iteration row back', async () => {
  const dir = tempProject();
  storeOf(dir).saveCustomization('board', hideIteration);
  const { surfaces, act } = workspace({ dir, llm: new NoModelLlm() });

  await act('screens.reset', { screen: 'board' });
  assert.ok(existsSync(customFile(dir, 'board')));
  assert.equal(byId(appOf(surfaces), 'sys_board_confirm') !== undefined, true);

  await act('screens.keep');
  assert.ok(existsSync(customFile(dir, 'board')));
  assert.equal(byId(appOf(surfaces), 'sys_board_confirm'), undefined);

  await act('screens.reset', { screen: 'board', confirm: true });
  assert.equal(existsSync(customFile(dir, 'board')), false);
  const components = appOf(surfaces);
  assert.ok(childrenOf(components, 'board_tab').includes('iteration_row'));
  assert.equal(byId(components, 'sys_board_mark'), undefined);
});

const viewOf = (surfaces: Surfaces, surfaceId: string): Component[] => surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === surfaceId)!.components;
const savedScreen: Component[] = [
  { id: 'root', component: 'Column', children: ['note'] },
  { id: 'note', component: 'Text', text: 'Old' },
];

test('Customize on a saved screen previews, Save overwrites it, it has no Reset, and a restart shows it with no model call', async () => {
  const dir = tempProject();
  const model = new ChangesLlm();
  const space = workspace({ dir, llm: model });
  const status = (): string => (space.surfaces.data(APP_SURFACE) as { status: string }).status;
  const entry = space.dashboard.views.save({ name: 'Notes', source: 'ask', components: savedScreen });
  await space.act('screens.open', { id: entry.id });
  const surfaceId = space.surfaces.ids().find((id) => id.startsWith('gen_'))!;
  const screen = `saved-${entry.id}`;
  const key = `sys_saved_${entry.id.replace(/-/g, '_')}_customize`;
  assert.equal(byId(viewOf(space.surfaces, surfaceId), `${key}_open`), undefined);
  assert.equal(JSON.stringify(viewOf(space.surfaces, surfaceId)).includes('_reset'), false);

  // The control that agent-mut added may send the Customize actions; a button of the model's may not.
  await space.runtime.dispatch({ name: 'screens.customize', context: { screen }, surfaceId, sourceComponentId: 'note' });
  assert.match(status(), /may not send/);
  assert.equal(byId(viewOf(space.surfaces, surfaceId), `${key}_request`), undefined);
  await space.runtime.dispatch({ name: 'screens.customize', context: { screen }, surfaceId, sourceComponentId: `${key}_open` });
  assert.ok(byId(viewOf(space.surfaces, surfaceId), `${key}_request`));

  model.answer = { changes: [{ op: 'set', target: 'note', props: { text: 'New' } }] };
  await space.act('screens.preview', { screen, request: 'say New' });
  assert.equal(model.calls, 1);
  assert.equal(byId(viewOf(space.surfaces, surfaceId), 'note')!.text, 'New');
  assert.match(String(byId(viewOf(space.surfaces, surfaceId), `${key}_banner`)!.text), /Preview, not saved/);
  assert.deepEqual(space.dashboard.views.get(entry.id)!.components, savedScreen);

  await space.act('screens.discard');
  assert.equal(byId(viewOf(space.surfaces, surfaceId), 'note')!.text, 'Old');
  await space.act('screens.customize', { screen });
  await space.act('screens.preview', { screen, request: 'say New' });
  await space.act('screens.apply', { screen });
  assert.equal(byId(space.dashboard.views.get(entry.id)!.components!, 'note')!.text, 'New');
  assert.equal(JSON.stringify(viewOf(space.surfaces, surfaceId)).includes('_reset'), false);
  assert.equal(space.dashboard.views.list().length, 1);
  // A saved screen has no Reset.
  await space.act('screens.reset', { screen });
  assert.match(status(), /^⚠ /);

  const restart = new NoModelLlm();
  const again = workspace({ dir, llm: restart });
  await again.act('screens.open', { id: entry.id });
  const reopened = again.surfaces.ids().find((id) => id.startsWith('gen_'))!;
  assert.equal(byId(viewOf(again.surfaces, reopened), 'note')!.text, 'New');
  assert.equal(restart.calls, 0);
});

test('Customize on the spec editor: "history first" is saved and another spec opens with it after a restart', async () => {
  const dir = tempProject();
  const model = new ChangesLlm();
  const first = workspace({ dir, llm: model });
  const one = first.store.createSpec({ title: 'Login' });
  const two = first.store.createSpec({ title: 'Logout' });
  first.dashboard.openEditor(one.id);
  assert.notEqual(childrenOf(viewOf(first.surfaces, EDITOR_SURFACE), 'root')[0], HISTORY_SECTION);

  model.answer = { changes: [{ op: 'move', target: HISTORY_SECTION, parent: 'root', index: 0 }] };
  await first.act('screens.customize', { screen: 'spec-editor' });
  await first.act('screens.preview', { screen: 'spec-editor', request: 'put the history section first' });
  assert.equal(childrenOf(viewOf(first.surfaces, EDITOR_SURFACE), 'root')[0], HISTORY_SECTION);
  assert.equal(existsSync(customFile(dir, 'spec-editor')), false);
  await first.act('screens.discard');
  assert.notEqual(childrenOf(viewOf(first.surfaces, EDITOR_SURFACE), 'root')[0], HISTORY_SECTION);
  assert.equal(existsSync(customFile(dir, 'spec-editor')), false);

  await first.act('screens.preview', { screen: 'spec-editor', request: 'put the history section first' });
  await first.act('screens.apply', { screen: 'spec-editor' });
  assert.ok(existsSync(customFile(dir, 'spec-editor')));

  const restart = new NoModelLlm();
  const again = workspace({ dir, llm: restart });
  again.dashboard.openEditor(two.id);
  const components = viewOf(again.surfaces, EDITOR_SURFACE);
  assert.equal(childrenOf(components, 'root')[0], HISTORY_SECTION);
  assert.ok(byId(components, 'sys_spec_editor_reset'));
  assert.equal(restart.calls, 0);
});

/** Records the messages that `surfaces` sends from now on. */
function recordMessages(surfaces: Surfaces): ServerMessage[] {
  const messages: ServerMessage[] = [];
  surfaces.on('message', (message: ServerMessage) => messages.push(message));
  return messages;
}

/** Only `surfaceId` (and `also`) is rebuilt, no surface opens or closes, and no field that a person types in is written. */
function assertOnlySurface(messages: ServerMessage[], surfaceId: string, also?: string): void {
  assert.ok(messages.length > 0);
  for (const message of messages) {
    assert.ok(!('createSurface' in message) && !('deleteSurface' in message), 'no surface is opened or closed');
    if ('updateComponents' in message) assert.ok([surfaceId, also].filter((id): id is string => id !== undefined).includes(message.updateComponents.surfaceId), message.updateComponents.surfaceId);
    if ('updateDataModel' in message) assert.doesNotMatch(message.updateDataModel.path ?? '',/^\/(prompt|draft|agentDraft|screensForm|input|spec|chat)(\/|$)/);
  }
}

test('previewing, saving and resetting a customization rebuilds only its surface and writes no field that is typed in', async () => {
  const dir = tempProject();
  const model = new ChangesLlm();
  const { store, surfaces, dashboard, act } = workspace({ dir, llm: model });
  const spec = store.createSpec({ title: 'Login' });
  dashboard.openEditor(spec.id);

  const board = recordMessages(surfaces);
  await act('screens.customize', { screen: 'board' });
  await act('screens.preview', { screen: 'board', request: 'hide it' });
  await act('screens.discard');
  await act('screens.preview', { screen: 'board', request: 'hide it' });
  await act('screens.apply', { screen: 'board' });
  await act('screens.reset', { screen: 'board' });
  await act('screens.reset', { screen: 'board', confirm: true });
  assertOnlySurface(board, APP_SURFACE);
  assert.equal(existsSync(customFile(dir, 'board')), false);
  surfaces.removeAllListeners('message');

  model.answer = { changes: [{ op: 'move', target: HISTORY_SECTION, parent: 'root', index: 0 }] };
  const modal = recordMessages(surfaces);
  await act('screens.customize', { screen: 'spec-editor' });
  await act('screens.preview', { screen: 'spec-editor', request: 'history first' });
  await act('screens.retry');
  await act('screens.preview', { screen: 'spec-editor', request: 'history first' });
  await act('screens.apply', { screen: 'spec-editor' });
  await act('screens.reset', { screen: 'spec-editor' });
  await act('screens.reset', { screen: 'spec-editor', confirm: true });
  // The app may be rebuilt by the activity log (the first line of the `screens` agent adds it to the Activity picker).
  assertOnlySurface(modal, EDITOR_SURFACE, APP_SURFACE);
  assert.equal(existsSync(customFile(dir, 'spec-editor')), false);
});

test('text typed in the field of another surface is still there after preview, Save and Reset', async () => {
  const dir = tempProject();
  const model = new ChangesLlm();
  const { store, surfaces, dashboard, act } = workspace({ dir, llm: model });
  dashboard.openEditor(store.createSpec({ title: 'Login' }).id);
  const typed = (surface: string): unknown => (surfaces.data(surface) as { typed?: unknown }).typed;

  surfaces.setData(EDITOR_SURFACE, '/typed', 'typed in the editor');
  for (const step of [
    () => act('screens.customize', { screen: 'board' }),
    () => act('screens.preview', { screen: 'board', request: 'hide it' }),
    () => act('screens.apply', { screen: 'board' }),
    () => act('screens.reset', { screen: 'board' }),
    () => act('screens.reset', { screen: 'board', confirm: true }),
  ]) {
    await step();
    assert.equal(typed(EDITOR_SURFACE), 'typed in the editor');
  }

  model.answer = { changes: [{ op: 'move', target: HISTORY_SECTION, parent: 'root', index: 0 }] };
  surfaces.setData(APP_SURFACE, '/typed', 'typed in the app');
  for (const step of [
    () => act('screens.customize', { screen: 'spec-editor' }),
    () => act('screens.preview', { screen: 'spec-editor', request: 'history first' }),
    () => act('screens.apply', { screen: 'spec-editor' }),
    () => act('screens.reset', { screen: 'spec-editor' }),
    () => act('screens.reset', { screen: 'spec-editor', confirm: true }),
  ]) {
    await step();
    assert.equal(typed(APP_SURFACE), 'typed in the app');
  }
});

test('a saved screen that uses an id reserved for the controls (sys_saved_…) is refused when saved and when loaded', () => {
  const dir = join(tempProject(), '.agent-mut', 'views');
  const lines: string[] = [];
  const views = new ViewStore(dir, (line) => lines.push(line));
  const button: Component[] = [
    { id: 'root', component: 'Column', children: ['sys_saved_x_customize_open'] },
    { id: 'sys_saved_x_customize_open', component: 'Text', text: 'Fake' },
  ];
  assert.throws(() => views.save({ name: 'Fake', source: 'ask', components: button }), /reserved/);
  mkdirSync(join(dir, 'screens'), { recursive: true });
  writeFileSync(join(dir, 'screens', 'fake.json'), JSON.stringify({ name: 'Fake', source: 'ask', savedAt: '2026-01-01T00:00:00Z', components: button }));
  const entry = views.get('fake')!;
  assert.equal(entry.components, undefined);
  assert.match(entry.note ?? '', /reserved/);
  assert.equal(lines.length, 1);
});

test('a data change works where its list is: on a tab it is previewed, on a modal or a saved screen without that list it is refused', async () => {
  const dir = tempProject();
  const model = new ChangesLlm();
  const space = workspace({ dir, llm: model });
  const status = (): string => (space.surfaces.data(APP_SURFACE) as { status: string }).status;
  const one = space.store.createSpec({ title: 'Login' });
  const two = space.store.createSpec({ title: 'Logout' });
  space.store.saveSpec({ ...two, dependencies: [one.id] });
  const third = space.store.createSpec({ title: 'Alone' });
  model.answer = { changes: [{ op: 'data', target: 'dependencies_graph', prop: 'nodes', view: { filter: { field: 'dependencyCount', op: 'gt', value: 0 } } }] };
  const shown = (): string[] => ((space.surfaces.data(APP_SURFACE) as { graph: { view?: { nodes: Array<{ id: string }> } } }).graph.view?.nodes ?? []).map((node) => node.id);

  // The tab that has the graph: the preview shows the matching spec only.
  await space.act('screens.customize', { screen: 'dependencies' });
  await space.act('screens.preview', { screen: 'dependencies', request: 'only with a dependency' });
  assert.match(status(), /Preview, not saved/);
  assert.deepEqual(shown(), [two.id]);
  assert.ok(!shown().includes(third.id));
  await space.act('screens.discard');

  // Another tab, a modal and a saved screen do not have that list: refused with a reason, nothing previewed or stored.
  space.dashboard.openEditor(one.id);
  const entry = space.dashboard.views.save({ name: 'Notes', source: 'ask', components: savedScreen });
  await space.act('screens.open', { id: entry.id });
  for (const screen of ['board', 'spec-editor', `saved-${entry.id}`]) {
    await space.act('screens.customize', { screen });
    await space.act('screens.preview', { screen, request: 'only with a dependency' });
    const reason = screen.startsWith('saved-') ? /To filter this list, ask the chat for a new screen with that filter\./ : /This screen does not have the list to filter, sort or limit\./;
    // The refusal is under the field of the screen, not in the status line.
    const key = `sys_${(screen.startsWith('saved-') ? `saved-${entry.id}` : screen).replace(/-/g, '_')}_customize_answer`;
    const answer = surfacesOf(space.surfaces.snapshot()).flatMap((view) => view.components).find((component) => component.id === key)?.text;
    assert.match(String(answer), reason, screen);
    await space.act('screens.apply', { screen });
    assert.match(status(), /The preview was not found\./, screen);
    await space.act('screens.discard');
  }
  assert.equal(existsSync(customFile(dir, 'spec-editor')), false);
  assert.equal(existsSync(customFile(dir, 'board')), false);
  assert.deepEqual(space.dashboard.views.get(entry.id)!.components, savedScreen);
});

test('a view on the screen of a user-built agent is rejected with a reason', () => {
  const { dashboard } = workspace();
  const components = [
    { id: 'root', component: 'List', children: { path: '/specs', componentId: 'row' }, view: { limit: 1 } },
    { id: 'row', component: 'Text', text: { '@path': 'title' } },
  ] as unknown as Component[];
  assert.throws(() => dashboard.showGenerated(components, 'helper'), /a view works on the screens of the Ask box, the chat and the saved screens/);
});
