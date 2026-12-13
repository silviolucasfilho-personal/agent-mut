import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeFlow } from '../src/core/flow.ts';
import { Store } from '../src/core/store.ts';
import { AGENT_ISSUE_LABEL, FLOW_ISSUE_LABEL, columnOfIssue, extractJsonBlock, jsonBlock, syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject } from './helpers.ts';

test('a JSON block survives awkward content', () => {
  const value = { instructions: 'Use ```code``` fences\nand "quotes"' };
  assert.deepEqual(extractJsonBlock(`intro\n\n${jsonBlock(value)}\n\noutro`), value);
  assert.equal(extractJsonBlock('no block'), undefined);
  assert.equal(extractJsonBlock('```json\n{broken\n```'), undefined);
});

test('the first sync shares the flow, the agents and the specs as issues', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const spec = store.createSpec({ title: 'Login', body: 'Users sign in.' });

  const report = await syncAll(store, github);
  assert.deepEqual(report.notes, []);
  assert.equal(report.pushed, 4);

  const flowIssue = github.issues.find((i) => i.labels.includes(FLOW_ISSUE_LABEL))!;
  assert.deepEqual(extractJsonBlock(flowIssue.body), store.flow);
  assert.equal(github.issues.filter((i) => i.labels.includes(AGENT_ISSUE_LABEL)).length, 2);

  const shared = store.getSpec(spec.id)!;
  const issue = github.issues.find((i) => i.number === shared.issue)!;
  assert.deepEqual([issue.title, issue.body, issue.labels, issue.state], ['Login', 'Users sign in.', ['spec', 'flow:backlog'], 'open']);
  assert.equal(shared.dirty, false);
  assert.ok(github.labels.has('flow:done'));

  // Nothing changed, so a second sync shares nothing and creates nothing.
  const count = github.issues.length;
  const again = await syncAll(store, github);
  assert.deepEqual([again.pushed, again.pulled, github.issues.length], [0, 0, count]);
});

test('moving a spec relabels its issue; the closing column closes it', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const spec = store.createSpec({ title: 'Login' });
  await syncAll(store, github);
  const number = store.getSpec(spec.id)!.issue!;
  const issue = () => github.issues.find((i) => i.number === number)!;

  store.saveSpec({ ...store.getSpec(spec.id)!, column: 'build', dirty: true, updatedAt: 'later', pendingComments: ['planned'] });
  await syncAll(store, github);
  assert.deepEqual([issue().labels, issue().state], [['spec', 'flow:build'], 'open']);
  assert.deepEqual(github.comments, [{ number, body: 'planned' }]);
  assert.deepEqual(store.getSpec(spec.id)!.pendingComments, []);

  store.saveSpec({ ...store.getSpec(spec.id)!, column: 'done', dirty: true, updatedAt: 'later still' });
  await syncAll(store, github);
  assert.deepEqual([issue().labels, issue().state], [['spec', 'flow:done'], 'closed']);
  assert.equal(github.comments.length, 1);
});

test('a second workspace pulls everything, and remote edits reach the first', async () => {
  const github = new FakeGitHub();
  const alice = new Store(tempProject());
  alice.setFlow(normalizeFlow({ columns: [{ title: 'Ideas' }, { title: 'Doing' }, { title: 'Shipped', closes: true }] }), { dirty: true });
  alice.saveAgent({ name: 'reviewer', description: 'Reviews', instructions: 'Review the spec.', tools: [], dirty: true });
  const login = alice.createSpec({ title: 'Login', column: 'doing' });
  const old = alice.createSpec({ title: 'Old thing', column: 'shipped' });
  await syncAll(alice, github);

  const bob = new Store(tempProject());
  const report = await syncAll(bob, github);
  assert.deepEqual(report.notes, []);
  // Bob's untouched default flow gives way to the shared one.
  assert.deepEqual(bob.flow, alice.flow);
  assert.equal(bob.getAgent('reviewer')?.instructions, 'Review the spec.');
  assert.equal(bob.specByIssue(alice.getSpec(login.id)!.issue!)?.column, 'doing');
  assert.equal(bob.specByIssue(alice.getSpec(old.id)!.issue!)?.column, 'shipped');
  assert.ok(bob.specs().every((s) => !s.dirty));
  // Bob's seed agents were shared once, not duplicated.
  assert.equal(github.issues.filter((i) => i.title === 'agent: planner').length, 1);

  // Someone edits the issue on GitHub: new title, moved by label.
  const number = alice.getSpec(login.id)!.issue!;
  await github.editIssue(number, { title: 'Login with SSO', addLabels: ['flow:ideas'], removeLabels: ['flow:doing'] });
  await syncAll(alice, github);
  const pulled = alice.getSpec(login.id)!;
  assert.deepEqual([pulled.title, pulled.column, pulled.dirty], ['Login with SSO', 'ideas', false]);
});

test('a local change wins over the remote copy until it is shared', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const spec = store.createSpec({ title: 'Login', body: 'v1' });
  await syncAll(store, github);
  const number = store.getSpec(spec.id)!.issue!;

  await github.editIssue(number, { body: 'remote edit' });
  store.saveSpec({ ...store.getSpec(spec.id)!, body: 'local edit', dirty: true, updatedAt: 'later' });
  await syncAll(store, github);
  assert.equal(github.issues.find((i) => i.number === number)!.body, 'local edit');
  assert.equal(store.getSpec(spec.id)!.body, 'local edit');
});

test('issues without a usable column land in the first one and are relabelled', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  await github.createIssue({ title: 'From GitHub', body: 'line one\r\nline two', labels: ['spec'] });
  await github.createIssue({ title: 'Stale label', body: '', labels: ['spec', 'flow:removed_column'] });
  await syncAll(store, github);

  const first = store.specByIssue(1)!;
  assert.deepEqual([first.column, first.body, first.dirty], ['backlog', 'line one\nline two', false]);
  assert.deepEqual(github.issues[0]!.labels, ['spec', 'flow:backlog']);
  assert.deepEqual(github.issues[1]!.labels, ['spec', 'flow:backlog']);

  const flow = store.flow;
  const issue = { ...github.issues[0]!, labels: ['spec', 'flow:done'] };
  assert.equal(columnOfIssue({ ...issue, state: 'closed' }, flow), 'done');
  // Reopened on GitHub while still labelled with the closing column: back to the start.
  assert.equal(columnOfIssue({ ...issue, state: 'open' }, flow), 'backlog');
});

test('a deleted agent has its issue closed; a broken flow issue is reported, not applied', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  await syncAll(store, github);
  const planner = store.getAgent('planner')!.issue!;
  store.deleteAgent('planner');

  const flowIssue = github.issues.find((i) => i.labels.includes(FLOW_ISSUE_LABEL))!;
  flowIssue.body = jsonBlock({ columns: [] });
  const before = store.flow;
  const report = await syncAll(store, github);
  assert.equal(github.issues.find((i) => i.number === planner)!.state, 'closed');
  assert.equal(store.getAgent('planner'), undefined);
  assert.match(report.notes.join(), /flow in issue #\d+ was ignored/);
  assert.deepEqual(store.flow, before);
});
