import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkProject } from '../src/cli/doctor.ts';
import { githubUnreachable, refusedRequest } from '../src/core/failures.ts';
import type { Column, Flow } from '../src/core/flow.ts';
import { Store } from '../src/core/store.ts';
import { allPages, lacksProjectScope, parseProjectItem } from '../src/github/gh.ts';
import { connectProject, describeReport, keepMine, syncAll } from '../src/github/sync.ts';
import { fakeDeps, fakeStore } from './doctor-fakes.ts';
import { FakeGitHub, FakeLlm, settle, tempProject, workspace } from './helpers.ts';

const SCOPE = "Your token has not been granted the required scopes. It requires one of the following scopes: ['read:project']";

/** A connected workspace with one spec in Build, synced once. */
async function connected() {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await connectProject(store, github);
  const spec = store.createSpec({ title: 'Login', column: 'build' });
  await syncAll(store, github);
  return { github, store, id: spec.id };
}

const board = (github: FakeGitHub, number = 1) => github.projects.get(number)!;
const names = (github: FakeGitHub) => board(github).status.options.map((o) => o.name);
const statusOf = (github: FakeGitHub, issue: number | undefined, number = 1): string | undefined =>
  board(github, number).status.options.find((o) => o.id === board(github, number).items.find((i) => i.issue === issue)?.optionId)?.name;
const issueOf = (store: Store, id: string): number => store.getSpec(id)!.issue!;

/** A person moves an item on the project. */
function drag(github: FakeGitHub, issue: number | undefined, name: string): void {
  const item = board(github).items.find((i) => i.issue === issue)!;
  item.optionId = board(github).status.options.find((o) => o.name === name)!.id;
  item.setBy = 'bob';
}

/** As the running workspace moves a card, without starting an agent. */
const moveCard = (store: Store) => (id: string, column: string): void => store.saveSpec({ ...store.getSpec(id)!, column, dirty: true });

const setColumns = (store: Store, change: (columns: Column[]) => Column[]): void =>
  store.setFlow({ ...store.flow, columns: change(store.flow.columns) }, { dirty: true });
const setRules = (store: Store, rules: Flow['rules']): void => store.setFlow({ ...store.flow, rules }, { dirty: true });

const fieldsOf = (github: FakeGitHub) => board(github).fields;
const humanOf = (github: FakeGitHub, issue: number): string | undefined => {
  const value = board(github).items.find((i) => i.issue === issue)!.humanNeededOptionId;
  return fieldsOf(github).find((f) => f.name === 'Human needed')?.options?.find((o) => o.id === value)?.name;
};
const labelled = (github: FakeGitHub, issue: number): boolean => github.issues.find((i) => i.number === issue)!.labels.includes('human needed');

test('"Human needed" shows the label of the issue from either workspace, and is emptied with it', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  assert.equal(humanOf(github, issue), undefined);
  store.setHumanNeeded(id, 'a person is asked');
  await syncAll(store, github);
  assert.equal(humanOf(github, issue), 'yes');

  // A second workspace writes nothing that is already right, and creates no second field or option.
  const writes: string[] = [];
  const set = github.setItemOption.bind(github);
  const clear = github.clearItemValue.bind(github);
  github.setItemOption = async (...args) => (writes.push('set'), set(...args));
  github.clearItemValue = async (...args) => (writes.push('clear'), clear(...args));
  const other = new Store(tempProject());
  await syncAll(other, github);
  await syncAll(other, github);
  assert.deepEqual([writes, humanOf(github, issue)], [[], 'yes']);
  assert.deepEqual(fieldsOf(github).map((f) => [f.name, f.options!.map((o) => o.name)]), [['Human needed', ['yes']]]);

  // The label is removed on GitHub: the second workspace empties the field.
  await github.editIssue(issue, { removeLabels: ['human needed'] });
  await syncAll(other, github);
  assert.deepEqual([writes, humanOf(github, issue)], [['clear'], undefined]);
});

