import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ARCHIVE_SURFACE } from '../src/agents/dashboard.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, settle, workspace } from './helpers.ts';

/** A workspace with one shared spec, moved out of Backlog. */
async function shared() {
  const github = new FakeGitHub();
  const ws = workspace({ github });
  const spec = ws.store.createSpec({ title: 'Login', body: 'Users sign in.', column: 'build' });
  await syncAll(ws.store, github);
  return { ...ws, github, id: spec.id, issue: ws.store.getSpec(spec.id)!.issue! };
}

test('archive asks first: cancelling changes nothing', async () => {
  const { act, store, surfaces, github, id, issue } = await shared();
  await act('spec.archive', { id });
  assert.ok(surfaces.has(ARCHIVE_SURFACE));
  assert.equal(store.getSpec(id)!.archived, undefined);
  await act('surface.close', { surfaceId: ARCHIVE_SURFACE });
  assert.equal(surfaces.has(ARCHIVE_SURFACE), false);
  assert.equal(github.issues.find((i) => i.number === issue)!.state, 'open');
  assert.equal(store.specs().length, 1);
});

test('a confirmed archive closes the issue as not planned and takes the card off the board', async () => {
  const { act, store, github, id, issue, surfaces } = await shared();
  await act('spec.archive', { id });
  await act('spec.archiveConfirm', { id });
  await settle();
  const remote = github.issues.find((i) => i.number === issue)!;
  assert.equal(remote.state, 'closed');
  assert.equal(remote.stateReason, 'not_planned');
  assert.equal(surfaces.has(ARCHIVE_SURFACE), false);
  assert.deepEqual(store.specs(), []);
  assert.deepEqual(store.archivedSpecs().map((s) => s.id), [id]);
  const data = surfaces.data('app') as { board: Record<string, unknown[]>; archived: Array<{ id: string }> };
  assert.equal(Object.values(data.board).flat().length, 0);
  assert.deepEqual(data.archived.map((s) => s.id), [id]);
});

test('restore reopens the issue and puts the card in Backlog', async () => {
  const { act, store, github, id, issue, surfaces } = await shared();
  await act('spec.archiveConfirm', { id });
  await act('spec.restore', { id });
  await settle();
  const remote = github.issues.find((i) => i.number === issue)!;
  assert.equal(remote.state, 'open');
  assert.ok(remote.labels.includes('flow:backlog'));
  assert.ok(!remote.labels.includes('flow:build'));
  assert.equal(store.getSpec(id)!.column, 'backlog');
  assert.equal(store.archivedSpecs().length, 0);
  const data = surfaces.data('app') as { board: Record<string, Array<{ id: string }>>; archived: unknown[] };
  assert.deepEqual(data.board.backlog!.map((c) => c.id), [id]);
  assert.equal(data.archived.length, 0);
});

test('only issues closed as not planned are archived', async () => {
  const github = new FakeGitHub();
  const { store } = workspace({ github });
  const open = store.createSpec({ title: 'Open' });
  const done = store.createSpec({ title: 'Done', column: 'done' });
  const dropped = store.createSpec({ title: 'Dropped' });
  store.archiveSpec(dropped.id);
  await syncAll(store, github);

  // A second checkout of the same repository sees the same result.
  const other = workspace({ github }).store;
  await syncAll(other, github);
  assert.deepEqual(other.archivedSpecs().map((s) => s.title), ['Dropped']);
  assert.deepEqual(other.specs().map((s) => s.title).sort(), ['Done', 'Open']);
  assert.equal(github.issues.find((i) => i.title === 'Done')!.stateReason, 'completed');
  assert.ok(open && done);
});

test('an archived spec is pulled back when its issue is reopened on GitHub', async () => {
  const { store, github, id, issue } = await shared();
  store.archiveSpec(id);
  await syncAll(store, github);
  assert.equal(store.getSpec(id)!.archived, true);
  await github.setState(issue, 'open');
  await syncAll(store, github);
  assert.equal(store.getSpec(id)!.archived, undefined);
  assert.equal(store.specs().length, 1);
});
