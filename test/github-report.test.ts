// The public message of a failure of GitHub in a sync, the GitHub Project, the posting of comments and the Spec panel
// (docs/errors.md): after what failed, with the raw output in the server log only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { runColumnAgentOutcome } from '../src/agents/builtin.ts';
import { instructionsCopy, instructionsHash } from '../src/agents/instructions.ts';
import { githubUnreachable, refusedRequest } from '../src/core/failures.ts';
import type { Changed } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import type { RunRecord } from '../src/core/store.ts';
import { ghError } from '../src/github/gh.ts';
import { FLOW_ISSUE_LABEL, connectProject, extractJsonBlock, jsonBlock, syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, RecordingLangfuse, settle, tempProject, workspace } from './helpers.ts';

const REFUSAL = 'HTTP 422: Validation Failed';
const PRINTED = [REFUSAL, 'error connecting to api.github.com'] as const;

/** The standard text for what gh printed; `changed` when the caller says what was changed. */
const standard = (printed: string, changed?: Changed): string =>
  printed === REFUSAL
    ? refusedRequest(changed ?? { outcome: 'nothing' }, { reason: 'GitHub did not accept the request.' }).text
    : githubUnreachable(changed ?? { outcome: 'unknown' }).text;

const failWith = (printed: string) => async (): Promise<never> => {
  throw ghError('gh api', printed, 1);
};

const captureServerLog = (t: TestContext): string[] => {
  const lines: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => lines.push(String(line)) > 0);
  return lines;
};

/** The raw output is in the server log and not in Activity; `text` is in Activity `entries` times. */
function assertReported(store: Store,serverLog: string[], printed: string, text: string, entries: number): void {
  assert.ok(serverLog.some((line) => line.includes(printed)), printed);
  assert.ok(store.activity().every((entry) => !entry.message.includes(printed)), printed);
  assert.equal(store.activity().filter((entry) => entry.message.includes(text)).length, entries, printed);
}

/** A store with one shared spec. */
async function shared() {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const { id } = store.createSpec({ title: 'Login', body: 'v1' });
  await syncAll(store, github);
  return { store, github, id, issue: store.getSpec(id)!.issue! };
}

test('a step that could not be posted by a sync reads as the standard', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const { store, github, id, issue } = await shared();
    const at = '2026-01-01T10:00:00.000Z';
    store.appendStep({ kind: 'step', time: at, ended: at, seconds: 5, spec: id, title: 'Login', column: 'plan', agent: 'planner', harness: 'claude', attempt: 1, outcome: 'done', modelCalls: 1, id: 'id-1', outbox: true, issue });
    github.createComment = failWith(printed);
    const report = await syncAll(store, github);
    const text = standard(printed, { outcome: 'unknown' });
    assert.deepEqual(report.notes, [`Steps or runs were not posted: ${text}`]);
    assertReported(store, serverLog, printed, text, 0);
  }
});

test('a run issue that could not be posted does not claim that nothing changed', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const { store, github } = await shared();
    const at = '2026-01-01T10:00:00.000Z';
    store.saveRun({ id: 'run-1', status: 'finished', startedAt: at, endedAt: at, limits: {}, specs: [], steps: [], use: { agentRuns: 0, seconds: 0 }, outbox: true } as unknown as RunRecord);
    github.createIssue = failWith(printed);
    const report = await syncAll(store, github);
    const text = standard(printed, { outcome: 'unknown' });
    assert.deepEqual(report.notes, [`Steps or runs were not posted: ${text}`]);
    assertReported(store, serverLog, printed, text, 0);
  }
});

test('a step that could not be posted after it ran has one Activity entry with the standard text', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const github = new FakeGitHub();
    const space = workspace({ github, llm: new FakeLlm([{ body: 'One.', comment: 'c' }]) });
    const spec = space.store.createSpec({ title: 'Loop', body: 'v1', column: 'plan' });
    await syncAll(space.store, github);
    github.createComment = failWith(printed);
    await runColumnAgentOutcome(space.runtime.context, spec.id);
    const text = `a step or a run is not posted yet and is tried again at the next sync: ${standard(printed, { outcome: 'unknown' })}`;
    assertReported(space.store, serverLog, printed, text, 1);
  }
});

