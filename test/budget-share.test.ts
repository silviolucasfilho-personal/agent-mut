// Budgets counted from shared records: what each place records, the carry-over of `usage.json`, and the synced limits.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runColumnAgentOutcome } from '../src/agents/builtin.ts';
import { effectiveBudgets, readBudgets } from '../src/core/flow.ts';
import type { Budgets } from '../src/core/flow.ts';
import type { StepEntry } from '../src/core/ledger.ts';
import { Store } from '../src/core/store.ts';
import { takeInterrupted } from '../src/core/usage.ts';
import { flushOutbox } from '../src/github/outbox.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, tempProject, workspace } from './helpers.ts';

const AT = '2026-01-01T10:00:00.000Z';
const old = (over: Partial<StepEntry> = {}): StepEntry => ({
  kind: 'step', time: AT, ended: AT, seconds: 0, spec: 's1', title: 'Loop', column: 'plan', agent: 'planner', harness: 'claude', attempt: 1, outcome: 'done', modelCalls: 5, ...over,
});

const limited = (store: Store, budgets: unknown): void => {
  store.setFlow({ ...store.flow, budgets: readBudgets(budgets, effectiveBudgets(store.flow)) }, { dirty: true });
};

/** Two workspaces of one repository with a shared spec in the Plan column, and a limit of 10 model runs. */
async function pair() {
  const github = new FakeGitHub();
  const a = workspace({ github });
  limited(a.store, { spec: { modelRuns: 10 } });
  const spec = a.store.createSpec({ title: 'Loop', body: 'v1', column: 'plan' });
  await syncAll(a.store, github);
  const b = workspace({ github, llm: new FakeLlm([{ body: 'One.', comment: 'c' }]) });
  await syncAll(b.store, github);
  const there = b.store.specByIssue(a.store.getSpec(spec.id)!.issue!)!;
  return { github, a, b, spec, there };
}

test('6 model runs on one workspace and 4 on another reach a limit of 10', async () => {
  const { github, a, b, spec, there } = await pair();
  a.store.addUsage(spec.id, { modelRuns: 6 });
  await flushOutbox(a.store, github);
  b.store.addUsage(there.id, { modelRuns: 4 });
  const outcome = await runColumnAgentOutcome(b.runtime.context, there.id);
  assert.equal(outcome.budget?.limit, 'spec: model runs 10/10');
  // Usage records are no steps: the refused step is the only one listed.
  assert.equal(b.store.steps().length, 1);

  // The stop reaches the first workspace, and so does a reset made there.
  await syncAll(a.store, github);
  assert.equal(a.store.usage(spec.id).stoppedBy, 'spec: model runs 10/10');
  a.store.resetUsage(spec.id);
  await flushOutbox(a.store, github);
  await syncAll(b.store, github);
  assert.deepEqual(b.store.usage(there.id), { modelRuns: 0, attempts: 0, seconds: 0 });
});

test('offline, the cached and local records are counted', async () => {
  const { github, a, b, spec, there } = await pair();
  a.store.addUsage(spec.id, { modelRuns: 10 });
  await flushOutbox(a.store, github);
  await syncAll(b.store, github);
  github.unreachable = true;
  assert.equal((await runColumnAgentOutcome(b.runtime.context, there.id)).budget?.limit, 'spec: model runs 10/10');
});

test('a step records what it used, a failed one too', async () => {
  const w = workspace({ llm: new FakeLlm([]) });
  const spec = w.store.createSpec({ title: 'Loop', column: 'plan' });
  await runColumnAgentOutcome(w.runtime.context, spec.id);
  const [line] = w.store.steps() as StepEntry[];
  assert.deepEqual([line!.outcome, line!.used?.modelRuns, line!.used?.attempts, line!.clean], ['failed', 1, 1, undefined]);
  const { modelRuns, attempts } = new Store(w.store.projectDir).usage(spec.id);
  assert.deepEqual([modelRuns, attempts], [1, 1]);
});

