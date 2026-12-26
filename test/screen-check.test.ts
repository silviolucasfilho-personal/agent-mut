import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { APP_SURFACE, GENERATED_PREFIX } from '../src/agents/dashboard.ts';
import { invalidScreen } from '../src/core/failures.ts';
import { keepCritics } from '../src/core/flow.ts';
import type { Column } from '../src/core/flow.ts';
import { SCREEN_SIZE, screenMessage, screenProblems } from '../src/core/screen-check.ts';
import { absolutePointer, getPointer } from '../web/redraw.js';
import { FakeLlm, settle, tempProject, workspace } from './helpers.ts';

// The one check of a generated screen on every path, empty views, and the critics of a proposed flow.

const statusOf = (surfaces: Surfaces): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
const generatedOf = (surfaces: Surfaces): string[] => surfaces.ids().filter((id) => id.startsWith(GENERATED_PREFIX));
const text = (value: unknown) => [{ id: 'root', component: 'Text', text: value }];
/** A list of the items at `path`, each a row that shows `binding`. */
const list = (path: string, binding: string) => [
  { id: 'root', component: 'List', children: { path, componentId: 'row' } },
  { id: 'row', component: 'Text', text: { '@path': binding } },
];
const nested = (binding: string) => [
  { id: 'root', component: 'List', children: { path: '/groups', componentId: 'group' } },
  { id: 'group', component: 'List', children: { path: 'items', componentId: 'item' } },
  { id: 'item', component: 'Text', text: { '@path': binding } },
];
const sized = (size: number) => text('x'.repeat(size - JSON.stringify(text('')).length));
const faulty = [
  { id: 'root', component: 'Column', children: ['name', 'go'] },
  { id: 'name', component: 'Text', text: { '@path': '/nothing' } },
  { id: 'label', component: 'Text', text: 'Move' },
  { id: 'go', component: 'Button', child: 'label', action: { event: { name: 'spec.move', context: {} } } },
];
const BOTH = screenMessage(['"go" sends the action "spec.move", which a screen may not send', '"name" binds to "/nothing", which is not in the data of the screen']);

test('a screen of 60,000 characters passes and one of 60,001 is too large', () => {
  assert.equal(SCREEN_SIZE, 60_000);
  assert.deepEqual(screenProblems(sized(60_000)), []);
  assert.deepEqual(screenProblems(sized(60_001)), ['too large']);
});

test('every problem is named in one message', () => {
  assert.equal(screenMessage(screenProblems(faulty, {})), BOTH);
});

test('a path is found or missing as the renderer resolves it; an empty value is there', () => {
  const data = { a: '', b: null, c: [], d: { e: 'x' }, rows: [{ name: '', none: null }] };
  const cases: Array<[string, string]> = [
    ['/a', ''],
    ['/b', ''],
    ['/c', ''],
    ['/d/e', ''],
    ['/d/f', ''],
    ['/missing', ''],
    ['name', '/rows/0'],
    ['none', '/rows/0'],
    ['other', '/rows/0'],
    ['/d/e', '/rows/0'],
  ];
  for (const [path, scope] of cases) {
    const rendererFinds = getPointer(data, absolutePointer(path, scope)) !== undefined;
    const screen = scope ? list('/rows', path) : text({ '@path': path });
    assert.equal(screenProblems(screen, data).length === 0, rendererFinds, `${path} in "${scope}"`);
  }
});

test('a path of a row is there when one row has it, and is not checked without rows; nested lists count all inner rows', () => {
  const ok = (screen: unknown, data: unknown): boolean => screenProblems(screen, data).length === 0;
  assert.ok(ok(list('/rows', 'name'), { rows: [] }));
  assert.ok(ok(list('/rows', 'name'), { rows: [{}, { name: 'x' }] }));
  assert.ok(!ok(list('/rows', 'name'), { rows: [{}, {}] }));
  assert.ok(!ok(list('/nothing', 'name'), {}));
  assert.ok(ok(nested('name'), { groups: [{ items: [] }, { items: [{ name: 'x' }] }] }));
  assert.ok(ok(nested('name'), { groups: [{ items: [] }] }));
  // The inner list needs one outer row that has it.
  assert.ok(ok(nested('name'), { groups: [{}, { items: [] }] }));
  assert.ok(!ok(nested('name'), { groups: [{}] }));
  assert.ok(!ok(nested('name'), { groups: [{ items: [{}] }] }));
});

