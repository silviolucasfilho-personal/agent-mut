import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component, ServerMessage } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { APP_SURFACE, CHAT_SURFACE, EDITOR_SURFACE, GENERATED_PREFIX, NO_SCREENS, SAVE_SCREEN_BUTTON, generatedComponents } from '../src/agents/dashboard.ts';
import type { Runtime } from '../src/agents/runtime.ts';
import { invalidScreen, missingItem, refusedRequest } from '../src/core/failures.ts';
import { SCREEN_NAME_EMPTY, SCREEN_NAME_LONG, ViewStore, screenNameTaken, unopenableFailure, viewsDir } from '../src/core/views.ts';
import type { Store } from '../src/core/store.ts';
import { FakeLlm, NoModelLlm, settle, tempProject, workspace } from './helpers.ts';

// Saved screens: a generated screen of the Ask box or the chat, saved under a name in `.agent-mut/views/screens/`,
// and shown again without the model.

/**
 * The stored components of an open saved screen: without the controls agent-mut adds to it (the Customize row, whose
 * ids start with `sys_`), and without the references to them in the children of the others.
 */
function withoutControls(components: Component[]): Component[] {
  const added = (id: unknown): boolean => typeof id === 'string' && id.startsWith('sys_');
  return components
    .filter((component) => !added(component.id))
    .map((component) => (Array.isArray(component.children) ? { ...component, children: component.children.filter((child) => !added(child)) } : component));
}

const table: Component[] = [
  { id: 'root', component: 'Column', children: ['heading', 'rows'] },
  { id: 'heading', component: 'Text', text: 'In Review', variant: 'h3' },
  { id: 'rows', component: 'List', children: { path: '/specs', componentId: 'row' } },
  { id: 'row', component: 'Text', text: { '@path': 'title' } },
];
const columnsScreen: Component[] = [
  { id: 'root', component: 'List', children: { path: '/columns', componentId: 'column' } },
  { id: 'column', component: 'Text', text: { '@path': 'title' } },
];
/** A chat answer that shows `table`. */
const chatShowing = { reply: 'The table lists the specs.', lookups: [], proposals: [], screen: { title: 'Specs', components: table } };

type ScreensData = { rows: Array<{ id: string; name: string; detail: string; note: string; open: Array<{ id: string }> }>; empty: string; confirm: Array<{ id: string; text: string }> };
/** The message of a refused name. */
const refusedName = (reason: string): string => refusedRequest({ outcome: 'nothing' }, { reason }).text;
const statusOf = (surfaces: Surfaces): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
const screensOf = (surfaces: Surfaces): ScreensData => (surfaces.data(APP_SURFACE) as { screens: ScreensData }).screens;
const generatedOf = (surfaces: Surfaces): string[] => surfaces.ids().filter((id) => id.startsWith(GENERATED_PREFIX));
const componentsOf = (surfaces: Surfaces, id: string): Component[] => surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === id)!.components;
const saveNote = (surfaces: Surfaces, id: string): string => (surfaces.data(id) as { saveScreen: { note: string } }).saveScreen.note;
const folderOf = (store: Store): string => join(viewsDir(store.dir), 'screens');
/** Presses the Save screen button under the generated screen `surfaceId`, with `name` typed in its field. */
const save = (runtime: Runtime, surfaceId: string, name: string) =>
  runtime.dispatch({ name: 'screens.save', context: { surfaceId, name }, surfaceId, sourceComponentId: SAVE_SCREEN_BUTTON });
/** A project with saved screens in it, written as the store writes them. */
function projectWith(...screens: Array<{ name: string; components: Component[]; source?: 'ask' | 'chat' }>): { dir: string; ids: string[] } {
  const dir = tempProject();
  const views = new ViewStore(viewsDir(join(dir, '.agent-mut')));
  return { dir, ids: screens.map((screen) => views.save({ name: screen.name, source: screen.source ?? 'chat', components: screen.components }).id) };
}

