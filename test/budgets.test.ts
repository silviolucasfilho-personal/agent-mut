import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runColumnAgentOutcome, runController } from '../src/agents/builtin.ts';
import { describeSpecUsage, runLimitReached, specLimitReached } from '../src/core/budget.ts';
import { DEFAULT_BUDGETS, defaultFlow, effectiveBudgets, normalizeFlow, readBudgets } from '../src/core/flow.ts';
import { Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, tempProject, workspace } from './helpers.ts';

const answer = { body: 'A spec.', comment: 'Done.' };

function team(user: string): FakeGitHub {
  const github = new FakeGitHub();
  github.permissions.clear();
  for (const [login, permission] of [['alice', 'admin'], ['carol', 'write']] as const) github.permissions.set(login, permission);
  github.user = user;
  return github;
}

/** A workspace with one spec in the Plan column, whose agent answers from the queue. */
function planned(answers: unknown[] = [answer]) {
  const w = workspace({ llm: new FakeLlm(answers) });
  const spec = w.store.createSpec({ title: 'Loop', column: 'plan' });
  return { ...w, spec };
}

test('the default budgets apply until an admin changes them', () => {
  assert.deepEqual(DEFAULT_BUDGETS, { spec: { modelRuns: 20, minutes: 60, attempts: 3 }, run: { modelRuns: 200, hours: 8 } });
  assert.deepEqual(defaultFlow().budgets, DEFAULT_BUDGETS);
  const w = workspace();
  assert.deepEqual(effectiveBudgets(w.store.flow), DEFAULT_BUDGETS);
  // A flow without budgets (an older workspace's) gets the defaults, not no limit.
  const old = normalizeFlow({ columns: [{ title: 'Only' }] });
  assert.equal(old.budgets, undefined);
  assert.deepEqual(effectiveBudgets(old), DEFAULT_BUDGETS);
  // Budgets that are not valid in a shared flow are ignored.
  assert.equal(normalizeFlow({ columns: [{ title: 'Only' }], budgets: { spec: { attempts: -1 } } }).budgets, undefined);
});

test('budget values must be positive whole numbers', () => {
  assert.equal(readBudgets({ spec: { attempts: '5' } }).spec.attempts, 5);
  assert.equal(readBudgets({ spec: { attempts: 5 } }).spec.minutes, 60);
  for (const bad of [0, -1, 1.5, 'x', null, '']) assert.throws(() => readBudgets({ run: { hours: bad } }), /positive whole number/);
});

test('the counters add up and are kept', () => {
  const dir = tempProject();
  const store = new Store(dir);
  assert.deepEqual(store.usage('s1'), { modelRuns: 0, attempts: 0, seconds: 0 });
  store.addUsage('s1', { modelRuns: 2, attempts: 1, seconds: 30 });
  store.addUsage('s1', { modelRuns: 1, seconds: 5 });
  assert.deepEqual(new Store(dir).usage('s1'), { modelRuns: 3, attempts: 1, seconds: 35, stoppedBy: undefined });
  store.resetUsage('s1');
  assert.equal(store.usage('s1').modelRuns, 0);
});

test('each limit names itself when it is reached', () => {
  const budget = DEFAULT_BUDGETS.spec;
  assert.equal(specLimitReached({ modelRuns: 19, attempts: 2, seconds: 3599 }, budget, 'attempt'), undefined);
  assert.equal(specLimitReached({ modelRuns: 0, attempts: 3, seconds: 0 }, budget, 'attempt'), 'spec: attempts 3/3');
  assert.equal(specLimitReached({ modelRuns: 0, attempts: 3, seconds: 0 }, budget, 'modelRun'), undefined);
  assert.equal(specLimitReached({ modelRuns: 20, attempts: 0, seconds: 0 }, budget, 'modelRun'), 'spec: model runs 20/20');
  assert.equal(specLimitReached({ modelRuns: 0, attempts: 0, seconds: 3600 }, budget, 'modelRun'), 'spec: time 60/60 minutes');
  assert.equal(runLimitReached({ modelRuns: 200 }, 0, DEFAULT_BUDGETS.run), 'run: model runs 200/200');
  assert.equal(runLimitReached({}, 8 * 3600, DEFAULT_BUDGETS.run), 'run: time 8/8 hours');
  assert.equal(runLimitReached({}, 60, DEFAULT_BUDGETS.run), undefined);
  assert.match(describeSpecUsage({ modelRuns: 4, attempts: 1, seconds: 125 }, budget), /model runs 4\/20, time 2\/60 min, attempts 1\/3/);
});

test('an agent that used its attempts does not run again; the stop is marked, logged and commented', async () => {
  const w = planned();
  w.store.addUsage(w.spec.id, { attempts: 3 });
  const outcome = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(outcome.ok, false);
  assert.deepEqual(outcome.budget, { scope: 'spec', limit: 'spec: attempts 3/3' });
  assert.equal(w.runtime.context.llm instanceof FakeLlm && w.runtime.context.llm.requests.length, 0);
  const spec = w.store.getSpec(w.spec.id)!;
  assert.match(spec.humanNeeded ?? '', /spec: attempts 3\/3/);
  assert.match(spec.pendingComments.join('\n'), /Limit reached: spec: attempts 3\/3/);
  assert.ok(w.store.activity().some((entry) => /limit reached, spec: attempts 3\/3/.test(entry.message)));
  assert.equal(w.store.usage(w.spec.id).stoppedBy, 'spec: attempts 3/3');
});

