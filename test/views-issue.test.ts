// Views in an issue: the body format, the two-way sync view by view, the admin rule and the size limit.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import type { Change } from '../src/core/customize.ts';
import { refusedRequest } from '../src/core/failures.ts';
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

/** Two admin workspaces that both hold the screen "Table". */
async function shared() {
  const one = setup();
  const two = workspace({ github: one.github });
  const saved = viewsOf(one.store).save({ name: 'Table', source: 'chat', components: screen('1') });
  await syncAll(one.store, one.github);
  await syncAll(two.store, one.github);
  return { one, two, github: one.github, id: saved.id };
}

test('a view edited on both sides takes GitHub’s, and the local one is kept in a copy that is not shared', async () => {
  const { one, two, github, id } = await shared();
  viewsOf(one.store).rename(id, 'Mine');
  const mine = viewsOf(one.store).get(id);
  viewsOf(two.store).rename(id, 'Theirs');
  await syncAll(two.store, github);
  await syncAll(one.store, github);
  assert.equal(viewsOf(one.store).get(id)!.name, 'Theirs');
  const dir = join(viewsDir(one.store.dir), 'conflicts');
  const [copy, ...rest] = readdirSync(dir);
  assert.equal(rest.length, 0);
  assert.match(copy!, new RegExp(`^screen-${id}-.+\\.json$`));
  const { id: _id, ...held } = JSON.parse(readFileSync(join(dir, copy!), 'utf8')) as Record<string, unknown>;
  const { id: _mine, ...expected } = mine!;
  assert.deepEqual(held, expected);
  assert.ok(logged(one.store).includes(`the screen "Mine" (screen/${id}) was changed here and on GitHub`));
  assert.ok(logged(one.store).includes(join(dir, copy!)));
  await syncAll(one.store, github);
  assert.equal(parseViewsBody(viewIssues(github)[0]!.body)!.size, 1);
});

test('a view edited on one side and deleted on the other is kept, whichever side syncs', async () => {
  // Edited here, deleted on GitHub: it is written back.
  const first = await shared();
  viewsOf(first.two.store).delete(first.id);
  await syncAll(first.two.store, first.github);
  viewsOf(first.one.store).rename(first.id, 'Edited');
  await syncAll(first.one.store, first.github);
  await syncAll(first.two.store, first.github);
  assert.deepEqual([names(first.one.store), names(first.two.store)], [['Edited'], ['Edited']]);
  assert.match(logged(first.one.store), /"Edited" \(screen\/.+\) was deleted on GitHub and changed here/);

  // Deleted here, edited on GitHub: it comes back.
  const second = await shared();
  viewsOf(second.two.store).rename(second.id, 'Edited');
  await syncAll(second.two.store, second.github);
  viewsOf(second.one.store).delete(second.id);
  await syncAll(second.one.store, second.github);
  assert.deepEqual(names(second.one.store), ['Edited']);
  assert.equal(parseViewsBody(viewIssues(second.github)[0]!.body)!.size, 1);
  assert.match(logged(second.one.store), /"Edited" \(screen\/.+\) was deleted here and changed on GitHub/);
});

test('while the last edit is refused or cannot be checked, the issue and every view stay as they are', async () => {
  for (const failing of [false, true]) {
    const { one, github, id } = await shared();
    const [issue] = viewIssues(github);
    issue!.body = renderViewsBody(new Map([['custom/board', JSON.stringify({ changes: hide, screenId: 'board' })]]));
    if (!failing) github.editors.set(issue!.number, 'bob');
    const before = issue!.body;

    const view = github.as('alice');
    view.rolesFail = failing;
    const fresh = workspace({ github: view });
    viewsOf(fresh.store).save({ name: 'New here', source: 'ask', components: screen('n') });
    const report = await syncAll(fresh.store, view);
    await syncAll(one.store, view);

    const notes = report.notes.join(' ');
    const refusedByGitHub = refusedRequest({ outcome: 'unknown' }, { reason: 'GitHub did not accept the request.' }).text;
    assert.ok(notes.includes(failing ? `its editor could not be checked. ${refusedByGitHub} No view was changed` : 'bob is not an admin. No view was changed'), notes);
    assert.doesNotMatch(notes, /HTTP 403/);
    assert.match(notes, /An admin can get past this by editing or re-saving the issue/);
    assert.equal(viewIssues(github)[0]!.body, before);
    assert.deepEqual(names(fresh.store), ['New here']);
    assert.deepEqual(viewsOf(fresh.store).customizations(), {});
    assert.deepEqual(names(one.store), ['Table']);
    assert.ok(viewsOf(one.store).get(id));
    assert.deepEqual(viewsOf(one.store).customizations(), {});
  }
});