test('a generated screen with a missing binding and a refused action is not shown, and the first problem is said in plain words', async () => {
  const { store, surfaces, act } = workspace({ llm: new FakeLlm([{ reply: 'ok', operations: [{ op: 'showSurface', components: faulty }] }]) });
  await act('assistant.prompt', { prompt: 'a screen' });
  // The Ask box says the first problem as a sentence, without the ids of components; the full list goes to the server log.
  const shown = 'The screen could not be built. A part of the screen does something that a screen is not allowed to do. Nothing was changed. Try again, or ask for the screen in other words.';
  assert.equal(statusOf(surfaces), `⚠ ${shown}`);
  assert.equal(store.activity().filter((entry) => entry.message === shown).length, 1);
  assert.doesNotMatch(statusOf(surfaces), /"go"|"name"|spec\.move/);
  assert.deepEqual(generatedOf(surfaces), []);
});

test('the chat, the Ask box, Save screen and reopening take 60,000 characters and refuse 60,001', async () => {
  for (const [size, problem] of [[60_000, ''], [60_001, 'too large']] as const) {
    const components = sized(size);
    const dir = tempProject();
    const folder = join(dir, '.agent-mut', 'views', 'screens');
    mkdirSync(folder, { recursive: true });
    const file = JSON.stringify({ name: 'By hand', source: 'ask', savedAt: '2026-01-01T00:00:00.000Z', components }, null, 4);
    writeFileSync(join(folder, 'by-hand.json'), file);
    const llm = new FakeLlm([
      { reply: 'Here.', lookups: [], proposals: [], screen: { title: 'Big', components } },
      { reply: 'ok', operations: [{ op: 'showSurface', components }] },
    ]);
    const { store, surfaces, runtime, act } = workspace({ dir, llm });
    const message = problem ? invalidScreen({ outcome: 'nothing' }, { reason: 'The screen is too large.' }).text : '';

    await act('chat.send', { text: 'Show a screen' });
    const inChat = problem ? invalidScreen({ outcome: 'nothing' }, { name: 'Big', reason: 'The screen is too large.' }).text : '';
    assert.equal(store.chatMessages()[1]!.text, ['Here.', inChat].filter(Boolean).join('\n\n'));
    await act('assistant.prompt', { prompt: 'a screen' });
    assert.equal(statusOf(surfaces).includes('too large'), problem !== '');
    if (problem) assert.ok(statusOf(surfaces).includes(message));

    store.addChatMessage({ role: 'assistant', text: 'x', time: new Date().toISOString(), screen: { title: 'Big', components: components as never } });
    let applied: boolean | undefined;
    await runtime.dispatch({ name: 'chat.saveScreen', context: { message: store.chatMessages().length - 1, name: 'Big' } }, (result) => (applied = result));
    assert.equal(applied, problem === '');
    const tooLarge = { reason: 'The screen is too large.' };
    if (problem) assert.equal(statusOf(surfaces), `⚠ ${invalidScreen({ outcome: 'nothing' }, tooLarge).text}`);

    await act('screens.open', { id: 'by-hand' });
    if (problem) assert.equal(statusOf(surfaces), `⚠ ${invalidScreen({ outcome: 'nothing' }, { name: 'By hand', ...tooLarge }).text}`);
    else assert.equal(statusOf(surfaces), 'Opened the screen "By hand".');
    // The saved screen is as it was.
    assert.equal(readFileSync(join(folder, 'by-hand.json'), 'utf8'), file);
  }
});

test('reopening a saved screen whose binding is missing shows the message and keeps the screen', async () => {
  const { surfaces, dashboard, act } = workspace();
  const entry = dashboard.views.save({ name: 'Old', source: 'ask', components: text({ '@path': '/nothing' }) as never });
  await act('screens.open', { id: entry.id });
  const refused = invalidScreen({ outcome: 'nothing' }, { name: 'Old', reason: 'A part of the screen shows information that the screen does not have.' }).text;
  assert.equal(statusOf(surfaces), `⚠ ${refused}`);
  assert.deepEqual(generatedOf(surfaces), []);
  assert.ok(dashboard.views.get(entry.id));
});