test('the store keeps a saved screen as one JSON file that a new store reads back; rename rewrites it and delete removes it', () => {
  const dir = join(tempProject(), '.agent-mut', 'views');
  const views = new ViewStore(dir);
  assert.deepEqual(views.list(), []);
  const saved = views.save({ name: '  Specs table  ', source: 'chat', components: table });
  assert.equal(saved.name, 'Specs table');
  assert.match(saved.savedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.deepEqual(readdirSync(join(dir, 'screens')), [`${saved.id}.json`]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'screens', `${saved.id}.json`), 'utf8')), { id: saved.id, name: 'Specs table', source: 'chat', savedAt: saved.savedAt, components: table });

  const again = new ViewStore(dir);
  assert.deepEqual(again.list(), [{ id: saved.id, name: 'Specs table', source: 'chat', savedAt: saved.savedAt, components: table }]);
  assert.equal(again.find(' SPECS TABLE ')?.id, saved.id);
  assert.deepEqual(again.names(), ['Specs table']);
  again.rename(saved.id, 'Board table');
  assert.equal(new ViewStore(dir).get(saved.id)?.name, 'Board table');
  // The file is named by the id, so a rename keeps the one file.
  assert.deepEqual(readdirSync(join(dir, 'screens')), [`${saved.id}.json`]);
  again.delete(saved.id);
  assert.deepEqual(new ViewStore(dir).list(), []);
  assert.deepEqual(readdirSync(join(dir, 'screens')), []);
});

test('a name is required, at most 60 characters and unique with case ignored, for Save and Rename; a refused one writes nothing', () => {
  const dir = join(tempProject(), '.agent-mut', 'views');
  const views = new ViewStore(dir);
  const files = (): string[] => readdirSync(join(dir, 'screens'));
  const first = views.save({ name: 'Specs table', source: 'ask', components: table });
  const refused: Array<[unknown, string]> = [
    ['', SCREEN_NAME_EMPTY],
    ['   ', SCREEN_NAME_EMPTY],
    [undefined, SCREEN_NAME_EMPTY],
    ['x'.repeat(61), SCREEN_NAME_LONG],
    ['specs table', screenNameTaken('Specs table')],
    [' SPECS TABLE ', screenNameTaken('Specs table')],
  ];
  for (const [name, reason] of refused) assert.throws(() => views.save({ name, source: 'chat', components: table }), { message: refusedName(reason) }, String(name));
  assert.deepEqual(files(), [`${first.id}.json`]);
  assert.equal(SCREEN_NAME_LONG, 'A screen name has at most 60 characters.');

  const second = views.save({ name: ` ${'x'.repeat(60)} `, source: 'chat', components: table });
  assert.equal(second.name, 'x'.repeat(60));
  assert.throws(() => views.rename(second.id, 'SPECS table'), { message: refusedName(screenNameTaken('Specs table')) });
  assert.throws(() => views.rename(second.id, ''), { message: refusedName(SCREEN_NAME_EMPTY) });
  assert.throws(() => views.rename(second.id, 'y'.repeat(61)), { message: refusedName(SCREEN_NAME_LONG) });
  // Its own name in another case is no clash.
  assert.equal(views.rename(first.id, 'SPECS TABLE').name, 'SPECS TABLE');
  assert.deepEqual(views.list().map((entry) => entry.name).sort(), ['SPECS TABLE', 'x'.repeat(60)]);
  assert.equal(files().length, 2);
});

test('a hand-edited file with a disallowed action, broken JSON or a rejected component is refused with a note and logged once; the workspace still starts', async () => {
  const dir = tempProject();
  const folder = join(dir, '.agent-mut', 'views', 'screens');
  mkdirSync(folder, { recursive: true });
  const mover = [
    { id: 'root', component: 'Column', children: ['go'] },
    { id: 'go_label', component: 'Text', text: 'Move' },
    { id: 'go', component: 'Button', child: 'go_label', action: { event: { name: 'spec.move', context: { card: 's1', column: 'done' } } } },
  ];
  writeFileSync(join(folder, 'bad-action.json'), JSON.stringify({ name: 'Mover', source: 'chat', savedAt: '2026-01-01T00:00:00.000Z', components: mover }));
  writeFileSync(join(folder, 'broken.json'), '{ "name": "Broken", ');
  writeFileSync(join(folder, 'html.json'), JSON.stringify({ name: 'Html', source: 'ask', savedAt: '2026-01-02T00:00:00.000Z', components: [{ id: 'root', component: 'Html', html: '<script>' }] }));
  const llm = new NoModelLlm();
  const { store, surfaces, dashboard, act } = workspace({ dir, llm });

  // The list keeps each one with its note and without Open; the broken file is named by its file.
  const noteOf = (name: string, reason: string): string => invalidScreen({ outcome: 'nothing' }, { name, reason }).text;
  const notes = [
    noteOf('broken', 'Its file could not be read.'),
    noteOf('Mover', 'A part of the screen does something that a screen is not allowed to do.'),
    noteOf('Html', 'The screen uses a kind of part that does not exist.'),
  ];
  assert.equal(notes[0], 'The screen "broken" could not be built. Its file could not be read. Nothing was changed. Try again, or ask for the screen in other words.');
  assert.deepEqual(
    screensOf(surfaces).rows.map((row) => [row.name, row.note, row.open]),
    [
      ['broken', notes[0], []],
      ['Mover', notes[1], []],
      ['Html', notes[2], []],
    ],
  );
  assert.doesNotMatch(JSON.stringify(screensOf(surfaces).rows.map((row) => row.note)), /JSON|spec\.move|unknown component/);
  assert.equal(screensOf(surfaces).empty, '');
  // None of them is offered to the model.
  assert.deepEqual(dashboard.savedScreenNames(), []);
  const refusals = (): string[] => store.activity().filter((line) => line.agent === 'views').map((line) => line.message).sort();
  // One entry each, with the text of the note.
  assert.deepEqual(refusals(), [...notes].sort());
  assert.doesNotMatch(JSON.stringify(store.activity()), /JSON|spec\.move|unknown component/);

  await act('screens.open', { id: 'bad-action' });
  const refused = invalidScreen({ outcome: 'nothing' }, { name: 'Mover', reason: 'A part of the screen does something that a screen is not allowed to do.' }).text;
  assert.equal(statusOf(surfaces), `⚠ ${refused}`);
  assert.deepEqual(generatedOf(surfaces), []);
  // Read again, and not logged again.
  assert.equal(refusals().length, 3);
  // Nothing else stopped: the board still works.
  await act('spec.create', { title: 'Login' });
  assert.equal(store.specs().length, 1);
  assert.equal(llm.calls, 0);
});