test('a sync closes an open screen that was deleted elsewhere, and shows a changed or removed customization on its tab', async () => {
  const { one, two, github, id } = await shared();
  const boardTab = (): string[] => {
    const app = surfacesOf(two.surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!;
    return app.components.find((component) => component.id === 'board_tab')!.children as string[];
  };
  const open = two.dashboard.openSavedScreen(id).surfaceId;
  assert.ok(two.surfaces.has(open));

  viewsOf(one.store).delete(id);
  viewsOf(one.store).saveCustomization('board', hide);
  await syncAll(one.store, github);
  await syncAll(two.store, github);
  await settle();
  assert.ok(!two.surfaces.has(open));
  assert.ok(!boardTab().includes('iteration_row'));

  viewsOf(one.store).deleteCustomization('board');
  await syncAll(one.store, github);
  await syncAll(two.store, github);
  await settle();
  assert.ok(boardTab().includes('iteration_row'));
});

test('a sync closes an open screen that was changed elsewhere, so that the change survives', async () => {
  const { one, two, github, id } = await shared();
  // Opened with the keys as saved here; a sync then writes the file with sorted keys.
  const same = one.dashboard.openSavedScreen(id).surfaceId;
  const old = two.dashboard.openSavedScreen(id).surfaceId;
  viewsOf(two.store).rename(id, 'Renamed');
  await syncAll(two.store, github);
  await syncAll(one.store, github);
  await settle();
  assert.ok(one.surfaces.has(same), 'the same components stay open');

  viewsOf(one.store).update(id, screen('remote'));
  await syncAll(one.store, github);
  await syncAll(two.store, github);
  await settle();
  assert.ok(!two.surfaces.has(old));
  assert.deepEqual(viewsOf(two.store).get(id)!.components, screen('remote'));
});

test('a view file that cannot be read keeps its bytes when the view changes or is deleted on GitHub', async () => {
  const { one, two, github, id } = await shared();
  const path = join(viewsDir(two.store.dir), 'screens', `${id}.json`);
  const synced = (): string => readFileSync(join(viewsDir(two.store.dir), 'synced.json'), 'utf8');
  const before = synced();
  writeFileSync(path, '{ broken');

  for (const change of [() => viewsOf(one.store).rename(id, 'Changed'), () => viewsOf(one.store).delete(id)]) {
    change();
    await syncAll(one.store, github);
    const body = viewIssues(github)[0]!.body;
    const report = await syncAll(two.store, github);
    assert.equal(readFileSync(path, 'utf8'), '{ broken');
    assert.ok(report.notes.join(' ').includes(`screens/${id}.json cannot be read`));
    assert.equal(viewIssues(github)[0]!.body, body);
    assert.equal(synced(), before);
  }
});

test('added, changed and deleted views travel both ways', async () => {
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
  // Each is under the size limit of a screen; together they are over what an issue holds.
  viewsOf(store).save({ name: 'Large', source: 'ask', components: screen('x'.repeat(40_000)) });
  viewsOf(store).save({ name: 'Larger', source: 'ask', components: screen('y'.repeat(40_000)) });
  const report = await syncAll(store, github);
  assert.match(report.notes.join(' '), /The views were not shared/);
  assert.equal(viewIssues(github)[0]!.body, before);
  await syncAll(store, github);
  assert.deepEqual(names(store), ['Large', 'Larger', 'Small']);
});
