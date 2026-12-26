import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component, Json } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { NOTHING_WORKED_OUT, cannotDoReasons, describeScreen, draw, evaluate, nothingChanged } from '../src/agents/customize-eval.ts';
import type { EvalScreen, Evaluation } from '../src/agents/customize-eval.ts';
import type { LlmRequest } from '../src/agents/llm.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { CUSTOM_TABS, customizedText } from '../src/agents/views/custom.ts';
import { DEFAULT_DEP_PICKER } from '../src/agents/views/data.ts';
import { answerComponents, chatComponents, editorComponents, healthComponents, langfuseComponents, treeComponents } from '../src/agents/views/panels.ts';
import { parseAnswer } from '../src/core/customize.ts';
import type { Change } from '../src/core/customize.ts';
import { BOARD_COLUMN_PREFIX, FIELDS, activeViews, applyView } from '../src/core/dataview.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { NoModelLlm, tempProject, workspace } from './helpers.ts';

// What Customize does with each operation of an answer, and when it offers Save.

const components: Component[] = [
  { id: 'root', component: 'Column', children: ['help', 'box', 'list', 'empty', 'live'] },
  { id: 'help', component: 'Text', text: 'Help' },
  { id: 'box', component: 'Card', child: 'inner' },
  { id: 'inner', component: 'Column', children: ['add'] },
  { id: 'add', component: 'Button', child: 'add_label', action: { event: { name: 'sync.run', context: {} } } },
  { id: 'add_label', component: 'Text', text: 'Add' },
  { id: 'list', component: 'Column', children: { path: '/rows', componentId: 'row' } },
  { id: 'row', component: 'Text', text: { '@path': 'name' } },
  { id: 'empty', component: 'Column', children: { path: '/none', componentId: 'none_row' } },
  { id: 'none_row', component: 'Text', text: { '@path': 'name' } },
  { id: 'live', component: 'Text', text: { '@path': '/status' } },
];
const rows = [
  { name: 'Ada', source: 'chat', savedAt: '2026-01-01', openable: true },
  { name: 'Bob', source: 'chat', savedAt: '2026-01-02', openable: true },
];

/** A screen whose `list` is viewed as the Screens list is, to test the evaluation on its own. */
function screen(saved: Change[] = []): EvalScreen {
  return {
    components,
    root: 'root',
    saved,
    data: (changes) => {
      const view = activeViews(changes).find((change) => change.target === 'screens_rows')?.view;
      return { status: 'Ready', none: [], rows: view ? applyView(rows, view, FIELDS.screen).items : rows } as unknown as Json;
    },
    problem: () => undefined,
  };
}

/** The same, with `list` under the id of a real data target. */
function listScreen(saved: Change[] = [], items: typeof rows = rows): EvalScreen {
  const renamed = components.map((component) =>
    component.id === 'root' ? { ...component, children: ['help', 'screens_rows'] } : component.id === 'list' ? { ...component, id: 'screens_rows' } : component,
  );
  return {
    ...screen(saved),
    components: renamed,
    data: (changes) => {
      const view = activeViews(changes).find((change) => change.target === 'screens_rows')?.view;
      return { rows: view ? applyView(items, view, FIELDS.screen).items : items, none: [] } as unknown as Json;
    },
  };
}

const hide = (target: string): Change => ({ op: 'hide', target });
const show = (target: string): Change => ({ op: 'show', target });
const set = (target: string, props: Record<string, string>): Change => ({ op: 'set', target, props });
const filter = (value: string, op: 'eq' | 'ne' = 'eq'): Change => ({ op: 'data', target: 'screens_rows', prop: 'children', view: { filter: { field: 'name', op, value } } });
const causes = (result: Evaluation): string[] => result.refused.map((one) => one.cause.kind);
const marks = (result: Evaluation): boolean[] => result.accepted.map((one) => one.visible);