test('a manual edit of "Human needed" changes no label or card and is overwritten by the next sync', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  const item = () => board(github).items.find((i) => i.issue === issue)!;
  item().humanNeededOptionId = fieldsOf(github)[0]!.options![0]!.id;
  await syncAll(store, github);
  assert.deepEqual([humanOf(github, issue), labelled(github, issue), store.getSpec(id)!.humanNeeded, store.getSpec(id)!.column], [undefined, false, undefined, 'build']);

  store.setHumanNeeded(id, 'a person is asked');
  await syncAll(store, github);
  delete item().humanNeededOptionId;
  await syncAll(store, github);
  assert.deepEqual([humanOf(github, issue), labelled(github, issue)], ['yes', true]);
});

test('a move on the project that clears the mark empties "Human needed" in the same sync', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  store.setHumanNeeded(id, 'a person is asked');
  await syncAll(store, github);
  drag(github, issue, 'Review');
  await syncAll(store, github);
  assert.deepEqual([store.getSpec(id)!.column, labelled(github, issue), humanOf(github, issue)], ['review', false, undefined]);
});

test('"yes" is added to an existing field, and the other options keep their ids and items', async () => {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await github.createProject('mine');
  const field = await github.createSelectField(board(github).id, 'Human needed', [{ name: 'maybe', color: 'GRAY', description: '' }]);
  board(github).items.push({ id: 'draft', humanNeededOptionId: field.options![0]!.id });
  await connectProject(store, github, 1);
  assert.deepEqual(fieldsOf(github)[0]!.options!.map((o) => o.name), ['maybe', 'yes']);
  assert.equal(fieldsOf(github)[0]!.options![0]!.id, field.options![0]!.id);
  assert.equal(board(github).items[0]!.humanNeededOptionId, field.options![0]!.id);
});

test('a "Human needed" field of another type, or one that cannot be used, is reported and Status still syncs', async () => {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await github.createProject('mine');
  fieldsOf(github).push({ id: 'text', name: 'Human needed' });
  assert.match(await connectProject(store, github, 1), /not a single-select field/);
  const spec = store.createSpec({ title: 'Login', column: 'build' });
  const report = await syncAll(store, github);
  assert.match(report.project!, /not fully synced: the "Human needed" field: .*not a single-select field/);
  assert.equal(statusOf(github, issueOf(store, spec.id)), 'Build');
  assert.deepEqual(fieldsOf(github), [{ id: 'text', name: 'Human needed' }]);

  // Missing again: the next sync creates it; a failed read, creation or write is reported.
  fieldsOf(github).length = 0;
  for (const call of ['getProjectField', 'createSelectField', 'setItemOption'] as const) {
    const real = github[call];
    const status = board(github).status.id;
    store.setHumanNeeded(spec.id, 'a person is asked');
    github[call] = async function (this: FakeGitHub, ...args: any[]): Promise<any> {
      // Writes of the Status go through.
      if (call === 'setItemOption' && args[2] === status) return (real as any).apply(this, args);
      throw new Error('gh api graphql failed: HTTP 502');
    } as any;
    store.saveSpec({ ...store.getSpec(spec.id)!, column: call === 'createSelectField' ? 'build' : 'review', dirty: true });
    const failed = await syncAll(store, github);
    github[call] = real as any;
    assert.match(failed.project!, /Human needed/, call);
    assert.ok(failed.project!.includes(githubUnreachable({ outcome: 'unknown' }).text), call);
    assert.doesNotMatch(failed.project!, /HTTP 502/, call);
    assert.equal(statusOf(github, issueOf(store, spec.id)), call === 'createSelectField' ? 'Build' : 'Review', call);
  }
  await syncAll(store, github);
  assert.equal(humanOf(github, issueOf(store, spec.id)), 'yes');
  assert.deepEqual(fieldsOf(github).map((f) => f.name), ['Human needed']);
});

