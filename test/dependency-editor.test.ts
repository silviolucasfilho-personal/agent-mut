import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component, ServerMessage } from '../src/a2ui/protocol.ts';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { DEFAULT_DEP_PICKER, depBadgeTone, dependencyView, specRef } from '../src/agents/views/data.ts';
import type { DependencyView } from '../src/agents/views/data.ts';
import { editorComponents } from '../src/agents/views/panels.ts';
import { Store } from '../src/core/store.ts';
import { joinIssueBody, splitIssueBody } from '../src/github/spec-block.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject, until, workspace } from './helpers.ts';

function board() {
  const store = new Store(tempProject());
  const make = (title: string, column = 'backlog', issue?: number) => store.createSpec({ title, column, issue });
  return { store, make };
}

const ids = (view: DependencyView): string[] => view.candidates.map((row) => row.id);
const picker = { open: true, filter: '', showDone: false };

/** The labels of the buttons, in order. */
const buttons = (components: Component[]): string[] =>
  components.filter((c) => c.component === 'Button').map((button) => String(components.find((c) => c.id === button.child)?.text));
const texts = (components: Component[]): string[] => components.filter((c) => c.component === 'Text').map((c) => String(c.text));

type Space = ReturnType<typeof workspace>;
type EditorSpec = { title: string; body: string; columnSel: string[]; depSel: string[]; depPicker: Record<string, unknown>; deps: DependencyView };
const editor = (space: Space): EditorSpec => (space.surfaces.data(EDITOR_SURFACE) as unknown as { spec: EditorSpec }).spec;
const markdown = (space: Space): string => renderMarkdown(surfacesOf(space.surfaces.snapshot()).find((v) => v.surfaceId === EDITOR_SURFACE)!).markdown;
/** Waits until the board shows `count` cards: the flush of the specs made so far is done. */
const shown = (space: Space, count: number): Promise<void> =>
  until(() => Object.values((space.surfaces.data(APP_SURFACE) as { board: Record<string, unknown[]> }).board).flat().length === count);

// ---------------------------------------------------------------------------
// The view data.

test('a spec is named #N with an issue and sN without, and its Badge tone follows its column and mark', () => {
  const { store, make } = board();
  const plain = make('Login');
  const done = make('Logout', 'done', 12);
  const waiting = make('Payments', 'plan');
  store.setHumanNeeded(waiting.id, 'Which provider?');
  assert.equal(specRef(plain), 's1');
  assert.equal(specRef(done), '#12');
  assert.equal(depBadgeTone(store, done), 'ok');
  assert.equal(depBadgeTone(store, store.getSpec(waiting.id)), 'warn');
  assert.equal(depBadgeTone(store, undefined), 'warn');
  assert.equal(depBadgeTone(store, plain), '');
});

test('the selected rows follow /spec/depSel, and a deleted spec is "sN (missing)" without Open', () => {
  const { store, make } = board();
  const open = make('Login');
  const done = make('Logout', 'done', 12);
  const view = dependencyView(store, open.id, ['s99', done.id], DEFAULT_DEP_PICKER);
  assert.deepEqual(view.selected, [
    { id: 's99', label: 's99 (missing)', column: 'missing', tone: 'warn', open: [], remove: [{ id: 's99' }] },
    { id: done.id, label: '#12 Logout', column: 'Done', tone: 'ok', open: [{ id: done.id }], remove: [{ id: done.id }] },
  ]);
  assert.deepEqual(dependencyView(store, open.id, [], DEFAULT_DEP_PICKER).selected, []);
});

test('Blocks lists the specs on the board whose saved dependencies hold the open spec, in board order', () => {
  const { store, make } = board();
  const open = make('Login');
  const later = make('Checkout', 'build', 7);
  const first = make('Profile');
  const archived = make('Old idea');
  for (const spec of [later, first, archived]) store.saveSpec({ ...store.getSpec(spec.id)!, dependencies: [open.id] });
  store.archiveSpec(archived.id);
  assert.deepEqual(dependencyView(store, open.id, [], DEFAULT_DEP_PICKER).blocks.map((row) => [row.label, row.column]), [
    ['#7 Checkout', 'Build'],
    ['s3 Profile', 'Backlog'],
  ]);
  assert.deepEqual(dependencyView(store, later.id, [], DEFAULT_DEP_PICKER).blocks, []);
});