test('a choice of a conflict that fails reads the same in the panel and, once, in Activity', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const github = new FakeGitHub();
    const space = workspace({ github, llm: new FakeLlm() });
    const { id } = space.store.createSpec({ title: 'Login', body: 'v1' });
    await syncAll(space.store, github);
    space.store.saveSpec({ ...space.store.getSpec(id)!, title: 'Mine', dirty: true, updatedAt: 'later' });
    await github.editIssue(space.store.getSpec(id)!.issue!, { title: 'Theirs' });
    await syncAll(space.store, github);
    await space.act('spec.open', { id });
    github.editIssue = failWith(printed);
    await space.act('spec.keepMine', { id });
    await settle();
    assert.equal((space.surfaces.data('spec_editor') as { conflictNote?: string }).conflictNote, standard(printed));
    assertReported(space.store, serverLog, printed, standard(printed), 1);
  }
});

test('an archive that could not be shared says so with the standard text', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const github = new FakeGitHub();
    const space = workspace({ github });
    const { id } = space.store.createSpec({ title: 'Login' });
    github.ensureLabels = failWith(printed);
    await space.act('spec.archiveConfirm', { id });
    const text = standard(printed, { outcome: 'unknown' });
    assert.equal((space.surfaces.data('app') as { status: string }).status, `Archived "Login". It was not shared yet. ${text}`);
    assertReported(space.store, serverLog, printed, text, 0);
  }
});

test('a push that fails after the issue was written names that change', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const { store, github, id } = await shared();
    store.saveSpec({ ...store.getSpec(id)!, title: 'Sign in', pendingComments: ['Hello.'], dirty: true, updatedAt: 'later' });
    github.comment = failWith(printed);
    const report = await syncAll(store, github);
    const text = standard(printed, { outcome: 'done', changes: ['updated the issue of "Sign in"'] });
    assert.deepEqual(report.notes, [`Spec "Sign in" was not shared: ${text}`]);
    assertReported(store, serverLog, printed, text, 0);
  }
});

test('a push whose labels were written before the text failed does not claim that nothing changed', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const { store, github, id, issue } = await shared();
    store.saveSpec({ ...store.getSpec(id)!, title: 'Sign in', column: 'build', dirty: true, updatedAt: 'later' });
    const edit = github.editIssue.bind(github);
    // As gh does it: the labels first, on their own, then the title and body.
    github.editIssue = async (number, { addLabels, removeLabels }) => {
      await edit(number, { addLabels, removeLabels });
      return failWith(printed)();
    };
    const report = await syncAll(store, github);
    assert.ok((await github.getIssue(issue)).labels.includes('flow:build'));
    const text = standard(printed, { outcome: 'unknown' });
    assert.deepEqual(report.notes, [`Spec "Sign in" was not shared: ${text}`]);
    assertReported(store, serverLog, printed, text, 0);
  }
});

test('a refusal after a comment was posted does not claim that nothing changed', async (t) => {
  const serverLog = captureServerLog(t);
  const { store, github, id, issue } = await shared();
  store.saveSpec({ ...store.getSpec(id)!, pendingComments: ['Hello.'], dirty: true, updatedAt: 'later' });
  github.listComments = failWith(REFUSAL);
  const report = await syncAll(store, github);
  assert.equal(report.comments, 1);
  const text = standard(REFUSAL, { outcome: 'unknown' });
  assert.deepEqual(report.notes, [`Comments of issue #${issue} were not pulled: ${text}`]);
  assertReported(store, serverLog, REFUSAL, text, 0);
});