test('a list of a generated screen says when its view hides every row, and not when there is no spec', async () => {
  for (const component of ['List', 'Column', 'KanbanColumn']) {
    const column = component === 'KanbanColumn';
    const components = [
      { id: 'root', component, ...(column ? { title: 'Waiting' } : {}), children: { path: '/specs', componentId: 'row' }, view: { filter: { field: 'title', op: 'eq', value: 'none such' } } },
      { id: 'row', component: 'Text', text: { '@path': 'title' } },
    ];
    const { store, surfaces, act } = workspace({ llm: new FakeLlm([{ reply: 'ok', operations: [{ op: 'showSurface', components }] }]) });
    await act('assistant.prompt', { prompt: 'a screen' });
    const id = generatedOf(surfaces)[0]!;
    const shown = (): string => renderMarkdown(surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === id)!).markdown;
    assert.doesNotMatch(shown(), /The view hides/);
    store.createSpec({ title: 'Login' });
    await settle();
    assert.match(shown(), /The view hides all 1 items\./, component);
    // The column keeps its header.
    if (column) assert.match(shown(), /### Waiting\n\n_The view hides all 1 items\._/);
  }
});

test('a screen may not set hiddenText itself', async () => {
  const components = [{ id: 'root', component: 'Text', text: 'x', hiddenText: 'y' }];
  const problem = '"root" sets `hiddenText`, which only agent-mut sets';
  assert.deepEqual(screenProblems(components), [problem]);
  const { surfaces, dashboard, act } = workspace({ llm: new FakeLlm([{ reply: 'ok', operations: [{ op: 'showSurface', components }] }]) });
  await act('assistant.prompt', { prompt: 'a screen' });
  const shown = invalidScreen({ outcome: 'nothing' }, { reason: 'A part of the screen has a setting that only agent-mut may set.' }).text;
  assert.ok(statusOf(surfaces).includes(shown), statusOf(surfaces));
  assert.deepEqual(generatedOf(surfaces), []);
  assert.throws(() => dashboard.views.save({ name: 'Hidden', source: 'ask', components: components as never }), /only agent-mut sets/);
});

test('a list at the root of a generated screen with a view shows the rows its view keeps', async () => {
  const components = [
    { id: 'root', component: 'List', children: { path: '/specs', componentId: 'row' }, view: { filter: { field: 'title', op: 'eq', value: 'Login' } } },
    { id: 'row', component: 'Text', text: { '@path': 'title' } },
  ];
  const { store, surfaces, act } = workspace({ llm: new FakeLlm([{ reply: 'ok', operations: [{ op: 'showSurface', components }] }]) });
  store.createSpec({ title: 'Login' });
  await act('assistant.prompt', { prompt: 'a screen' });
  const id = generatedOf(surfaces)[0]!;
  assert.match(renderMarkdown(surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === id)!).markdown, /- Login/);
});

test('a saved screen whose inputs are bound to paths without data still opens', async () => {
  const components = [
    { id: 'root', component: 'Column', children: ['name', 'done', 'pick', 'echo', 'rows'] },
    { id: 'name', component: 'TextField', label: 'Name', value: { '@path': '/form/name' } },
    { id: 'done', component: 'CheckBox', label: 'Done', value: { '@path': '/form/done' } },
    { id: 'pick', component: 'ChoicePicker', options: [{ label: 'A', value: 'a' }], value: { '@path': '/choice' } },
    { id: 'echo', component: 'Text', text: { '@path': '/form/name' } },
    { id: 'rows', component: 'List', children: { path: '/columns', componentId: 'note' } },
    { id: 'note', component: 'TextField', label: 'Note', value: { '@path': 'note' } },
  ];
  const dir = tempProject();
  const folder = join(dir, '.agent-mut', 'views', 'screens');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'form.json'), JSON.stringify({ name: 'Form', source: 'ask', savedAt: '2026-01-01T00:00:00.000Z', components }));
  const { surfaces, act } = workspace({ dir });
  await act('screens.open', { id: 'form' });
  assert.equal(statusOf(surfaces), 'Opened the screen "Form".');
  assert.equal(generatedOf(surfaces).length, 1);
});

test('the Screens tab says when its view hides every saved screen, and not when none is saved', async () => {
  const { surfaces, dashboard, act } = workspace();
  dashboard.views.saveCustomization('screens', [{ op: 'data', target: 'screens_rows', prop: 'children', view: { filter: { field: 'name', op: 'eq', value: 'none such' } } }]);
  const line = (): string | undefined => (surfaces.data(APP_SURFACE) as { viewLines?: Record<string, string> }).viewLines?.screens_rows_empty;
  await act('screens.showView', { target: 'screens_rows' });
  assert.equal(line(), undefined);
  dashboard.views.save({ name: 'One', source: 'ask', components: text('x') as never });
  await act('screens.showView', { target: 'screens_rows' });
  assert.equal(line(), 'The view hides all 1 items. Show all lists them.');
});

