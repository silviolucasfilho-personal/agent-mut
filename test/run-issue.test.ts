// Runs as issues: the run issue, its retries, truncation, active and dead runs, and steps posted on a run issue.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runColumnAgentOutcome } from '../src/agents/builtin.ts';
import { RunController, describeRun } from '../src/agents/run.ts';
import type { AgentOutcome } from '../src/agents/run.ts';
import { parseStepComment } from '../src/bus/marker.ts';
import type { StepEntry } from '../src/core/ledger.ts';
import type { RunRecord } from '../src/core/store.ts';
import { GitHubUnreachableError, createGitHub } from '../src/github/gh.ts';
import { LOCK_FILE, flushOutbox } from '../src/github/outbox.ts';
import { BODY_LIMIT, RUN_LABEL, parseRunBody, refreshRuns } from '../src/github/run-issue.ts';
import { refreshSteps } from '../src/github/step-cache.ts';
import { connectProject, syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject, until, workspace } from './helpers.ts';

const AT = '2026-01-01T10:00:00.000Z';
const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid!;
const record = (over: Partial<RunRecord> = {}): RunRecord => ({
  id: 'r1', status: 'finished', startedAt: AT, endedAt: AT, limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 0, seconds: 0 }, outbox: true, host: hostname(), pid: process.pid, ...over,
});
const running = (over: Partial<RunRecord> = {}): RunRecord => record({ status: 'running', endedAt: undefined, ...over });

const runIssues = (github: FakeGitHub) => github.issues.filter((issue) => issue.labels.includes(RUN_LABEL));
const states = (github: FakeGitHub) => runIssues(github).map((issue) => [parseRunBody(issue.body)!.id, issue.state, parseRunBody(issue.body)!.state]);

function setup() {
  const github = new FakeGitHub();
  return { ...workspace({ github }), github };
}

const idle = async (): Promise<AgentOutcome> => ({ ok: true, denied: [], commands: [] });

test('a run opens an issue, closes it at the end without free text, and is no spec', async () => {
  const w = setup();
  w.store.createSpec({ title: 'Login', column: 'spec' });
  let release: ((outcome: AgentOutcome) => void) | undefined;
  const controller = new RunController(w.runtime.context, () => new Promise<AgentOutcome>((resolve) => (release = resolve)));
  const run = controller.start();
  await until(() => release !== undefined);
  assert.deepEqual(states(w.github), [[run.id, 'open', 'running']]);
  release!({ ok: false, reason: 'ENOENT /Users/someone/secret', denied: [], commands: [] });
  await controller.idle();
  assert.deepEqual(states(w.github), [[run.id, 'closed', 'finished']]);
  const [issue] = runIssues(w.github);
  assert.ok(!issue!.body.includes('/Users/someone'));
  assert.equal(parseRunBody(issue!.body)!.use.agentRuns, 1);

  // Also with the spec label by somebody's hand, it is never imported.
  issue!.labels.push('spec');
  issue!.state = 'open';
  await syncAll(w.store, w.github);
  const other = workspace({ github: w.github });
  await syncAll(other.store, w.github);
  assert.deepEqual(other.store.allSpecs().map((spec) => spec.title), ['Login']);
});

test('a post of the run that fails is one Activity entry each time, with the public message', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const later = 'The run is not recorded on GitHub yet and is tried again at the next sync.';
  const cases: Array<[string, (w: ReturnType<typeof setup>) => void, string]> = [
    [
      'unreachable',
      (w) => (w.github.unreachable = true),
      `GitHub could not be reached. The connection failed or GitHub did not respond. ${later} It is not known whether anything changed. Check your network connection and try again.`,
    ],
    [
      'refused',
      (w) =>
        (w.github.createIssue = async () => {
          throw new Error('gh issue create failed: HTTP 422 marker-7f3a');
        }),
      `The request was refused. GitHub did not accept the request. ${later} It is not known whether anything changed. Check what you asked for and try again.`,
    ],
    [
      'an error of this machine',
      // A directory where the lock file belongs.
      (w) => mkdirSync(join(w.store.dir, LOCK_FILE)),
      `Something went wrong. An unexpected error occurred. ${later} It is not known whether anything changed. Try again, and check the server log if it happens again.`,
    ],
  ];
  for (const [name, fail, shown] of cases) {
    const w = setup();
    fail(w);
    const controller = new RunController(w.runtime.context, idle);
    controller.start();
    await controller.idle();
    // At the start and at the end of the run.
    const lines = w.store.activity().filter((entry) => entry.message.includes(later));
    assert.deepEqual(lines.map((entry) => [entry.agent, entry.message]), [['run', shown], ['run', shown]], name);
    assert.ok(w.store.activity().every((entry) => !entry.message.includes('marker-7f3a')), name);
  }
});

