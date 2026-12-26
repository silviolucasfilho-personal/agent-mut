import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runColumnAgentOutcome, runController } from '../src/agents/builtin.ts';
import { CRITIC_SCHEMA, criticPrompt, outputLabel, parseCritique } from '../src/core/critic.ts';
import { refusedRequest, unexpectedFailure, unreadableAnswer } from '../src/core/failures.ts';
import { readBudgets } from '../src/core/flow.ts';
import { specHistory } from '../src/core/specHistory.ts';
import { buildStepsView } from '../src/core/stepsView.ts';
import { FakeLlm, settle, workspace } from './helpers.ts';

const plan = { body: 'Plan v1.', comment: 'Planned.' };
const plan2 = { body: 'Plan v2.', comment: 'Planned again.' };
const pass = { verdict: 'pass', findings: [], summary: 'Fine.' };
/** What the message of a critic that fails names: the rewrite is saved by then. */
const rewritten = { outcome: 'done', changes: ['saved the new text of the spec'] } as const;
const changes = (n = 1) => ({
  verdict: 'changes',
  findings: Array.from({ length: n }, (_, i) => ({ problem: `problem ${i + 1}`, where: `place ${i + 1}` })),
  summary: 'Fix it.',
});

/** A workspace with one spec in the Plan column, whose critics (and the planner) answer from the queue in the order they are asked. */
function gated(answers: unknown[], critics = ['critic-a'], rounds?: number) {
  const w = workspace({ llm: new FakeLlm(answers) });
  for (const name of critics) w.store.saveAgent({ name, description: 'Criticizes.', instructions: 'Judge it.', tools: ['read'], role: 'critic', dirty: false });
  w.store.setFlow(
    { ...w.store.flow, columns: w.store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, critics, ...(rounds !== undefined ? { criticRounds: rounds } : {}) } : c)) },
    { dirty: true },
  );
  const spec = w.store.createSpec({ title: 'Loop', column: 'plan' });
  return { ...w, spec, llm: w.runtime.context.llm as FakeLlm };
}

test('the critic answer must fit the format', () => {
  assert.deepEqual(parseCritique(pass), pass);
  assert.deepEqual(parseCritique(changes(2)).findings.length, 2);
  for (const bad of [
    undefined,
    'pass',
    [],
    { ...pass, verdict: 'maybe' },
    { ...pass, summary: '' },
    { verdict: 'pass', findings: [] },
    { ...pass, findings: 'none' },
    { verdict: 'changes', findings: [], summary: 'x' },
    { verdict: 'changes', findings: [{ problem: 'p' }], summary: 'x' },
  ]) {
    assert.throws(() => parseCritique(bad), /did not answer in the format/, JSON.stringify(bad));
  }
  assert.equal(CRITIC_SCHEMA.type, 'object');
});

test('the critic prompt holds the spec, the producer instructions and the output of the step', () => {
  const prompt = criticPrompt({ columnTitle: 'Plan', label: 'plan', spec: { title: 'T', body: 'The spec.' }, output: 'The plan.', producer: { name: 'planner', instructions: 'Plan it.' } });
  assert.match(prompt, /<spec title="T">\nThe spec\./);
  assert.match(prompt, /<producer_instructions agent="planner">\nPlan it\./);
  assert.match(prompt, /<step_output kind="plan">\nThe plan\./);
  assert.equal(outputLabel(['read', 'edit'], 'build'), 'diff and pull request description');
  assert.equal(outputLabel(['read', 'review'], 'review'), 'review');
  assert.equal(outputLabel([], 'plan'), 'plan');
  assert.equal(outputLabel([], 'spec'), 'rewritten spec');
});

test('a column without critics is not criticized', async () => {
  const w = workspace({ llm: new FakeLlm([plan]) });
  const spec = w.store.createSpec({ title: 'Loop', column: 'plan' });
  assert.equal((await runColumnAgentOutcome(w.runtime.context, spec.id)).ok, true);
  assert.equal((w.runtime.context.llm as FakeLlm).requests.length, 1);
});