test('connect creates a project named after the repository, with the columns as options, and a second machine uses it', async () => {
  const { github, store } = await connected();
  assert.equal(board(github).title, 'project');
  assert.equal(board(github).linked, true);
  assert.deepEqual(names(github), store.flow.columns.map((c) => c.title));
  const other = new Store(tempProject());
  await syncAll(other, github);
  assert.deepEqual(other.flow.project, { number: 1 });
  await connectProject(other, github);
  assert.equal(github.projects.size, 1);
});

test('connect with a number keeps the options that items use, and writes no Status', async () => {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await github.createProject('mine');
  const todo = board(github).status.options[0]!.id;
  board(github).items.push({ id: 'draft', optionId: todo });
  const said = await connectProject(store, github, 1);
  assert.equal(github.projects.size, 1);
  assert.match(said, /\(Todo\)/);
  assert.deepEqual(names(github), [...store.flow.columns.map((c) => c.title), 'Todo']);
  assert.equal(board(github).items[0]!.optionId, todo);
  await syncAll(store, github);
  // The next sync moves the item to the first column and drops the option.
  assert.deepEqual(names(github), store.flow.columns.map((c) => c.title));
  assert.equal(board(github).items[0]!.optionId, board(github).status.options[0]!.id);
});

test('without the scope connect changes nothing and names it, sync works with labels, and doctor says so', async () => {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  github.projectFails = SCOPE;
  await assert.rejects(connectProject(store, github), /The GitHub Project cannot be connected: .*project scope/);
  assert.equal(github.issues.length, 0);
  assert.equal(store.flow.project, undefined);

  const ws = await connected();
  ws.github.projectFails = SCOPE;
  ws.store.saveSpec({ ...ws.store.getSpec(ws.id)!, column: 'review', dirty: true });
  const report = await syncAll(ws.store, ws.github);
  assert.deepEqual(report.notes, []);
  assert.match(describeReport(report), /lacks the project scope/);
  assert.ok(ws.github.issues.find((i) => i.number === issueOf(ws.store, ws.id))!.labels.includes('flow:review'));
});

test('a card moved here sets the Status; a removed item is added again without moving the card', async () => {
  const { github, store, id } = await connected();
  assert.equal(statusOf(github, issueOf(store, id)), 'Build');
  store.saveSpec({ ...store.getSpec(id)!, column: 'review', dirty: true });
  await syncAll(store, github);
  assert.equal(statusOf(github, issueOf(store, id)), 'Review');
  board(github).items.length = 0;
  await syncAll(store, github);
  assert.equal(statusOf(github, issueOf(store, id)), 'Review');
  assert.equal(store.getSpec(id)!.column, 'review');
});

test('a move on the project moves the card and its label; after both moved, the card wins', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  // A rerun of connect between the move and the sync erases nothing.
  drag(github, issue, 'Review');
  await connectProject(store, github);
  await syncAll(store, github, { move: moveCard(store) });
  assert.equal(store.getSpec(id)!.column, 'review');
  assert.ok(github.issues.find((i) => i.number === issue)!.labels.includes('flow:review'));
  assert.ok(store.activity().some((e) => e.message.includes('bob moved "Login" to Review')));

  drag(github, issue, 'Build');
  store.saveSpec({ ...store.getSpec(id)!, column: 'backlog', dirty: true });
  await syncAll(store, github);
  assert.equal(store.getSpec(id)!.column, 'backlog');
  assert.equal(statusOf(github, issue), 'Backlog');
});

test('a forbidden move is put back with one comment, also when the first write of the Status failed', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  setRules(store, { allowedMoves: { build: ['backlog'] }, requiredConditions: {} });
  await syncAll(store, github);
  drag(github, issue, 'Review');
  github.statusFailsOnce = true;
  const failed = await syncAll(store, github);
  assert.match(failed.project!, /not fully synced/);
  assert.equal(github.comments.length, 0);
  await syncAll(store, github);
  await syncAll(store, github);
  assert.equal(store.getSpec(id)!.column, 'build');
  assert.equal(statusOf(github, issue), 'Build');
  assert.equal(github.comments.length, 1);
  assert.match(github.comments[0]!.body, /bob moved this spec to "Review".*Build can only move to Backlog/);
});