test('the description marks parts as shown, hidden by a saved hide or removed by a saved filter, and declares empty lists', () => {
  const { parts } = describeScreen(screen([hide('help'), set('inner', { align: 'center' })]));
  assert.equal(parts.find((part) => part.id === 'help')!.state, 'hidden');
  for (const id of ['row', 'add_label', 'inner', 'live']) assert.equal(parts.some((part) => part.id === id), false, id);
  assert.equal(parts.find((part) => part.id === 'add')!.title, 'Add');
  const filtered = describeScreen(listScreen([filter('Nobody')]));
  assert.equal(filtered.parts.find((part) => part.id === 'screens_rows')!.state, 'filtered');
  assert.deepEqual(filtered.lists, [{ id: 'screens_rows', name: 'saved screens', count: 2 }]);
  assert.deepEqual(describeScreen(listScreen([], [])).lists, [{ id: 'screens_rows', name: 'saved screens', count: 0 }]);
});

test('each operation is judged on its own, and only a visible change offers Save', () => {
  const mixed = evaluate(screen(), [hide('row'), hide('help'), set('live', { variant: 'caption' }), hide('nowhere'), hide('add_label')]);
  assert.equal(mixed.save, true);
  assert.deepEqual(mixed.accepted.map((one) => one.change), [hide('help')]);
  assert.deepEqual(causes(mixed), ['cannot', 'cannot', 'missing', 'cannot']);

  const refused = evaluate(screen(), [hide('row'), hide('nowhere')]);
  assert.equal(refused.save, false);
  assert.equal(nothingChanged(refused), 'Nothing was changed. A text without a title cannot be changed. A part that the request names is not on this screen.');

  const still = evaluate(screen(), [set('help', { text: 'Help' }), hide('empty'), hide('help'), show('help')]);
  assert.equal(still.save, false);
  assert.deepEqual(marks(still), [false, false, false, false]);
  assert.match(nothingChanged(still), /The "Help" text: already looks as requested\./);
  assert.match(nothingChanged(still), /A section without a title: nothing to show yet\./);

  for (const answer of [[], undefined, 'nope']) assert.equal(nothingChanged(evaluate(screen(), answer)), NOTHING_WORKED_OUT);
});

test('a filter that matches every row, or is on an empty list, is accepted without Save', () => {
  const every = evaluate(listScreen(), [filter('Nobody', 'ne')]);
  assert.equal(every.save, false);
  assert.equal(nothingChanged(every), 'Nothing was changed. The saved screens: already looks as requested.');
  const empty = evaluate(listScreen([], []), [filter('Ada')]);
  assert.equal(empty.save, false);
  assert.equal(nothingChanged(empty), 'Nothing was changed. The saved screens: nothing to show yet.');
});

test('a hidden part refuses a set until it is shown, and a show cannot undo a saved filter', () => {
  const saved = [hide('help')];
  const refused = evaluate(screen(saved), [set('help', { text: 'New' })]);
  assert.equal(nothingChanged(refused), 'Nothing was changed. The "Help" text is hidden right now.');
  const shown = evaluate(screen(saved), [show('help'), set('help', { text: 'New' })]);
  assert.deepEqual([shown.save, marks(shown), causes(shown)], [true, [true, true], []]);
  const filtered = evaluate(listScreen([filter('Nobody')]), [show('screens_rows')]);
  assert.equal(nothingChanged(filtered), 'Nothing was changed. The saved screens list is hidden by a saved filter on the saved screens; Reset to default removes the filter.');
  // A saved hide of the same part does not cover the filter.
  const both = evaluate(listScreen([filter('Nobody'), hide('screens_rows')]), [show('screens_rows')]);
  assert.deepEqual([both.save, causes(both)], [false, ['filtered']]);
  assert.equal(nothingChanged(both), nothingChanged(filtered));
});

