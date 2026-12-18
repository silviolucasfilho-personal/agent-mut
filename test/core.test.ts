import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMPONENTS, validateComponents } from '../src/a2ui/catalog.ts';
import { setPointer } from '../src/a2ui/protocol.ts';
import type { Component, ServerMessage } from '../src/a2ui/protocol.ts';
import { defaultFlow, normalizeFlow, slug } from '../src/core/flow.ts';
import { Store, decodeDoc, encodeDoc } from '../src/core/store.ts';
import { tempProject, workspace } from './helpers.ts';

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

test('validateComponents accepts valid trees and explains invalid ones', () => {
  const valid = [
    { id: 'root', component: 'Column', children: ['title', 'list'] },
    { id: 'title', component: 'Text', text: 'Specs', variant: 'h2' },
    { id: 'list', component: 'List', children: { path: '/specs', componentId: 'row' } },
    { id: 'row', component: 'Text', text: { '@path': 'title' } },
  ];
  assert.deepEqual(validateComponents(valid, { requireRoot: true }), []);

  const errors = validateComponents(
    [
      { id: 'root', component: 'Column', children: ['gone'] },
      { id: 'bad-id', component: 'Text', text: 'x' },
      { id: 'a', component: 'Script', src: 'x' },
      { id: 'b', component: 'Text', usageHint: 'h1' },
      { id: 'c', component: 'Button', child: 'b', action: {}, variant: 'huge' },
    ],
    { requireRoot: true },
  ).join('\n');
  assert.match(errors, /missing component "gone"/);
  assert.match(errors, /invalid id "bad-id"/);
  assert.match(errors, /unknown component "Script"/);
  assert.match(errors, /Text requires `text`/);
  assert.match(errors, /no property `usageHint`/);
  assert.match(errors, /variant must be one of/);
  assert.match(validateComponents([{ id: 'x', component: 'Text', text: 'x' }], { requireRoot: true }).join(), /id "root"/);
  assert.deepEqual(validateComponents('nope'), ['components must be a non-empty array']);
});

test('List takes an optional stickToEnd; an unknown property is still rejected', () => {
  const list = (props: Record<string, boolean>) => [
    { id: 'root', component: 'List', children: { path: '/items', componentId: 'item' }, ...props },
    { id: 'item', component: 'Text', text: { '@path': 'text' } },
  ];
  assert.deepEqual(validateComponents(list({ stickToEnd: true }), { requireRoot: true }), []);
  assert.deepEqual(validateComponents(list({}), { requireRoot: true }), []);
  assert.match(validateComponents(list({ stickToTop: true }), { requireRoot: true }).join(), /List has no property `stickToTop`/);
  assert.ok(COMPONENTS.List!.optional.includes('stickToEnd'));
});

test('Mermaid needs a source and takes an optional title', () => {
  const diagram = { id: 'root', component: 'Mermaid', source: 'flowchart TD\n  A --> B', title: 'Flow' };
  assert.deepEqual(validateComponents([diagram], { requireRoot: true }), []);
  assert.deepEqual(validateComponents([{ id: 'root', component: 'Mermaid', source: { '@path': '/diagram' } }], { requireRoot: true }), []);
  assert.match(validateComponents([{ id: 'root', component: 'Mermaid' }], { requireRoot: true }).join(), /Mermaid requires `source`/);
  assert.match(validateComponents([{ ...diagram, theme: 'dark' }], { requireRoot: true }).join(), /no property `theme`/);
});

test('the editor lists the comments read-only, and copes with none', () => {
  const { surfaces, store, dashboard } = workspace();
  const spec = store.createSpec({ title: 'Login' });
  dashboard.openSpec(spec.id);
  assert.deepEqual((surfaces.data('spec_editor') as any).spec.comments, []);

  store.saveComments(spec.id, [
    { id: 1, author: 'alice', agent: false, body: 'Hi', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 2, author: 'bot', agent: true, body: 'Done', createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' },
  ]);
  dashboard.closeSurface('spec_editor');
  dashboard.openSpec(spec.id);
  const model = surfaces.data('spec_editor') as any;
  assert.deepEqual(model.spec.comments.map((c: any) => c.header), ['**alice** · 2026-01-01T00:00:00Z', '**bot** · agent · 2026-01-02T00:00:00Z']);

  const editor = (surfaces.snapshot().find((m: any) => m.createSurface.surfaceId === 'spec_editor') as any).createSurface.components as Component[];
  // The comment card holds only text: no field and no button to add, edit or delete.
  const card = editor.find((c) => c.id === 'comment_card')!;
  const inside = new Set<string>();
  const collect = (id: string): void => {
    inside.add(id);
    const found = editor.find((c) => c.id === id)!;
    for (const child of Array.isArray(found.children) ? (found.children as string[]) : []) collect(child);
    if (typeof found.child === 'string') collect(found.child);
  };
  collect(card.id);
  assert.deepEqual([...inside].map((id) => editor.find((c) => c.id === id)!.component).filter((k) => k !== 'Text' && k !== 'Card' && k !== 'Column'), []);
});

test('the dashboard generates valid A2UI for the app and the editor', () => {
  const { surfaces, store, dashboard } = workspace();
  const spec = store.createSpec({ title: 'Login' });
  dashboard.openSpec(spec.id);
  const messages = surfaces.snapshot() as Array<Extract<ServerMessage, { createSurface: unknown }>>;
  assert.deepEqual(messages.map((m) => m.createSurface.surfaceId), ['app', 'spec_editor']);
  for (const message of messages) {
    assert.equal(message.version, '1.0');
    const components = message.createSurface.components as Component[];
    assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
    for (const component of components) assert.ok(COMPONENTS[component.component]);
  }
  const app = messages[0]!.createSurface;
  const columns = app.components!.filter((c) => c.component === 'KanbanColumn');
  assert.deepEqual(columns.map((c) => c.id), store.flow.columns.map((c) => `board_column_${c.id}`));
  assert.deepEqual(columns[0]!.dropAction, { event: { name: 'spec.move', context: { column: 'backlog' } } });
});
