import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { RENEW_TICK_MS, withClaim } from '../src/agents/claimed.ts';
import { RunController } from '../src/agents/run.ts';
import type { AgentOutcome } from '../src/agents/run.ts';
import type { Context } from '../src/agents/runtime.ts';
import { Bus, LeaseError, LeaseLostError } from '../src/bus/bus.ts';
import { parseComment } from '../src/bus/marker.ts';
import { globsOverlap, planFiles, repoPath } from '../src/bus/paths.ts';
import { GitHubUnreachableError } from '../src/github/gh.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, settle, tempProject, workspace } from './helpers.ts';

/** A peer with a workspace of its own on `github`. */
const peer = (github: FakeGitHub, id: string, dir = join(tempProject(), '.agent-mut')): Bus => new Bus({ github, dir, id, harness: 'test', host: 'host', agent: 'builder' });

const marked = (github: FakeGitHub, type: string) =>
  github.remoteComments.map((comment) => ({ comment, marker: parseComment(comment.body)?.marker })).filter((c) => c.marker?.type === type);
const open = (github: FakeGitHub, type: string): string[] => marked(github, type).filter((c) => !c.marker!.ended).map((c) => String(c.marker!.peer));

/** Two specs: `p-one` holds #1 and `p-two` holds #2. */
async function two() {
  const github = new FakeGitHub();
  for (const title of ['One', 'Two']) await github.createIssue({ title, body: '', labels: ['spec'] });
  const one = peer(github, 'p-one');
  const other = peer(github, 'p-two');
  // Its cache is older than everything the first peer does.
  await other.leasedBy(['src/a.ts']);
  await one.claim(1);
  await other.claim(2);
  return { github, one, other };
}

test('globs overlap unless they are proved to be disjoint', () => {
  const table: Array<[string, string, boolean]> = [
    ['src/a.ts', 'src/a.ts', true],
    ['src/a.ts', 'src/b.ts', false],
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/a/b.ts', false],
    ['*', 'a/b', false],
    ['src/**', 'src/a/b.ts', true],
    ['src/**/x.ts', 'src/x.ts', true],
    ['src/**', 'docs/**', false],
    ['**/*.md', 'src/a.ts', false],
    ['**/*.ts', 'src/*', true],
    ['a?.ts', 'ab.ts', true],
    ['a?.ts', 'abc.ts', false],
    ['src/a*', 'src/*b', true],
    ['src/a*', 'src/b*', false],
    // Unsure: `**` inside a part, and a path that may be a directory.
    ['src/a**', 'src/z', true],
    ['lib/a**', 'src/z', false],
    ['src/bus', 'src/bus/bus.ts', true],
    ['src/bus', '**/*.ts', true],
    ['src/bus', '**/x.ts', true],
    ['src', '**/*.ts', true],
    ['.github', '**/*.yml', true],
    ['src/bus', 'docs/**', false],
    ['src/bus', 'src/*.ts', false],
  ];
  for (const [a, b, expected] of table) assert.deepEqual([globsOverlap(a, b), globsOverlap(b, a)], [expected, expected], `${a} ${b}`);
});

test('the files of a plan are read from its Files section only', () => {
  const body = ['## Plan', '- `no.ts`', '```', '## Files', '- `fenced.ts`', '```', '## Files', 'Text with `text.ts`.', '- `./src/a.ts`: the change, see `other.ts`', '* `test/**`', '- `docs/`', '- no backticks', '## Risks', '- `risk.ts`'].join('\n');
  assert.deepEqual(planFiles(body), ['src/a.ts', 'test/**', 'docs/**']);
  assert.deepEqual(planFiles('## Plan\n- `a.ts`'), []);
  assert.equal(repoPath('app/[...slug].tsx'), 'app/[...slug].tsx');
  for (const entry of ['/etc/passwd', '../out.ts', 'src/../../out', 'C:/x', '~/x', '.']) assert.throws(() => planFiles(`## Files\n- \`${entry}\``), new RegExp('path'), entry);
});