test('a property set to what is drawn without it, or to a value that is ignored, gives no Save', () => {
  const plain: Component[] = [
    { id: 'root', component: 'Column', children: ['help', 'add', 'items'] },
    { id: 'help', component: 'Text', text: 'Help' },
    { id: 'add', component: 'Button', child: 'add_label', action: { event: { name: 'sync.run', context: {} } } },
    { id: 'add_label', component: 'Text', text: 'Add' },
    { id: 'items', component: 'List', children: { path: '/none', componentId: 'none_row' } },
    { id: 'none_row', component: 'Text', text: { '@path': 'name' } },
  ];
  const input: EvalScreen = { ...screen(), components: plain };
  const to = (target: string, props: Record<string, string | number | boolean>): Change => ({ op: 'set', target, props });
  const same = [
    to('help', { variant: 'body' }),
    to('help', { plain: false }),
    to('help', { weight: 0 }),
    to('help', { weight: '2' }),
    to('add', { variant: 'default' }),
    to('items', { direction: 'vertical' }),
    to('items', { emptyText: 'Nothing here yet.' }),
    to('root', { justify: 'start' }),
    to('root', { align: 'stretch' }),
  ];
  for (const change of same) {
    const result = evaluate(input, [change]);
    assert.deepEqual([result.save, marks(result), causes(result)], [false, [false], []], JSON.stringify(change));
  }
  const different = [
    to('help', { variant: 'h1' }),
    to('help', { weight: 2 }),
    to('add', { variant: 'primary' }),
    to('items', { direction: 'horizontal' }),
    to('items', { emptyText: 'None' }),
    to('root', { align: 'center' }),
    hide('items'),
  ];
  for (const change of different) assert.equal(evaluate(input, [change]).save, true, JSON.stringify(change));
});

test('the description of each kind of screen: every tab with its data list, a modal and a saved screen', async () => {
  const { store, dashboard, surfaces, act } = workspace();
  const lists: Record<string, string> = {
    flow: 'flow_list',
    agents: 'agents_list',
    activity: 'activity_list',
    steps: 'steps_rows',
    archived: 'archived_list',
    dependencies: 'dependencies_graph',
    insights: 'insights_sections',
    screens: 'screens_rows',
  };
  for (const tab of CUSTOM_TABS) {
    const description = dashboard.screenDescription(tab.id);
    assert.equal(description.parts.find((part) => part.id === tab.root)?.state, 'shown', tab.id);
    const list = lists[tab.id];
    if (list) assert.ok(description.lists.some((one) => one.id === list), tab.id);
  }
  assert.ok(dashboard.screenDescription('board').lists.some((one) => one.id.startsWith(BOARD_COLUMN_PREFIX)));
  assert.deepEqual(dashboard.screenDescription('screens').lists, [{ id: 'screens_rows', name: 'saved screens', count: 0 }]);

  dashboard.openEditor(store.createSpec({ title: 'Login' }).id);
  const editor = dashboard.screenDescription('spec-editor');
  assert.ok(editor.parts.some((part) => part.id === 'history_section'));
  assert.equal(editor.lists.find((one) => one.id === 'history_rows')?.name, 'history entries');

  const entry = dashboard.views.save({
    name: 'Notes',
    source: 'ask',
    components: [
      { id: 'root', component: 'Column', children: ['note'] },
      { id: 'note', component: 'Text', text: 'Old' },
    ],
  });
  await act('screens.open', { id: entry.id });
  assert.ok(surfaces.ids().some((id) => id.startsWith('gen_')));
  assert.deepEqual(dashboard.screenDescription(`saved-${entry.id}`), {
    parts: [
      { id: 'root', kind: 'Column', state: 'shown' },
      { id: 'note', kind: 'Text', title: 'Old', state: 'shown' },
    ],
    lists: [],
  });
});

test('a mixed answer with a visible change previews and stores the same operations on both paths', async () => {
  const changes = [
    { op: 'hide', target: 'iteration_row' },
    { op: 'hide', target: 'nowhere' },
    { op: 'hide', target: 'sys_board_reset' },
  ];
  const run = async (path: 'dashboard' | 'direct'): Promise<{ stored: unknown; board: unknown }> => {
    const dir = tempProject();
    const model = new AnswerLlm();
    model.answer = { changes };
    const { surfaces, act } = workspace({ dir, llm: model });
    const board = (): unknown => appOf(surfaces).find((component) => component.id === 'board_tab')!.children;
    if (path === 'dashboard') {
      await act('screens.preview', { screen: 'board', request: 'hide the iteration row' });
      assert.equal((board() as string[]).includes('iteration_row'), false);
      assert.ok(appOf(surfaces).some((component) => component.id === 'sys_board_customize_save'));
      await act('screens.apply', { screen: 'board' });
    } else await act('screens.apply', { screen: 'board', changes });
    return { stored: JSON.parse(readFileSync(join(dir, '.agent-mut', 'views', 'custom', 'board.json'), 'utf8')).changes, board: board() };
  };
  const previewed = await run('dashboard');
  assert.deepEqual(previewed.stored, [{ op: 'hide', target: 'iteration_row' }]);
  assert.deepEqual(await run('direct'), previewed);
});