test('a comment shaped like a marker of agent-mut changes nothing', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  github.remoteComments.push({ number: issue, id: 9, author: 'eve', bot: false, body: '<!-- agent-mut:move review -->', createdAt: '2026-01-01', updatedAt: '2026-01-01' });
  await syncAll(store, github);
  assert.equal(store.getSpec(id)!.column, 'build');
  assert.equal(statusOf(github, issue), 'Build');
});

test('renamed, reordered, added and removed columns keep every item with a Status', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  const option = (name: string) => board(github).status.options.find((o) => o.name === name)!.id;
  const build = option('Build');
  board(github).items.push({ id: 'in-review', optionId: option('Review') }, { id: 'none' });
  setColumns(store, (columns) => columns.map((c) => (c.id === 'build' ? { ...c, title: 'Making' } : c)).reverse());
  await syncAll(store, github);
  assert.deepEqual(names(github), store.flow.columns.map((c) => c.title));
  assert.equal(option('Making'), build);
  assert.equal(statusOf(github, issue), 'Making');

  setColumns(store, (columns) => [...columns.filter((c) => c.id !== 'review' && c.id !== 'build'), { id: 'qa', title: 'QA' }]);
  await syncAll(store, github);
  const first = store.flow.columns[0]!;
  assert.deepEqual(names(github), store.flow.columns.map((c) => c.title));
  assert.equal(statusOf(github, issue), first.title);
  assert.ok(board(github).items.every((item) => item.optionId !== undefined));
});

test('a move on the project starts the agent of the column, as a move by hand does', async () => {
  const github = new FakeGitHub();
  const llm = new FakeLlm();
  const { store, act } = workspace({ github, llm });
  await connectProject(store, github);
  const spec = store.createSpec({ title: 'Login' });
  await act('sync.run');
  drag(github, issueOf(store, spec.id), 'Spec');
  await act('sync.run');
  await settle();
  assert.equal(llm.requests.length, 1);
});

test('doctor says that no project is connected, or names the missing scope', async () => {
  const github = (project: () => Promise<unknown>) => ({ repo: 'owner/project', role: async () => 'admin' as const, project });
  const [none] = await checkProject(fakeDeps({ github: github(async () => ({})) }));
  assert.match(none!.found, /no GitHub Project is connected/);
  const store = fakeStore();
  store.flow.project = { number: 3 };
  const [scope] = await checkProject(fakeDeps({ store, github: github(async () => Promise.reject(new Error(SCOPE))) }));
  assert.match(scope!.found, /lacks the project scope/);
  const [gone] = await checkProject(fakeDeps({ store, github: github(async () => Promise.reject(new Error('HTTP 502'))) }));
  assert.match(gone!.found, /cannot be reached: HTTP 502/);
});

test('gh answers: every page of items, the issue of this repository only, and the missing scope', async () => {
  const pages = [
    { nodes: [1], pageInfo: { hasNextPage: true, endCursor: 'a' } },
    { nodes: [2], pageInfo: { hasNextPage: false, endCursor: 'b' } },
  ];
  assert.deepEqual(await allPages(async (cursor) => pages[cursor === null ? 0 : 1]!), [1, 2]);
  const content = { number: 4, repository: { nameWithOwner: 'Owner/Project' } };
  assert.deepEqual(parseProjectItem({ id: 'i', content, fieldValueByName: { optionId: 'o', creator: { login: 'bob' } } }, 'owner/project'), { id: 'i', issue: 4, optionId: 'o', setBy: 'bob' });
  assert.deepEqual(parseProjectItem({ id: 'i', content, fieldValueByName: null }, 'owner/other'), { id: 'i' });
  for (const text of [SCOPE, 'missing required scopes [read:project]', 'x (INSUFFICIENT_SCOPES)']) assert.ok(lacksProjectScope(new Error(text)), text);
  assert.ok(!lacksProjectScope(new Error('owner has no project #3')));
});