test('Save screen under a chat screen stores it; after a restart the Screens tab lists it and Open shows the current specs, with no model call', async () => {
  const { store, surfaces, runtime, act } = workspace({ llm: new FakeLlm([chatShowing]) });
  const login = store.createSpec({ title: 'Login' });
  await act('chat.send', { text: 'Show me a table of the specs' });
  const surfaceId = generatedOf(surfaces)[0]!;
  // Under the model's components: a name field and the Save screen button, which names its screen.
  const shown = componentsOf(surfaces, surfaceId);
  assert.deepEqual(generatedComponents(shown), table);
  const button = shown.find((component) => component.id === SAVE_SCREEN_BUTTON)!;
  assert.deepEqual(button.action, { event: { name: 'screens.save', context: { surfaceId, name: { '@path': '/saveScreen/name' } } } });
  assert.deepEqual((surfaces.data(surfaceId) as { saveScreen: unknown }).saveScreen, { name: '', note: '' });

  await save(runtime, surfaceId, '  Specs table ');
  assert.equal(statusOf(surfaces), 'Saved the screen "Specs table". It is in the Screens tab.');
  assert.deepEqual((surfaces.data(surfaceId) as { saveScreen: unknown }).saveScreen, { name: '', note: 'Saved as "Specs table". Open it again from the Screens tab.' });
  const files = readdirSync(folderOf(store));
  assert.equal(files.length, 1);
  const stored = JSON.parse(readFileSync(join(folderOf(store), files[0]!), 'utf8')) as { name: string; source: string; components: unknown };
  assert.deepEqual([stored.name, stored.source, stored.components], ['Specs table', 'chat', table]);
  assert.deepEqual(screensOf(surfaces).rows.map((row) => row.name), ['Specs table']);

  // A restart, with a model that may not be called.
  const model = new NoModelLlm();
  const again = workspace({ dir: store.projectDir, llm: model });
  const [row] = screensOf(again.surfaces).rows;
  assert.equal(row!.name, 'Specs table');
  assert.match(row!.detail, /^Saved \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC · from the chat$/);
  assert.equal(row!.note, '');
  assert.deepEqual(row!.open, [{ id: row!.id }]);
  const markdown = renderMarkdown(surfacesOf(again.surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!, { tab: 'Screens', actions: true });
  assert.ok(markdown.tabFound);
  assert.match(markdown.markdown, /Specs table/);
  assert.match(markdown.markdown, /screens\.open \{"id":"[a-z0-9-]+"\}/);

  again.store.createSpec({ title: 'Logout' });
  const generating: unknown[] = [];
  again.surfaces.on('message', (message: ServerMessage) => {
    if ('updateDataModel' in message && message.updateDataModel.path === '/generating') generating.push(message.updateDataModel.value);
  });
  await again.act('screens.open', { id: row!.id });
  const opened = generatedOf(again.surfaces);
  assert.equal(opened.length, 1);
  // As it was saved, without a Save screen bar.
  assert.deepEqual(withoutControls(componentsOf(again.surfaces, opened[0]!)), table);
  assert.deepEqual((again.surfaces.data(opened[0]!) as { specs: Array<{ title: string }> }).specs.map((spec) => spec.title), ['Login', 'Logout']);
  assert.equal(statusOf(again.surfaces), 'Opened the screen "Specs table".');
  assert.deepEqual(generating, []);

  // The open screen follows the board: a moved spec shows its new column without opening it again. (Build has no
  // agent, so the move itself makes no model call either.)
  await again.act('spec.move', { card: login.id, column: 'build' });
  await settle();
  const specs = (again.surfaces.data(opened[0]!) as { specs: Array<{ id: string; column: string }> }).specs;
  assert.equal(specs.find((spec) => spec.id === login.id)!.column, 'build');
  assert.equal(model.calls, 0);
});

test('only the Save screen button may send screens.save from a generated screen; a screen with a disallowed action or a bar id is not shown', async () => {
  const sneaky = [
    { id: 'root', component: 'Column', children: ['save'] },
    { id: 'save_label', component: 'Text', text: 'Save' },
    { id: 'save', component: 'Button', child: 'save_label', action: { event: { name: 'screens.save', context: { name: 'Sneaky' } } } },
  ];
  const clash = [
    { id: 'root', component: 'Text', text: 'x' },
    { id: SAVE_SCREEN_BUTTON, component: 'Text', text: 'y' },
  ];
  const llm = new FakeLlm([
    { reply: 'ok', operations: [{ op: 'showSurface', components: sneaky }] },
    { reply: 'ok', operations: [{ op: 'showSurface', components: table }] },
    { reply: 'ok', operations: [{ op: 'showSurface', components: clash }] },
  ]);
  const { store, surfaces, runtime, act } = workspace({ llm });
  // Its button would be refused on click, so the screen is not shown.
  await act('assistant.prompt', { prompt: 'a screen' });
  assert.match(statusOf(surfaces), /The screen could not be built\. A part of the screen does something that a screen is not allowed to do\./);
  assert.deepEqual(generatedOf(surfaces), []);

  await act('assistant.prompt', { prompt: 'a table' });
  const surfaceId = generatedOf(surfaces)[0]!;
  await runtime.dispatch({ name: 'screens.save', context: { surfaceId, name: 'Sneaky' }, surfaceId, sourceComponentId: 'save' });
  assert.equal(statusOf(surfaces), `⚠ ${refusedRequest({ outcome: 'nothing' }, { reason: 'This screen may not send the action "screens.save".' }).text}`);
  assert.equal(existsSync(folderOf(store)), false);

  // A screen that uses an id of the bar is rejected as a duplicate, and nothing opens.
  await act('assistant.prompt', { prompt: 'another screen' });
  assert.match(statusOf(surfaces), /The screen could not be built\. Two parts of the screen share one name\./);
  assert.deepEqual(generatedOf(surfaces), [surfaceId]);
});

// A view on a component of a generated screen: filter, sort and limit of the specs it lists.
const viewed = (view: unknown): Component[] => [
  { id: 'root', component: 'Column', children: ['rows'] },
  { id: 'rows', component: 'List', children: { path: '/specs', componentId: 'row' }, view } as Component,
  { id: 'row', component: 'Text', text: { '@path': 'title' } },
];
const logView = { filter: { field: 'title', op: 'contains', value: 'Log' }, sort: [{ field: 'title', direction: 'desc' }] };
const titlesOf = (surfaces: Surfaces, id: string): string[] => (surfaces.data(id) as { views: { rows: Array<{ title: string }> } }).views.rows.map((row) => row.title);

test('a generated screen with a view lists only the matching rows, in the order of the view, and follows the specs', async () => {
  const llm = new FakeLlm([{ reply: 'Here.', lookups: [], proposals: [], screen: { title: 'Logs', components: viewed(logView) } }]);
  const { store, surfaces, act } = workspace({ llm });
  for (const title of ['Login', 'Signup', 'Logout']) store.createSpec({ title });
  await act('chat.send', { text: 'Show the log specs as a list' });
  const surfaceId = generatedOf(surfaces)[0]!;
  assert.deepEqual(titlesOf(surfaces, surfaceId), ['Logout', 'Login']);
  const rows = componentsOf(surfaces, surfaceId).find((component) => component.id === 'rows')!;
  assert.deepEqual(rows.children, { path: '/views/rows', componentId: 'row' });
  assert.equal(rows.view, undefined);
  // The whole list is still there for the other components of the screen.
  assert.equal((surfaces.data(surfaceId) as { specs: unknown[] }).specs.length, 3);
  store.createSpec({ title: 'Logbook' });
  await settle();
  assert.deepEqual(titlesOf(surfaces, surfaceId), ['Logout', 'Login', 'Logbook']);
});

test('a view with an unknown field or operator rejects the generated screen with a reason, and nothing opens', async () => {
  const unknownField = { filter: { field: 'colour', op: 'eq', value: 'red' } };
  const unknownOperator = { filter: { field: 'title', op: 'matches', value: 'x' } };
  const llm = new FakeLlm([
    { reply: 'ok', operations: [{ op: 'showSurface', components: viewed(unknownField) }] },
    { reply: 'ok', operations: [{ op: 'showSurface', components: viewed(unknownOperator) }] },
  ]);
  const { surfaces, act } = workspace({ llm });
  await act('assistant.prompt', { prompt: 'a screen' });
  assert.match(statusOf(surfaces), /^⚠ The screen could not be built\. The list has no value of that name to filter or sort by\. Nothing was changed\. /);
  await act('assistant.prompt', { prompt: 'another screen' });
  assert.match(statusOf(surfaces), /^⚠ The screen could not be built\. The filter uses a comparison that does not exist\. Nothing was changed\. /);
  assert.deepEqual(generatedOf(surfaces), []);
});

test('a saved screen keeps its view: after a restart it shows only the matching rows, with no model call; an old screen without a view loads', async () => {
  const { dir, ids } = projectWith({ name: 'Logs', components: viewed(logView) }, { name: 'Specs table', components: table });
  const model = new NoModelLlm();
  const { store, surfaces, act } = workspace({ dir, llm: model });
  for (const title of ['Login', 'Signup', 'Logout']) store.createSpec({ title });
  assert.deepEqual(screensOf(surfaces).rows.map((row) => row.note), ['', '']);
  await act('screens.open', { id: ids[0]! });
  const surfaceId = generatedOf(surfaces)[0]!;
  assert.deepEqual(titlesOf(surfaces, surfaceId), ['Logout', 'Login']);
  store.createSpec({ title: 'Logbook' });
  await settle();
  assert.deepEqual(titlesOf(surfaces, surfaceId), ['Logout', 'Login', 'Logbook']);
  // The stored file still holds the view, not the rewritten binding.
  assert.deepEqual(new ViewStore(viewsDir(store.dir)).get(ids[0]!)!.components, viewed(logView));
  await act('screens.open', { id: ids[1]! });
  assert.equal(model.calls, 0);
});

test('a saved screen that is open has no Save screen button: screens.save from it is refused', async () => {
  const { dir, ids } = projectWith({ name: 'Specs table', components: table });
  const { surfaces, runtime, act } = workspace({ dir, llm: new NoModelLlm() });
  await act('screens.open', { id: ids[0]! });
  const surfaceId = generatedOf(surfaces)[0]!;
  await save(runtime, surfaceId, 'Copy');
  assert.equal(statusOf(surfaces), `⚠ ${refusedRequest({ outcome: 'nothing' }, { reason: 'This screen may not send the action "screens.save".' }).text}`);
  assert.deepEqual(screensOf(surfaces).rows.map((row) => row.name), ['Specs table']);
});

test('Save screen refuses an empty, a 61-character and a duplicate name with a one-line message, and stores nothing', async () => {
  const { store, surfaces, runtime, act } = workspace({ llm: new FakeLlm([chatShowing]) });
  await act('chat.send', { text: 'Show the specs' });
  const surfaceId = generatedOf(surfaces)[0]!;
  await save(runtime, surfaceId, 'Specs table');
  for (const [name, reason] of [['', SCREEN_NAME_EMPTY], ['x'.repeat(61), SCREEN_NAME_LONG], ['specs table', screenNameTaken('Specs table')]] as const) {
    await save(runtime, surfaceId, name);
    assert.equal(statusOf(surfaces), `⚠ ${refusedName(reason)}`, name);
    // The message is shown next to the button by the page, so the note under the bar does not say it too.
    assert.equal(saveNote(surfaces, surfaceId), '', name);
  }
  assert.equal(readdirSync(folderOf(store)).length, 1);
  assert.deepEqual(screensOf(surfaces).rows.map((row) => row.name), ['Specs table']);
});

test('a missing screen reads the same from lookup by id, lookup by name and the save bar, with one Activity entry each', async () => {
  const { store, surfaces, dashboard, runtime, act } = workspace({ llm: new FakeLlm([chatShowing]) });
  const unnamed = missingItem({ outcome: 'nothing' }, 'screen').text;
  const entries = (text: string): number => store.activity().filter((entry) => entry.message === text).length;

  await act('screens.open', { id: 'gone' });
  assert.equal(statusOf(surfaces), `⚠ ${unnamed}`);
  assert.equal(entries(unnamed), 1);

  // By name, the same message with the name that was asked for.
  assert.throws(() => dashboard.openScreenNamed('Nope'), { message: missingItem({ outcome: 'nothing' }, 'screen', 'Nope').text });

  // The save bar of a screen that was closed meanwhile.
  await act('chat.send', { text: 'Show the specs' });
  const surfaceId = generatedOf(surfaces)[0]!;
  await act('surface.close', { surfaceId });
  const answers: Array<[boolean, string | undefined]> = [];
  await runtime.dispatch({ name: 'screens.save', context: { surfaceId, name: 'Late' } }, (applied, failure) => answers.push([applied, failure]));
  assert.deepEqual(answers, [[false, unnamed]]);
  assert.equal(statusOf(surfaces), `⚠ ${unnamed}`);
  assert.equal(entries(unnamed), 2);
});

test('asked to show the specs table while "Specs table" exists, the chat opens the saved screen, names it, and generates nothing', async () => {
  const { dir } = projectWith({ name: 'Specs table', components: table });
  const other = [{ id: 'root', component: 'Text', text: 'A new screen' }];
  const llm = new FakeLlm([{ reply: 'Here are the specs.', lookups: [], proposals: [], screen: { title: 'New', components: other }, openScreen: 'specs TABLE' }]);
  const { store, surfaces, act } = workspace({ dir, llm });
  await act('chat.send', { text: 'show the specs table' });
  assert.equal(llm.requests.length, 1);
  assert.match(llm.requests[0]!.prompt, /<\/workspace>\n\n<saved-screens>\n\["Specs table"\]\n<\/saved-screens>\n\n<conversation>/);
  assert.match(llm.requests[0]!.system, /put its exact name in "openScreen"/);
  const opened = generatedOf(surfaces);
  assert.equal(opened.length, 1);
  assert.deepEqual(withoutControls(componentsOf(surfaces, opened[0]!)), table);
  const answer = store.chatMessages()[1]!;
  assert.equal(answer.text, 'Here are the specs.\n\nOpened the saved screen "Specs table".');
  assert.equal(answer.screen, undefined);
  assert.equal(statusOf(surfaces), answer.text);
});

test('without saved screens the chat prompt has no saved-screens block; an unknown name opens nothing saved and says so', async () => {
  const llm = new FakeLlm([{ ...chatShowing, openScreen: 'Nope' }]);
  const { store, surfaces, act } = workspace({ llm });
  await act('chat.send', { text: 'show the specs table' });
  assert.doesNotMatch(llm.requests[0]!.prompt, /<saved-screens>/);
  // The screen it made is shown instead, with its Save screen bar.
  const opened = generatedOf(surfaces);
  assert.equal(opened.length, 1);
  assert.deepEqual(generatedComponents(componentsOf(surfaces, opened[0]!)), table);
  assert.equal(store.chatMessages()[1]!.text, `The table lists the specs.\n\n${missingItem({ outcome: 'nothing' }, 'screen', 'Nope').text}`);
});

test('the Ask box gets the saved screen names and opens one by name without generating; the status line names it', async () => {
  const { dir } = projectWith({ name: 'Specs table', components: table, source: 'ask' });
  const llm = new FakeLlm([{ reply: 'Done.', operations: [{ op: 'openScreen', name: 'Specs Table' }] }]);
  const { surfaces, act } = workspace({ dir, llm });
  await act('assistant.prompt', { prompt: 'show the specs table' });
  assert.match(llm.requests[0]!.prompt, /"savedScreens":\["Specs table"\]/);
  assert.match(llm.requests[0]!.system, /\{"op":"openScreen","name"\}/);
  const opened = generatedOf(surfaces);
  assert.equal(opened.length, 1);
  assert.deepEqual(withoutControls(componentsOf(surfaces, opened[0]!)), table);
  assert.equal(statusOf(surfaces), 'Done. Opened the saved screen "Specs table".');
});

test('an unknown screen name from the Ask box is one failure, the same in the answer, the status line and Activity; next to a change it says what was made', async () => {
  const openNope = { op: 'openScreen', name: 'Nope' };
  const llm = new FakeLlm([
    { reply: 'Done.', operations: [openNope] },
    { reply: 'Done.', operations: [openNope, { op: 'createSpec', title: 'Login' }] },
  ]);
  const { store, surfaces, runtime } = workspace({ llm });
  const ask = async (): Promise<Array<[boolean, string | undefined]>> => {
    const answers: Array<[boolean, string | undefined]> = [];
    await runtime.dispatch({ name: 'assistant.prompt', context: { prompt: 'show the screen Nope' } }, (applied, failure) => answers.push([applied, failure]));
    return answers;
  };
  const entries = (text: string): number => store.activity().filter((entry) => entry.message.includes(text)).length;

  const alone = missingItem({ outcome: 'nothing' }, 'screen', 'Nope').text;
  assert.deepEqual(await ask(), [[false, alone]]);
  assert.equal(statusOf(surfaces), `⚠ ${alone}`);
  assert.equal(entries(alone), 1);

  const partial = missingItem({ outcome: 'done', changes: ['created the spec "Login"'] }, 'screen', 'Nope').text;
  assert.deepEqual(await ask(), [[true, partial]]);
  assert.equal(statusOf(surfaces), `⚠ ${partial}`);
  assert.equal(entries(partial), 1);
  // No second entry for the same failure.
  assert.equal(entries('The screen "Nope" was not found.'), 2);
  assert.deepEqual(store.specs().map((spec) => spec.title), ['Login']);
});

test('Rename and Delete in the Screens tab work and survive a restart; Delete asks first and closes an open copy', async () => {
  const { dir, ids } = projectWith({ name: 'Specs table', components: table }, { name: 'Columns', components: columnsScreen, source: 'ask' });
  const [kept, gone] = ids as [string, string];
  const { store, surfaces, act } = workspace({ dir, llm: new NoModelLlm() });
  const names = (): string[] => screensOf(surfaces).rows.map((row) => row.name).sort();
  assert.deepEqual(names(), ['Columns', 'Specs table']);

  await act('screens.rename', { id: kept, name: 'columns' });
  assert.equal(statusOf(surfaces), `⚠ ${refusedName(screenNameTaken('Columns'))}`);
  surfaces.setData(APP_SURFACE, '/screensForm/name', 'All specs');
  await act('screens.rename', { id: kept, name: 'All specs' });
  assert.equal(statusOf(surfaces), 'Renamed the screen to "All specs".');
  assert.deepEqual(names(), ['All specs', 'Columns']);
  // The field is emptied once the rename worked.
  assert.equal((surfaces.data(APP_SURFACE) as { screensForm: { name: string } }).screensForm.name, '');

  await act('screens.open', { id: gone });
  const open = generatedOf(surfaces)[0]!;
  const file = join(folderOf(store), `${gone}.json`);
  await act('screens.delete', { id: gone });
  assert.deepEqual(screensOf(surfaces).confirm, [{ id: gone, text: 'Delete the screen "Columns"? This cannot be undone.' }]);
  assert.ok(existsSync(file));
  assert.ok(surfaces.has(open));
  await act('screens.keep');
  assert.deepEqual(screensOf(surfaces).confirm, []);
  assert.ok(existsSync(file));

  await act('screens.delete', { id: gone });
  await act('screens.delete', { id: gone, confirm: true });
  assert.equal(statusOf(surfaces), 'Deleted the screen "Columns".');
  assert.equal(existsSync(file), false);
  assert.equal(surfaces.has(open), false);
  assert.deepEqual(screensOf(surfaces).confirm, []);
  assert.deepEqual(names(), ['All specs']);

  const again = workspace({ dir, llm: new NoModelLlm() });
  assert.deepEqual(screensOf(again.surfaces).rows.map((row) => row.name), ['All specs']);
  await again.act('screens.delete', { id: kept, confirm: true });
  assert.deepEqual(screensOf(again.surfaces).rows, []);
  assert.equal(screensOf(again.surfaces).empty, NO_SCREENS);
});

test('saving, renaming, opening and deleting a screen leave what is typed in other surfaces in place', async () => {
  const { store, surfaces, runtime, act } = workspace({ llm: new FakeLlm([chatShowing]) });
  const spec = store.createSpec({ title: 'Login' });
  await act('chat.send', { text: 'Show the specs' });
  const surfaceId = generatedOf(surfaces)[0]!;
  await act('spec.open', { id: spec.id });
  await act('chat.open');
  await settle();
  // What is typed lives in the browser's copy of each surface; it is lost only when the server replaces it.
  const messages: ServerMessage[] = [];
  surfaces.on('message', (message: ServerMessage) => messages.push(message));
  await save(runtime, surfaceId, 'Specs table');
  const id = screensOf(surfaces).rows[0]!.id;
  await act('screens.rename', { id, name: 'All specs' });
  await act('screens.open', { id });
  await act('screens.delete', { id });
  await act('screens.delete', { id, confirm: true });
  await settle();

  const surfaceOf = (message: ServerMessage): string =>
    'createSurface' in message ? message.createSurface.surfaceId : 'updateComponents' in message ? message.updateComponents.surfaceId : 'updateDataModel' in message ? message.updateDataModel.surfaceId : message.deleteSurface.surfaceId;
  const typedIn = [APP_SURFACE, EDITOR_SURFACE, CHAT_SURFACE];
  // No surface with fields is created again or closed; new components keep the browser's data (the Activity tab's
  // picker gains the agent "screens", which rebuilds the app's components).
  assert.deepEqual(messages.filter((message) => ('createSurface' in message || 'deleteSurface' in message) && typedIn.includes(surfaceOf(message))), []);
  // And no data is written where a field is bound: only the list, the rename field, the status line, the pills and the log.
  const written = new Set(messages.flatMap((message) => ('updateDataModel' in message && typedIn.includes(surfaceOf(message)) ? [`${surfaceOf(message)} ${message.updateDataModel.path}`] : [])));
  // `/viewLines` holds the "Showing N of M" lines (#223), which are text, not fields.
  const allowed = ['/screens', '/screensForm/name', '/status', '/pendingActions', '/log', '/viewLines'].map((path) => `${APP_SURFACE} ${path}`);
  // The chat's suggestions list the saved screens (#209), so its `/chat` follows them; the field is `/input`, apart.
  allowed.push(`${CHAT_SURFACE} /chat`);
  for (const path of written) assert.ok(allowed.includes(path), path);
  assert.equal(statusOf(surfaces), 'Deleted the screen "All specs".');
});

// The command line

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // Port 1: no workspace answers there, so the command reads the files.
    const child = execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off', AGENT_MUT_DEBUG: '', ...env } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
    // `spec new` reads the body from stdin: an empty one.
    child.stdin?.end('');
  });
}

