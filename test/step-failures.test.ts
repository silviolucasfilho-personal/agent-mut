import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentSurfaceId } from '../src/agents/dashboard.ts';
import { runColumnAgentOutcome, runController } from '../src/agents/builtin.ts';
import { missingItem, modelTimeout, modelUnavailable, unexpectedFailure, unreadableAnswer } from '../src/core/failures.ts';
import type { Changed, Failure } from '../src/core/failures.ts';
import type { Store } from '../src/core/store.ts';
import { FakeLlm, workspace } from './helpers.ts';

// A failure of an agent step, of a critic step and of an action on an agent's screen: its wording and its one Activity line.

const nothing = { outcome: 'nothing' } as const;
/** What a critic's failure, or a failed rerun, names: the rewrite of the column's agent is saved by then. */
const rewritten = { outcome: 'done', changes: ['saved the new text of the spec'] } as const;
const plan = { body: 'Plan v1.', comment: 'Planned.' };
const TIMEOUT = 'claude was stopped (SIGTERM) after 300000 ms';

/** Answers from the queue; an `Error` in the queue is thrown. */
class Failing extends FakeLlm {
  override async json(...args: Parameters<FakeLlm['json']>): Promise<unknown> {
    const answer = await super.json(...args);
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

/** A workspace with one spec in the Plan column, with a critic when `critic` is set. */
function planned(answers: unknown[], critic = false) {
  const w = workspace({ llm: new Failing(answers) });
  if (critic) {
    w.store.saveAgent({ name: 'judge', description: 'Judges.', instructions: 'Judge it.', tools: ['read'], role: 'critic', dirty: false });
    w.store.setFlow({ ...w.store.flow, columns: w.store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, critics: ['judge'] } : c)) }, { dirty: true });
  }
  const spec = w.store.createSpec({ title: 'Login', column: 'plan' });
  return { ...w, spec };
}

/** The Activity lines that hold the message. */
const lines = (store: Store, message: Failure): string[] => store.activity().map((entry) => entry.message).filter((line) => line.includes(message.text));

test('each failure of an agent step and of a critic step has the same message, and one Activity line', async (t) => {
  // The server log is the process's stderr.
  let serverLog = '';
  t.mock.method(process.stderr, 'write', (chunk: unknown) => {
    serverLog += String(chunk);
    return true;
  });
  const cases: Array<[unknown, (changed: Changed) => Failure]> = [
    [new Error(TIMEOUT), (changed) => modelTimeout(changed, 300_000)],
    [new Error('The language model failed: overloaded_error'), modelUnavailable],
    [new Error('The language model gave no readable answer: <html>'), unreadableAnswer],
    [new Error('boom in s12'), unexpectedFailure],
  ];
  for (const [error, build] of cases) {
    for (const critic of [false, true]) {
      const message = build(critic ? rewritten : nothing);
      serverLog = '';
      const w = planned(critic ? [plan, error] : [error], critic);
      const outcome = await runColumnAgentOutcome(w.runtime.context, w.spec.id);
      assert.equal(outcome.reason, message.text);
      assert.equal(lines(w.store, message).length, 1, message.text);
      assert.ok(serverLog.includes((error as Error).message));
      assert.doesNotMatch(JSON.stringify(w.store.activity()), /SIGTERM|300000|overloaded|<html>|boom/);
    }
  }
});

test('an empty answer of an agent and an answer of a critic in the wrong format are unusable answers', async () => {
  const cases = [
    [planned([{ body: '', comment: 'c' }]), unreadableAnswer(nothing)],
    [planned([plan, { verdict: 'maybe' }], true), unreadableAnswer(rewritten)],
  ] as const;
  for (const [w, message] of cases) {
    assert.equal((await runColumnAgentOutcome(w.runtime.context, w.spec.id)).reason, message.text);
    assert.equal(lines(w.store, message).length, 1);
  }
});

test('a rerun for a critic that fails after a saved first run names what was saved', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const changes = { verdict: 'changes', findings: [{ problem: 'vague', where: 'body' }], summary: 'Fix it.' };
  const cases: Array<[unknown, Failure]> = [
    [new Error(TIMEOUT), modelTimeout(rewritten, 300_000)],
    // This failure carries its own message, which says nothing of the first run.
    [{ body: '', comment: 'c' }, unreadableAnswer(rewritten)],
  ];
  for (const [rerun, message] of cases) {
    const w = planned([plan, changes, rerun], true);
    assert.equal((await runColumnAgentOutcome(w.runtime.context, w.spec.id)).reason, message.text);
    assert.equal(w.store.getSpec(w.spec.id)!.body, 'Plan v1.');
    assert.equal(lines(w.store, message).length, 1);
  }
});

test('a critic that cannot be started holds the card with a failure message, written once', async () => {
  const w = planned([plan], true);
  w.store.setFlow({ ...w.store.flow, columns: w.store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, critics: ['gone'] } : c)) }, { dirty: true });
  const message = missingItem(rewritten, 'agent', 'gone');
  assert.equal((await runColumnAgentOutcome(w.runtime.context, w.spec.id)).reason, message.text);
  assert.equal(w.store.getSpec(w.spec.id)!.humanNeeded, message.text);
  assert.equal(lines(w.store, message).length, 1);
});

test('a failed step of a run reads the same on the card, in the Activity log and in the issue comment', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  for (const critic of [false, true]) {
    const message = modelTimeout(critic ? rewritten : nothing, 300_000);
    const w = planned(critic ? [plan, new Error(TIMEOUT)] : [new Error(TIMEOUT)], critic);
    const controller = runController(w.runtime.context);
    controller.start();
    await controller.idle();
    const spec = w.store.getSpec(w.spec.id)!;
    assert.equal(spec.humanNeeded, message.text);
    assert.equal(lines(w.store, message).length, 1);
    assert.ok(spec.pendingComments.some((comment) => comment.endsWith(`marked "human needed": ${message.text}`)));
    assert.doesNotMatch(JSON.stringify([spec, w.store.activity()]), /SIGTERM|300000/);
  }
});

test('a failed action on an agent screen answers with the message and writes it once', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const message = modelTimeout(nothing, 300_000);
  const { store, runtime, act } = workspace({ llm: new Failing([new Error(TIMEOUT)]) });
  const components = [
    { id: 'root', component: 'Column', children: ['go'] },
    { id: 'label', component: 'Text', text: 'Go' },
    { id: 'go', component: 'Button', child: 'label', action: { event: { name: 'helper.go', context: {} } } },
  ];
  await act('agent.save', { name: 'helper', description: 'Helps.', instructions: 'Help.', interface: components });
  const answers: unknown[][] = [];
  await runtime.dispatch({ name: 'helper.go', context: {}, surfaceId: agentSurfaceId('helper') }, (applied, failure) => answers.push([applied, failure]));
  assert.deepEqual(answers, [[false, message.text]]);
  assert.deepEqual(lines(store, message), [message.text]);
});