test('a flow that was taken before a write failed names that change', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const { github } = await shared();
    const remote = github.issues.find((issue) => issue.labels.includes(FLOW_ISSUE_LABEL))!;
    // A shared flow without budget limits, with a column renamed there.
    const flow = extractJsonBlock(remote.body) as { budgets?: unknown; columns: Array<{ title: string }> };
    delete flow.budgets;
    flow.columns[0]!.title = 'Ideas';
    remote.body = jsonBlock(flow);
    const store = new Store(tempProject());
    store.setFlow({ ...store.flow, budgets: { spec: { modelRuns: 20, minutes: 60, attempts: 9 }, run: { modelRuns: 200, hours: 8 } } }, { dirty: false });
    const edit = github.editIssue.bind(github);
    github.editIssue = async (number, input) => (number === remote.number ? failWith(printed)() : edit(number, input));
    const report = await syncAll(store, github);
    const text = standard(printed, { outcome: 'done', changes: ['took the flow from GitHub'] });
    assert.ok(report.notes.includes(`The flow in issue #${remote.number} was ignored: ${text}`), report.notes.join(' '));
    assertReported(store, serverLog, printed, text, 0);
  }
});

test('instructions copied to Langfuse whose record failed name the copy', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const langfuse = new RecordingLangfuse();
    const github = new FakeGitHub();
    const store = new Store(tempProject());
    const sync = () => syncAll(store, github, { instructions: instructionsCopy(store, langfuse) });
    await sync();
    const edit = github.editIssue.bind(github);
    github.editIssue = async (number, input) => (input.body?.includes(instructionsHash('Plan better.')) ? failWith(printed)() : edit(number, input));
    store.saveAgent({ ...store.getAgent('planner')!, instructions: 'Plan better.', dirty: true });
    const report = await sync();
    const text = standard(printed, { outcome: 'done', changes: ['copied the instructions of planner to Langfuse'] });
    assert.deepEqual(report.notes, [`The instructions of planner were not recorded as copied to Langfuse: ${text}`]);
    assertReported(store, serverLog, printed, text, 0);
  }
});

/** A connected workspace with nothing on the board yet. */
async function connected() {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await connectProject(store, github);
  await syncAll(store, github);
  return { github, store };
}

test('a card that was added before its Status failed names the addition', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const { github, store } = await connected();
    const { id } = store.createSpec({ title: 'Login', column: 'build' });
    github.setItemOption = failWith(printed);
    const report = await syncAll(store, github);
    const text = standard(printed, { outcome: 'done', changes: ['added "Login" to the GitHub Project'] });
    assert.equal(report.project, `The GitHub Project #1 was not fully synced: "Login" (#${store.getSpec(id)!.issue}): ${text}`);
    assertReported(store, serverLog, printed, text, 0);
  }
});

test('a failure of the "Human needed" field does not claim that nothing changed', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const { github, store } = await connected();
    const text = standard(printed, { outcome: 'unknown' });
    github.listLabelled = failWith(printed);
    const report = await syncAll(store, github);
    assert.equal(report.project, `The GitHub Project #1 was not fully synced: the "Human needed" field: ${text}`);
    github.getProjectField = failWith(printed);
    assert.ok((await connectProject(store, github)).includes(` Not set up, the "Human needed" field: ${text}`));
    assertReported(store, serverLog, printed, text, 0);
  }
});

test('a failure to drop the old Status options does not claim that nothing changed', async (t) => {
  const serverLog = captureServerLog(t);
  for (const printed of PRINTED) {
    const github = new FakeGitHub();
    const store = new Store(tempProject());
    await github.createProject('mine');
    const project = github.projects.get(1)!;
    project.items.push({ id: 'draft', optionId: project.status.options[0]!.id });
    await connectProject(store, github, 1);
    const get = github.getProject.bind(github);
    let reads = 0;
    // The second read of a sync is the one that drops the options.
    github.getProject = async (number) => (++reads === 2 ? failWith(printed)() : get(number));
    const report = await syncAll(store, github);
    const text = standard(printed, { outcome: 'unknown' });
    assert.equal(report.project, `The GitHub Project #1 was not fully synced: the old Status options: ${text}`);
    assertReported(store, serverLog, printed, text, 0);
  }
});