test('candidates leave out the open, archived and selected specs, and Done specs unless they are shown', () => {
  const { store, make } = board();
  const open = make('Login');
  const chosen = make('Logout');
  store.archiveSpec(make('Old idea').id);
  make('Signup', 'done');
  make('Checkout flow', 'build', 12);
  make('Search', 'plan');
  make('Profile page');
  const hidden = dependencyView(store, open.id, [chosen.id], picker);
  assert.deepEqual(ids(hidden), ['s5', 's6', 's7']);
  assert.equal(hidden.caption, 'Showing 3 of 3 active specs');
  const all = dependencyView(store, open.id, [chosen.id], { ...picker, showDone: true });
  assert.deepEqual(ids(all), ['s4', 's5', 's6', 's7']);
  assert.equal(all.caption, 'Showing 4 of 4 specs');
  // A removed dependency is a candidate again.
  assert.deepEqual(ids(dependencyView(store, open.id, [], picker)), ['s2', 's5', 's6', 's7']);
});

test('the filter matches #N, sN and the title, trimmed and in any case; the caption counts before the filter', () => {
  const { store, make } = board();
  const open = make('Login');
  make('Signup', 'done');
  make('Checkout flow', 'build', 12);
  make('Search', 'plan');
  make('Profile page');
  make('Settings');
  make('Help');
  const filtered = (filter: string, showDone = false): DependencyView => dependencyView(store, open.id, [], { open: true, filter, showDone });
  assert.deepEqual(ids(filtered('#12')), ['s3']);
  assert.equal(filtered('#12').caption, 'Showing 1 of 5 active specs');
  assert.deepEqual(ids(filtered('  S7 ')), ['s7']);
  assert.deepEqual(ids(filtered('CHECKOUT')), ['s3']);
  assert.deepEqual(ids(filtered('page')), ['s5']);
  assert.deepEqual(ids(filtered('sign')), []);
  assert.deepEqual(ids(filtered('sign', true)), ['s2']);
  assert.equal(filtered('sign', true).caption, 'Showing 1 of 6 specs');
});

test('at most 20 candidates show, in board order, and more matches ask to narrow with Filter', () => {
  const { store, make } = board();
  const open = make('Login');
  for (let n = 1; n <= 25; n++) make(`Item ${n}`);
  const all = dependencyView(store, open.id, [], picker);
  assert.equal(all.candidates.length, 20);
  assert.deepEqual([ids(all)[0], ids(all)[19]], ['s2', 's21']);
  assert.equal(all.caption, 'Showing 25 of 25 active specs (narrow with Filter)');
  const narrowed = dependencyView(store, open.id, [], { ...picker, filter: 'item 1' });
  assert.equal(narrowed.candidates.length, 11);
  assert.equal(narrowed.caption, 'Showing 11 of 25 active specs');
});

// ---------------------------------------------------------------------------
// The components.

test('the Dependencies section has no chip per spec: "None.", Add dependency, and Save still sends /spec/depSel', () => {
  const { store, make } = board();
  const open = make('Login');
  for (let n = 1; n <= 30; n++) make(`Item ${n}`);
  const components = editorComponents(store, undefined, open.id);
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  assert.deepEqual(components.filter((c) => c.component === 'ChoicePicker').map((c) => c.label), ['Column']);
  assert.ok(texts(components).includes('None.'));
  assert.ok(!texts(components).includes('Blocks'));
  assert.ok(buttons(components).includes('Add dependency'));
  assert.ok(!buttons(components).includes('Done adding'));
  assert.ok(!components.some((c) => c.component === 'CheckBox' || c.id === 'deps_candidates'));
  const label = components.find((c) => c.component === 'Text' && c.text === 'Save')!;
  const save = components.find((c) => c.component === 'Button' && c.child === label.id)!;
  assert.deepEqual((save.action as { event: { context: Record<string, unknown> } }).event.context.dependencies, { '@path': '/spec/depSel' });
});

test('with dependencies, an open picker and a spec that depends on this one, every part of the section is there', () => {
  const { store, make } = board();
  const open = make('Login');
  const blocked = make('Checkout');
  store.saveSpec({ ...blocked, dependencies: [open.id] });
  const components = editorComponents(store, undefined, open.id, { sel: [blocked.id, 's99'], picker });
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  assert.ok(!texts(components).includes('None.'));
  assert.ok(texts(components).includes('Blocks'));
  assert.ok(components.some((c) => c.id === 'deps_selected') && components.some((c) => c.id === 'deps_blocks'));
  for (const label of ['Done adding', 'Apply', 'Add', 'Remove', 'Open']) assert.ok(buttons(components).includes(label), label);
  assert.ok(components.some((c) => c.component === 'CheckBox' && c.label === 'Show Done specs'));
  assert.ok(components.some((c) => c.component === 'TextField' && c.label === 'Filter'));
});

// ---------------------------------------------------------------------------
// The Spec panel.

