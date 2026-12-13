import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeFlow } from '../src/core/flow.ts';
import { pullRequestToShow } from '../src/core/select.ts';
import { Store } from '../src/core/store.ts';
import { parseComments } from '../src/github/gh.ts';
import type { PullRequest } from '../src/github/gh.ts';
import { AGENT_ISSUE_LABEL, FLOW_ISSUE_LABEL, columnOfIssue, extractJsonBlock, isAgentComment, jsonBlock, syncAll } from '../src/github/sync.ts';
import { FakeGitHub, ReviewGitHub, tempProject } from './helpers.ts';

test('a JSON block survives awkward content', () => {
  const value = { instructions: 'Use ```code``` fences\nand "quotes"' };
  assert.deepEqual(extractJsonBlock(`intro\n\n${jsonBlock(value)}\n\noutro`), value);
  assert.equal(extractJsonBlock('no block'), undefined);
  assert.equal(extractJsonBlock('```json\n{broken\n```'), undefined);
});

test('the card shows the open pull request, or nothing', () => {
  const pr = (number: number, open: boolean) => ({ number, url: `https://github.com/owner/project/pull/${number}`, open });
  assert.equal(pullRequestToShow(undefined), undefined);
  assert.equal(pullRequestToShow([]), undefined);
  assert.equal(pullRequestToShow([pr(4, true)])?.number, 4);
  assert.equal(pullRequestToShow([pr(4, false), pr(5, true)])?.number, 5);
  assert.equal(pullRequestToShow([pr(4, false), pr(5, false)]), undefined);
  // Several open ones: the most recent (highest number).
  assert.equal(pullRequestToShow([pr(6, true), pr(5, true)])?.number, 6);
});

test('sync keeps the linked pull request of a spec up to date, and the board shows it', async () => {
  const store = new Store(tempProject());
  const github = new ReviewGitHub();
  const spec = store.createSpec({ title: 'Login', body: 'Users sign in.' });
  await syncAll(store, github);
  const issue = store.getSpec(spec.id)!.issue!;
  const shown = () => pullRequestToShow(store.getSpec(spec.id)!.pullRequests);

  assert.equal(shown(), undefined);

  const open = (number: number): PullRequest => ({
    number,
    url: `https://github.com/owner/project/pull/${number}`,
    title: 'Work',
    body: `Closes #${issue}`,
    head: `b${number}`,
    base: 'main',
    headOid: 'a'.repeat(40),
    draft: false,
    fork: false,
  });
  github.open.push(open(7));
  await syncAll(store, github);
  assert.equal(shown()?.number, 7);
  assert.equal(store.getSpec(spec.id)!.dirty, false);

  // The linked pull request changes: the card follows without an edit.
  github.open.splice(0, 1, open(9));
  await syncAll(store, github);
  assert.equal(shown()?.number, 9);

  github.open.length = 0;
  await syncAll(store, github);
  assert.equal(shown(), undefined);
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

const remote = (number: number, id: number, author: string, body: string, bot = false) => ({
  number,
  id,
  author,
  bot,
  body,
  createdAt: `2026-02-01T00:00:0${id}Z`,
  updatedAt: `2026-02-01T00:00:0${id}Z`,
});

test('sync pulls the comments of an issue once, from people and agents', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const spec = store.createSpec({ title: 'Login' });
  await syncAll(store, github);
  const number = store.getSpec(spec.id)!.issue!;
  // An issue without comments is fine.
  assert.deepEqual(store.comments(spec.id), []);

  github.remoteComments.push(
    remote(number, 1, 'alice', 'Looks good.'),
    remote(number, 2, 'alice', '**planner** (agent-mut agent): Added a plan.'),
    remote(number, 3, 'ci-bot', 'Checks passed.', true),
  );
  const report = await syncAll(store, github);
  assert.deepEqual(report.notes, []);
  assert.deepEqual(store.comments(spec.id).map((c) => [c.id, c.author, c.agent]), [[1, 'alice', false], [2, 'alice', true], [3, 'ci-bot', true]]);

  // A later sync does not show a pulled comment twice; a new one is added and an edit is applied.
  github.remoteComments[0]!.body = 'Looks good, edited.';
  github.remoteComments.push(remote(number, 4, 'bob', 'One more thing.'));
  await syncAll(store, github);
  assert.deepEqual(store.comments(spec.id).map((c) => c.id), [1, 2, 3, 4]);
  assert.equal(store.comments(spec.id)[0]!.body, 'Looks good, edited.');
  assert.deepEqual(new Store(store.projectDir).comments(spec.id).map((c) => c.id), [1, 2, 3, 4]);
});

test('a failure while pulling comments is reported and the sync still completes', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  store.createSpec({ title: 'Login' });
  github.listComments = async () => {
    throw new Error('rate limited');
  };
  const report = await syncAll(store, github);
  assert.equal(report.pushed, 4);
  assert.match(report.notes.join(), /Comments of issue #\d+ were not pulled: rate limited/);
});

test('comments are read from the REST answer, also across pages', () => {
  const row = { id: 9, user: { login: 'dependabot[bot]', type: 'Bot' }, body: null, created_at: 'a', updated_at: 'b' };
  assert.deepEqual(parseComments([[row], []]), [{ id: 9, author: 'dependabot[bot]', bot: true, body: '', createdAt: 'a', updatedAt: 'b' }]);
  assert.deepEqual(parseComments([]), []);
  assert.equal(isAgentComment({ bot: false, body: '**agent-mut run r1** finished: done' }), true);
  assert.equal(isAgentComment({ bot: false, body: 'I think so too' }), false);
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
