import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Builder } from '../src/a2ui/protocol.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import { appComponents } from '../src/agents/views/app.ts';
import { HISTORY_SECTION, answerComponents, chatComponents, confirmArchiveComponents, editorComponents, healthComponents, langfuseComponents, settingsComponents, treeComponents } from '../src/agents/views/panels.ts';
import { ViewStore } from '../src/core/views.ts';
import { settle, tempProject, workspace } from './helpers.ts';

// The ids of the components of the interface, and the ids a generated or saved screen may not use.

const byId = (components: Component[], id: string): Component | undefined => components.find((component) => component.id === id);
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
  // Each tab has its top component.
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
  // The History section is found by its role, not by the spec.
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
  assert.equal(byId(components, 'agent_row')?.child, 'app_row_23');
});

test('a saved screen that uses an id reserved for the controls (sys_saved_…) is refused when saved and when loaded', () => {
  const dir = join(tempProject(), '.agent-mut', 'views');
  const lines: string[] = [];
  const views = new ViewStore(dir, (line) => lines.push(line));
  const button: Component[] = [
    { id: 'root', component: 'Column', children: ['sys_saved_x_open'] },
    { id: 'sys_saved_x_open', component: 'Text', text: 'Fake' },
  ];
  assert.throws(() => views.save({ name: 'Fake', source: 'ask', components: button }), /reserved/);
  mkdirSync(join(dir, 'screens'), { recursive: true });
  writeFileSync(join(dir, 'screens', 'fake.json'), JSON.stringify({ name: 'Fake', source: 'ask', savedAt: '2026-01-01T00:00:00Z', components: button }));
  const entry = views.get('fake')!;
  assert.equal(entry.components, undefined);
  assert.match(entry.note ?? '', /reserved/);
  assert.equal(lines.length, 1);
});

test('a view on the screen of a user-built agent is rejected with a reason', () => {
  const { dashboard } = workspace();
  const components = [
    { id: 'root', component: 'List', children: { path: '/specs', componentId: 'row' }, view: { limit: 1 } },
    { id: 'row', component: 'Text', text: { '@path': 'title' } },
  ] as unknown as Component[];
  assert.throws(() => dashboard.showGenerated(components, 'helper'), /a view works on the screens of the Ask box, the chat and the saved screens/);
});
