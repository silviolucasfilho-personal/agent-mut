import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { followStep } from '../src/agents/pipeline.ts';
import { specHash } from '../src/bus/baseline.ts';
import { Bus, LEASE_MINUTES } from '../src/bus/bus.ts';
import type { BusOptions } from '../src/bus/bus.ts';
import { parseComment } from '../src/bus/marker.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject, workspace } from './helpers.ts';

const MINUTE = 60_000;

function peer(github: FakeGitHub, id: string, options: Partial<BusOptions> = {}): Bus {
  return new Bus({ github, dir: join(tempProject(), '.agent-mut'), id, harness: 'unknown', host: 'host', clock: () => github.now(), ...options });
}

/** A repository with one spec, #1. */
async function repository(): Promise<FakeGitHub> {
  const github = new FakeGitHub();
  await github.createIssue({ title: 'Login', body: '', labels: ['spec'] });
  return github;
}

const markers = (github: FakeGitHub, type: string) => github.remoteComments.map((comment) => parseComment(comment.body)?.marker).filter((marker) => marker?.type === type);
const claims = (github: FakeGitHub) => markers(github, 'claim').map((marker) => [marker!.peer, marker!.released]);

test('a claim written and read before another is written keeps the spec', async () => {
  const github = await repository();
  const first = await peer(github, 'p-one').take(1);
  await assert.rejects(peer(github, 'p-two').take(1), /#1 is held by p-one \(unknown on host\)/);
  assert.equal(first.live, true);
  assert.deepEqual(claims(github), [['p-one', undefined]]);
});

test('two claims written before either is read: the lower id wins and the loser ends its record as lost', async () => {
  const github = await repository();
  const one = peer(github, 'p-one');
  const two = peer(github, 'p-two');
  await one.peers();
  await two.peers();
  /** Holds each of two calls until both have arrived. */
  const barrier = (): (() => Promise<void>) => {
    let arrived = 0;
    let open!: () => void;
    const both = new Promise<void>((resolve) => (open = resolve));
    return () => {
      if (++arrived === 2) open();
      return both;
    };
  };
  const before = barrier();
  const after = barrier();
  const create = github.createComment.bind(github);
  // Both have found the spec free before either writes, and both have written before either reads back.
  github.createComment = async (number, body) => {
    await before();
    const written = await create(number, body);
    await after();
    return written;
  };
  const results = await Promise.allSettled([one.take(1), two.take(1)]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  const [first, second] = claims(github);
  assert.deepEqual([first![1], second![1]], [undefined, 'lost']);
  assert.equal(results.flatMap((result) => (result.status === 'fulfilled' ? [result.value.peer] : []))[0], first![0]);
});

test('a claim that is written after another was read back has the higher id and loses', async () => {
  const github = await repository();
  const one = peer(github, 'p-one');
  const two = peer(github, 'p-two');
  await one.peers();
  await two.peers();
  const create = github.createComment.bind(github);
  github.createComment = async (number, body) => {
    github.createComment = create;
    await two.take(1);
    return create(number, body);
  };
  await assert.rejects(one.take(1), /held by p-two/);
  assert.deepEqual(claims(github), [['p-two', undefined], ['p-one', 'lost']]);
});

test('renewal keeps the winner; an expired claim is passed over and not renewed', async () => {
  const github = await repository();
  const one = peer(github, 'p-one');
  const two = peer(github, 'p-two');
  const { id, until } = await one.take(1);
  github.advance((LEASE_MINUTES - 1) * MINUTE);
  await one.renewClaim(1, id);
  github.advance((LEASE_MINUTES - 1) * MINUTE);
  const renewed = (await one.claimRecord(1, id))!;
  assert.equal(renewed.live, true);
  assert.ok(renewed.until > until);
  await assert.rejects(two.take(1), /held by p-one/);

  github.advance(2 * MINUTE);
  const expired = (await one.claimRecord(1, id))!;
  assert.deepEqual([expired.live, expired.released], [false, undefined]);
  await assert.rejects(one.renewClaim(1, id), /was lost/);
  const other = await two.take(1);
  assert.equal(other.live, true);
  assert.notEqual(other.id, id);
});

test('unregistered sessions get different ids, and a claim is read back without the local cache', async () => {
  const github = await repository();
  const dir = join(tempProject(), '.agent-mut');
  const one = peer(github, 'p-one', { dir });
  const first = await one.take(1);
  assert.equal(await one.releaseClaim(1, first.id, 'gave_up'), true);
  assert.equal(await one.releaseClaim(1, first.id, 'gave_up'), false);
  const second = await peer(github, 'p-two').take(1);
  assert.notEqual(first.id, second.id);

  rmSync(dir, { recursive: true, force: true });
  const fresh = peer(github, 'p-one', { dir });
  const read = (await fresh.claimRecord(1, first.id))!;
  assert.deepEqual([read.harness, read.peer, read.host, read.released, read.live], ['unknown', 'p-one', 'host', 'gave_up', false]);
  assert.equal((await fresh.claimRecord(1, second.id))!.peer, 'p-two');
  assert.equal(await fresh.claimRecord(1, 'c-none'), undefined);
});

test('a claim id stands for its successor, and a lost record is no part of the chain', async () => {
  const github = await repository();
  const one = peer(github, 'p-one');
  const two = peer(github, 'p-two');
  const { id, until } = await one.take(1);
  github.advance((LEASE_MINUTES + 1) * MINUTE);
  await two.peers();
  // Another takes the spec between the read and the write of the successor, which is then lost.
  const create = github.createComment.bind(github);
  let theirs = '';
  github.createComment = async (number, body) => {
    github.createComment = create;
    theirs = (await two.take(1)).id;
    return create(number, body);
  };
  await assert.rejects(one.take(1, id), /held by p-two/);
  assert.deepEqual(claims(github), [['p-one', undefined], ['p-two', undefined], ['p-one', 'lost']]);
  const expired = (await one.claimRecord(1, id))!;
  assert.deepEqual([expired.until, expired.live, expired.released], [until, false, undefined]);

  await two.releaseClaim(1, theirs, 'handed_in');
  const successor = await one.take(1, id);
  assert.deepEqual([successor.id, successor.live], [id, true]);
  assert.ok(successor.until > until);
  await one.releaseClaim(1, id, 'handed_in');
  const released = (await one.claimRecord(1, id))!;
  assert.deepEqual([released.released, released.live], ['handed_in', false]);
});

test('a run is refused a spec that a session holds, and takes it once that claim expired', async () => {
  const github = await repository();
  const session = peer(github, 'p-one');
  const run = peer(github, 'p-two');
  await session.take(1);
  await assert.rejects(run.claim(1), /held by p-one/);
  github.advance((LEASE_MINUTES + 1) * MINUTE);
  assert.deepEqual(await run.claim(1), { created: true });
});

test('the step record inherits the head and the judged submission, and every take sets the spec hash', async () => {
  const github = await repository();
  const one = peer(github, 'p-one');
  const two = peer(github, 'p-two');
  assert.equal(await one.stepBaseline(1, 'plan'), undefined);
  await one.startStep(1, 'plan', { head: 'aaa', specHash: specHash('Old.') });
  await one.judgeStep(1, 'plan', { head: 'bbb', judged: 'sub' });
  await two.startStep(1, 'plan', { head: 'ccc', specHash: specHash('New.') });
  assert.deepEqual(await two.stepBaseline(1, 'plan'), { head: 'bbb', specHash: specHash('New.'), judged: 'sub' });
  assert.equal(await two.stepBaseline(1, 'build'), undefined);
  assert.equal(markers(github, 'baseline').length, 1);
  await two.clearStep(1, 'plan');
  assert.equal(await two.stepBaseline(1, 'plan'), undefined);
  assert.equal(specHash('a  \r\nb\n\n'), specHash('a\nb'));
});

test('the pipeline clears the step record when the card moves or waits for a person, and not otherwise', async () => {
  const github = new FakeGitHub();
  const bus = peer(github, 'p-one');
  const { store, runtime } = workspace({ github });
  store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write.', tools: [], dirty: true });
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, agent: 'writer' } : c)) }, { dirty: true });
  store.createSpec({ title: 'One', body: 'Text.', column: 'plan' });
  store.createSpec({ title: 'Two', body: 'Text.', column: 'plan' });
  await syncAll(store, github);
  const context = { ...runtime.context, bus };
  const [one, two] = store.specs();
  const column = store.flow.columns.find((c) => c.id === 'plan')!;
  const follow = (id: string, ok: boolean, discarded = false) =>
    followStep(context, id, { flow: store.flow, column, outcome: { ok, discarded, denied: [], commands: [] }, rounds: 0, maxRounds: 3, actor: 'writer' });
  for (const spec of [one!, two!]) await bus.startStep(spec.issue!, 'plan', { specHash: 'x' });

  assert.equal((await follow(one!.id, true, true)).kind, 'stays');
  assert.ok(await bus.stepBaseline(one!.issue!, 'plan'));
  assert.equal((await follow(one!.id, true)).kind, 'moved');
  assert.equal(await bus.stepBaseline(one!.issue!, 'plan'), undefined);
  assert.equal((await follow(two!.id, false)).kind, 'human');
  assert.equal(await bus.stepBaseline(two!.issue!, 'plan'), undefined);
});
