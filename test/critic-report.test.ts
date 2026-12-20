import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runColumnAgentOutcome } from '../src/agents/builtin.ts';
import { commentData } from '../src/agents/views/data.ts';
import { insightsSections, insightsText } from '../src/agents/views/insights.ts';
import { CRITIC_COMMENT_MARK, criticChangesLine, criticComment, criticLimitLine, criticPassedLine } from '../src/core/critic.ts';
import type { CriticRound } from '../src/core/critic.ts';
import { insights } from '../src/core/insights.ts';
import { Store } from '../src/core/store.ts';
import { FakeLlm, tempProject, workspace } from './helpers.ts';

const plan = { body: 'Plan v1.', comment: 'Planned.' };
const plan2 = { body: 'Plan v2.', comment: 'Planned again.' };
const pass = { verdict: 'pass', findings: [], summary: 'Fine.' };
const changes = (n = 1) => ({
  verdict: 'changes',
  findings: Array.from({ length: n }, (_, i) => ({ problem: `problem ${i + 1}`, where: `place ${i + 1}` })),
  summary: 'Fix it.',
});

/** A workspace with one spec in the Plan column and the given critics connected to it; the agent and the critics answer from the queue. */
function gated(answers: unknown[], critics = ['critic-a']) {
  const w = workspace({ llm: new FakeLlm(answers) });
  for (const name of critics) w.store.saveAgent({ name, description: 'Criticizes.', instructions: 'Judge it.', tools: ['read'], role: 'critic', dirty: false });
  w.store.setFlow({ ...w.store.flow, columns: w.store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, critics } : c)) }, { dirty: true });
  return { ...w, spec: w.store.createSpec({ title: 'Loop', column: 'plan' }) };
}

const turn: CriticRound = { critic: 'critic-a', title: 'Loop', column: 'Plan', round: 1, rounds: 3 };
const criticComments = (w: ReturnType<typeof gated>): string[] => w.store.getSpec(w.spec.id)!.pendingComments.filter((c) => c.includes(CRITIC_COMMENT_MARK));
const messages = (w: ReturnType<typeof gated>): string[] => w.store.activity().map((e) => e.message);
const ledger = (w: ReturnType<typeof gated>) => insights(w.store.steps(), { now: Date.now() + 60_000 });

test('the comment is signed with the critic and says the round, the verdict and the findings', () => {
  assert.equal(
    criticComment(turn, { verdict: 'changes', summary: 'Fix it.', findings: [{ problem: 'No tests', where: 'Plan, step 2' }] }),
    `**critic-a** ${CRITIC_COMMENT_MARK}: round 1 of 3, asked for changes in Plan. Fix it.\n\n1. No tests (Plan, step 2)`,
  );
  assert.equal(criticComment({ ...turn, round: 2 }, { verdict: 'pass', summary: 'Fine.', findings: [] }), `**critic-a** ${CRITIC_COMMENT_MARK}: round 2 of 3, passed in Plan. Fine.`);
});

test('the three Activity lines', () => {
  assert.equal(criticPassedLine(turn), '"critic-a" passed "Loop" in Plan (round 1 of 3)');
  assert.equal(criticChangesLine(turn, 'Fix it.'), '"critic-a" asked for changes on "Loop" in Plan (round 1 of 3): Fix it.');
  assert.equal(criticLimitLine({ ...turn, round: 3 }), 'round limit reached on "Loop" in Plan: "critic-a" still asks for changes (round 3 of 3)');
});

test('each critic answer is one comment on the issue, one Activity line, and shows in the spec panel; a rerun adds one more', async () => {
  const w = gated([plan, changes(2), plan2, pass]);
  await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  const comments = criticComments(w);
  assert.equal(comments.length, 2);
  assert.match(comments[0]!, /^\*\*critic-a\*\* \(agent-mut critic\): round 1 of 3, asked for changes in Plan\. Fix it\.\n\n1\. problem 1 \(place 1\)\n2\. problem 2 \(place 2\)$/);
  assert.match(comments[1]!, /round 2 of 3, passed in Plan/);
  const lines = messages(w);
  assert.equal(lines.filter((m) => m === '"critic-a" asked for changes on "Loop" in Plan (round 1 of 3): Fix it.').length, 1);
  assert.equal(lines.filter((m) => m === '"critic-a" passed "Loop" in Plan (round 2 of 3)').length, 1);
  // The spec panel lists all rounds, in order.
  const shown = (commentData(w.store, w.spec.id).comments as Array<{ body: string }>).map((c) => c.body);
  assert.deepEqual(shown, comments);
});

test('the round limit has its own line and the last answer is still commented', async () => {
  const w = gated([plan, changes(), plan2, changes(), plan2, changes()]);
  await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  assert.equal(criticComments(w).length, 3);
  assert.equal(messages(w).filter((m) => m === 'round limit reached on "Loop" in Plan: "critic-a" still asks for changes (round 3 of 3)').length, 1);
});

test('Insights counts the runs and the `changes` verdicts per critic', async () => {
  const w = gated([plan, changes(), plan2, changes(), plan2, pass, pass], ['critic-a', 'critic-b']);
  await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  // critic-a: changes, changes, pass; critic-b: pass (it never runs after a `changes`).
  const result = ledger(w);
  assert.deepEqual(result.critics, [
    { critic: 'critic-a', ran: 3, changes: 2 },
    { critic: 'critic-b', ran: 1, changes: 0 },
  ]);
  const sections = insightsSections(result, () => undefined);
  assert.equal(sections.at(-1)!.title, 'Critics');
  assert.deepEqual(sections.at(-1)!.lines, ['critic-a: 3 runs · 2 asked for changes', 'critic-b: 1 run · 0 asked for changes']);
  assert.match(insightsText(result, () => undefined), /Critics\n {2}critic-a: 3 runs/);
});

test('a flow without critics has no critic comment, Activity line, Insights section or panel block', async () => {
  const w = workspace({ llm: new FakeLlm([plan]) });
  const spec = w.store.createSpec({ title: 'Loop', column: 'plan' });
  await runColumnAgentOutcome(w.runtime.context, spec.id);
  assert.deepEqual(w.store.getSpec(spec.id)!.pendingComments.filter((c) => c.includes(CRITIC_COMMENT_MARK)), []);
  assert.deepEqual(w.store.activity().filter((e) => e.agent === 'critic' || /round \d+ of \d+/.test(e.message)), []);
  const result = insights(w.store.steps(), { now: Date.now() + 60_000 });
  assert.deepEqual(result.critics, []);
  assert.deepEqual(insightsSections(result, () => undefined).map((s) => s.title), ['Totals', 'Per agent', 'Per spec', 'What went wrong', 'Lead time', 'Steps per day']);
  assert.deepEqual((commentData(w.store, spec.id).comments as unknown[]).length, 0);
});

test('the example critic of the README is a valid critic', () => {
  const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');
  const example = /```md\n(---\n(?:(?!```)[\s\S])*?role: "critic"(?:(?!```)[\s\S])*?)```/.exec(readme);
  assert.ok(example, 'the README has the example plan critic');
  const dir = tempProject();
  mkdirSync(join(dir, '.agent-mut', 'agents'), { recursive: true });
  writeFileSync(join(dir, '.agent-mut', 'agents', 'plan-critic.md'), example[1]!);
  const agent = new Store(dir).getAgent('plan-critic');
  assert.equal(agent?.role, 'critic');
  assert.deepEqual(agent?.tools, ['read']);
  assert.ok(agent?.instructions.includes('implementation plans'));
});
