import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Bus } from '../src/bus/bus.ts';
import { rebuild } from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { effectiveBudgets } from '../src/core/flow.ts';
import { insights } from '../src/core/insights.ts';
import { effectiveDependencies } from '../src/core/select.ts';
import type { HumanQuestions } from '../src/core/questions.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { GitHubUnreachableError } from '../src/github/gh.ts';
import { RUN_LABEL, refreshRuns, renderRunBody } from '../src/github/run-issue.ts';
import type { RunBlock } from '../src/github/run-issue.ts';
import { connectProject, syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { FakeGitHub, tempProject } from './helpers.ts';

const questions: HumanQuestions = {
  askedBy: 'planner',
  askedAt: '2026-01-01T00:00:00.000Z',
  questions: [
    { id: 'q1', text: 'Which provider? a --> b', kind: 'text', answer: 'Adyen' },
    { id: 'q2', text: 'Which way?', kind: 'one', options: ['a', 'b'] },
  ],
};

/**
 * What a rebuild must give again, by issue number: card ids are of one machine. The column of an archived spec is not
 * on the board, and a restore moves it to the first column, so it is left out.
 */
const snapshot = (store: Store) =>
  store
    .allSpecs()
    .map((spec) => ({
      issue: spec.issue!,
      title: spec.title,
      body: spec.body,
      column: spec.archived ? undefined : spec.column,
      archived: spec.archived === true,
      humanNeeded: spec.humanNeeded,
      questions: spec.humanQuestions,
      dependencies: [...(spec.dependencies ?? [])].sort(),
      effective: effectiveDependencies(spec, store.allSpecs()).map((found) => found.entry).sort(),
      completedAt: spec.completedAt,
    }))
    .sort((a, b) => a.issue - b.issue);

/** A shared workspace with a spec, an agent with a tool and a role, a saved screen (not synced), a budget limit, a step, usage and a run. */
async function whole() {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const spec = store.createSpec({ title: 'Login', body: 'text', column: 'plan' });
  store.saveAgent({ name: 'checker', description: 'Checks', instructions: 'Check.', tools: ['read'], role: 'critic', dirty: true });
  new ViewStore(viewsDir(store.dir)).save({ name: 'Table', source: 'chat', components: [{ id: 'root', component: 'Text', text: '1' }] });
  const budgets = effectiveBudgets(store.flow);
  store.setFlow({ ...store.flow, budgets: { ...budgets, spec: { ...budgets.spec, modelRuns: 7 } } }, { dirty: true });
  await syncAll(store, github);

  const issue = store.getSpec(spec.id)!.issue!;
  const at = new Date(Date.now() - 60_000).toISOString();
  store.saveRun({
    id: 'r1', status: 'finished', startedAt: at, endedAt: at, limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [spec.id], steps: [], use: { agentRuns: 1, seconds: 5 }, outbox: true, host: 'host', pid: 1,
  });
  store.appendStep({
    kind: 'step', id: 'step-1', outbox: true, time: at, ended: at, seconds: 5, spec: spec.id, issue, title: 'Login', column: 'plan', agent: 'planner', harness: 'claude', run: 'r1', attempt: 1, outcome: 'done', modelCalls: 2, used: { modelRuns: 2, attempts: 1, seconds: 5 },
  });
  store.addUsage(spec.id, { modelRuns: 1 });
  await syncAll(store, github);
  return { store, github };
}

/** Everything a rebuild restores, by issue number: card ids are of one machine. */
const everything = (store: Store) => ({
  specs: snapshot(store),
  flow: store.flow,
  agents: store.agents().map(({ name, description, instructions, tools, role }) => ({ name, description, instructions, tools, role })),
  steps: store.steps().map((step) => (step.kind === 'step' ? { id: step.id, issue: step.issue, outcome: step.outcome, seconds: step.seconds, modelCalls: step.modelCalls } : step)),
  insights: (({ totals, perAgent }) => ({ totals, perAgent }))(insights(store.steps(), { now: Date.parse('2100-01-01') })),
  usage: store.allSpecs().map((spec) => [spec.issue, store.usage(spec.id)]),
  runs: store.runs().map(({ id, status, startedAt, endedAt, use, specs }) => ({ id, status, startedAt, endedAt, use, specs: specs.map((card) => store.getSpec(card)?.issue) })),
});

test('a rebuild with only the repository name, and a first sync in an empty project, give the whole workspace again', async () => {
  const { store, github } = await whole();
  const before = everything(store);
  assert.equal(store.usage(store.allSpecs()[0]!.id).modelRuns, 3);
  const written = github.issues.map((issue) => [issue.number, issue.body, issue.state]);

  rmSync(store.dir, { recursive: true });
  mkdirSync(store.dir);
  writeFileSync(join(store.dir, 'meta.json'), JSON.stringify({ repo: github.repo }));
  const rebuilt = new Store(store.projectDir);
  await syncAll(rebuilt, github, { restore: true });
  assert.deepEqual(everything(rebuilt), before);

  const empty = new Store(tempProject());
  await syncAll(empty, github);
  assert.deepEqual(everything(empty), before);
  assert.deepEqual(github.issues.map((issue) => [issue.number, issue.body, issue.state]), written);
});

test('a workspace with an empty .agent-mut/ reads peers, messages, claims, leases, tasks and project fields from GitHub', async () => {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await connectProject(store, github);
  const card = store.createSpec({ title: 'Login', column: 'build' }).id;
  await syncAll(store, github);
  const issue = store.getSpec(card)!.issue!;
  const session = (id: string, agent?: string) => new Bus({ github, dir: join(tempProject(), '.agent-mut'), id, agent, harness: 'test', host: 'host', clock: () => github.now() });
  const writer = session('p-writer');
  await writer.claim(issue);
  await writer.lease(issue, ['src/**']);
  await writer.split(issue, ['Add the form']);
  await writer.delegate({ text: 'Look it up.', spec: issue, toHarness: 'codex' });
  await writer.send({ to: 'builder', body: 'hello' });

  const reader = session('p-reader', 'builder');
  assert.deepEqual((await reader.peers()).map((peer) => peer.id).sort(), ['p-reader', 'p-writer']);
  assert.deepEqual((await reader.inbox()).map((message) => message.body), ['hello']);
  assert.match((await reader.heldClaim(issue))!.message, /held by p-writer/);
  assert.match((await reader.leasedBy(['src/a.ts']))!.message, /leased by p-writer/);
  assert.deepEqual((await reader.tasks(issue)).map((task) => [task.title, task.state]), [['Add the form', 'open']]);
  assert.deepEqual((await reader.delegations()).tasks.map((task) => [task.text, task.toHarness, task.spec]), [['Look it up.', 'codex', issue]]);

  const empty = new Store(tempProject());
  await syncAll(empty, github);
  assert.deepEqual(empty.flow.project, { number: 1 });
  assert.deepEqual(empty.projectOptions(1), store.projectOptions(1));
  assert.deepEqual(empty.specByIssue(issue)?.seenStatus, store.getSpec(card)!.seenStatus);
});

test('a default agent deleted before is not shared again by an empty project', async () => {
  const { store, github } = await whole();
  store.deleteAgent('spec-writer');
  await syncAll(store, github);
  const empty = new Store(tempProject());
  await syncAll(empty, github);
  assert.deepEqual(empty.agents().map((agent) => agent.name), ['checker', 'planner']);
  assert.equal(github.issues.filter((issue) => issue.title === 'agent: spec-writer' && issue.state === 'open').length, 0);
});

test('a first sync that failed partway still recreates the workspace at the next one', async () => {
  const { store, github } = await whole();
  store.deleteAgent('spec-writer');
  await syncAll(store, github);
  const written = (): number => github.issues.filter((issue) => issue.title === 'agent: spec-writer').length;
  const before = written();

  const empty = new Store(tempProject());
  const ensureLabels = github.ensureLabels.bind(github);
  let calls = 0;
  // The second call makes the column labels, after the flow is pulled.
  github.ensureLabels = async (labels) => {
    if (++calls === 2) throw new GitHubUnreachableError('down');
    await ensureLabels(labels);
  };
  await assert.rejects(syncAll(empty, github), /down/);
  assert.notEqual(empty.flowIssue, undefined);
  assert.deepEqual(empty.runs(), []);

  const retry = new Store(empty.projectDir);
  await syncAll(retry, github);
  assert.equal(written(), before);
  assert.deepEqual(retry.agents().map((agent) => agent.name), ['checker', 'planner']);
  assert.deepEqual(retry.runs().map((run) => run.id), ['r1']);
  assert.equal(new Store(retry.projectDir).recreating, false);
});

test('the rebuild command restores the ended runs of a workspace that has synced before', async () => {
  const { store, github } = await whole();
  rmSync(join(store.dir, 'runs', 'r1.json'));
  const reloaded = new Store(store.projectDir);
  const ctx = { values: {}, positionals: ['rebuild'], port: 1, store: reloaded, github, langfuse: noopLangfuse, safeLangfuse: () => noopLangfuse } as unknown as CommandContext;
  assert.equal(await rebuild(ctx), 0);
  assert.equal(reloaded.getRun('r1')?.status, 'finished');
});

test('a run block with malformed lists skips only that run', async () => {
  const github = new FakeGitHub();
  const block = (id: string, record: object): RunBlock => ({
    v: 1, id, host: 'host', pid: 1, startedAt: '2026-01-01T00:00:00.000Z', state: 'finished', use: { agentRuns: 1, seconds: 1 }, issues: [],
    record: { limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [], steps: [], ...record } as RunBlock['record'],
  });
  const broken = [{ limits: null }, { skipped: {} }, { skipped: [null] }, { skipped: [{ spec: 's1', waitsFor: 'x' }] }, { skipped: [{ spec: 's1', waitsFor: [1] }] }];
  for (const [i, record] of [...broken, {}].entries()) {
    const { number } = await github.createIssue({ title: 'run', body: renderRunBody(block(`r${i}`, record)), labels: [RUN_LABEL] });
    await github.setState(number, 'closed');
  }
  const store = new Store(tempProject());
  assert.deepEqual(await refreshRuns(store, github, { restore: true }), {});
  assert.deepEqual(store.runIds(), [`r${broken.length}`]);
});

test('a rebuild keeps what is only on this machine', async () => {
  const { store, github } = await whole();
  const spec = store.allSpecs()[0]!;
  const file = (name: string): string => join(store.dir, name);
  store.addChatMessage({ role: 'user', text: 'Hello', time: '2026-01-01T00:00:00.000Z' });
  // Old history, a record that cannot be posted yet, a carry-over and a full local run record.
  const old = { kind: 'step', time: '2025-01-01T00:00:00.000Z', ended: '2025-01-01T00:00:00.000Z', seconds: 1, spec: spec.id, title: 'Old', column: 'plan', agent: 'planner', harness: 'claude', attempt: 1, outcome: 'done', modelCalls: 1 } as const;
  store.appendStep(old);
  store.appendStep({ ...old, id: 'waiting', outbox: true, spec: 's99' });
  writeFileSync(file('usage-carry.json'), JSON.stringify({ at: '2026-01-01T00:00:00.000Z', skip: [], specs: {} }));
  store.saveRun({ ...store.getRun('r1')!, stopReason: 'only here' });
  store.log('sync', 'a line of this machine');

  const [screen] = new ViewStore(viewsDir(store.dir)).list();
  const kept = ['steps.jsonl', 'usage-carry.json', 'runs/r1.json', `chats/${store.currentChat}.json`, `views/screens/${screen!.id}.json`];
  const before = kept.map((name) => readFileSync(file(name), 'utf8'));
  await syncAll(new Store(store.projectDir), github, { restore: true });
  assert.deepEqual(kept.map((name) => readFileSync(file(name), 'utf8')), before);
  assert.ok(readFileSync(file('activity.jsonl'), 'utf8').includes('a line of this machine'));
});

test('a workspace rebuilt from GitHub has the same specs, columns, marks, questions and dependencies', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const finished = store.createSpec({ title: 'Finished', body: '```\n<!-- agent-mut:spec\n-->\n```\nx --> y' });
  const asked = store.createSpec({ title: 'Asked', body: 'text', column: 'plan' });
  const waiting = store.createSpec({ title: 'Waiting', column: 'build' });
  const gone = store.createSpec({ title: 'Archived' });
  // `Asked` is shared before `Waiting`, so its dependency starts as `sN` and becomes `#N`.
  store.saveSpec({ ...asked, dependencies: [waiting.id] });
  store.setHumanNeeded(asked.id, 'a person is asked', questions);
  store.saveSpec({ ...store.getSpec(finished.id)!, column: 'done' });
  await syncAll(store, github);

  const number = store.getSpec(finished.id)!.issue!;
  store.saveSpec({ ...store.getSpec(waiting.id)!, body: `Depends on #${number}`, dirty: true, updatedAt: 'later' });
  store.archiveSpec(gone.id);
  await syncAll(store, github);
  await syncAll(store, github);

  const copy = new Store(tempProject());
  await syncAll(copy, github);
  const rebuilt = snapshot(copy);
  assert.equal(rebuilt.length, 4);
  assert.deepEqual(rebuilt, snapshot(store));
});