test('a sync that cannot start the agent leaves a move on the project for one that can, and does not use it up', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  // Plan has an agent (the planner).
  drag(github, issue, 'Plan');
  // As `agent-mut sync` with no workspace running, twice.
  for (let i = 0; i < 2; i++) {
    const report = await syncAll(store, github);
    assert.match(report.project!, /waiting: "Login" to Plan \(needs the running workspace/);
    assert.deepEqual([store.getSpec(id)!.column, statusOf(github, issue), store.getSpec(id)!.seenStatus?.column], ['build', 'Plan', 'build']);
  }
  const moves: string[] = [];
  const move = (spec: string, column: string): void => (moves.push(column), moveCard(store)(spec, column));
  await syncAll(store, github, { move });
  await syncAll(store, github, { move });
  assert.deepEqual([moves, store.getSpec(id)!.column, statusOf(github, issue)], [['plan'], 'plan', 'Plan']);

  // A column without an agent needs none: the card moves in any sync.
  drag(github, issue, 'Review');
  await syncAll(store, github);
  assert.equal(store.getSpec(id)!.column, 'review');
});

test('a token that can only read projects makes connect change nothing', async () => {
  const github = new FakeGitHub();
  github.projectReadOnly = true;
  const store = new Store(tempProject());
  store.setFlow({ ...store.flow, wipLimit: undefined } as Flow, { dirty: true });
  await assert.rejects(connectProject(store, github), /^Error: The GitHub Project cannot be connected: the token lacks the project scope \(run `gh auth refresh -s project`\)\.$/);
  assert.deepEqual([github.issues.length, github.projects.size, store.flow.project, store.flowDirty], [0, 0, undefined, true]);
});

test('connecting another project moves no card, starts no agent and writes no comment', async () => {
  const github = new FakeGitHub();
  const llm = new FakeLlm();
  const { store, act } = workspace({ github, llm });
  await connectProject(store, github);
  const spec = store.createSpec({ title: 'Login', column: 'build' });
  await act('sync.run');
  // Another project, where the same issue sits under another Status.
  const other = await github.createProject('other');
  const there = board(github, other);
  there.items.push({ id: 'elsewhere', issue: issueOf(store, spec.id), optionId: there.status.options[0]!.id, setBy: 'bob' });
  await connectProject(store, github, other);
  await act('sync.run');
  await settle();
  assert.deepEqual([store.getSpec(spec.id)!.column, statusOf(github, issueOf(store, spec.id), other), llm.requests.length, github.comments.length], ['build', 'Build', 0, 0]);
});

test('a second workspace that syncs after a move was applied keeps the new column and starts no agent', async () => {
  const github = new FakeGitHub();
  const first = workspace({ github, llm: new FakeLlm([{ body: 'spec', comment: 'done' }]) });
  await connectProject(first.store, github);
  const spec = first.store.createSpec({ title: 'Login' });
  await first.act('sync.run');
  const llm = new FakeLlm();
  const second = workspace({ github, llm });
  await second.act('sync.run');
  const issue = issueOf(first.store, spec.id);
  drag(github, issue, 'Spec');
  await first.act('sync.run');
  await settle();
  await second.act('sync.run');
  await settle();
  assert.deepEqual([second.store.specByIssue(issue)!.column, statusOf(github, issue), llm.requests.length], ['spec', 'Spec', 0]);
});

test('a move on the project into a column that holds its limit is put back with one comment', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  setColumns(store, (columns) => columns.map((c) => (c.id === 'review' ? { ...c, wipLimit: 1 } : c)));
  store.createSpec({ title: 'Other', column: 'review' });
  await syncAll(store, github);
  drag(github, issue, 'Review');
  await syncAll(store, github, { move: moveCard(store) });
  await syncAll(store, github, { move: moveCard(store) });
  assert.deepEqual([store.getSpec(id)!.column, statusOf(github, issue), github.comments.length], ['build', 'Build', 1]);
  assert.match(github.comments[0]!.body, /already holds its limit of 1 specs/);
});

