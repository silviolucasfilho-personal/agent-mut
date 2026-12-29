import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setPointer } from '../src/core/json.ts';
import { defaultFlow, normalizeFlow, slug } from '../src/core/flow.ts';
import { Store, decodeDoc, encodeDoc } from '../src/core/store.ts';
import { tempProject, workspace } from './helpers.ts';
import { written } from './written.ts';

test('slug makes unique, label-safe column ids', () => {
  assert.equal(slug('In Progress', new Set()), 'in_progress');
  assert.equal(slug('Revisão técnica', new Set()), 'revisao_tecnica');
  assert.equal(slug('2nd pass', new Set()), 'c_2nd_pass');
  assert.equal(slug('Done', new Set(['done'])), 'done_2');
  assert.equal(slug('!!!', new Set()), 'c');
});

test('normalizeFlow keeps ids, creates missing ones and drops bad values', () => {
  const flow = normalizeFlow({
    columns: [
      { id: 'todo', title: ' To do ' },
      { title: 'To do', agent: 'none', wipLimit: 0 },
      { id: 'Bad Id', title: 'Doing', agent: 'planner', wipLimit: '3', closes: true },
    ],
  });
  assert.deepEqual(flow.columns, [
    { id: 'todo', title: 'To do' },
    { id: 'to_do', title: 'To do' },
    { id: 'doing', title: 'Doing', agent: 'planner', wipLimit: 3, closes: true },
  ]);
});

test('normalizeFlow rejects flows that cannot work', () => {
  assert.throws(() => normalizeFlow({ columns: [] }), /at least one column/);
  assert.throws(() => normalizeFlow(null), /at least one column/);
  assert.throws(() => normalizeFlow({ columns: [{ title: '  ' }] }), /needs a title/);
  assert.throws(() => normalizeFlow({ columns: [{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }] }), /share the id/);
});

test('documents survive a round trip, including awkward text', () => {
  const meta = { title: 'A: "quoted"\ntitle', issue: 7, dirty: true, pendingComments: ['---', 'x: y'] };
  const body = '---\nnot: a header\n---\n\n# Body\n';
  assert.deepEqual(decodeDoc(encodeDoc(meta, body)), { meta, body });
  assert.deepEqual(decodeDoc('just text'), { meta: {}, body: 'just text' });
});

test('setPointer writes, creates parents and deletes with null', () => {
  let model = setPointer({}, '/a/b', 1);
  assert.deepEqual(model, { a: { b: 1 } });
  model = setPointer(model, '/a/b', null);
  assert.deepEqual(model, { a: {} });
  assert.deepEqual(setPointer({ x: 1 }, '/', { y: 2 }), { y: 2 });
  assert.throws(() => setPointer({}, '/__proto__/polluted', true), /Forbidden/);
});

test('the store persists the flow, specs and agents', () => {
  const dir = tempProject();
  const first = new Store(dir);
  assert.deepEqual(first.flow, defaultFlow());
  assert.deepEqual(first.agents().map((a) => a.name), ['planner', 'spec-writer']);
  const spec = first.createSpec({ title: 'Login', body: 'Users sign in.' });
  first.setFlow(normalizeFlow({ columns: [{ title: 'Ideas' }, { id: 'done', title: 'Done', closes: true }] }), { dirty: true });
  first.log('test', 'hello');

  const second = new Store(dir);
  assert.deepEqual(second.flow.columns.map((c) => c.id), ['ideas', 'done']);
  // The spec was in a column that disappeared, so it moved to the first one.
  const reloaded = second.getSpec(spec.id)!;
  assert.deepEqual(
    [reloaded.title, reloaded.body, reloaded.column, reloaded.dirty, reloaded.updatedAt],
    ['Login', 'Users sign in.', 'ideas', true, first.getSpec(spec.id)!.updatedAt],
  );
  assert.equal(second.activity().at(-1)?.message, 'hello');
  assert.equal(second.createSpec({ title: 'Next' }).id, 's2');
});

test('the editor lists the comments read-only, and copes with none', () => {
  const { store, dashboard } = workspace();
  const spec = store.createSpec({ title: 'Login' });
  dashboard.openSpec(spec.id);
  const panel = (): string => written({ store, dashboard }, 'spec_editor', { actions: true });
  assert.ok(panel().includes('No comments on the issue yet.'), panel());

  store.saveComments(spec.id, [
    { id: 1, author: 'alice', agent: false, body: 'Hi', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 2, author: 'bot', agent: true, body: 'Done', createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' },
  ]);
  dashboard.closeSurface('spec_editor');
  dashboard.openSpec(spec.id);
  const markdown = panel();
  const comments = markdown.slice(markdown.indexOf('#### Discussion on GitHub'));
  const first = comments.indexOf('**alice** · 2026-01-01T00:00:00Z');
  const second = comments.indexOf('**bot** · agent · 2026-01-02T00:00:00Z');
  assert.ok(first > 0 && second > first, comments);
  // The comments are only text: no field and no button to add, edit or delete.
  assert.doesNotMatch(comments.slice(0, comments.indexOf('Done', second)), /\[|_empty_/);
  assert.doesNotMatch(markdown, /comment\.\w|\.(add|edit|delete)Comment/i);
});
