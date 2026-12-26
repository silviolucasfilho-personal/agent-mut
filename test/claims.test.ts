import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunController } from '../src/agents/run.ts';
import type { AgentOutcome, AgentRun } from '../src/agents/run.ts';
import { githubUnreachable } from '../src/core/failures.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, workspace } from './helpers.ts';

const HOUR = 3_600_000;

interface Call {
  id: string;
  column: string;
}

/** A workspace on `github` with a builder and a reviewer that answer from a script; every agent call is recorded. */
function claimant(github: FakeGitHub, clock: () => number, script?: (call: Call) => Partial<AgentOutcome> | undefined) {
  const space = workspace({ github });
  const { store } = space;
  store.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Build.', tools: ['read', 'edit', 'publish'], dirty: true });
  store.saveAgent({ name: 'reviewer', description: 'Reviews.', instructions: 'Review.', tools: ['read', 'review', 'merge'], dirty: true });
  const columns = store.flow.columns.map((c) => (c.id === 'build' ? { ...c, agent: 'builder' } : c.id === 'review' ? { ...c, agent: 'reviewer' } : c));
  store.setFlow({ ...store.flow, columns }, { dirty: true });
  const calls: Call[] = [];
  const execute = async (id: string, _run: AgentRun): Promise<AgentOutcome> => {
    const spec = store.getSpec(id)!;
    const call = { id, column: spec.column };
    calls.push(call);
    const override = script?.(call);
    const base: AgentOutcome = { ok: true, denied: [], commands: [] };
    if (spec.column === 'review') {
      store.saveSpec({ ...spec, column: 'done', dirty: true });
      return { ...base, verdict: 'approve', review: 'Looks right.', merged: true, ...override };
    }
    return { ...base, ...override };
  };
  const controller = new RunController(space.runtime.context, execute, clock);
  /** The titles of the specs an agent worked on. */
  const worked = (): string[] => [...new Set(calls.map((c) => store.getSpec(c.id)!.title))];
  const logged = (text: string): boolean => store.activity().some((e) => e.agent === 'run' && e.message.includes(text));
  const run = async (limits: Parameters<RunController['start']>[0] = {}) => {
    const record = controller.start(limits);
    await controller.idle();
    return store.getRun(record.id)!;
  };
  return { store, github, calls, worked, logged, run };
}

/** Alice and bob, two workspaces on one fake GitHub; the specs "One" and "Two" are shared as issues. */
async function twoUsers(script?: (call: Call) => Partial<AgentOutcome> | undefined) {
  const fake = new FakeGitHub();
  const alice = fake.as('alice');
  const bob = fake.as('bob');
  const clock = (): number => fake.now();
  const a = claimant(alice, clock, script);
  a.store.createSpec({ title: 'One', body: '' });
  a.store.createSpec({ title: 'Two', body: '' });
  await syncAll(a.store, alice);
  const b = claimant(bob, clock, script);
  await syncAll(b.store, bob);
  const issueOf = (title: string): number => a.store.specs().find((s) => s.title === title)!.issue!;
  const assignees = (title: string): string[] => fake.issues.find((i) => i.number === issueOf(title))!.assignees;
  return { fake, alice, bob, a, b, issueOf, assignees };
}

test('a run assigns the issue of the spec it works on, and a merged spec keeps its assignee', async () => {
  const s = await twoUsers();
  await s.a.run({ maxSpecs: 1 });
  assert.equal(s.a.store.getSpec('s1')!.column, 'done');
  assert.deepEqual(s.assignees('One'), ['alice']);
  assert.deepEqual(s.assignees('Two'), []);
  // The card shows the claimant at once.
  assert.deepEqual(s.a.store.getSpec('s1')!.assignees, ['alice']);
  assert.ok(s.a.logged('claimed for alice'));
});

test('a second workspace with another user skips the claimed spec and works on the next one', async () => {
  const s = await twoUsers();
  await s.alice.assign(s.issueOf('One'), 'alice');
  await syncAll(s.b.store, s.bob);
  assert.deepEqual(s.b.store.specs().find((spec) => spec.title === 'One')!.assignees, ['alice']);
  await s.b.run();
  assert.deepEqual(s.b.worked(), ['Two']);
  assert.deepEqual(s.assignees('One'), ['alice']);
  assert.deepEqual(s.assignees('Two'), ['bob']);
});

test('when two runs assign the same issue, the later one gives it back and starts nothing on it', async () => {
  const s = await twoUsers();
  // Alice's assignment lands between bob's first look and his own assignment.
  s.bob.onAssign = async (number) => {
    s.bob.onAssign = undefined;
    await s.alice.assign(number, 'alice');
  };
  await s.b.run();
  assert.deepEqual(s.b.worked(), ['Two']);
  assert.deepEqual(s.assignees('One'), ['alice']);
  assert.deepEqual(s.assignees('Two'), ['bob']);
  assert.ok(s.b.logged('gave it back: alice claimed it first'));
  assert.equal(s.b.store.specs().find((spec) => spec.title === 'One')!.column, 'backlog');
});