test('of two operations with the same result the first is visible; a part hidden by the same answer', () => {
  assert.deepEqual(marks(evaluate(screen(), [hide('help'), hide('help')])), [true, false]);
  assert.deepEqual(marks(evaluate(listScreen(), [filter('Ada'), filter('Bob', 'ne')])), [true, false]);
  const after = evaluate(screen(), [set('help', { text: 'New' }), hide('help')]);
  assert.deepEqual(marks(after), [false, true]);
  const before = evaluate(screen(), [hide('help'), set('help', { text: 'New' })]);
  assert.deepEqual([marks(before), causes(before)], [[true], ['hidden']]);
  const view = filter('Ada');
  assert.deepEqual(marks(evaluate(listScreen(), [view, hide('screens_rows')])), [false, true]);
  assert.deepEqual(causes(evaluate(listScreen(), [hide('screens_rows'), view])), ['hidden']);
});

test('drawing is the same each time, an evaluation changes no input, and a long answer is quick', () => {
  const input = screen([hide('help')]);
  const before = structuredClone({ components, saved: input.saved });
  const data = input.data([]);
  assert.equal(draw(components, 'root', data).content, draw(components, 'root', data).content);
  const started = performance.now();
  evaluate(input, Array.from({ length: 60 }, (_, index) => set('add', { variant: index % 2 ? 'primary' : 'borderless' })));
  assert.ok(performance.now() - started < 5000);
  assert.deepEqual({ components, saved: input.saved }, before);
});

// Both paths, on a workspace.

class AnswerLlm extends NoModelLlm {
  answer: unknown;
  request: LlmRequest | undefined;
  override async json(request?: LlmRequest): Promise<unknown> {
    this.calls++;
    this.request = request;
    return this.answer;
  }
}

const appOf = (surfaces: Surfaces): Component[] => surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!.components;
const statusOf = (surfaces: Surfaces): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
const onEmptyList = { op: 'data', target: 'screens_rows', prop: 'children', view: { filter: { field: 'name', op: 'eq', value: 'x' } } };

test('a filter on the empty Screens tab says "nothing to show yet" on both paths, and no message holds a component id', async () => {
  const model = new AnswerLlm();
  const { surfaces, act } = workspace({ llm: model });
  const answers: unknown[][] = [
    [onEmptyList],
    [{ op: 'hide', target: 'board_card' }, { op: 'hide', target: 'sys_screens_mark' }, { op: 'set', target: 'screens_intro', props: { variant: 'huge' } }, { op: 'data', target: 'screens_intro', prop: 'children', view: {} }, { op: 'data', target: 'dependencies_graph', prop: 'nodes', view: {} }],
    [],
  ];
  for (const changes of answers) {
    model.answer = { changes };
    await act('screens.preview', { screen: 'screens', request: 'change it' });
    // A failure is said under the field, not in the status line.
    const previewed = String(textIn(surfaces, 'sys_screens_customize_answer'));
    assert.equal(appOf(surfaces).some((component) => component.id === 'sys_screens_customize_save'), false);
    await act('screens.apply', { screen: 'screens', changes });
    assert.ok(statusOf(surfaces).endsWith(previewed), `${statusOf(surfaces)} / ${previewed}`);
    assert.doesNotMatch(previewed, /_/);
  }
  model.answer = { changes: [onEmptyList] };
  await act('screens.preview', { screen: 'screens', request: 'change it' });
  assert.equal(statusOf(surfaces), '⚠ Nothing was changed. The saved screens: nothing to show yet.');
});

interface Told {
  components: Array<{ id: string; title?: string; state?: string }>;
  lists: Array<{ id: string; name: string; count: number; empty?: boolean }>;
}
const told = (model: AnswerLlm): Told => JSON.parse(/<screen id="[^"]+">\n(.*)\n<\/screen>/.exec(model.request!.prompt)![1]!) as Told;
const textIn = (surfaces: Surfaces, id: string): unknown => appOf(surfaces).find((component) => component.id === id)?.text;