test('opening a spec shows its dependencies with a Badge, Open and Remove, and a missing one without Open', async () => {
  const space = workspace();
  const open = space.store.createSpec({ title: 'Login' });
  const other = space.store.createSpec({ title: 'Logout' });
  space.store.saveSpec({ ...open, dependencies: [other.id, 's99'] });
  await space.act('spec.open', { id: open.id });
  assert.deepEqual(editor(space).depSel, [other.id, 's99']);
  assert.deepEqual(editor(space).depPicker, { open: false, filter: '', showDone: false, input: { filter: '', showDone: false } });
  const lines = markdown(space).split('\n');
  assert.equal(lines.find((line) => line.startsWith('s2 Logout')), 's2 Logout · `Backlog` · [Open] · [Remove]');
  assert.equal(lines.find((line) => line.startsWith('s99')), 's99 (missing) · `missing` · [Remove]');
});

test('dependencies from the text are shown and marked, without Remove, and are no candidates', async () => {
  const space = workspace();
  const open = space.store.createSpec({ title: 'Login', body: 'Depends on #12, #13 and #99' });
  const other = space.store.createSpec({ title: 'Logout', issue: 12 });
  const both = space.store.createSpec({ title: 'Signup', issue: 13 });
  space.store.saveSpec({ ...open, dependencies: ['#13'] });
  await space.act('spec.open', { id: open.id });
  await space.act('spec.depToggle', { id: open.id });
  assert.deepEqual(editor(space).deps.selected.map((row) => [row.id, row.label, row.remove]), [
    ['#13', '#13 Signup (from the text)', []],
    ['#12', '#12 Logout (from the text)', []],
    ['#99', '#99 (not a spec of this workspace) (from the text)', []],
  ]);
  assert.deepEqual(ids(editor(space).deps), []);
  assert.doesNotMatch(markdown(space), /\[Remove\]/);
  // The text is not part of what Save stores.
  assert.deepEqual(editor(space).depSel, ['#13']);
  assert.deepEqual(dependencyView(space.store, other.id, [], DEFAULT_DEP_PICKER).selected, []);
  assert.deepEqual(dependencyView(space.store, both.id, ['#12'], DEFAULT_DEP_PICKER).selected.map((row) => row.remove), [[{ id: '#12' }]]);
});

test('a converted sN entry is removed on the issue from the panel, and here when the issue drops it', async () => {
  const space = workspace();
  const github = new FakeGitHub();
  const first = space.store.createSpec({ title: 'Logout' });
  const second = space.store.createSpec({ title: 'Signup' });
  const open = space.store.createSpec({ title: 'Login', body: 'v1' });
  space.store.saveSpec({ ...open, dependencies: [first.id, second.id] });
  await syncAll(space.store, github);
  await syncAll(space.store, github);
  const issue = (id: string): number => space.store.getSpec(id)!.issue!;
  const onIssue = (): number[] | undefined => {
    const { block } = splitIssueBody(github.issues.find((one) => one.number === issue(open.id))!.body);
    assert.equal(block.state, 'valid');
    return block.state === 'valid' ? block.fields.dependencies : undefined;
  };
  assert.deepEqual(onIssue(), [issue(first.id), issue(second.id)].sort((a, b) => a - b));
  await space.act('spec.open', { id: open.id });
  assert.equal(editor(space).deps.selected.length, 2);

  await space.act('spec.depRemove', { id: open.id, dep: `#${issue(first.id)}` });
  await space.act('spec.save', { id: open.id, title: 'Login', dependencies: editor(space).depSel });
  await syncAll(space.store, github);
  assert.deepEqual(onIssue(), [issue(second.id)]);
  assert.deepEqual(space.store.getSpec(open.id)!.dependencies, [`#${issue(second.id)}`]);

  await github.editIssue(issue(open.id), { body: joinIssueBody('v1', {}, true) });
  await syncAll(space.store, github);
  assert.equal(space.store.getSpec(open.id)!.dependencies, undefined);
  await until(() => editor(space).deps.selected.length === 0);
  assert.deepEqual(editor(space).depSel, []);
});

test('Add dependency opens the picker and reads Done adding; pressed again it collapses', async () => {
  const space = workspace();
  const open = space.store.createSpec({ title: 'Login' });
  space.store.createSpec({ title: 'Logout' });
  await space.act('spec.open', { id: open.id });
  assert.match(markdown(space), /\[Add dependency\]/);
  await space.act('spec.depToggle', { id: open.id });
  assert.equal(editor(space).depPicker.open, true);
  assert.match(markdown(space), /\[Done adding\]/);
  assert.match(markdown(space), /\[ \] Show Done specs/);
  assert.match(markdown(space), /_Showing 1 of 1 active specs_/);
  await space.act('spec.depToggle', { id: open.id });
  assert.match(markdown(space), /\[Add dependency\]/);
  assert.doesNotMatch(markdown(space), /Show Done specs/);
});

