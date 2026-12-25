import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component, Json } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { NOTHING_WORKED_OUT, describeScreen, draw, evaluate, nothingChanged } from '../src/agents/customize-eval.ts';
import type { EvalScreen, Evaluation } from '../src/agents/customize-eval.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import type { Change } from '../src/core/customize.ts';
import { FIELDS, activeViews, applyView } from '../src/core/dataview.ts';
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
  override async json(): Promise<unknown> {
    this.calls++;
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
    const previewed = statusOf(surfaces).replace(/^⚠ /, '');
    assert.equal(appOf(surfaces).some((component) => component.id === 'sys_screens_customize_save'), false);
    await act('screens.apply', { screen: 'screens', changes });
    assert.ok(statusOf(surfaces).endsWith(previewed), `${statusOf(surfaces)} / ${previewed}`);
    assert.doesNotMatch(previewed, /_/);
  }
  model.answer = { changes: [onEmptyList] };
  await act('screens.preview', { screen: 'screens', request: 'change it' });
  assert.equal(statusOf(surfaces), '⚠ Nothing was changed. The saved screens: nothing to show yet.');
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