test('agent-mut screens lists the saved screens, and render --screen shows one by name with the current data; an unknown name exits with 1', async () => {
  const empty = tempProject();
  const none = await cli(empty, ['screens']);
  assert.equal(none.code, 0, none.stderr);
  assert.equal(none.stdout, 'No screen is saved yet.\n');

  const { dir } = projectWith({ name: 'Specs table', components: table });
  const views = new ViewStore(viewsDir(join(dir, '.agent-mut')));
  const listed = await cli(dir, ['screens']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /^Specs table {2}saved \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC {2}from the chat\n$/);

  // A spec made after the screen was saved shows in it.
  const made = await cli(dir, ['spec', 'new', 'Login']);
  assert.equal(made.code, 0, made.stderr);
  const rendered = await cli(dir, ['render', '--screen', 'specs table']);
  assert.equal(rendered.code, 0, rendered.stderr);
  assert.match(rendered.stdout, /^### In Review\n\n- Login\n/);
  assert.match(rendered.stdout, /_the saved screen "Specs table", read from \.agent-mut\/views\/screens_\n$/);

  const unknown = await cli(dir, ['render', '--screen', 'Nope']);
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stderr, `${missingItem({ outcome: 'nothing' }, 'screen', 'Nope').text}\n`);
  assert.equal(unknown.stdout, '');
  assert.equal(views.list().length, 1);
});