test('a post of the run while another process posts is a refused request', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const w = setup();
  writeFileSync(join(w.store.dir, LOCK_FILE), `${process.pid} other`);
  // Every look at the clock is a second later, so that the wait for the lock ends soon.
  const real = Date.now;
  let passed = 0;
  t.mock.method(Date, 'now', () => real() + (passed += 1000));
  const controller = new RunController(w.runtime.context, idle);
  controller.start();
  await controller.idle();
  const shown =
    'The request was refused. Another process is posting steps. The run is not recorded on GitHub yet and is tried again at the next sync. Nothing was changed. Check what you asked for and try again.';
  const lines = w.store.activity().filter((entry) => entry.message.includes('posting steps'));
  assert.deepEqual(lines.map((entry) => [entry.agent, entry.message]), [['run', shown], ['run', shown]]);
});

test('old run records are never posted, also after the post of a new run failed', async () => {
  const first = setup();
  const dir = first.store.projectDir;
  const { outbox: _a, ...finished } = record({ id: 'old-done' });
  const { outbox: _b, host: _c, pid: _d, ...unfinished } = running({ id: 'old-cut' });
  const { id: _e, outbox: _f, ...nameless } = record();
  for (const [name, content] of Object.entries({ 'old-done': finished, 'old-cut': unfinished, nameless })) {
    writeFileSync(join(dir, '.agent-mut', 'runs', `${name}.json`), JSON.stringify(content));
  }
  const w = workspace({ github: first.github, dir });
  await syncAll(w.store, first.github);
  first.github.unreachable = true;
  const controller = new RunController(w.runtime.context, idle);
  const run = controller.start();
  await controller.idle();
  assert.equal(w.store.getRun(run.id)!.status, 'finished');
  first.github.unreachable = false;
  await syncAll(w.store, first.github);
  await syncAll(w.store, first.github);
  assert.deepEqual(states(first.github), [[run.id, 'closed', 'finished']]);
});

test('a lost reply, a failed close or an issue closed meanwhile still gives one closed issue', async () => {
  for (const failure of ['lost reply', 'failed close', 'closed meanwhile']) {
    const w = setup();
    w.store.saveRun(record());
    const setState = w.github.setState.bind(w.github);
    if (failure === 'failed close') {
      w.github.setState = async () => {
        throw new GitHubUnreachableError('down');
      };
    } else w.github.loseReplyAt = w.github.counts.writes + 1;
    assert.ok((await flushOutbox(w.store, w.github)).problem, failure);
    if (failure === 'closed meanwhile') runIssues(w.github)[0]!.state = 'closed';
    w.github.setState = setState;
    w.github.loseReplyAt = 0;
    assert.equal((await flushOutbox(w.store, w.github)).problem, undefined, failure);
    await flushOutbox(w.store, w.github);
    assert.deepEqual(states(w.github), [['r1', 'closed', 'finished']], failure);
  }
});

test('the run issues are read across all pages', async () => {
  const page = (number: number) => [{ number, title: 'run', body: '', labels: [{ name: RUN_LABEL }], state: 'closed', user: { login: 'alice' } }];
  const calls: string[][] = [];
  const gh = createGitHub('owner/project', tempProject(), async (_command, args) => {
    calls.push(args);
    return { code: 0, stdout: JSON.stringify([page(1), page(2)]), stderr: '' };
  });
  assert.deepEqual((await gh.listLabelled(RUN_LABEL)).map((issue) => issue.number), [1, 2]);
  assert.ok(calls[0]!.includes('--paginate'));
});

test('a record over the limit is truncated on GitHub, closed, seen to end, and stays complete here', async () => {
  const w = setup();
  const steps = Array.from({ length: 3000 }, () => ({ time: AT, spec: 's1', message: 'moved' }));
  const other = workspace({ github: w.github });
  w.store.saveRun(running({ steps }));
  await flushOutbox(w.store, w.github);
  const [issue] = runIssues(w.github);
  assert.ok(issue!.body.length <= BODY_LIMIT);
  assert.equal(parseRunBody(issue!.body)!.truncated, true);
  await refreshRuns(other.store, w.github);
  assert.match(describeRun(undefined, other.store), new RegExp(`a run is active on ${hostname().replace(/\./g, '\\.')}, started 2026-01-01 10:00:00 UTC`));

  w.store.saveRun(record({ steps }));
  await flushOutbox(w.store, w.github);
  assert.deepEqual(states(w.github), [['r1', 'closed', 'finished']]);
  await refreshRuns(other.store, w.github);
  assert.doesNotMatch(describeRun(undefined, other.store), /a run is active/);
  assert.equal(w.store.readRun('r1')!.steps.length, 3000);
});

test('a run start closes the dead runs of this host only, and never a finished one as interrupted', async () => {
  const w = setup();
  const dead = deadPid();
  w.store.saveRun(running({ id: 'dead', pid: dead }));
  w.store.saveRun(running({ id: 'live' }));
  w.store.saveRun(running({ id: 'far', pid: dead, host: 'elsewhere' }));
  w.store.saveRun(running({ id: 'done', pid: dead }));
  await flushOutbox(w.store, w.github);
  w.store.saveRun(record({ id: 'done', pid: dead }));
  // Another workspace of this host has no local record of them.
  const other = workspace({ github: w.github });
  await flushOutbox(other.store, w.github, { closeDead: true });
  const byId = () => Object.fromEntries(states(w.github).map(([id, ...rest]) => [id, rest.join(' ')]));
  assert.deepEqual(byId(), { dead: 'closed interrupted', live: 'open running', far: 'open running', done: 'closed interrupted' });
  // The workspace that has the record of the finished one corrects it.
  await flushOutbox(w.store, w.github);
  assert.equal(byId().done, 'closed finished');
});

