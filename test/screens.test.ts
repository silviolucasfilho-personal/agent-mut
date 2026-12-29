import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { APP_SURFACE, GENERATED_PREFIX } from '../src/agents/dashboard.ts';
import { refusedRequest } from '../src/core/failures.ts';
import { SCREEN_NAME_EMPTY, SCREEN_NAME_LONG, ViewStore, screenNameTaken, viewsDir } from '../src/core/views.ts';
import { FakeLlm, settle, tempProject, workspace } from './helpers.ts';

// The store of saved screen files in `.agent-mut/views/screens/`, and the screens that are still drawn.

const table: Component[] = [
  { id: 'root', component: 'Column', children: ['heading', 'rows'] },
  { id: 'heading', component: 'Text', text: 'In Review', variant: 'h3' },
  { id: 'rows', component: 'List', children: { path: '/specs', componentId: 'row' } },
  { id: 'row', component: 'Text', text: { '@path': 'title' } },
];

/** The message of a refused name. */
const refusedName = (reason: string): string => refusedRequest({ outcome: 'nothing' }, { reason }).text;
const statusOf = (surfaces: Surfaces): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
const generatedOf = (surfaces: Surfaces): string[] => surfaces.ids().filter((id) => id.startsWith(GENERATED_PREFIX));
const componentsOf = (surfaces: Surfaces, id: string): Component[] => surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === id)!.components;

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

test('a screen with a disallowed action is not shown', () => {
  const sneaky = [
    { id: 'root', component: 'Column', children: ['save'] },
    { id: 'save_label', component: 'Text', text: 'Save' },
    { id: 'save', component: 'Button', child: 'save_label', action: { event: { name: 'spec.move', context: { card: 's1', column: 'done' } } } },
  ];
  const { surfaces, dashboard } = workspace();
  // Its button would be refused on click, so the screen is not shown.
  assert.throws(() => dashboard.showGenerated(sneaky as never), /which a screen may not send/);
  assert.deepEqual(generatedOf(surfaces), []);
});

test('an open screen has no Save screen controls', () => {
  const { surfaces, dashboard } = workspace();
  const surfaceId = dashboard.showGenerated(table);
  assert.deepEqual(componentsOf(surfaces, surfaceId), table);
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
  const { store, surfaces, dashboard } = workspace();
  for (const title of ['Login', 'Signup', 'Logout']) store.createSpec({ title });
  const surfaceId = dashboard.showGenerated(viewed(logView));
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

test('a view with an unknown field or operator rejects the generated screen with a reason, and nothing opens', () => {
  const unknownField = { filter: { field: 'colour', op: 'eq', value: 'red' } };
  const unknownOperator = { filter: { field: 'title', op: 'matches', value: 'x' } };
  const { surfaces, dashboard } = workspace();
  assert.throws(() => dashboard.showGenerated(viewed(unknownField)), /The screen could not be built: .*colour/);
  assert.throws(() => dashboard.showGenerated(viewed(unknownOperator)), /The screen could not be built: .*matches/);
  assert.deepEqual(generatedOf(surfaces), []);
});

test('the chat and the Ask box are not told of saved screens and open none', async () => {
  const dir = tempProject();
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).save({ name: 'Specs table', source: 'chat', components: table });
  const llm = new FakeLlm([
    { reply: 'The board lists the specs.', lookups: [], proposals: [], screenOnly: false, openScreen: 'Specs table', operations: [] },
    { reply: 'Done.', operations: [{ op: 'openScreen', name: 'Specs table' }] },
  ]);
  const { store, surfaces, act } = workspace({ dir, llm });
  await act('chat.send', { text: 'show the specs table' });
  assert.equal(store.chatMessages()[1]!.text, 'The board lists the specs.');
  assert.equal(store.chatMessages()[1]!.opened, undefined);
  await act('assistant.prompt', { prompt: 'show the specs table' });
  // The operation that an earlier version took is now one the app does not know.
  assert.match(statusOf(surfaces), /^⚠ .*The app does not know this operation\./);
  assert.deepEqual(generatedOf(surfaces), []);
  assert.equal(llm.requests.length, 2);
  for (const { system, prompt, schema } of llm.requests) assert.doesNotMatch([system, prompt, JSON.stringify(schema)].join('\n'), /openScreen|saved.?screens|Specs table"\]/i);
});