test('agent-mut screens shows a screen that cannot be opened with the message of the Screens tab and exits with 0; the raw problem is on stderr only with AGENT_MUT_DEBUG=1', async () => {
  const dir = tempProject();
  const folder = join(dir, '.agent-mut', 'views', 'screens');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'good.json'), JSON.stringify({ name: 'Specs table', source: 'chat', savedAt: '2026-01-01T00:00:00.000Z', components: table }));
  writeFileSync(join(folder, 'html.json'), JSON.stringify({ name: 'Html', source: 'ask', savedAt: '2026-01-02T00:00:00.000Z', components: [{ id: 'root', component: 'Html', html: '<script>' }] }));
  const problem = '"root": unknown component "Html"';
  const message = unopenableFailure('Html', `cannot be opened: ${problem}.`).text;
  assert.equal(message, 'The screen "Html" could not be built. The screen uses a kind of part that does not exist. Nothing was changed. Try again, or ask for the screen in other words.');

  const listed = await cli(dir, ['screens']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stdout, `Specs table  saved 2026-01-01 00:00 UTC  from the chat\nHtml  saved 2026-01-02 00:00 UTC  from the Ask box  ${message}\n`);
  assert.equal(listed.stderr, '');

  const loud = await cli(dir, ['screens'], { AGENT_MUT_DEBUG: '1' });
  assert.equal(loud.code, 0, loud.stderr);
  assert.equal(loud.stdout, listed.stdout);
  assert.equal(loud.stderr.split(problem).length, 2, loud.stderr);
});
