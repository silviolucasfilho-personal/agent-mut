import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIONS } from '../src/agents/action-registry.ts';
import { FILLS, forget, forgetSent, keptSpec, leaveTab, listFields, merge, readPage, sentValues, submittedPaths } from '../web/fields.js';
import type { FieldRecord, FieldValue, FieldValues } from '../web/fields.js';

// Which typed values a redraw keeps (web/fields.js), with plain objects and no page. Each redraw is fed the values
// that the previous merge showed, unless a test simulates an edit.

const field = (key: string, value: FieldValue) => ({ key, value, pointer: `/${key}` });
type Page = { record: FieldRecord; values: FieldValues };
const first = (fields: ReturnType<typeof field>[]): Page => merge({}, {}, fields);
const redraw = (page: Page, fields: ReturnType<typeof field>[], temporary = false): Page => merge(page.record, page.values, fields, { temporary });
const type = (page: Page, key: string, value: FieldValue): Page => ({ record: page.record, values: { ...page.values, [key]: value } });

test('a typed value is kept over two redraws, and an untouched field takes the new value', () => {
  let page = type(first([field('a', ''), field('b', 'old')]), 'a', 'typed');
  for (let count = 0; count < 2; count++) page = redraw(page, [field('a', ''), field('b', 'new')]);
  assert.deepEqual(page.values, { a: 'typed', b: 'new' });
});

test('a typed field whose server value changed takes the server value', () => {
  let page = type(first([field('a', 'one')]), 'a', 'typed');
  page = redraw(page, [field('a', 'two')]);
  assert.deepEqual(page.values, { a: 'two' });
  assert.deepEqual(redraw(page, [field('a', 'two')]).values, { a: 'two' });
});

test('a value typed back to the drawn one counts as untouched', () => {
  let page = redraw(type(first([field('a', 'one')]), 'a', 'typed'), [field('a', 'one')]);
  page = redraw(type(page, 'a', 'one'), [field('a', 'two')]);
  assert.deepEqual(page.values, { a: 'two' });
});

test('a field that disappears on a normal render is dropped, and does not come back with its text', () => {
  const page = redraw(type(first([field('a', '')]), 'a', 'typed'), []);
  assert.deepEqual(page.record, {});
  assert.deepEqual(redraw(page, [field('a', '')]).values, { a: '' });
});

test('checkboxes and pickers are kept as their values', () => {
  let page = first([field('box', false), field('pick', [])]);
  page = redraw(type(type(page, 'box', true), 'pick', ['x']), [field('box', false), field('pick', [])]);
  assert.deepEqual(page.values, { box: true, pick: ['x'] });
});

test('a preview with a new value, then cancelled, shows the original of an untouched field and the text of a typed one', () => {
  const drawn = [field('a', 'original'), field('b', 'original')];
  let page = type(first(drawn), 'b', 'typed');
  page = redraw(page, [field('a', 'previewed'), field('b', 'previewed')], true);
  assert.deepEqual(page.values, { a: 'previewed', b: 'previewed' });
  page = redraw(page, drawn);
  assert.deepEqual(page.values, { a: 'original', b: 'typed' });
});

test('typed text is kept across open, preview and cancel, and what is typed during a preview is kept on cancel', () => {
  const drawn = [field('a', ''), field('b', '')];
  let page = redraw(type(first(drawn), 'a', 'before'), drawn);
  page = redraw(redraw(page, drawn, true), drawn, true);
  assert.equal(page.values.a, 'before');
  page = redraw(type(page, 'b', 'during'), drawn, true);
  assert.deepEqual(redraw(page, drawn).values, { a: 'before', b: 'during' });
});

test('a field that a preview hides keeps its text when the preview is cancelled, and loses it when it is applied', () => {
  const drawn = [field('a', '')];
  const hidden = redraw(type(first(drawn), 'a', 'typed'), [], true);
  assert.deepEqual(redraw(hidden, drawn).values, { a: 'typed' });
  const applied = redraw(hidden, []);
  assert.deepEqual(applied.record, {});
  assert.deepEqual(redraw(applied, drawn).values, { a: '' });
});

test('a submitted field comes back empty, and text typed in it afterwards is kept', () => {
  const drawn = [field('a', '')];
  let page = redraw(type(first(drawn), 'a', 'sent'), drawn);
  const forgotten = forget(page.record, ['a']);
  assert.deepEqual(forgotten.values, { a: '' });
  page = redraw({ record: forgotten.record, values: { ...page.values, ...forgotten.values } }, drawn);
  assert.deepEqual(page.values, { a: '' });
  assert.deepEqual(redraw(type(page, 'a', 'next'), drawn).values, { a: 'next' });
});

test('an applied action forgets what it sent, and keeps what was typed after it', () => {
  const fields = [{ key: 'a', value: '', pointer: '/draft/title' }, field('b', '')];
  const page = type(type(first(fields), 'a', 'typed'), 'b', 'other');
  const action = { event: { name: 'spec.create', context: { title: { '@path': '/draft/title' } } } };
  const record = readPage(page.record, page.values);
  const sent = sentValues(record, action, '');
  assert.deepEqual(sent, { a: 'typed' });
  // Without a result, or with a refusal, nothing is forgotten: a redraw keeps the text.
  assert.deepEqual(merge(record, page.values, fields).values, { a: 'typed', b: 'other' });
  assert.deepEqual(forgetSent(record, sent).values, { a: '' });
  assert.deepEqual(forgetSent(readPage(record, { a: 'typed more' }), sent).values, {});
});