test('a spec that used its time or its model runs is stopped before the model is called', async () => {
  for (const [usage, limit] of [
    [{ seconds: 3600 }, /spec: time 60\/60 minutes/],
    [{ modelRuns: 20 }, /spec: model runs 20\/20/],
  ] as const) {
    const w = planned();
    w.store.addUsage(w.spec.id, usage);
    const outcome = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
    assert.match(outcome.budget?.limit ?? '', limit);
    assert.match(w.store.getSpec(w.spec.id)!.humanNeeded ?? '', limit);
  }
});

test('a lowered budget stops the spec at the next check', async () => {
  const w = planned();
  w.store.setFlow({ ...w.store.flow, budgets: readBudgets({ spec: { modelRuns: 1 } }) }, { dirty: true });
  // The first attempt makes its one model run and ends.
  const first = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(first.ok, true);
  assert.equal(w.store.usage(w.spec.id).modelRuns, 1);
  assert.equal(w.store.usage(w.spec.id).attempts, 0);
  // The next one finds the limit used up.
  const second = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(second.budget?.limit, 'spec: model runs 1/1');
});

test('failed attempts count; a clean one starts the count again', async () => {
  const w = planned([{ body: '' }, answer]);
  const failedRun = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(failedRun.ok, false);
  assert.equal(w.store.usage(w.spec.id).attempts, 1);
  const clean = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(clean.ok, true);
  assert.equal(w.store.usage(w.spec.id).attempts, 0);
  assert.equal(w.store.usage(w.spec.id).modelRuns, 2);
});

test('clearing the mark of a stopped spec starts its count again', async () => {
  const w = planned();
  w.store.addUsage(w.spec.id, { attempts: 3 });
  await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  await w.act('spec.clear', { id: w.spec.id });
  assert.equal(w.store.usage(w.spec.id).attempts, 0);
  assert.equal(w.store.getSpec(w.spec.id)!.humanNeeded, undefined);
});

test('a run that used its model runs stops and says which limit it reached', async () => {
  const w = workspace({ llm: new FakeLlm([answer, answer]) });
  const first = w.store.createSpec({ title: 'First', column: 'plan' });
  w.store.createSpec({ title: 'Second', column: 'plan' });
  w.store.setFlow({ ...w.store.flow, budgets: readBudgets({ run: { modelRuns: 1 } }) }, { dirty: true });
  const controller = runController(w.runtime.context);
  controller.start();
  await controller.idle();
  const run = controller.current!;
  assert.equal(run.status, 'stopped');
  assert.match(run.stopReason ?? '', /run: model runs 1\/1/);
  assert.equal(run.use.modelRuns, 1);
  assert.ok(w.store.activity().some((entry) => /run: model runs 1\/1/.test(entry.message)));
  assert.match(w.store.getSpec(first.id)!.pendingComments.join('\n'), /stopped: a budget was reached, run: model runs 1\/1/);
});

test('a run that used its time stops and says which limit it reached', async () => {
  const w = workspace({ llm: new FakeLlm([answer]) });
  const spec = w.store.createSpec({ title: 'Slow', column: 'plan' });
  w.store.setFlow({ ...w.store.flow, budgets: readBudgets({ run: { hours: 1 } }) }, { dirty: true });
  const controller = runController(w.runtime.context);
  const started = controller.start();
  // The run began two hours ago, as far as the budget can tell.
  w.store.saveRun({ ...w.store.getRun(started.id)!, startedAt: new Date(Date.now() - 2 * 3600_000).toISOString() });
  await controller.idle();
  const run = w.store.getRun(started.id)!;
  assert.equal(run.status, 'stopped');
  assert.match(run.stopReason ?? '', /run: time 2\/1 hours/);
  assert.match(w.store.getSpec(spec.id)!.pendingComments.join('\n') + w.store.activity().map((e) => e.message).join('\n'), /run: time 2\/1 hours/);
});

test('only an admin changes the budgets, and the values are checked', async () => {
  const member = workspace({ github: team('carol') });
  await member.act('budget.save', { spec: { attempts: 9 } });
  assert.equal(effectiveBudgets(member.store.flow).spec.attempts, 3);
  assert.ok(member.store.activity().some((entry) => /Only an admin can change the budgets/.test(entry.message)));

  const admin = workspace({ github: team('alice') });
  await admin.act('budget.save', { spec: { attempts: 0 } });
  assert.equal(effectiveBudgets(admin.store.flow).spec.attempts, 3);
  await admin.act('budget.save', { spec: { attempts: 9 }, run: { hours: '2' } });
  assert.deepEqual(effectiveBudgets(admin.store.flow), { spec: { modelRuns: 20, minutes: 60, attempts: 9 }, run: { modelRuns: 200, hours: 2 } });
});

test('a budget change is seen from a second workspace', async () => {
  const github = team('alice');
  const admin = workspace({ github });
  await admin.act('budget.save', { spec: { attempts: 7 } });
  await syncAll(admin.store, github);

  const other = new Store(tempProject());
  assert.equal(effectiveBudgets(other.flow).spec.attempts, 3);
  await syncAll(other, github);
  assert.equal(effectiveBudgets(other.flow).spec.attempts, 7);
});