test('the workspace that ran them posts the final state before cleaning up', async () => {
  const w = setup();
  const dead = deadPid();
  w.store.saveRun(running({ id: 'dead', pid: dead }));
  w.store.saveRun(running({ id: 'done', pid: dead }));
  await flushOutbox(w.store, w.github);
  w.store.saveRun(record({ id: 'done', pid: dead }));
  const controller = new RunController(w.runtime.context, idle);
  const run = controller.start();
  await controller.idle();
  assert.deepEqual(
    Object.fromEntries(states(w.github).map(([id, ...rest]) => [id, rest.join(' ')])),
    { dead: 'closed interrupted', done: 'closed finished', [run.id]: 'closed finished' },
  );
});

test('a sync shows a run of another workspace as active, and then as ended', async () => {
  const w = setup();
  const other = workspace({ github: w.github });
  w.store.saveRun(running());
  await syncAll(w.store, w.github);
  await syncAll(other.store, w.github);
  assert.match(describeRun(undefined, other.store), /a run is active on /);

  w.store.saveRun(record());
  await syncAll(w.store, w.github);
  await syncAll(other.store, w.github);
  assert.doesNotMatch(describeRun(undefined, other.store), /a run is active/);
});

test('a sync adds no item to the Project for a run issue', async () => {
  const w = setup();
  await connectProject(w.store, w.github);
  const spec = w.store.createSpec({ title: 'Login', column: 'build' });
  w.store.saveRun(running());
  await syncAll(w.store, w.github);
  await syncAll(w.store, w.github);
  assert.equal(runIssues(w.github).length, 1);
  assert.deepEqual(w.github.projects.get(1)!.items.map((item) => item.issue), [w.store.getSpec(spec.id)!.issue]);
});

test('a usage record of a spec with no issue goes on the run issue and counts once elsewhere', async () => {
  const w = setup();
  const spec = w.store.createSpec({ title: 'Loop' });
  w.store.saveRun(running());
  w.store.addUsage(spec.id, { modelRuns: 2 }, { run: 'r1' });
  await flushOutbox(w.store, w.github);
  await flushOutbox(w.store, w.github);
  const other = workspace({ github: w.github });
  await refreshSteps(other.store, w.github);
  await refreshSteps(other.store, w.github);
  assert.equal(other.store.usage('run:r1').modelRuns, 2);
  await refreshSteps(w.store, w.github);
  assert.equal(w.store.usage(spec.id).modelRuns, 2);
});

test('a budget stop before a step of a run is recorded with the run and posted on its issue', async () => {
  const w = setup();
  const spec = w.store.createSpec({ title: 'Login', column: 'spec' });
  // Outside a run: with no spec issue, this one stays here.
  w.store.addUsage(spec.id, { attempts: 3 });
  const controller = new RunController(w.runtime.context, (id, agentRun) => runColumnAgentOutcome(w.runtime.context, id, agentRun));
  const run = controller.start();
  await controller.idle();
  await flushOutbox(w.store, w.github);
  const usage = w.github.remoteComments.flatMap((comment) => parseStepComment(comment.body) ?? []).filter((posted) => posted.kind === 'usage');
  assert.deepEqual(usage.map((posted) => [posted.run, posted.stopped]), [[run.id, 'spec: attempts 3/3']]);
  const other = workspace({ github: w.github });
  await refreshSteps(other.store, w.github);
  assert.equal(other.store.usage(`run:${run.id}`).stoppedBy, 'spec: attempts 3/3');
});

test('a step of a spec with no issue goes on the run issue and counts once elsewhere', async () => {
  const w = setup();
  const spec = w.store.createSpec({ title: 'Loop' });
  w.store.saveRun(running());
  const step: StepEntry = { kind: 'step', id: 'x', outbox: true, time: AT, ended: AT, seconds: 1, spec: spec.id, title: 'Loop', column: 'plan', agent: 'planner', harness: 'claude', run: 'r1', attempt: 1, outcome: 'done', modelCalls: 1 };
  w.store.appendStep(step);
  await flushOutbox(w.store, w.github);
  await flushOutbox(w.store, w.github);
  const posted = w.github.remoteComments.filter((comment) => parseStepComment(comment.body));
  assert.deepEqual(posted.map((comment) => comment.number), [runIssues(w.github)[0]!.number]);
  assert.equal(parseStepComment(posted[0]!.body)!.issue, undefined);
  const other = workspace({ github: w.github });
  await refreshSteps(other.store, w.github);
  await refreshSteps(other.store, w.github);
  assert.deepEqual(other.store.steps().map((entry) => entry.kind === 'step' && [entry.id, entry.spec]), [['x', 'run:r1']]);
  assert.equal(w.store.steps().length, 1);
});