test('a project that cannot be reached does not make the sync fail', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const { github, store, id } = await connected();
  github.projectFails = 'gh api graphql failed: HTTP 502';
  store.saveSpec({ ...store.getSpec(id)!, body: 'edited', dirty: true, updatedAt: 'later' });
  const report = await syncAll(store, github);
  assert.equal(report.project, `The GitHub Project #1 was not synced: ${githubUnreachable({ outcome: 'unknown' }).text}`);
  assert.ok(serverLog.some((line) => line.includes('HTTP 502')));
  assert.ok(store.activity().every((entry) => !entry.message.includes('HTTP 502')));
  // A refusal of GitHub reads as one.
  github.projectFails = 'gh api graphql failed: HTTP 422';
  const refused = await syncAll(store, github);
  assert.equal(refused.project, `The GitHub Project #1 was not synced: ${refusedRequest({ outcome: 'unknown' }, { reason: 'GitHub did not accept the request.' }).text}`);
  assert.deepEqual([report.notes, github.issues.find((i) => i.number === issueOf(store, id))!.body.startsWith('edited'), store.getSpec(id)!.dirty], [[], true, false]);
});

test('a move on the project of a spec in conflict waits, untouched, until a side is chosen', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  store.setHumanNeeded(id, 'a person is asked');
  await syncAll(store, github);
  // The text changes on both sides: the spec is in conflict.
  store.saveSpec({ ...store.getSpec(id)!, body: 'mine', dirty: true, updatedAt: 'later' });
  await github.editIssue(issue, { body: 'theirs' });
  drag(github, issue, 'Review');
  const report = await syncAll(store, github, { move: moveCard(store) });
  assert.ok(store.getSpec(id)!.theirs);
  assert.match(report.project!, /waiting: "Login" to Review \(the spec is in conflict/);
  const held = store.getSpec(id)!;
  assert.deepEqual([held.column, held.humanNeeded, statusOf(github, issue), held.seenStatus?.column], ['build', 'a person is asked', 'Review', 'build']);
  // Resolved: the next sync applies the move.
  await keepMine(store, github, id, 'alice');
  await syncAll(store, github, { move: moveCard(store) });
  assert.equal(store.getSpec(id)!.column, 'review');
});

test('a move that waits survives a renamed column, and a spec open in an editor is left for a later sync', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  drag(github, issue, 'Plan');
  await syncAll(store, github);
  // The column is renamed while the move waits: the option keeps its id, so the move is still there.
  setColumns(store, (columns) => columns.map((c) => (c.id === 'plan' ? { ...c, title: 'Planning' } : c)));
  await syncAll(store, github);
  assert.deepEqual([statusOf(github, issue), store.getSpec(id)!.column], ['Planning', 'build']);
  // Open in an editor: nothing moves.
  await syncAll(store, github, { move: moveCard(store), keep: (spec) => spec === id });
  assert.deepEqual([statusOf(github, issue), store.getSpec(id)!.column], ['Planning', 'build']);
  await syncAll(store, github, { move: moveCard(store) });
  assert.equal(store.getSpec(id)!.column, 'plan');
});

test('a failure after connect created the project does not make a rerun create a second one', async () => {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  const link = github.linkProject.bind(github);
  github.linkProject = async () => {
    throw new Error('gh project link failed: HTTP 502');
  };
  await assert.rejects(connectProject(store, github), /HTTP 502/);
  github.linkProject = link;
  await connectProject(store, github);
  assert.deepEqual([github.projects.size, store.flow.project, board(github).linked], [1, { number: 1 }, true]);
});

test('a spec open in an editor still gets its Status: a card moved here, and an item added again', async () => {
  const { github, store, id } = await connected();
  const issue = issueOf(store, id);
  const keep = (spec: string): boolean => spec === id;
  store.saveSpec({ ...store.getSpec(id)!, column: 'review', dirty: true });
  await syncAll(store, github, { keep });
  assert.equal(statusOf(github, issue), 'Review');
  // The item is removed from the project and added again.
  board(github).items.length = 0;
  await syncAll(store, github, { keep });
  assert.deepEqual([statusOf(github, issue), store.getSpec(id)!.column], ['Review', 'review']);
});