test('a step of a process that died is closed as interrupted and still counts', () => {
  const dir = tempProject();
  new Store(dir);
  const step = { ...old({ id: 'dead-1', outbox: true, modelCalls: 2 }), used: { modelRuns: 2, attempts: 1, seconds: 7 } };
  mkdirSync(join(dir, '.agent-mut', 'open'), { recursive: true });
  const file = (pid: number): string => JSON.stringify({ pid, host: hostname(), step });
  writeFileSync(join(dir, '.agent-mut', 'open', 'dead-1.json'), file(process.pid));
  assert.equal(new Store(dir).steps().length, 0);
  writeFileSync(join(dir, '.agent-mut', 'open', 'dead-1.json'), file(spawnSync(process.execPath, ['-e', '']).pid!));
  const store = new Store(dir);
  assert.deepEqual(store.usage('s1'), { modelRuns: 2, attempts: 1, seconds: 7 });
  assert.match((store.steps()[0] as StepEntry).reason ?? '', /interrupted/);
  assert.equal(new Store(dir).steps().length, 1);
});

test('usage.json is carried over once, less what the ledger already counts, until the count starts again', () => {
  const dir = tempProject();
  mkdirSync(join(dir, '.agent-mut'), { recursive: true });
  // The older line is from before the count last started again: it does not fit in the 8.
  writeFileSync(join(dir, '.agent-mut', 'steps.jsonl'), `${JSON.stringify(old({ modelCalls: 9 }))}\n${JSON.stringify(old())}\n`);
  writeFileSync(join(dir, '.agent-mut', 'usage.json'), JSON.stringify({ s1: { modelRuns: 8, attempts: 2, seconds: 30 } }));
  const expected = { modelRuns: 8, attempts: 2, seconds: 30 };
  assert.deepEqual(new Store(dir).usage('s1'), expected);
  const store = new Store(dir);
  assert.deepEqual(store.usage('s1'), expected);
  assert.equal(JSON.parse(readFileSync(join(dir, '.agent-mut', 'usage-carry.json'), 'utf8')).specs.s1.modelRuns, 3);
  store.resetUsage('s1');
  assert.deepEqual(new Store(dir).usage('s1'), { modelRuns: 0, attempts: 0, seconds: 0 });
});

const limits = (store: Store): Budgets['spec'] => effectiveBudgets(store.flow).spec;

test('budget limits are merged one by one, and GitHub wins a conflicting edit', async () => {
  const { github, a, b } = await pair();
  assert.equal(limits(b.store).modelRuns, 10);
  limited(a.store, { spec: { minutes: 30 } });
  limited(b.store, { spec: { attempts: 5 } });
  await syncAll(a.store, github);
  await syncAll(b.store, github);
  await syncAll(a.store, github);
  for (const store of [a.store, b.store]) assert.deepEqual(limits(store), { modelRuns: 10, minutes: 30, attempts: 5 });

  limited(a.store, { spec: { attempts: 7 } });
  limited(b.store, { spec: { attempts: 9 } });
  await syncAll(a.store, github);
  await syncAll(b.store, github);
  assert.equal(limits(b.store).attempts, 7);
  assert.ok(b.store.activity().some((entry) => /spec\.attempts was changed here and on GitHub/.test(entry.message)));
});

test('a limit removed on GitHub is removed here', async () => {
  const { github, a } = await pair();
  const flow = github.issues.find((issue) => issue.number === a.store.flowIssue)!;
  await github.editIssue(flow.number, { body: flow.body.replace(/"modelRuns": 10,\s*/, '') });
  await syncAll(a.store, github);
  assert.equal(limits(a.store).modelRuns, 20);
  // It stays so, and the default that fills its place is not taken for a limit added here.
  await syncAll(a.store, github);
  assert.deepEqual([limits(a.store).modelRuns, a.store.budgetBase?.['spec.modelRuns']], [20, 20]);
  assert.ok(!/"modelRuns": 10/.test(github.issues.find((issue) => issue.number === flow.number)!.body));
  // A later edit here is a change of this side only: it is pushed, not lost to the removal.
  limited(a.store, { spec: { modelRuns: 30 } });
  await syncAll(a.store, github);
  await syncAll(a.store, github);
  assert.equal(limits(a.store).modelRuns, 30);
  assert.match(github.issues.find((issue) => issue.number === flow.number)!.body, /"modelRuns": 30/);
  assert.ok(!a.store.activity().some((entry) => /was changed here and on GitHub/.test(entry.message)));
});

