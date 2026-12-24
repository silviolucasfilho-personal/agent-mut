// Views in an issue: the body format, the two-way sync view by view, the admin rule and the size limit.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Component } from '../src/a2ui/protocol.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import type { Change } from '../src/core/customize.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import type { Store } from '../src/core/store.ts';
import { connectProject, syncAll } from '../src/github/sync.ts';
import { VIEWS_LABEL, parseViewsBody, renderViewsBody } from '../src/github/views-issue.ts';
import { FakeGitHub, settle, workspace } from './helpers.ts';

const screen = (text: string): Component[] => [{ id: 'root', component: 'Text', text }];
const hide: Change[] = [{ op: 'hide', target: 'iteration_row' }];

const viewsOf = (store: Store): ViewStore => new ViewStore(viewsDir(store.dir));
const names = (store: Store): string[] => viewsOf(store).list().map((entry) => entry.name).sort();
const viewIssues = (github: FakeGitHub) => github.issues.filter((issue) => issue.labels.includes(VIEWS_LABEL));
const logged = (store: Store): string => store.activity().map((line) => line.message).join('\n');

function setup() {
  const github = new FakeGitHub();
  return { ...workspace({ github }), github };
}

test('the body holds one JSON block per view and reads back; a damaged body reads as nothing', () => {
  const views = new Map([
    ['screen/ab-1', '{"name":"A ``` name\\n```"}'],
    ['custom/board', '{"changes":[],"screenId":"board"}'],
  ]);
  const body = renderViewsBody(views);
  assert.deepEqual(parseViewsBody(body), views);
  assert.deepEqual(parseViewsBody(body.replaceAll('\n', '\r\n')), views);
  assert.equal(parseViewsBody(body.replace('"screenId"', 'screenId')), undefined);
  assert.equal(parseViewsBody(body.slice(0, -3)), undefined);
  assert.equal(parseViewsBody(''), undefined);
});

test('the views issue is made with the first view; of several, the lowest number is used', async () => {
  const { store, github } = setup();
  await syncAll(store, github);
  assert.equal(viewIssues(github).length, 0);
  viewsOf(store).save({ name: 'One', source: 'ask', components: screen('1') });
  await syncAll(store, github);
  assert.equal(viewIssues(github).length, 1);

  const [first] = viewIssues(github);
  await github.createIssue({ title: 'second', body: renderViewsBody(new Map()), labels: [VIEWS_LABEL] });
  viewsOf(store).save({ name: 'Two', source: 'ask', components: screen('2') });
  await syncAll(store, github);
  assert.equal(parseViewsBody(viewIssues(github)[0]!.body)!.size, 2);
  assert.equal(parseViewsBody(viewIssues(github)[1]!.body)!.size, 0);
  assert.equal(viewIssues(github)[0]!.number, first!.number);
});

test('added, changed and deleted views travel both ways; a conflicting edit takes GitHub’s', async () => {
  const one = setup();
  const two = workspace({ github: one.github });
  const saved = viewsOf(one.store).save({ name: 'Table', source: 'chat', components: screen('1') });
  viewsOf(one.store).saveCustomization('board', hide);
  await syncAll(one.store, one.github);
  await syncAll(two.store, one.github);
  assert.deepEqual(viewsOf(two.store).get(saved.id), viewsOf(one.store).get(saved.id));
  assert.deepEqual(viewsOf(two.store).customization('board').changes, hide);
  await settle();
  assert.equal((two.surfaces.data(APP_SURFACE) as { screens: { rows: unknown[] } }).screens.rows.length, 1);

  // A change and a deletion made on the second workspace reach the first.
  viewsOf(two.store).rename(saved.id, 'Renamed');
  viewsOf(two.store).deleteCustomization('board');
  await syncAll(two.store, one.github);
  await syncAll(one.store, one.github);
  assert.deepEqual(names(one.store), ['Renamed']);
  assert.deepEqual(viewsOf(one.store).customizations(), {});

  // Different views changed on both sides are both kept.
  viewsOf(one.store).save({ name: 'From one', source: 'ask', components: screen('one') });
  viewsOf(two.store).save({ name: 'From two', source: 'ask', components: screen('two') });
  await syncAll(one.store, one.github);
  await syncAll(two.store, one.github);
  await syncAll(one.store, one.github);
  assert.deepEqual(names(one.store), ['From one', 'From two', 'Renamed']);
  assert.deepEqual(names(two.store), names(one.store));

  // The same view changed on both sides: what reached GitHub first wins, and Activity says so.
  viewsOf(one.store).rename(saved.id, 'Mine');
  viewsOf(two.store).rename(saved.id, 'Theirs');
  await syncAll(two.store, one.github);
  await syncAll(one.store, one.github);
  assert.equal(viewsOf(one.store).get(saved.id)!.name, 'Theirs');
  assert.match(logged(one.store), /was changed here and on GitHub/);

  viewsOf(one.store).delete(saved.id);
  await syncAll(one.store, one.github);
  await syncAll(two.store, one.github);
  assert.equal(viewsOf(two.store).get(saved.id), undefined);
});

test('neither the views issue nor a run issue is a spec or a card of the Project', async () => {
  const { store, github } = setup();
  viewsOf(store).save({ name: 'One', source: 'ask', components: screen('1') });
  await syncAll(store, github);
  const [views] = viewIssues(github);
  views!.labels.push('spec');
  const run = await github.createIssue({ title: 'a run', body: '', labels: ['agent-mut:run', 'spec'] });
  store.createSpec({ title: 'Login', column: 'spec' });
  await connectProject(store, github);
  await syncAll(store, github);
  assert.deepEqual(store.allSpecs().map((spec) => spec.title), ['Login']);
  const cards = [...github.projects.values()][0]!.items.map((item) => item.issue);
  assert.ok(!cards.includes(views!.number) && !cards.includes(run.number));
});

test('an edit of the issue by a member changes nothing, and a member’s views are not shared', async () => {
  const one = setup();
  const saved = viewsOf(one.store).save({ name: 'Table', source: 'chat', components: screen('1') });
  await syncAll(one.store, one.github);
  const [issue] = viewIssues(one.github);
  issue!.body = renderViewsBody(new Map());
  one.github.editors.set(issue!.number, 'bob');
  await syncAll(one.store, one.github);
  assert.deepEqual(names(one.store), ['Table']);
  assert.match(logged(one.store), /ignored an edit of the views issue/);

  one.github.editors.delete(issue!.number);
  const member = one.github.as('bob');
  const two = workspace({ github: member });
  viewsOf(two.store).save({ name: 'Of bob', source: 'ask', components: screen('b') });
  one.github.editors.set(issue!.number, 'alice');
  const before = issue!.body;
  await syncAll(two.store, member);
  assert.equal(viewIssues(one.github)[0]!.body, before);
  assert.deepEqual(names(two.store), ['Of bob']);
  assert.match(logged(two.store), /only an admin can change the views/);
  assert.ok(viewsOf(one.store).get(saved.id));
});

test('views that do not fit in the issue stay local, and the issue stays as it was', async () => {
  const { store, github } = setup();
  viewsOf(store).save({ name: 'Small', source: 'ask', components: screen('1') });
  await syncAll(store, github);
  const before = viewIssues(github)[0]!.body;
  viewsOf(store).save({ name: 'Large', source: 'ask', components: screen('x'.repeat(70_000)) });
  const report = await syncAll(store, github);
  assert.match(report.notes.join(' '), /The views were not shared/);
  assert.equal(viewIssues(github)[0]!.body, before);
  await syncAll(store, github);
  assert.deepEqual(names(store), ['Large', 'Small']);
});