test('a critic that passes lets the card move on; it reads the spec, the output and the instructions', async () => {
  const w = gated([plan, pass]);
  const outcome = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(outcome.ok, true);
  assert.equal(w.store.getSpec(w.spec.id)!.humanNeeded, undefined);
  assert.equal(w.llm.requests.length, 2);
  const request = w.llm.requests[1]!;
  assert.match(request.system, /You are "critic-a"/);
  assert.match(request.prompt, /<step_output kind="plan">\nPlan v1\./);
  assert.match(request.prompt, /You plan implementation work/);
});

test('a card of a run moves on only after the critic passed, and stays when it is held', async () => {
  const ok = gated([plan, pass]);
  const controller = runController(ok.runtime.context);
  controller.start();
  await controller.idle();
  // The run goes on after Plan: Build and Review have no agent here, so the card ends beyond Plan. What matters is the order:
  // the critic's pass comes before the move out of Plan.
  const messages = ok.store.activity().map((e) => e.message);
  const passed = messages.findIndex((m) => /^pass on "Loop" in Plan/.test(m));
  const moved = messages.findIndex((m) => m === 'moved "Loop" to Build');
  assert.ok(passed >= 0 && moved > passed, messages.join(' | '));
  assert.equal(ok.llm.requests.length, 2);

  const held = gated([plan, changes(), plan2, changes(), plan2, changes()]);
  const second = runController(held.runtime.context);
  second.start();
  await second.idle();
  const spec = held.store.getSpec(held.spec.id)!;
  assert.equal(spec.column, 'plan');
  assert.match(spec.humanNeeded ?? '', /still asks for changes after 2 rounds/);
});

test('changes sends the findings to the agent, which runs again; the critics start over', async () => {
  const w = gated([plan, changes(2), plan2, pass]);
  const outcome = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(outcome.ok, true);
  assert.equal(w.llm.requests.length, 4);
  assert.match(w.llm.requests[2]!.prompt, /problem 1 \(place 1\)/);
  assert.match(w.llm.requests[2]!.prompt, /problem 2 \(place 2\)/);
  assert.match(w.llm.requests[3]!.prompt, /<step_output kind="plan">\nPlan v2\./);
  assert.equal(outcome.output, 'Plan v2.');
  assert.equal(w.store.getSpec(w.spec.id)!.humanNeeded, undefined);
});

test('changes after the last round holds the card with the open findings', async () => {
  const w = gated([plan, changes(), plan2, changes(), plan2, changes(2)]);
  const outcome = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(outcome.ok, false);
  // The agent ran three times, the critic three times: the third `changes` is not followed by a rerun.
  assert.equal(w.llm.requests.length, 6);
  const mark = w.store.getSpec(w.spec.id)!.humanNeeded ?? '';
  assert.match(mark, /"critic-a" still asks for changes after 2 rounds/);
  assert.match(mark, /problem 2 \(place 2\)/);
  assert.equal(w.store.getSpec(w.spec.id)!.column, 'plan');
});

test('criticRounds sets the limit', async () => {
  const w = gated([plan, changes()], ['critic-a'], 0);
  const outcome = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(outcome.ok, false);
  assert.equal(w.llm.requests.length, 2);
  assert.match(w.store.getSpec(w.spec.id)!.humanNeeded ?? '', /after 0 rounds/);
});

test('critics run in the listed order and one after a `changes` does not run in that round', async () => {
  const w = gated([plan, changes(), plan2, pass, pass], ['critic-a', 'critic-b']);
  const outcome = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(outcome.ok, true);
  const who = w.llm.requests.map((r) => /You are "([\w-]+)"/.exec(r.system)![1]);
  // critic-a asks for changes, so critic-b is skipped; after the rerun both run, a first.
  assert.deepEqual(who, ['planner', 'critic-a', 'planner', 'critic-a', 'critic-b']);
});

test('a critic step that fails or answers in a wrong format holds the card', async () => {
  const bad = gated([plan, { verdict: 'maybe' }]);
  const outcome = await runColumnAgentOutcome(bad.runtime.context, bad.spec.id);
  assert.equal(outcome.ok, false);
  assert.equal(bad.store.getSpec(bad.spec.id)!.humanNeeded, unreadableAnswer(rewritten).text);

  // No answer is queued for the critic: the harness fails.
  const broken = gated([plan]);
  assert.equal((await runColumnAgentOutcome(broken.runtime.context, broken.spec.id)).ok, false);
  assert.equal(broken.store.getSpec(broken.spec.id)!.humanNeeded, unexpectedFailure(rewritten).text);
});