test('limits that only this workspace has are pushed once by an admin, and not by anybody else', async () => {
  for (const [permission, pushed] of [['admin', true], ['write', false]] as const) {
    const github = new FakeGitHub();
    // The flow is shared, and its issue names no limits.
    await syncAll(workspace({ github }).store, github);
    const shared = github.issues.find((issue) => issue.title === 'agent-mut flow')!;
    const strip = (json: string): string => {
      const { budgets: _budgets, ...rest } = JSON.parse(json) as Record<string, unknown>;
      return JSON.stringify(rest, null, 2);
    };
    await github.editIssue(shared.number, { body: shared.body.replace(/(```json\n)([\s\S]*?)(\n```)/, (_all, open: string, json: string, close: string) => `${open}${strip(json)}${close}`) });
    const mine = workspace({ github }).store;
    mine.setFlow({ ...mine.flow, budgets: readBudgets({ spec: { modelRuns: 12 } }, effectiveBudgets(mine.flow)) }, { dirty: false });
    github.permissions.set('alice', permission);
    const body = (): string => github.issues.find((issue) => issue.number === shared.number)!.body;
    await syncAll(mine, github);
    assert.equal(/"modelRuns": 12/.test(body()), pushed, permission);
    const after = body();
    await syncAll(mine, github);
    assert.equal(body(), after, permission);
    assert.equal(limits(mine).modelRuns, 12, permission);
  }
});

test('two processes that find the same interrupted step close it once', () => {
  const dir = tempProject();
  new Store(dir);
  const step = { ...old({ id: 'dead-2', outbox: true, modelCalls: 2 }), used: { modelRuns: 2, attempts: 1, seconds: 7 } };
  mkdirSync(join(dir, '.agent-mut', 'open'), { recursive: true });
  const path = join(dir, '.agent-mut', 'open', 'dead-2.json');
  writeFileSync(path, JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid!, host: hostname(), step }));
  // The other process removed the file between this one's read and its own removal.
  const read = (file: string): string => {
    const text = readFileSync(file, 'utf8');
    unlinkSync(file);
    return text;
  };
  assert.deepEqual(takeInterrupted(join(dir, '.agent-mut'), new Set(), read), []);
});

test('a leftover temporary copy of an open step does not close it twice', () => {
  const dir = tempProject();
  new Store(dir);
  const step = { ...old({ id: 'dead-3', outbox: true, modelCalls: 2 }), used: { modelRuns: 2, attempts: 1, seconds: 7 } };
  mkdirSync(join(dir, '.agent-mut', 'open'), { recursive: true });
  const text = JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid!, host: hostname(), step });
  for (const name of ['dead-3.json', 'dead-3.json.tmp']) writeFileSync(join(dir, '.agent-mut', 'open', name), text);
  const store = new Store(dir);
  assert.equal(store.steps().length, 1);
  assert.deepEqual(store.usage('s1'), { modelRuns: 2, attempts: 1, seconds: 7 });
});

test('a running step keeps its record in open/ with what it has counted, and removes it at the end', async () => {
  const github = new FakeGitHub();
  const llm = new FakeLlm([{ body: 'One.', comment: 'c' }]);
  const w = workspace({ github, llm });
  const spec = w.store.createSpec({ title: 'Loop', body: 'v1', column: 'plan' });
  const open = join(w.store.dir, 'open');
  const seen: Array<{ pid: number; step: { spec: string; used: { modelRuns: number; attempts: number } } }> = [];
  const answer = llm.json.bind(llm);
  llm.json = async (request) => {
    for (const file of readdirSync(open)) seen.push(JSON.parse(readFileSync(join(open, file), 'utf8')));
    return answer(request);
  };
  await runColumnAgentOutcome(w.runtime.context, spec.id);
  assert.deepEqual(seen.map((file) => [file.pid, file.step.spec, file.step.used.modelRuns, file.step.used.attempts]), [[process.pid, spec.id, 1, 1]]);
  assert.deepEqual(readdirSync(open), []);
  assert.equal(w.store.usage(spec.id).modelRuns, 1);
});