test('a lease needs the claim; an overlapping one is refused with holder, path and time left until unlease or release', async () => {
  const { github, one, other } = await two();
  await assert.rejects(other.lease(1, ['x']), /#1 is held by builder, p-one/);
  await assert.rejects(one.lease(1, ['src/**'], 241), /1 to 240 minutes/);
  await assert.rejects(one.lease(1, ['../x']), /inside the repository/);
  assert.equal((await one.lease(1, ['src/**'])).marker.minutes, 30);
  await assert.rejects(other.lease(2, ['src/a.ts']), { name: 'Error', message: '`src/a.ts` is leased by builder, p-one (test on host) for #1 as `src/**`, 30 minutes left.' });
  await other.lease(2, ['docs/**']);
  assert.equal(await one.unlease(1), true);
  await other.lease(2, ['src/a.ts']);
  await assert.rejects(one.lease(1, ['src/a.ts']), LeaseError);
  await other.release(2);
  await one.lease(1, ['src/a.ts']);
});

test('a lease ends at its time limit, and a deleted lease comment does not block', async () => {
  const { github, one, other } = await two();
  const lease = await one.lease(1, ['src/**'], 1);
  github.advance(2 * 60_000);
  assert.equal(await one.holdsLease(lease), false);
  // A lapsed lease is not renewed in place.
  const before = github.counts.writes;
  await assert.rejects(one.renewLease(lease), LeaseLostError);
  assert.equal(github.counts.writes, before);
  await other.lease(2, ['src/a.ts']);
  await other.unlease(2);
  const second = await one.lease(1, ['src/**']);
  assert.ok(await other.leasedBy(['src/a.ts']));
  await github.deleteComment(second.comment.id);
  await other.lease(2, ['src/a.ts']);
});

test('of two leases written at the same moment the earlier one wins', async () => {
  const { github, one, other } = await two();
  const create = github.createComment.bind(github);
  github.createComment = async (number, body) => {
    github.createComment = create;
    await other.lease(2, ['src/a.ts']);
    return create(number, body);
  };
  await assert.rejects(one.lease(1, ['src/**']), /leased by builder, p-two/);
  assert.deepEqual(open(github, 'lease'), ['p-two']);
});

test('a renewal that arrives after the time limit ends the lease', async () => {
  const { github, one } = await two();
  const lease = await one.lease(1, ['src/**'], 1);
  const edit = github.editComment.bind(github);
  github.editComment = async (id, body) => {
    github.editComment = edit;
    github.advance(2 * 60_000);
    return edit(id, body);
  };
  await assert.rejects(one.renewLease(lease), LeaseLostError);
  assert.deepEqual(open(github, 'lease'), []);
});

test('lease and unlease fail while GitHub is unreachable, and a failed unlease is retried', async () => {
  const { github, one } = await two();
  github.unreachable = true;
  await assert.rejects(one.lease(1, ['src/**']), GitHubUnreachableError);
  github.unreachable = false;
  await one.lease(1, ['src/**']);
  github.unreachable = true;
  await assert.rejects(one.unlease(1), GitHubUnreachableError);
  github.unreachable = false;
  // The write of the unlease fails after the reads.
  github.failAfterWrites = github.counts.writes;
  await assert.rejects(one.unlease(1), GitHubUnreachableError);
  github.failAfterWrites = Infinity;
  await one.refresh();
  assert.deepEqual([open(github, 'lease'), open(github, 'claim').sort()], [[], ['p-one', 'p-two']]);
});

const done: AgentOutcome = { ok: true, denied: [], commands: [] };

/** A workspace with the spec #1 in Build, whose plan names `files`, and another session holding #2. */
async function building(files = '## Files\n- `src/a.ts`') {
  const github = new FakeGitHub();
  const space = workspace({ github });
  space.store.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Build.', tools: ['read', 'edit'], dirty: true });
  space.store.setFlow({ ...space.store.flow, columns: space.store.flow.columns.map((c) => (c.id === 'build' ? { ...c, agent: 'builder' } : c)) }, { dirty: true });
  const spec = space.store.createSpec({ title: 'Login', body: files, column: 'build' });
  await syncAll(space.store, github);
  const bus = peer(github, 'p-web', space.store.dir);
  space.runtime.context.bus = bus;
  const { number: theirs } = await github.createIssue({ title: 'Two', body: '', labels: ['spec'] });
  const other = peer(github, 'p-other');
  await other.claim(theirs);
  const step = (work: (context: Context, signal: AbortSignal) => Promise<void> = async () => {}) =>
    withClaim(space.runtime.context, spec.id, async (context, signal) => {
      await work(context, signal!);
      return done;
    });
  return { ...space, github, bus, other, theirs, id: spec.id, step };
}

test('a build step leases the files of its plan and ends the lease with the step; a plan without files takes none', async () => {
  const w = await building();
  let during: string[] = [];
  await w.step(async (context) => {
    during = open(w.github, 'lease');
    await context.holding!();
  });
  assert.deepEqual([during, open(w.github, 'lease'), open(w.github, 'claim')], [['p-web'], [], ['p-other']]);
  const none = await building('Just text.');
  assert.equal((await none.step()).ok, true);
  assert.equal(marked(none.github, 'lease').length, 0);
  const bad = await building('## Files\n- `/etc/x`');
  assert.match((await bad.step()).reason!, /"\/etc\/x" is not a path inside the repository/);
});

test('a hand move into Build whose plan names a path outside the repository leaves no claim open', async () => {
  const w = await building('## Files\n- `/etc/x`');
  w.store.saveSpec({ ...w.store.getSpec(w.id)!, column: 'plan' });
  await w.act('spec.move', { card: w.id, column: 'build' });
  await settle();
  assert.deepEqual([w.store.getSpec(w.id)!.column, open(w.github, 'claim')], ['build', ['p-other']]);
  assert.ok(w.store.activity().some((e) => /did not start: .*not a path inside the repository/.test(e.message)));
});

test('the lease of a peer that is gone stops blocking', async () => {
  const { github, one, other } = await two();
  await one.lease(1, ['src/**'], 30);
  // More than 10 minutes without a refresh of `one`, well inside the lease's 30.
  github.advance(11 * 60_000);
  await other.refresh();
  await other.claim(2);
  assert.equal(await other.leasedBy(['src/a.ts']), undefined);
  await other.lease(2, ['src/a.ts']);
  assert.deepEqual(open(github, 'lease').includes('p-two'), true);
});

test('a run does not claim a spec whose files are leased, and a step refused later releases its claim', async () => {
  const w = await building();
  await w.other.lease(w.theirs, ['src/**']);
  const controller = new RunController(w.runtime.context, async () => assert.fail('the agent was started'), () => w.github.now());
  const { id } = controller.start();
  await controller.idle();
  const run = w.store.getRun(id)!;
  assert.deepEqual(run.skipped?.map((s) => s.reason), ['leased']);
  assert.ok(run.steps.some((s) => /left alone: `src\/a\.ts` is leased by builder, p-other .* minutes left/.test(s.message)));
  assert.deepEqual(open(w.github, 'claim'), ['p-other']);

  const refused = await w.step(async () => assert.fail('the agent was started'));
  assert.deepEqual([refused.ok, refused.held, refused.leased], [false, true, true]);
  assert.deepEqual([open(w.github, 'claim'), w.store.getSpec(w.id)!.column], [['p-other'], 'build']);
});

/** Lets `minutes` pass for the fake GitHub and for the timers of the step. */
async function pass(t: TestContext, github: FakeGitHub, minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i++) {
    github.advance(RENEW_TICK_MS);
    t.mock.timers.tick(RENEW_TICK_MS);
    await settle();
  }
}