test('Add and Remove change /spec/depSel only, never the typed fields, and save nothing until Save', async () => {
  const space = workspace();
  const open = space.store.createSpec({ title: 'Login' });
  const other = space.store.createSpec({ title: 'Logout' });
  await shown(space, 2);
  await space.act('spec.open', { id: open.id });
  await space.act('spec.depToggle', { id: open.id });
  const sent: ServerMessage[] = [];
  space.surfaces.on('message', (message: ServerMessage) => sent.push(message));
  await space.act('spec.depAdd', { id: open.id, dep: other.id });
  assert.deepEqual(editor(space).depSel, [other.id]);
  assert.deepEqual(editor(space).deps.selected.map((row) => row.id), [other.id]);
  assert.deepEqual(ids(editor(space).deps), []);
  await space.act('spec.depRemove', { id: open.id, dep: other.id });
  assert.deepEqual(editor(space).depSel, []);
  assert.deepEqual(ids(editor(space).deps), [other.id]);
  const paths = sent.flatMap((message) => ('updateDataModel' in message && message.updateDataModel.surfaceId === EDITOR_SURFACE ? [message.updateDataModel.path] : []));
  assert.ok(paths.length > 0);
  for (const path of paths) assert.match(path ?? '', /^\/spec\/(depSel|depPicker|deps)(\/|$)/);
  // Not saved: the spec on disk is as it was.
  assert.equal(space.store.getSpec(open.id)!.dependencies, undefined);
  assert.equal(space.store.getSpec(open.id)!.updatedAt, open.updatedAt);
});

test('a dependency action for a spec that is not open changes nothing', async () => {
  const space = workspace();
  const open = space.store.createSpec({ title: 'Login' });
  const other = space.store.createSpec({ title: 'Logout' });
  await space.act('spec.open', { id: open.id });
  await space.act('spec.depAdd', { id: other.id, dep: open.id });
  await space.act('spec.depToggle', { id: other.id });
  assert.deepEqual(editor(space).depSel, []);
  assert.equal(editor(space).depPicker.open, false);
});

test('Add then Save persists the dependency, and Remove then Save persists the removal', async () => {
  const space = workspace();
  const open = space.store.createSpec({ title: 'Login' });
  const other = space.store.createSpec({ title: 'Logout' });
  // An old time, so that the save is sure to change it and the panel reloads.
  space.store.saveSpec({ ...open, updatedAt: '2025-01-01T00:00:00.000Z' });
  await space.act('spec.open', { id: open.id });
  const save = async (title: string): Promise<void> => {
    const spec = editor(space);
    await space.act('spec.save', { id: open.id, title, body: spec.body, column: spec.columnSel, dependencies: spec.depSel });
  };
  await space.act('spec.depAdd', { id: open.id, dep: other.id });
  await save('Login, saved');
  assert.deepEqual(space.store.getSpec(open.id)!.dependencies, [other.id]);
  // The panel reloads the saved spec, with its saved dependencies.
  await until(() => editor(space).title === 'Login, saved');
  assert.deepEqual(editor(space).depSel, [other.id]);
  await space.act('spec.depRemove', { id: open.id, dep: other.id });
  assert.deepEqual(editor(space).depSel, []);
  await save('Login, saved again');
  assert.equal(space.store.getSpec(open.id)!.dependencies, undefined);
});

test('a refresh while the spec is unchanged on disk keeps the unsaved dependencies and the picker, and shows other specs anew', async () => {
  const space = workspace();
  const open = space.store.createSpec({ title: 'Login' });
  const other = space.store.createSpec({ title: 'Logout' });
  const payments = space.store.createSpec({ title: 'Payments' });
  await shown(space, 3);
  await space.act('spec.open', { id: open.id });
  await space.act('spec.depAdd', { id: open.id, dep: other.id });
  await space.act('spec.depToggle', { id: open.id });
  await space.act('spec.depFilter', { id: open.id, filter: 'pay', showDone: true });
  assert.deepEqual(ids(editor(space).deps), [payments.id]);
  space.store.saveSpec({ ...space.store.getSpec(payments.id)!, column: 'review', dependencies: [open.id] });
  await until(() => editor(space).deps.blocks.length === 1);
  assert.equal(editor(space).deps.candidates[0]!.column, 'Review');
  assert.deepEqual(editor(space).depSel, [other.id]);
  assert.deepEqual(editor(space).depPicker, { open: true, filter: 'pay', showDone: true, input: { filter: 'pay', showDone: true } });
  assert.match(markdown(space), /##### Blocks/);
  assert.match(markdown(space), /\[Done adding\]/);
});
