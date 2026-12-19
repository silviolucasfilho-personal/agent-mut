import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import { Builder } from '../src/a2ui/protocol.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { appComponents } from '../src/agents/views/app.ts';
import { customizedText } from '../src/agents/views/custom.ts';
import { applyChanges, validateChanges } from '../src/core/customize.ts';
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
/** The ids that a customization can target: every id that is not a counter id. */
const targetable = (components: Component[]): string[] => components.map((component) => component.id).filter((id) => !/^(app|c)_[a-z]+_\d+$/.test(id));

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

test('every id of the app surface that is not a counter id is the same across builds with different data, and unique', async () => {
  const plain = workspace();
  const busy = workspace();
  busy.store.createSpec({ title: 'Login' });
  const ids = (w: typeof plain): string[] => targetable(appComponents({ store: w.store, admin: true, apiKeySet: false })).filter((id) => !id.startsWith('board_column_'));
  const first = ids(plain);
  await busy.act('flow.add', { columns: busy.store.flow.columns.map((c) => ({ id: c.id, title: c.title, agentSel: ['none'], wip: '', closes: false })), title: 'QA' });
  await settle();
  assert.deepEqual(ids(busy), first);
  assert.equal(new Set(first).size, first.length);
  // Each tab has its top component, which the customization is applied inside.
  for (const tab of ['board', 'flow', 'agents', 'activity', 'steps', 'archived', 'dependencies', 'insights', 'screens']) assert.ok(first.includes(`${tab}_tab`), tab);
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
  assert.match(views.customization('flow').note ?? '', /not valid JSON/);
  assert.match(views.customization('agents').note ?? '', /cannot be set/);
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
  assert.equal(customizedText(1), 'Customized · 1 change could not be applied');
  await act('flow.add', { columns: store.flow.columns.map((c) => ({ id: c.id, title: c.title, agentSel: ['none'], wip: '', closes: false })), title: 'QA' });
  await settle();
  const components = appOf(surfaces);
  assert.ok(childrenOf(components, 'board_row').includes('board_column_qa'));
  assert.ok(!childrenOf(components, 'board_tab').includes('iteration_row'));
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
    assert.match(String(byId(components, `sys_${tab}_note`)?.text), /^The customization of this screen was not applied: /, tab);
    assert.equal(byId(components, `sys_${tab}_mark`), undefined);
  }
  assert.ok(childrenOf(components, 'board_tab').includes('iteration_row'));
  assert.equal(byId(components, 'user_b'), undefined);
  assert.equal(JSON.stringify(store.activity()).match(/refused the customization/g)?.length, 4);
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
