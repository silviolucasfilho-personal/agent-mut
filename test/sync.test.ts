import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeFlow } from '../src/core/flow.ts';
import { pullRequestToShow } from '../src/core/select.ts';
import { githubUnreachable, refusedRequest } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import { ghError, parseComments, parsePullRequestState, parseIssues, parseRestIssue, parseTimeline } from '../src/github/gh.ts';
import type { PullRequest } from '../src/github/gh.ts';
import { AGENT_ISSUE_LABEL, FLOW_ISSUE_LABEL, changedFields, columnOfIssue, extractJsonBlock, isAgentComment, jsonBlock, syncAll } from '../src/github/sync.ts';
import { FakeGitHub, ReviewGitHub, settle, tempProject, workspace } from './helpers.ts';

test('a JSON block survives awkward content', () => {
  const value = { instructions: 'Use ```code``` fences\nand "quotes"' };
  assert.deepEqual(extractJsonBlock(`intro\n\n${jsonBlock(value)}\n\noutro`), value);
  assert.equal(extractJsonBlock('no block'), undefined);
  assert.equal(extractJsonBlock('```json\n{broken\n```'), undefined);
});

test('a sync lists what changed of a spec in a fixed order, and a difference of form is no change', () => {
  const spec = { title: 'Login', body: 'Users sign in.\n', labels: ['spec', 'human needed'], column: 'build', comments: ['a', 'b'], state: 'open' };
  assert.deepEqual(changedFields(spec, { ...spec }), []);
  assert.deepEqual(changedFields({}, {}), []);
  assert.deepEqual(changedFields(spec, { ...spec, title: 'Login with SSO' }), ['title']);
  assert.deepEqual(changedFields(spec, { ...spec, body: 'Users sign in with SSO.' }), ['body']);
  assert.deepEqual(changedFields(spec, { ...spec, labels: ['spec'] }), ['labels']);
  assert.deepEqual(changedFields(spec, { ...spec, column: 'review' }), ['column']);
  assert.deepEqual(changedFields(spec, { ...spec, comments: ['a', 'b', 'c'] }), ['comments']);
  assert.deepEqual(changedFields(spec, { ...spec, state: 'closed' }), ['state']);
  // Always in the same order, whatever order the fields are given in.
  assert.deepEqual(changedFields(spec, { state: 'not planned', comments: ['a'], title: 'Other', body: spec.body, labels: spec.labels, column: spec.column }), ['title', 'comments', 'state']);
  // Line endings, trailing space and the order of labels and comments are no change.
  assert.deepEqual(changedFields(spec, { ...spec, body: 'Users sign in.\r\n\r\n', labels: ['human needed', 'spec'], comments: ['b', 'a'] }), []);
  // A field left out is empty: no comments on either side is no change, and a new issue changes every field it has.
  assert.deepEqual(changedFields({ comments: [] }, {}), []);
  assert.deepEqual(changedFields({}, spec), ['title', 'body', 'labels', 'column', 'comments', 'state']);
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

/** A store with one shared spec per title, each with an open pull request that closes its issue and has the label "human needed". */
async function withLabelledPullRequests(titles: string[]) {
  const store = new Store(tempProject());
  const github = new ReviewGitHub();
  const specs = titles.map((title) => store.createSpec({ title, body: 'Text.' }));
  await syncAll(store, github);
  const numbers = specs.map((_, i) => 7 + i);
  specs.forEach((spec, i) => {
    const issue = store.getSpec(spec.id)!.issue!;
    github.open.push({
      number: numbers[i]!,
      url: `https://github.com/owner/project/pull/${numbers[i]}`,
      title: 'Work',
      body: `Closes #${issue}`,
      head: `b${numbers[i]}`,
      base: 'main',
      headOid: 'a'.repeat(40),
      draft: false,
      fork: false,
    });
    github.pullRequestLabels.set(numbers[i]!, new Set(['human needed']));
  });
  await syncAll(store, github);
  const labels = (number: number): string[] => [...(github.pullRequestLabels.get(number) ?? [])];
  const logged = (pattern: RegExp): number => store.activity().filter((e) => pattern.test(e.message)).length;
  return { store, github, numbers, labels, logged };
}

test('a pull request that a sync finds merged or closed loses the label "human needed"; one still open keeps it', async () => {
  const t = await withLabelledPullRequests(['Merged', 'Closed', 'Still open']);
  // While they are open nothing is asked or removed. (A length check: `deepEqual` with `[]` would narrow the list to `never[]` for the rest of the test.)
  assert.equal(t.github.removedLabels.length, 0);

  // All three leave the open list; the third only stopped saying it closes the issue.
  t.github.open.length = 0;
  t.github.pullRequestStates.set(7, 'merged');
  t.github.pullRequestStates.set(8, 'closed');
  const report = await syncAll(t.store, t.github);

  assert.deepEqual(t.labels(7), []);
  assert.deepEqual(t.labels(8), []);
  assert.deepEqual(t.labels(9), ['human needed']);
  assert.deepEqual(t.github.removedLabels.map((r) => r.number).sort(), [7, 8]);
  assert.equal(report.notes.some((note) => /Pull requests of issue/.test(note)), false);
});

test('a failing state read keeps the label and is logged once; a failing removal is logged once; neither fails the sync', async () => {
  const unread = await withLabelledPullRequests(['Unread']);
  unread.github.open.length = 0;
  unread.github.pullRequestStates.set(7, 'merged');
  unread.github.pullRequestStateFails = 'gh pr failed: HTTP 502';
  const first = await syncAll(unread.store, unread.github);
  assert.deepEqual(unread.labels(7), ['human needed']);
  assert.deepEqual(unread.github.removedLabels, []);
  assert.equal(unread.logged(/could not read the state of pull request #7/), 1);
  assert.equal(first.notes.some((note) => /Pull requests of issue/.test(note)), false);

  const unremoved = await withLabelledPullRequests(['Unremoved']);
  unremoved.github.open.length = 0;
  unremoved.github.pullRequestStates.set(7, 'closed');
  unremoved.github.removeLabelFails = 'gh api failed: HTTP 502';
  const second = await syncAll(unremoved.store, unremoved.github);
  assert.deepEqual(unremoved.labels(7), ['human needed']);
  const removal = `could not remove the label "human needed" from pull request #7: ${githubUnreachable({ outcome: 'unknown' }).text}`;
  assert.equal(unremoved.store.activity().filter((e) => e.message === removal).length, 1);
  assert.equal(unremoved.logged(/HTTP 502/), 0);
  assert.equal(second.notes.some((note) => /Pull requests of issue/.test(note)), false);
  // The board no longer shows the pull request either way.
  assert.equal(pullRequestToShow(unremoved.store.specs()[0]!.pullRequests), undefined);
});

test('a failure of GitHub in a sync and in posting a comment reads as the standard, with the raw output in the server log only', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const refused = refusedRequest({ outcome: 'unknown' }, { reason: 'GitHub did not accept the request.' }).text;
  for (const [printed, expected] of [
    ['HTTP 422: Validation Failed', refused],
    ['error connecting to api.github.com', githubUnreachable({ outcome: 'unknown' }).text],
  ] as const) {
    const store = new Store(tempProject());
    const github = new FakeGitHub();
    const spec = store.createSpec({ title: 'Login', body: 'Users sign in.' });
    await syncAll(store, github);
    const fail = async (): Promise<never> => {
      throw ghError('gh issue comment', printed, 1);
    };
    github.comment = fail;
    github.listComments = fail;
    store.saveSpec({ ...store.getSpec(spec.id)!, pendingComments: ['Hello.'], dirty: true });
    const report = await syncAll(store, github);
    const issue = store.getSpec(spec.id)!.issue!;
    assert.deepEqual(report.notes, [`Spec "Login" was not shared: ${expected}`, `Comments of issue #${issue} were not pulled: ${expected}`]);
    assert.deepEqual(store.getSpec(spec.id)!.pendingComments, ['Hello.']);
    assert.ok(store.activity().every((e) => !e.message.includes(printed)));
    assert.ok(serverLog.some((line) => line.includes(printed)));
  }
});

test('the state of a pull request is read from gh', () => {
  assert.equal(parsePullRequestState('{"state":"OPEN"}'), 'open');
  assert.equal(parsePullRequestState('{"state":"MERGED"}'), 'merged');
  assert.equal(parsePullRequestState('{"state":"CLOSED"}'), 'closed');
  assert.throws(() => parsePullRequestState('{"state":"DRAFT"}'), /unknown pull request state/);
});

test('issues are read with their assignees', () => {
  const out = JSON.stringify([
    { number: 3, title: 'A', body: null, labels: [{ name: 'spec' }], state: 'OPEN', updatedAt: 't', url: 'u', assignees: [{ login: 'alice' }, { login: 'bob' }] },
    { number: 4, title: 'B', body: 'x', labels: [], state: 'CLOSED', stateReason: 'COMPLETED', updatedAt: 't', url: 'u' },
  ]);
  const [first, second] = parseIssues(out);
  assert.deepEqual(first!.assignees, ['alice', 'bob']);
  assert.equal(first!.body, '');
  assert.deepEqual(second!.assignees, []);
  assert.equal(second!.state, 'closed');
});

test('the timeline tells who is assigned since when, and the last activity that is not an assignment', () => {
  const event = (kind: string, at: string, login?: string) => ({ event: kind, created_at: at, ...(login ? { assignee: { login } } : {}) });
  const page1 = [
    event('labeled', '2026-03-01T08:00:00Z'),
    event('assigned', '2026-03-01T09:00:00Z', 'alice'),
    event('assigned', '2026-03-01T09:00:05Z', 'bob'),
    event('unassigned', '2026-03-01T09:10:00Z', 'bob'),
  ];
  const page2 = [event('commented', '2026-03-01T10:00:00Z'), event('subscribed', '2026-03-01T11:00:00Z'), event('assigned', '2026-03-01T12:00:00Z', 'carol')];
  // The REST answer is a list of events, or a list of pages of them.
  for (const raw of [[...page1, ...page2], [page1, page2]]) {
    const seen = parseTimeline(raw);
    assert.deepEqual(seen.assignees, [
      { login: 'alice', assignedAt: '2026-03-01T09:00:00Z' },
      { login: 'carol', assignedAt: '2026-03-01T12:00:00Z' },
    ]);
    assert.equal(seen.lastActivity, '2026-03-01T10:00:00Z');
  }
  assert.deepEqual(parseTimeline(undefined), { assignees: [], lastActivity: undefined });
});

test('the fake GitHub plays two users on one set of issues, with a clock', async () => {
  const github = new FakeGitHub();
  const { number } = await github.createIssue({ title: 'A', body: '', labels: ['spec'] });
  const alice = github.as('alice');
  const bob = github.as('bob');
  assert.equal(await alice.currentLogin(), 'alice');
  assert.equal(await bob.currentLogin(), 'bob');
  await alice.assign(number, 'alice');
  await bob.assign(number, 'bob');
  let seen = await bob.assignments(number);
  assert.deepEqual(seen.assignees.map((a) => a.login), ['alice', 'bob']);
  assert.ok(seen.assignees[0]!.assignedAt < seen.assignees[1]!.assignedAt);
  await bob.unassign(number, 'alice');
  assert.deepEqual((await github.listIssues('spec', 'all'))[0]!.assignees, ['bob']);
  const before = github.now();
  github.advance(25 * 3_600_000);
  assert.equal(github.now() - before, 25 * 3_600_000);
  // A comment is activity; assigning is not.
  await github.comment(number, 'hello');
  seen = await github.assignments(number);
  assert.ok(Date.parse(seen.lastActivity!) >= before + 25 * 3_600_000);
});

test('sync carries the assignees onto the spec, and the board card shows the claimant', async () => {
  const github = new FakeGitHub();
  const ws = workspace({ github });
  const spec = ws.store.createSpec({ title: 'Login', body: 'Users sign in.' });
  await syncAll(ws.store, github);
  const issue = ws.store.getSpec(spec.id)!.issue!;
  const card = (): { claim: string } | undefined => (ws.surfaces.data('app') as { board: Record<string, Array<{ id: string; claim: string }>> }).board.backlog?.find((c) => c.id === spec.id);
  // The board is published asynchronously: wait until the card shows the expected claim.
  const claimIs = async (expected: string): Promise<void> => {
    for (let i = 0; i < 200 && card()?.claim !== expected; i++) await settle();
    assert.equal(card()?.claim, expected);
  };

  await claimIs('');
  assert.equal(ws.store.getSpec(spec.id)!.assignees, undefined);

  await github.assign(issue, 'bob');
  await syncAll(ws.store, github);
  assert.deepEqual(ws.store.getSpec(spec.id)!.assignees, ['bob']);
  await claimIs('claimed by bob');
  // The claim is not a local change.
  assert.equal(ws.store.getSpec(spec.id)!.dirty, false);

  // Given up on GitHub: the card clears, even while a local edit waits to be shared.
  await github.unassign(issue, 'bob');
  ws.store.saveSpec({ ...ws.store.getSpec(spec.id)!, dirty: true, updatedAt: new Date(github.now()).toISOString() });
  await syncAll(ws.store, github);
  assert.equal(ws.store.getSpec(spec.id)!.assignees, undefined);
  await claimIs('');

  // A spec first pulled from GitHub arrives with its claimant.
  const other = workspace({ github });
  await github.assign(issue, 'carol');
  await syncAll(other.store, github);
  assert.deepEqual(other.store.specs().find((s) => s.issue === issue)!.assignees, ['carol']);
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

test('a local change to the text is pushed when the issue did not change', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const spec = store.createSpec({ title: 'Login', body: 'v1' });
  await syncAll(store, github);
  const number = store.getSpec(spec.id)!.issue!;

  store.saveSpec({ ...store.getSpec(spec.id)!, body: 'local edit', dirty: true, updatedAt: 'later' });
  await syncAll(store, github);
  assert.equal(github.issues.find((i) => i.number === number)!.body, 'local edit');
  assert.equal(store.getSpec(spec.id)!.theirs, undefined);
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

test('an issue from the REST API is read with its labels, state reason and assignees; a null body is empty text', () => {
  const row = {
    number: 12,
    title: 'Login',
    body: null,
    labels: [{ name: 'spec' }, { name: 'flow:plan' }],
    state: 'closed',
    state_reason: 'not_planned',
    updated_at: '2026-12-24T00:00:00Z',
    html_url: 'https://github.com/owner/project/issues/12',
    assignees: [{ login: 'alice' }],
  };
  assert.deepEqual(parseRestIssue(JSON.stringify(row)), {
    number: 12,
    title: 'Login',
    body: '',
    labels: ['spec', 'flow:plan'],
    state: 'closed',
    stateReason: 'not_planned',
    updatedAt: '2026-12-24T00:00:00Z',
    url: 'https://github.com/owner/project/issues/12',
    assignees: ['alice'],
  });
  const open = parseRestIssue(JSON.stringify({ number: 1, title: 'A', body: 'text', state: 'open', state_reason: null }));
  assert.deepEqual([open.state, open.stateReason, open.labels, open.assignees, open.body], ['open', undefined, [], [], 'text']);
  assert.throws(() => parseRestIssue('{"message":"Not Found"}'), /did not return an issue/);
});
