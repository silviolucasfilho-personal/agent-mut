import assert from 'node:assert/strict';
import { test } from 'node:test';
import { followStep } from '../src/agents/pipeline.ts';
import type { AgentOutcome } from '../src/agents/run.ts';
import { FakeLlm, workspace } from './helpers.ts';

const critique = (verdict: 'pass' | 'changes') => ({ verdict, summary: 'Looked at it.', findings: verdict === 'pass' ? [] : [{ problem: 'Fix the name.', where: 'line 1' }] });

const DONE: AgentOutcome = { ok: true, output: 'the new text', denied: [], commands: [] };

/** A spec in Plan, whose column has a writer and a critic that answers from `verdicts`; the critics allow one round. */
function planned(...verdicts: Array<'pass' | 'changes'>) {
  const llm = new FakeLlm(verdicts.map(critique));
  const { store, runtime } = workspace({ llm });
  store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write.', tools: [], dirty: true });
  store.saveAgent({ name: 'judge', description: 'Judges.', instructions: 'Judge.', tools: ['read'], role: 'critic', dirty: true });
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, agent: 'writer', critics: ['judge'], criticRounds: 1 } : c)) }, { dirty: true });
  const { id } = store.createSpec({ title: 'One', body: 'Text.', column: 'plan' });
  const follow = (outcome: AgentOutcome, rounds = 0) =>
    followStep(runtime.context, id, { flow: store.flow, column: store.flow.columns.find((c) => c.id === 'plan')!, outcome, rounds, maxRounds: 3, actor: 'writer', critics: {} });
  return { store, llm, follow, spec: () => store.getSpec(id)! };
}

test('a step that the critics pass moves the card on', async () => {
  const s = planned('pass');
  const result = await s.follow(DONE);
  assert.equal(result.kind, 'moved');
  assert.equal(s.spec().column, 'build');
  assert.equal(result.rounds, 0);
});

test('a critic that asks for changes returns the findings and leaves the card', async () => {
  const s = planned('changes');
  const result = await s.follow(DONE);
  assert.ok(result.kind === 'changes');
  assert.match(result.feedback, /Fix the name/);
  assert.equal(result.rounds, 1);
  assert.equal(s.spec().column, 'plan');
  assert.equal(s.spec().humanNeeded, undefined);
});

test('a failed check is answered like changes, and no critic runs', async () => {
  const s = planned();
  const result = await s.follow({ ...DONE, ok: false, checkFailed: 'npm test failed' });
  assert.ok(result.kind === 'changes');
  assert.equal(result.feedback, 'npm test failed');
  assert.equal(result.rounds, 1);
  assert.equal(s.llm.requests.length, 0);
});

test('at the round limit a critic or a check puts the spec in "human needed"', async () => {
  const critics = planned('changes');
  assert.equal((await critics.follow(DONE, 1)).kind, 'human');
  assert.match(critics.spec().humanNeeded!, /still asks for changes after 1 round/);

  const checks = planned();
  assert.equal((await checks.follow({ ...DONE, ok: false, checkFailed: 'npm test failed' }, 1)).kind, 'human');
  assert.equal(checks.spec().humanNeeded, 'the checks still fail after 1 round');
});