test('the request of a preview stays typed, for Try again', () => {
  const page = type(first([{ key: 'a', value: '', pointer: '/customize/request' }]), 'a', 'hide it');
  const action = { event: { name: 'screens.preview', context: { request: { '@path': '/customize/request' } } } };
  assert.deepEqual(sentValues(readPage(page.record, page.values), action, ''), {});
});

test('the paths of an action are its bindings in their scope, and the form that Edit fills', () => {
  const rows = { event: { name: 'flow.remove', context: { id: { '@path': 'id' }, columns: { '@path': '/flow/columns' } } } };
  assert.deepEqual(submittedPaths(rows, '/flow/columns/0'), ['/flow/columns/0/id', '/flow/columns']);
  assert.deepEqual(submittedPaths({ event: { name: 'agent.edit', context: {} } }, ''), ['/agentDraft']);
});

// The actions that write no form field they are not sent. `screens.discard` empties the request of Customize, which
// web/renderer.js forgets at the press.
const RESETS_NOTHING = `
  activity.filter activity.more agent.delete assistant.prompt budget.save
  chat.accept chat.context chat.delete chat.dismiss chat.fill chat.history chat.new chat.open chat.removeContext
  chat.reopen chat.retry chat.screen chat.send chat.stop
  checks.save doctor.run files.list files.open flow.add flow.down flow.remove flow.save flow.up guardrails.save
  insights.period iteration.end iteration.start langfuse.open langfuse.push langfuse.traces rules.save
  run.report run.start run.status run.stop
  screens.apply screens.customize screens.delete screens.discard screens.keep screens.open screens.preview
  screens.rename screens.reset screens.retry screens.save screens.showAll screens.showView
  settings.open settings.save
  spec.answer spec.archive spec.archiveConfirm spec.clear spec.create spec.depAdd spec.depFilter spec.depRemove
  spec.depToggle spec.doneFilter spec.edit spec.keepMine spec.move spec.open spec.release spec.restore spec.run
  spec.save spec.takeTheirs spec.traceCosts spec.traces spec.tree spec.treeSelect
  steps.filter steps.more surface.close sync.auto sync.run
`
  .trim()
  .split(/\s+/);

test('every action of the registry is classified as resetting a form or not, and a reset forgets the typed value', () => {
  // A new action fails here: add it to FILLS (web/fields.js) when it writes a field it is not sent, else to the list.
  assert.deepEqual([...RESETS_NOTHING, ...Object.keys(FILLS)].sort(), Object.keys(ACTIONS).sort());
  for (const [name, paths] of Object.entries(FILLS)) {
    for (const path of paths) {
      // The server writes the value it drew last, so only the action tells that the typed one is to go.
      const fields = [{ key: 'a', value: '', pointer: path }];
      const page = type(first(fields), 'a', 'typed');
      const record = readPage(page.record, page.values);
      const sent = sentValues(record, { event: { name, context: {} } }, '');
      assert.deepEqual(sent, { a: 'typed' }, name);
      assert.deepEqual(forgetSent(record, sent).values, { a: '' }, name);
    }
  }
});

test('leaving a tab forgets its fields only', () => {
  const page = merge({}, {}, [{ ...field('a', ''), tab: 'one' }, { ...field('b', ''), tab: 'two' }, field('c', '')]);
  assert.deepEqual(Object.keys(leaveTab(page.record, 'two')), ['b', 'c']);
});

test('a kept title and text of the Spec panel keep what was loaded in the server copy', () => {
  assert.deepEqual(keptSpec({ title: 'A', body: 'B', loaded: 'L', taken: 1 }, { title: 'C', body: 'D', loaded: 'M', taken: 2 }), { title: 'A', body: 'B', loaded: 'L', taken: 2 });
});

test('two fields never share a key, also in repeated rows, and a row keeps its key when rows move or are relabelled', () => {
  const components = new Map(
    [
      { id: 'root', component: 'Column', children: ['list', 'same', 'same'] },
      { id: 'list', component: 'List', children: { path: '/rows', componentId: 'title', order: '/order' } },
      { id: 'title', component: 'TextField', label: { '@path': 'name' }, value: { '@path': 'title' } },
      { id: 'same', component: 'TextField', label: 'Twice', value: { '@path': '/x' } },
    ].map((component) => [component.id, component]),
  );
  const keys = (data: unknown): string[] => listFields(components, data, 's').fields.map((one) => one.key);
  const rows = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'b', title: 'B again' }];
  const before = keys({ rows, order: [0, 1, 2], x: '' });
  assert.equal(new Set(before).size, 5);
  const moved = keys({ rows: [{ id: 'b', title: 'Renamed' }, { id: 'b', title: 'B again' }, { id: 'a', title: 'A' }], order: [2, 0, 1], x: '' });
  assert.deepEqual(moved, before);
});