test('the prompt holds the screen only: its components, its lists with counts, empty, hidden and filtered parts marked', async () => {
  const dir = tempProject();
  const model = new AnswerLlm();
  model.answer = { changes: [] };
  const { dashboard, act } = workspace({ dir, llm: model });
  for (const tab of CUSTOM_TABS) {
    // Read before the request: its model call adds a line to the step ledger, which the Steps list shows.
    const description = dashboard.screenDescription(tab.id);
    await act('screens.preview', { screen: tab.id, request: 'change it' });
    const { components, lists } = told(model);
    assert.deepEqual(components.map((one) => one.id), description.parts.map((part) => part.id), tab.id);
    assert.deepEqual(lists, description.lists.map((list) => ({ ...list, ...(list.count === 0 ? { empty: true } : {}) })), tab.id);
    assert.match(model.request!.system, /children of a Card or a Button cannot be changed/);
    assert.match(model.request!.system, /a "show" operation on it, never "notOnScreen"/);
  }
  await act('screens.preview', { screen: 'screens', request: 'change it' });
  // The row of the delete confirmation is a control, not a list.
  assert.deepEqual(told(model).lists, [{ id: 'screens_rows', name: 'saved screens', count: 0, empty: true }]);

  const entry = dashboard.views.save({ name: 'Notes', source: 'ask', components: [{ id: 'root', component: 'Column', children: ['note'] }, { id: 'note', component: 'Text', text: 'Old' }] });
  dashboard.views.saveCustomization('screens', [{ op: 'data', target: 'screens_rows', prop: 'children', view: { filter: { field: 'name', op: 'eq', value: 'none such' } } }]);
  await act('screens.preview', { screen: 'screens', request: 'change it' });
  assert.equal(told(model).components.find((one) => one.id === 'screens_rows')!.state, 'filtered out');

  await act('screens.open', { id: entry.id });
  await act('screens.preview', { screen: `saved-${entry.id}`, request: 'only the newest' });
  assert.match(model.request!.system, /This is a saved screen: write a request to filter, sort or limit what it shows as a \{"op":"data".*never as a "cannotDo" entry.*when the screen has no list/);
  assert.doesNotMatch(model.request!.system, /Only these components can|the listed components/);
  assert.deepEqual(told(model).lists, []);

  const listed = dashboard.views.save({
    name: 'Specs',
    source: 'ask',
    components: [
      { id: 'root', component: 'Column', children: ['spec_list'] },
      { id: 'spec_list', component: 'List', children: { path: '/specs', componentId: 'spec_row' } },
      { id: 'spec_row', component: 'Text', text: { path: 'title' } },
    ],
  });
  await act('screens.open', { id: listed.id });
  await act('screens.preview', { screen: `saved-${listed.id}`, request: 'only the newest' });
  assert.match(model.request!.system, /This is a saved screen: write a request to filter.*never as a "cannotDo" entry/);
  assert.match(model.request!.system, /Component "spec_list", prop "children"/);
  assert.deepEqual(told(model).lists, [{ id: 'spec_list', name: 'specs', count: 0, empty: true }]);
});

test('a filter on a saved screen is refused with what to do; the other operations of the answer still preview', async () => {
  const reason = 'To filter this list, ask the chat for a new screen with that filter.';
  const model = new AnswerLlm();
  const { surfaces, dashboard, act } = workspace({ llm: model });
  const entry = dashboard.views.save({ name: 'Notes', source: 'ask', components: [{ id: 'root', component: 'Column', children: ['note', 'other'] }, { id: 'note', component: 'Text', text: 'Old' }, { id: 'other', component: 'Text', text: 'Stays' }] });
  await act('screens.open', { id: entry.id });
  const id = `saved-${entry.id}`;
  const key = `sys_saved_${entry.id.replace(/-/g, '_')}_customize`;
  const shownText = (component: string): unknown =>
    surfacesOf(surfaces.snapshot()).flatMap((view) => view.components).find((one) => one.id === component)?.text;
  const filtering = { op: 'data', target: 'root', prop: 'children', view: { filter: { field: 'title', op: 'eq', value: 'x' } } };

  model.answer = { changes: [filtering] };
  await act('screens.customize', { screen: id });
  await act('screens.preview', { screen: id, request: 'only x' });
  assert.equal(shownText(`${key}_answer`), `The request was refused. ${reason} Nothing was changed. Check what you asked for and try again.`);
  assert.equal(shownText(`${key}_save_label`), undefined);

  model.answer = { changes: [filtering, { op: 'hide', target: 'note' }] };
  await act('screens.preview', { screen: id, request: 'only x, and hide the note' });
  // What was left out is said once, in the message under the preview.
  assert.equal(shownText(`${key}_not_applied_1`), undefined);
  assert.equal(String(shownText(`${key}_answer`)).split(reason).length, 2);
  assert.equal(shownText(`${key}_save_label`), 'Save');
});

test('the prompt of a panel has its own lists only', async () => {
  const model = new AnswerLlm();
  model.answer = { changes: [] };
  const { store, dashboard, act } = workspace({ llm: model });
  dashboard.openEditor(store.createSpec({ title: 'Login' }).id);
  await act('screens.preview', { screen: 'spec-editor', request: 'change it' });
  assert.deepEqual(told(model).lists.map((list) => list.name).sort(), ['comments', 'history entries']);
});

test('every described list on every screen has a real name, and a row of controls is not one', () => {
  const { store, dashboard } = workspace();
  dashboard.setAdmin(true);
  const spec = store.createSpec({ title: 'Login' });
  const other = store.createSpec({ title: 'Other' });
  const panel = (components: Component[]) => describeScreen({ components, root: 'root', saved: [], data: () => ({}), problem: () => undefined }).lists;
  const lists = [
    ...CUSTOM_TABS.flatMap((tab) => dashboard.screenDescription(tab.id).lists),
    ...panel(editorComponents(store, undefined, spec.id, { sel: [other.id], picker: { ...DEFAULT_DEP_PICKER, open: true } })),
    ...panel(answerComponents(store, spec)),
    ...panel(chatComponents()),
    ...panel(treeComponents()),
    ...panel(healthComponents()),
    ...panel(langfuseComponents(true)),
  ];
  for (const list of lists) assert.ok(!['list', 'rows'].includes(list.name), `${list.id}: ${list.name}`);
  for (const id of ['activity_more_row', 'steps_more_row', 'screens_confirm_list', 'chat_stop_row']) assert.equal(lists.some((list) => list.id === id), false, id);
});

test('a refused data operation on an empty list says that the list is empty', () => {
  const invalid = { op: 'data', target: 'screens_rows', prop: 'children', view: { filter: { field: 'name', op: 'startsWith', value: 'A' } } };
  assert.equal(nothingChanged(evaluate(listScreen([], []), [invalid])), 'Nothing was changed. The list of saved screens is empty, so there is nothing to change yet.');
  assert.deepEqual(causes(evaluate(listScreen(), [invalid])), ['view']);
});

test('a wrong-shaped filter written directly on an empty list names the field', async () => {
  const { surfaces, act } = workspace();
  const changes = [{ op: 'data', target: 'screens_rows', prop: 'children', view: { filter: [{ field: 'name' }] } }];
  await act('screens.apply', { screen: 'screens', changes });
  assert.match(statusOf(surfaces), /The request was refused\. .*a filter must be an object.*Nothing was changed\./);
  assert.doesNotMatch(statusOf(surfaces), /is empty/);
});

test('after a hide is saved the prompt has the part marked hidden, and a show previews it with Save', async () => {
  const model = new AnswerLlm();
  const { surfaces, act } = workspace({ llm: model });
  await act('screens.apply', { screen: 'board', changes: [{ op: 'hide', target: 'iteration_row' }] });
  model.answer = { changes: [{ op: 'show', target: 'iteration_row' }] };
  await act('screens.preview', { screen: 'board', request: 'show the iteration row' });
  assert.equal(told(model).components.find((one) => one.id === 'iteration_row')!.state, 'hidden');
  assert.ok(appOf(surfaces).some((component) => component.id === 'sys_board_customize_save'));
});

test('cannotDo is read with or without operations and list, and an empty list wins over why', () => {
  assert.deepEqual(parseAnswer({ changes: [], cannotDo: [{ name: ' a\nchart ', why: 'notOnScreen' }, { why: 'cannotChange' }] }), { changes: [], cannotDo: [{ name: 'a chart', why: 'notOnScreen' }] });
  const changes = [{ op: 'hide', target: 'a' }];
  assert.deepEqual(parseAnswer({ changes, cannotDo: [{ name: 'rows', why: 'cannotChange', list: 'agents_list' }] }), { changes, cannotDo: [{ name: 'rows', why: 'cannotChange', list: 'agents_list' }] });
  assert.deepEqual(parseAnswer({ kind: 'workspace', changes: [], cannotDo: [{ name: 'a chart', why: 'notOnScreen' }] }), { changes: [] });
  const lists = [{ id: 'screens_rows', name: 'saved screens', count: 0 }];
  const empty = 'The list of saved screens is empty, so there is nothing to change yet';
  assert.deepEqual(
    cannotDoReasons(lists, 'The Screens tab', [
      { name: 'the list', why: 'notOnScreen', list: 'screens_rows' },
      { name: 'the list', why: 'cannotChange', list: 'the saved screens list' },
      { name: 'the rows of the screens list', why: 'cannotChange' },
      { name: 'a chart', why: 'notOnScreen' },
    ]),
    [empty, empty, 'The rows of the screens list cannot be changed', 'The Screens tab has no chart'],
  );
});

test('with nothing accepted every reason is given, with no Save and not the fixed message', async () => {
  const model = new AnswerLlm();
  const { surfaces, dashboard, act } = workspace({ llm: model });
  // Only an admin's Flow tab has the flow rules.
  dashboard.setAdmin(true);
  const cases = [
    ['flow', { name: 'guardrails section', why: 'notOnScreen' }, 'The Flow tab has no guardrails section.'],
    ['agents', { name: 'rows of the agents list', why: 'cannotChange', list: 'agents_list' }, 'The rows of the agents list cannot be changed.'],
    ['screens', { name: 'saved screens list', why: 'notOnScreen', list: 'screens_rows' }, 'The list of saved screens is empty, so there is nothing to change yet.'],
  ] as const;
  for (const [screen, entry, reason] of cases) {
    model.answer = { changes: [], cannotDo: [entry] };
    await act('screens.customize', { screen });
    await act('screens.preview', { screen, request: 'change it' });
    assert.equal(textIn(surfaces, `sys_${screen}_customize_answer`), `The request was refused. ${reason} Nothing was changed. Check what you asked for and try again.`);
    assert.equal(appOf(surfaces).some((component) => component.id === `sys_${screen}_customize_save`), false, screen);
    if (screen === 'flow') assert.ok(appOf(surfaces).some((component) => component.id === 'flow_rules_list'));
  }
});

test('a preview and a direct save list every change, with the no-effect mark, and everything that was not applied', async () => {
  const changes = [{ op: 'hide', target: 'screens_intro' }, onEmptyList, { op: 'hide', target: 'nowhere' }, { op: 'hide', target: 'sys_screens_mark' }];
  const cannotDo = [{ name: 'the weather panel', why: 'notOnScreen' }];
  const reasons = ['A part that the request names is not on this screen', 'The controls of agent-mut cannot be changed', 'The Screens tab has no weather panel'];

  const model = new AnswerLlm();
  model.answer = { changes, cannotDo };
  const previewed = workspace({ llm: model });
  await previewed.act('screens.preview', { screen: 'screens', request: 'change it' });
  assert.match(String(textIn(previewed.surfaces, 'sys_screens_customize_line_1')), /^Hidden: the "Screens that .*" text$/);
  assert.match(String(textIn(previewed.surfaces, 'sys_screens_customize_line_2')), /^Shown differently: the saved screens: .*\(no visible effect right now\)$/);
  // Each reason once: in the message under the preview, not in a list of the banner too.
  // The snapshot keeps a component that an earlier draw sent; what counts is that nothing on the screen holds it now.
  const holders = appOf(previewed.surfaces).filter((component) => Array.isArray(component.children) && component.children.map(String).includes('sys_screens_customize_not_applied'));
  assert.deepEqual(holders, []);
  const said = String(textIn(previewed.surfaces, 'sys_screens_customize_answer'));
  for (const reason of reasons) assert.equal(said.split(`${reason}.`).length, 2, reason);

  const dir = tempProject();
  const direct = workspace({ dir });
  await direct.act('screens.apply', { screen: 'screens', changes, cannotDo });
  const status = statusOf(direct.surfaces);
  assert.match(status, /^The Screens screen is customized\. Changes: Hidden: .*\(no visible effect right now\)\. Part of the request was not made\. /);
  for (const reason of reasons) assert.ok(status.includes(`${reason}.`), reason);
  assert.doesNotMatch(status, /screens_|nowhere|sys_/);
  assert.doesNotMatch(readFileSync(join(dir, '.agent-mut', 'views', 'custom', 'screens.json'), 'utf8'), /weather|cannotDo/);
});

test('every path that saves stores the visible and the no-effect operation of a mixed preview, and nothing else', async () => {
  const note: Component = { id: 'note', component: 'Text', text: 'Old' };
  const other: Component = { id: 'other', component: 'Text', text: 'Stays' };
  const gone = hide('nowhere');
  const cannotDo = [{ name: 'the weather panel', why: 'notOnScreen' }];
  const filtering = { op: 'data', target: 'root', prop: 'children', view: { filter: { field: 'title', op: 'eq', value: 'x' } } };
  const tab = [{ op: 'hide', target: 'screens_intro' }, onEmptyList];
  const modal = [hide('history_section'), set('spec_actions', { justify: 'start' })];
  const saved = [hide('note'), set('root', { justify: 'start' })];
  // The Save button after a preview of the model's answer, and a list of changes written directly.
  for (const path of ['button', 'direct'] as const) {
    for (const kind of ['tab', 'modal', 'saved'] as const) {
      const at = `${kind}, ${path}`;
      const dir = tempProject();
      const model = new AnswerLlm();
      const { store, dashboard, surfaces, act } = workspace({ dir, llm: model });
      let screen = 'screens';
      let specId = '';
      let savedId = '';
      if (kind === 'modal') {
        screen = 'spec-editor';
        specId = store.createSpec({ title: 'Login' }).id;
        dashboard.openEditor(specId);
      } else if (kind === 'saved') {
        savedId = dashboard.views.save({ name: 'Notes', source: 'ask', components: [{ id: 'root', component: 'Column', children: ['note', 'other'] }, note, other] }).id;
        screen = `saved-${savedId}`;
        await act('screens.open', { id: savedId });
      }
      const accepted = { tab, modal, saved }[kind];
      const changes = [...accepted, gone, ...(kind === 'saved' ? [filtering] : [])];
      if (path === 'button') {
        model.answer = { changes, cannotDo };
        await act('screens.preview', { screen, request: 'change it' });
        await act('screens.apply', { screen });
      } else {
        await act('screens.apply', { screen, changes, cannotDo });
        assert.match(statusOf(surfaces), /\(no visible effect right now\)\. Part of the request was not made\. /, at);
      }

      const views = new ViewStore(viewsDir(join(dir, '.agent-mut')));
      if (kind === 'saved') {
        assert.deepEqual(views.get(savedId)!.components, [{ id: 'root', component: 'Column', children: ['other'], justify: 'start' }, note, other], at);
        continue;
      }
      assert.deepEqual(views.customization(screen).changes, accepted, at);
      const again = workspace({ dir });
      if (kind === 'modal') again.dashboard.openEditor(specId);
      const mark = surfacesOf(again.surfaces.snapshot())
        .flatMap((view) => view.components)
        .find((component) => component.id === `sys_${screen.replace('-', '_')}_mark_text`);
      assert.equal(mark?.text, customizedText(0), at);
    }
  }
});

test('a mixed answer previews and stores the accepted operations only, and a show takes a saved hide out of the file', async () => {
  const dir = tempProject();
  const file = join(dir, '.agent-mut', 'views', 'custom', 'board.json');
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).saveCustomization('board', [{ op: 'hide', target: 'iteration_row' }]);
  const model = new AnswerLlm();
  const { surfaces, act } = workspace({ dir, llm: model });
  model.answer = { changes: [{ op: 'show', target: 'iteration_row' }, { op: 'hide', target: 'nowhere' }] };
  await act('screens.preview', { screen: 'board', request: 'show the iteration row' });
  const board = (): unknown => appOf(surfaces).find((component) => component.id === 'board_tab')!.children;
  assert.ok((board() as string[]).includes('iteration_row'));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).changes, [{ op: 'hide', target: 'iteration_row' }]);
  await act('screens.apply', { screen: 'board' });
  assert.equal(existsSync(file), false);
  assert.ok((board() as string[]).includes('iteration_row'));
});