test('when both assignments carry the same second, the tie goes to the earlier login', async () => {
  const s = await twoUsers();
  s.bob.onAssign = async (number) => {
    s.bob.onAssign = undefined;
    await s.alice.assign(number, 'alice');
  };
  const read = s.bob.assignments.bind(s.bob);
  s.bob.assignments = async (number) => {
    const events = s.fake.timeline.filter((e) => e.number === number && e.event === 'assigned');
    for (const e of events) e.created_at = events[0]!.created_at;
    return read(number);
  };
  await s.b.run();
  assert.deepEqual(s.b.worked(), ['Two']);
  assert.deepEqual(s.assignees('One'), ['alice']);
  assert.ok(s.b.logged('gave it back: alice claimed it first'));
});

test('a claim without activity for 24 hours is taken over, with a comment on the issue', async () => {
  const s = await twoUsers();
  const one = s.issueOf('One');
  await s.alice.assign(one, 'alice');
  await syncAll(s.b.store, s.bob);

  // Just under 24 hours: the claim holds.
  s.fake.advance(23 * HOUR);
  await s.b.run();
  assert.deepEqual(s.b.worked(), ['Two']);
  assert.deepEqual(s.assignees('One'), ['alice']);

  s.fake.advance(2 * HOUR);
  await s.b.run();
  assert.deepEqual(s.b.worked(), ['Two', 'One']);
  assert.deepEqual(s.assignees('One'), ['bob']);
  assert.ok(s.fake.comments.some((c) => c.number === one && /took over this spec from alice/.test(c.body)));
  assert.ok(s.b.logged('took over the claim of alice'));
});

test('when GitHub cannot be asked, the spec is not worked on and the reason is logged', async () => {
  const s = await twoUsers();
  s.bob.assignFails = true;
  const run = await s.b.run();
  assert.deepEqual(s.b.calls, []);
  assert.equal(run.status, 'finished');
  // One entry per spec that could not be claimed, with the public message only.
  const failed = githubUnreachable({ outcome: 'unknown' }).text;
  const lines = s.b.store.activity().filter((e) => e.agent === 'run' && e.message.includes(failed));
  assert.deepEqual(lines.map((e) => e.message).sort(), [`${run.id} "One": ${failed}`, `${run.id} "Two": ${failed}`]);
  assert.ok(s.b.store.activity().every((e) => !e.message.includes('HTTP 502')));
  assert.deepEqual(s.assignees('One'), []);
});

test('a claim that GitHub refuses says what was changed before it, once for each spec', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const s = await twoUsers();
  const one = s.issueOf('One');
  await s.alice.assign(one, 'alice');
  await syncAll(s.b.store, s.bob);
  // Alice's claim is stale by now: it is removed, and then the assignment is refused.
  s.fake.advance(25 * HOUR);
  s.bob.assign = async () => {
    throw new Error('gh issue failed: HTTP 403 marker-7f3a');
  };
  const run = await s.b.run();

  assert.deepEqual(s.b.calls, []);
  const refused = (changed: string): string => `The request was refused. GitHub did not accept the request. ${changed} Check what you asked for and try again.`;
  const lines = s.b.store.activity().filter((e) => e.agent === 'run' && e.message.includes('GitHub did not accept'));
  assert.deepEqual(lines.map((e) => e.message).sort(), [
    `${run.id} "One": ${refused(`This change was made: removed alice from issue #${one}.`)}`,
    `${run.id} "Two": ${refused('Nothing was changed.')}`,
  ]);
  assert.ok(s.b.store.activity().every((e) => !e.message.includes('marker-7f3a')));
});

test('a claim that cannot be released is one Activity entry with the public message', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const s = await twoUsers((call) => (call.id === 's1' && call.column === 'build' ? { ok: false, reason: 'broke' } : undefined));
  s.alice.unassign = async () => {
    throw new Error('gh issue failed: HTTP 502 marker-7f3a');
  };
  const run = await s.a.run();

  const failed = 'GitHub could not be reached. The connection failed or GitHub did not respond. It is not known whether anything changed. Check your network connection and try again.';
  const lines = s.a.store.activity().filter((e) => e.message.includes(failed));
  assert.deepEqual(lines.map((e) => [e.agent, e.message]), [['run', `${run.id} "One": ${failed}`]]);
  assert.ok(s.a.store.activity().every((e) => !e.message.includes('marker-7f3a')));
  assert.deepEqual(s.assignees('One'), ['alice']);
});

test('marking a spec "human needed" removes the assignment; a merged spec keeps it', async () => {
  const s = await twoUsers((call) => (call.id === 's1' && call.column === 'build' ? { ok: false, reason: 'broke' } : undefined));
  await s.a.run();
  assert.ok(s.a.store.getSpec('s1')!.humanNeeded);
  assert.deepEqual(s.assignees('One'), []);
  assert.equal(s.a.store.getSpec('s1')!.assignees, undefined);
  assert.equal(s.a.store.getSpec('s2')!.column, 'done');
  assert.deepEqual(s.assignees('Two'), ['alice']);
  assert.ok(s.a.logged('released the claim'));
});

test('without a GitHub repository a run works as before and claims nothing', async () => {
  const space = workspace();
  const controller = new RunController(space.runtime.context, async () => ({ ok: true, denied: [], commands: [] }));
  space.store.createSpec({ title: 'One', body: '' });
  const record = controller.start();
  await controller.idle();
  const run = space.store.getRun(record.id)!;
  assert.equal(run.status, 'finished');
  assert.deepEqual(run.specs, ['s1']);
  assert.ok(!run.steps.some((step) => /claim|GitHub/.test(step.message)));
  assert.equal(space.store.getSpec('s1')!.assignees, undefined);
});
