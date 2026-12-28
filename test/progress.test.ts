import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { workspaceDigest } from '../src/agents/chat.ts';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { DETAIL_LIMIT, cutText, progressLine, toolDetail } from '../src/core/progress.ts';
import { Store } from '../src/core/store.ts';
import { settle, tempProject, workspace } from './helpers.ts';
import { written } from './written.ts';

const at = 1_000_000;

/** The card of a spec as the board's data has it. */
const card = (surfaces: Surfaces, id: string): { id: string; progress: string } | undefined =>
  Object.values((surfaces.data(APP_SURFACE) as { board: Record<string, Array<{ id: string; progress: string }>> }).board)
    .flat()
    .find((c) => c.id === id);

/** A workspace with one spec an agent works on; the dashboard has flushed. */
async function working() {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Login' });
  space.store.setRunning(spec.id, true);
  await settle();
  return { ...space, id: spec.id };
}

test('the line names the agent, then the phase and the detail when known, and the whole minutes of the phase', () => {
  assert.equal(progressLine({ agent: 'builder', since: at, updated: at }, at), 'builder · 0 min');
  assert.equal(progressLine({ agent: 'builder', phase: 'checkout-branch', since: at, updated: at }, at + 59_999), 'builder · checkout-branch · 0 min');
  assert.equal(
    progressLine({ agent: 'builder', phase: 'call-model', detail: 'request 7 · edit_file src/agents/chat.ts', since: at, updated: at }, at + 3 * 60_000 + 59_000),
    'builder · call-model · request 7 · edit_file src/agents/chat.ts · 3 min',
  );
});

test('a tool detail has the tool and its path or pattern only, never other arguments', () => {
  assert.equal(toolDetail(7), 'request 7');
  assert.equal(toolDetail(7, 'edit_file', { path: 'src/a.ts', old_text: 'OLD TEXT', new_text: 'NEW TEXT' }), 'request 7 · edit_file src/a.ts');
  assert.equal(toolDetail(7, 'list_files', { pattern: '**/*.ts' }), 'request 7 · list_files **/*.ts');
  assert.equal(toolDetail(7, 'search_files', { text: 'secret', glob: '**' }), 'request 7 · search_files');
  const written = toolDetail(2, 'write_file', { path: 'a.txt', content: 'FILE CONTENT' });
  assert.equal(written, 'request 2 · write_file a.txt');
  assert.doesNotMatch(written, /FILE CONTENT/);
});

test('a long path is cut to 120 characters with …, and a shorter one is kept', () => {
  assert.equal(cutText('x'.repeat(DETAIL_LIMIT)), 'x'.repeat(DETAIL_LIMIT));
  const long = `src/${'a'.repeat(200)}.ts`;
  const shown = toolDetail(7, 'read_file', { path: long }).slice('request 7 · read_file '.length);
  assert.equal(shown.length, 120);
  assert.ok(shown.endsWith('…'));
  assert.ok(long.startsWith(shown.slice(0, -1)));
  assert.equal(cutText('a\nb'), 'a b');
});

test('since stays within a phase and starts again with a new one; clearing forgets it', () => {
  const store = new Store(tempProject());
  const spec = store.createSpec({ title: 'Login' });
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  try {
    store.setProgress(spec.id, 'builder', 'call-model', 'request 1');
    mock.timers.tick(5000);
    store.setProgress(spec.id, 'builder', 'call-model', 'request 2');
    assert.deepEqual(store.progressOf(spec.id), { agent: 'builder', phase: 'call-model', detail: 'request 2', since: 1000, updated: 6000 });
    mock.timers.tick(5000);
    store.setProgress(spec.id, 'builder', 'commit-change');
    assert.deepEqual(store.progressOf(spec.id), { agent: 'builder', phase: 'commit-change', since: 11000, updated: 11000 });
    store.clearProgress(spec.id);
    assert.equal(store.progressOf(spec.id), undefined);
  } finally {
    mock.timers.reset();
  }
});

test('ten reports within a second make at most two updates of the board, and the last one is shown', async () => {
  const { store, surfaces, id } = await working();
  let updates = 0;
  surfaces.on('message', (message) => {
    if ('updateDataModel' in message && message.updateDataModel.path === '/board') updates++;
  });
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: at });
  try {
    for (let n = 1; n <= 10; n++) {
      store.setProgress(id, 'builder', 'call-model', `request ${n}`);
      mock.timers.tick(90);
    }
    assert.equal(updates, 1);
    // The second ends: the last report is sent.
    mock.timers.tick(1000);
    assert.equal(updates, 2);
    assert.equal(card(surfaces, id)?.progress, 'builder · call-model · request 10 · 0 min');
    store.clearProgress(id);
  } finally {
    mock.timers.reset();
  }
});

test('with the clock two minutes on and no new report, the once-a-second refresh shows the new minutes', async () => {
  const { store, surfaces, dashboard, id } = await working();
  dashboard.openEditor(id);
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: at });
  try {
    store.setProgress(id, 'builder', 'run-checks', 'npm test');
    assert.equal(card(surfaces, id)?.progress, 'builder · run-checks · npm test · 0 min');
    mock.timers.tick(2 * 60_000);
    // What the budget timer of a step does every second.
    store.addUsage(id, {});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(card(surfaces, id)?.progress, 'builder · run-checks · npm test · 2 min');
    assert.equal((surfaces.data(EDITOR_SURFACE) as { spec: { progress: string } }).spec.progress, 'builder · run-checks · npm test · 2 min');
    store.clearProgress(id);
  } finally {
    mock.timers.reset();
  }
});

test('a path with Markdown characters is shown literally on the card and in the Spec panel', async () => {
  const { store, surfaces, dashboard, id } = await working();
  const path = 'src/**/[x](http://e.st)_*b*_.ts';
  store.setProgress(id, 'builder', 'call-model', toolDetail(2, 'read_file', { path }));
  dashboard.openEditor(id);
  const line = `builder · call-model · request 2 · read_file ${path} · 0 min`;
  assert.equal(card(surfaces, id)?.progress, line);
  assert.equal((surfaces.data(EDITOR_SURFACE) as { spec: { progress: string } }).spec.progress, line);
  const views = surfacesOf(surfaces.snapshot());
  const app = views.find((view) => view.surfaceId === APP_SURFACE)!;
  const editor = views.find((view) => view.surfaceId === EDITOR_SURFACE)!;
  // Plain Text components: the browser sets them as text, never through its Markdown.
  assert.equal(app.components.find((c) => c.id === 'card_progress')?.plain, true);
  assert.equal(editor.components.find((c) => c.id === 'spec_progress')?.plain, true);
  // `render` escapes every character with a meaning.
  const escaped = 'src/\\*\\*/\\[x\\](http://e.st)\\_\\*b\\*\\_.ts';
  assert.ok(written({ store, dashboard }, APP_SURFACE).includes(escaped));
  assert.ok(written({ store, dashboard }, EDITOR_SURFACE).includes(escaped));
  store.clearProgress(id);
});

test('the chat digest of a running spec has its progress line, and other specs have none', async () => {
  const { store, id } = await working();
  const idle = store.createSpec({ title: 'Logout' });
  store.setProgress(id, 'builder', 'call-model', 'request 3');
  const specs = (JSON.parse(workspaceDigest(store)) as { specs: Array<{ id: string; progress?: string }> }).specs;
  assert.equal(specs.find((s) => s.id === id)?.progress, 'builder · call-model · request 3 · 0 min');
  assert.equal('progress' in specs.find((s) => s.id === idle.id)!, false);
  store.clearProgress(id);
});