const columns: Column[] = [
  { id: 'plan', title: 'Plan', agent: 'planner', critics: ['a'], criticRounds: 3 },
  { id: 'done', title: 'Done' },
];

test('a proposed flow keeps the critics and rounds it leaves out, by id or title, in any order', () => {
  const kept = { critics: ['a'], criticRounds: 3 };
  const agent = 'planner';
  assert.deepEqual(keepCritics([{ id: 'done', title: 'Done' }, { title: 'QA' }, { id: 'plan', title: 'Planning', agent }], columns), [{ id: 'done', title: 'Done' }, { title: 'QA' }, { id: 'plan', title: 'Planning', agent, ...kept }]);
  assert.deepEqual(keepCritics([{ title: 'Plan', agent, critics: null, criticRounds: null }], columns), [{ title: 'Plan', agent, ...kept }]);
  assert.deepEqual(keepCritics([{ id: 'plan', title: 'Plan', agent, critics: [] }], columns), [{ id: 'plan', title: 'Plan', agent, critics: [], criticRounds: 3 }]);
  // Without an agent there can be no critics.
  assert.deepEqual(keepCritics([{ id: 'plan', title: 'Plan' }], columns), [{ id: 'plan', title: 'Plan', criticRounds: 3 }]);
  assert.deepEqual(keepCritics([{ id: 'plan', title: 'Plan', critics: ['b'], criticRounds: 0 }], columns), [{ id: 'plan', title: 'Plan', critics: ['b'], criticRounds: 0 }]);
  assert.deepEqual(keepCritics([{ title: 'New', critics: null }], columns), [{ title: 'New' }]);
});

test('Apply of a chat flow proposal keeps the critics of the other columns and sets those it gives', async () => {
  const answers: unknown[] = [];
  const { store, act } = workspace({ llm: new FakeLlm(answers) });
  await act('agent.save', { name: 'critic-a', description: 'Criticizes.', instructions: 'Judge.', role: 'critic', tools: ['read'] });
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, critics: ['critic-a'], criticRounds: 3 } : c)) }, { dirty: true });
  const proposed = store.flow.columns.map((c) => ({ id: c.id, title: c.title, agent: c.agent, closes: c.closes, ...(c.id === 'spec' ? { critics: ['critic-a'], criticRounds: 1 } : {}) }));
  answers.push({ reply: 'ok', lookups: [], proposals: [], operations: [{ op: 'setFlow', columns: [...proposed, { title: 'QA' }] }] });
  await act('chat.send', { text: 'Add a column QA' });
  await act('chat.accept', { message: 1, proposal: 0 });
  const of = (id: string) => store.flow.columns.find((c) => c.id === id)!;
  assert.deepEqual([of('plan').critics, of('plan').criticRounds], [['critic-a'], 3]);
  assert.deepEqual([of('spec').critics, of('spec').criticRounds], [['critic-a'], 1]);
  assert.ok(store.flow.columns.some((c) => c.title === 'QA'));
});

test('Apply of a flow proposal that removes an agent and omits critics drops the critics', async () => {
  const answers: unknown[] = [];
  const { store, act } = workspace({ llm: new FakeLlm(answers) });
  await act('agent.save', { name: 'critic-a', description: 'Criticizes.', instructions: 'Judge.', role: 'critic', tools: ['read'] });
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, critics: ['critic-a'] } : c)) }, { dirty: true });
  const proposed = store.flow.columns.map((c) => ({ id: c.id, title: c.title, closes: c.closes, ...(c.id === 'plan' ? {} : { agent: c.agent }) }));
  answers.push({ reply: 'ok', lookups: [], proposals: [], operations: [{ op: 'setFlow', columns: proposed }] });
  await act('chat.send', { text: 'Take the agent off Plan' });
  await act('chat.accept', { message: 1, proposal: 0 });
  const plan = store.flow.columns.find((c) => c.id === 'plan')!;
  assert.deepEqual([plan.agent, plan.critics], [undefined, undefined]);
});