test('a build step renews its lease, also after a failure', async (t) => {
  const w = await building();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const outcome = await w.step(async (context, signal) => {
    await pass(t, w.github, 9);
    w.github.unreachable = true;
    await pass(t, w.github, 1);
    w.github.unreachable = false;
    assert.equal(marked(w.github, 'lease')[0]!.marker!.beat, undefined);
    await pass(t, w.github, 1);
    assert.notEqual(marked(w.github, 'lease')[0]!.marker!.beat, undefined);
    await context.holding!();
    assert.equal(signal.aborted, false);
  });
  assert.equal(outcome.ok, true);
});

test('a lease that cannot be renewed in time, or that lost its claim, stops the step', async (t) => {
  const lapsed = await building();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const first = await lapsed.step(async (context, signal) => {
    lapsed.github.unreachable = true;
    await pass(t, lapsed.github, 30);
    lapsed.github.unreachable = false;
    assert.equal(signal.aborted, true);
    await assert.rejects(context.holding!(), /lapsed/);
  });
  assert.deepEqual([first.ok, first.held], [false, true]);

  const lost = await building();
  const second = await lost.step(async (_context, signal) => {
    await lost.github.deleteComment(marked(lost.github, 'claim').find((c) => c.marker!.peer === 'p-web')!.comment.id);
    await pass(t, lost.github, 10);
    assert.equal(signal.aborted, true);
  });
  assert.match(second.reason!, /was lost/);
});

const MARKER = 'marker-2e8a';
const boom = async (): Promise<never> => {
  throw new Error(MARKER);
};

/** One Activity entry starts with `what` and ends as a failure message does; the raw error is in the server log only. */
function assertHidden(w: Awaited<ReturnType<typeof building>>, serverLog: string[], what: string): void {
  const entries = w.store.activity().filter((entry) => entry.message.startsWith(what));
  assert.equal(entries.length, 1, what);
  assert.ok(entries[0]!.message.endsWith('It is tried again on its own; check the server log if it keeps failing.'), what);
  assert.ok(w.store.activity().every((entry) => !entry.message.includes(MARKER)), what);
  assert.ok(serverLog.some((line) => line.includes(MARKER)), what);
}

test('a failed renewal of a lease leaves its raw error in the server log only', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const w = await building();
  t.mock.timers.enable({ apis: ['setInterval'] });
  await w.step(async () => {
    w.bus.renewLease = boom;
    await pass(t, w.github, 10);
  });
  assertHidden(w, serverLog, `The lease of files for #${w.store.getSpec(w.id)!.issue} could not be renewed.`);
});

test('a failed end of a lease and of a claim leave their raw errors in the server log only', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const w = await building();
  w.bus.endLease = boom;
  w.bus.release = boom;
  await w.step();
  const issue = w.store.getSpec(w.id)!.issue;
  assertHidden(w, serverLog, `The lease of files for #${issue} could not be ended.`);
  assertHidden(w, serverLog, `The claim of #${issue} could not be released.`);
});

test('a failed unlease and release at the end of a step are retried', async () => {
  const w = await building();
  await w.step(async () => void (w.github.unreachable = true));
  w.github.unreachable = false;
  await w.bus.refresh();
  assert.deepEqual([open(w.github, 'lease'), open(w.github, 'claim')], [[], ['p-other']]);
});