test('a listed critic that is external holds the card, and no critic is started', async () => {
  const w = gated([plan], ['critic-a', 'critic-b']);
  // As a sync leaves it: external, without the critic role, and still connected to the column.
  w.store.saveAgent({ ...w.store.getAgent('critic-b')!, role: undefined, external: true });
  const outcome = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(outcome.ok, false);
  // Only the planner ran: not even the critic listed before the external one.
  assert.equal(w.llm.requests.length, 1);
  assert.equal(w.store.getSpec(w.spec.id)!.humanNeeded, refusedRequest(rewritten, { reason: 'The critic "critic-b" is external, and agent-mut starts the critics itself.' }).text);
});

test('a step that failed or asked a person is not criticized', async () => {
  const failing = gated([{ body: '' }]);
  assert.equal((await runColumnAgentOutcome(failing.runtime.context, failing.spec.id)).ok, false);
  assert.equal(failing.llm.requests.length, 1);

  const asking = gated([{ ...plan, questions: [{ text: 'Which one?', kind: 'text' }] }]);
  const outcome = await runColumnAgentOutcome(asking.runtime.context, asking.spec.id);
  assert.equal(outcome.ask, 'Which one?');
  assert.equal(asking.llm.requests.length, 1);
});

test('critic steps are in the ledger with the critic, the column, the verdict and the findings, and count against the budget', async () => {
  const w = gated([plan, changes(2), plan2, pass]);
  await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  const lines = w.store.steps().flatMap((e) => (e.kind === 'step' ? [e] : []));
  assert.deepEqual(
    lines.map((e) => [e.agent, e.column, e.role, e.verdict, e.findings]),
    [
      ['planner', 'plan', undefined, undefined, undefined],
      ['critic-a', 'plan', 'critic', 'changes', 2],
      ['planner', 'plan', undefined, undefined, undefined],
      ['critic-a', 'plan', 'critic', 'pass', 0],
    ],
  );
  assert.equal(w.store.usage(w.spec.id).modelRuns, 4);
});

test('a budget that is reached in a critic holds the card', async () => {
  const w = gated([plan, pass]);
  w.store.setFlow({ ...w.store.flow, budgets: readBudgets({ spec: { modelRuns: 1 } }) }, { dirty: true });
  const outcome = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(outcome.ok, false);
  assert.match(outcome.budget?.limit ?? '', /spec: model runs 1\/1/);
  assert.match(w.store.getSpec(w.spec.id)!.humanNeeded ?? '', /spec: model runs 1\/1/);
});

test('a card moved by hand to a column with critics is criticized', async () => {
  const w = gated([plan, changes(), plan2, pass]);
  w.store.saveSpec({ ...w.store.getSpec(w.spec.id)!, column: 'spec', body: 'idea' });
  await w.act('spec.move', { card: w.spec.id, column: 'plan' });
  await settle();
  assert.equal(w.llm.requests.length, 4);
  assert.equal(w.store.getSpec(w.spec.id)!.body, 'Plan v2.');
  assert.equal(w.store.getSpec(w.spec.id)!.humanNeeded, undefined);
});

test('the Steps tab and the history of the spec show the critic steps like any step', async () => {
  const w = gated([plan, changes(2), plan2, pass]);
  await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  const entries = w.store.steps();
  // The Steps tab: newest first, and the critic is an agent to filter by.
  const all = buildStepsView(entries, { spec: '', agent: '', outcome: '', run: '' }, 50);
  assert.deepEqual(all.rows.map((row) => row.agent), ['critic-a', 'planner', 'critic-a', 'planner']);
  // A critic's row names the column it criticized, as the planner's row does.
  assert.equal(new Set(all.rows.map((row) => row.column)).size, 1);
  assert.equal(buildStepsView(entries, { spec: '', agent: 'critic-a', outcome: '', run: '' }, 50).total, 2);
  // The history of the spec.
  const history = specHistory(entries, w.spec.id);
  assert.equal(history.rows.filter((row) => row.agent === 'critic-a' && row.column === 'plan').length, 2);
  assert.equal(history.rows.length, 4);
});
