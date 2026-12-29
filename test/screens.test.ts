import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { refusedRequest } from '../src/core/failures.ts';
import { SCREEN_NAME_EMPTY, SCREEN_NAME_LONG, ViewStore, screenNameTaken, viewsDir } from '../src/core/views.ts';
import { FakeLlm, tempProject, workspace } from './helpers.ts';

// The store of saved screen files in `.agent-mut/views/screens/`, and that no request opens one.

const table: Component[] = [
  { id: 'root', component: 'Column', children: ['heading', 'rows'] },
  { id: 'heading', component: 'Text', text: 'In Review', variant: 'h3' },
  { id: 'rows', component: 'List', children: { path: '/specs', componentId: 'row' } },
  { id: 'row', component: 'Text', text: { '@path': 'title' } },
];

/** The message of a refused name. */
const refusedName = (reason: string): string => refusedRequest({ outcome: 'nothing' }, { reason }).text;
const statusOf = (surfaces: Surfaces): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
const generatedOf = (surfaces: Surfaces): string[] => surfaces.ids().filter((id) => id.startsWith('gen_'));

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
