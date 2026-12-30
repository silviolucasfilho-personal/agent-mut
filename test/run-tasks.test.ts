import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { RENEW_MS } from '../src/agents/run-tasks.ts';
import { RunController } from '../src/agents/run.ts';
import type { WorkRequest, WorkResult } from '../src/agents/llm.ts';
import { delegate, openTasks } from '../src/agents/session-tasks.ts';
import { Bus, LeaseLostError } from '../src/bus/bus.ts';
import { readBudgets } from '../src/core/flow.ts';
import type { StepEntry } from '../src/core/ledger.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, settle, tempProject, workspace } from './helpers.ts';

const MINUTE = 60_000;
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A project with one commit on `main`, pushed to a bare repository that stands in for GitHub. */
function project(): string {
  const origin = tempProject();
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const dir = tempProject();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'dev@example.com');
  git(dir, 'config', 'user.name', 'Dev');
  writeFileSync(join(dir, '.gitignore'), '.agent-mut/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}

const ANSWER: WorkResult = { answer: { result: 'Two risks.', summary: 'Listed.' }, denied: [] };

async function setup() {
  const github = new FakeGitHub();
  const llm = new FakeLlm();
  llm.worker = () => ANSWER;
  const { store, runtime } = workspace({ github, llm, dir: project() });
  const helper = { name: 'helper', description: 'Helps.', instructions: 'Help well.', tools: [], dirty: true };
  store.saveAgent(helper);
  // In the closing column, so that the run leaves the card alone.
  const id = store.createSpec({ title: 'Login', column: 'done', body: 'Spec text.' }).id;
  await syncAll(store, github);
  const issue = store.getSpec(id)!.issue!;
  const session = (peer: string) => ({ ...runtime.context, bus: new Bus({ github, dir: tempProject(), id: peer, harness: 'codex', host: 'host', clock: () => github.now() }) });
  const runner = session('p-run');
  const controller = new RunController(runner, async () => assert.fail('no column agent has work'));
  const run = async () => {
    controller.start();
    await controller.idle();
    return controller.current!;
  };
  const asker = session('p-asker');
  const tasks = async () => (await asker.bus.delegations()).tasks;
  const steps = () => store.steps().filter((entry): entry is StepEntry => entry.kind === 'step');
  const written = () => JSON.stringify([github.issues, github.comments, github.remoteComments]);
  return { github, llm, store, helper, id, issue, session, runner, asker, run, controller, tasks, steps, written };
}

test('a run does the tasks of its agent and sends each result to its asker', async () => {
  const s = await setup();
  const { task } = await delegate(s.asker, { request: 'List the risks.', agent: 'helper', spec: `#${s.issue}` });
  // Asked by the run's own peer: its result still reaches it.
  await delegate(s.runner, { request: 'Name it.', agent: 'helper' });
  const run = await s.run();

  assert.equal(s.llm.workRequests.length, 2);
  const [withSpec, without] = s.llm.workRequests as [WorkRequest, WorkRequest];
  assert.equal(withSpec.tools, 'read');
  assert.equal(withSpec.traceTools, undefined);
  assert.match(withSpec.system, /Help well\./);
  assert.match(withSpec.prompt, /<request>\nList the risks\.\n<\/request>/);
  assert.match(withSpec.prompt, /<spec issue="#\d+" title="Login">\nSpec text\.\n<\/spec>/);
  assert.match(without.prompt, /Name it\./);
  assert.equal(without.prompt.includes('<spec'), false);

  const [message] = await s.asker.bus.inbox();
  assert.match(message!.body, /is done: Listed\.\n\nTwo risks\./);
  assert.equal((await s.runner.bus.inbox()).length, 1);
  assert.deepEqual((await s.tasks()).map((t) => [t.done, t.holder]), [[true, undefined], [true, undefined]]);

  const step = s.steps().find((entry) => entry.delegated === task)!;
  assert.deepEqual([step.agent, step.column, step.harness, step.peer, step.host, step.outcome, step.run], ['helper', 'delegated', 'claude', 'p-run', 'host', 'done', run.id]);
  assert.deepEqual([step.modelCalls, step.used?.modelRuns, step.used?.attempts, step.tokens, step.cost], [1, 1, 0, undefined, undefined]);
  assert.equal(s.store.usage(s.id).modelRuns, 1);
  assert.deepEqual([run.use.agentRuns, run.use.modelRuns, run.specs], [2, 2, []]);
  assert.equal(s.store.getSpec(s.id)!.column, 'done');
  assert.equal(s.github.pullRequests.length, 0);
});

test('a session can delegate while a run of the same process does a task', async () => {
  const s = await setup();
  const { task } = await delegate(s.asker, { request: 'Do.', agent: 'helper' });
  const more: string[] = [];
  s.llm.work = async () => {
    // The run claims with the bus of this session.
    assert.deepEqual((await s.tasks())[0]!.holder, { peer: 'p-run', live: true });
    more.push((await delegate(s.runner, { request: 'More.', harness: 'codex' })).task);
    return ANSWER;
  };
  await s.run();
  assert.deepEqual((await s.tasks()).map((t) => [t.id, t.done]), [[task, true], [more[0], false]]);
});

test('a harness without tools opens no checkout', async () => {
  const s = await setup();
  s.store.saveAgent({ ...s.helper, harness: 'pi' });
  s.runner.lookup = () => true;
  const { task } = await delegate(s.asker, { request: 'Do.', agent: 'helper' });
  let checkout: boolean | undefined;
  s.llm.json = async () => {
    checkout = existsSync(join(s.store.projectDir, '.agent-mut', 'worktrees', `task-${task}`));
    return ANSWER.answer;
  };
  await s.run();
  assert.equal(checkout, false);
  assert.equal((await s.tasks())[0]!.done, true);
});

test('a run leaves a task for a missing or external agent, and one that another worker holds', async () => {
  const s = await setup();
  await s.asker.bus.delegate({ text: 'Nobody here.', toAgent: 'nobody' });
  const { task: held } = await delegate(s.asker, { request: 'Held.', agent: 'helper' });
  const other = s.session('p-other').bus;
  await other.take((await other.delegations()).issue, undefined, held);
  s.store.saveAgent({ ...s.helper, name: 'later' });
  await delegate(s.asker, { request: 'External by now.', agent: 'later' });
  s.store.saveAgent({ ...s.helper, name: 'later', external: true });
  await s.run();
  assert.equal(s.llm.workRequests.length, 0);
  assert.deepEqual((await s.tasks()).map((t) => t.done), [false, false, false]);
});

test('a run starts no switched-off agent for a task, also one switched off after the claim', async () => {
  const s = await setup();
  await delegate(s.asker, { request: 'Do.', agent: 'helper', spec: `#${s.issue}` });
  s.store.saveAgent({ ...s.helper, active: false });
  await s.run();
  assert.equal(s.llm.workRequests.length, 0);

  s.store.saveAgent(s.helper);
  // The linked spec is read between the claim and the start.
  const read = s.github.getIssue.bind(s.github);
  let claimed = false;
  s.github.getIssue = async (number) => {
    if (number === s.issue && (await s.tasks())[0]!.holder) {
      claimed = true;
      s.store.saveAgent({ ...s.helper, active: false });
    }
    return read(number);
  };
  const run = await s.run();
  assert.equal(claimed, true);
  assert.equal(s.llm.workRequests.length, 0);
  assert.deepEqual((await s.tasks()).map((t) => [t.done, t.holder]), [[false, undefined]]);
  assert.deepEqual([run.use.agentRuns, s.steps().length], [0, 0]);
});

test('the budget of the linked spec and of the run keep a task from starting', async () => {
  const s = await setup();
  s.store.setFlow({ ...s.store.flow, budgets: readBudgets({ spec: { modelRuns: 1 }, run: { modelRuns: 1 } }) }, { dirty: true });
  s.store.addUsage(s.id, { modelRuns: 1 });
  await delegate(s.asker, { request: 'Over the spec budget.', agent: 'helper', spec: `#${s.issue}` });
  await delegate(s.asker, { request: 'First.', agent: 'helper' });
  await delegate(s.asker, { request: 'Over the run budget.', agent: 'helper' });
  const run = await s.run();
  assert.equal(s.llm.workRequests.length, 1);
  assert.deepEqual((await s.tasks()).map((t) => [t.done, t.holder]), [[false, undefined], [true, undefined], [false, undefined]]);
  assert.ok(run.steps.some((step) => /budget reached, spec: model runs 1\/1/.test(step.message)));
});

test('the budget of the run stops the agent of a task', { timeout: 30_000 }, async () => {
  const s = await setup();
  s.store.setFlow({ ...s.store.flow, budgets: readBudgets({ run: { modelRuns: 1 } }) }, { dirty: true });
  const { task } = await delegate(s.asker, { request: 'Slow.', agent: 'helper' });
  // Works until it is stopped: the run's own timer sees that its one model run is used.
  s.llm.work = (request) =>
    new Promise((_resolve, reject) => {
      const abort = (): void => reject(new Error('aborted'));
      if (request.signal!.aborted) abort();
      else request.signal!.addEventListener('abort', abort);
    });
  await s.run();
  assert.deepEqual((await s.tasks()).map((t) => [t.done, t.holder]), [[false, undefined]]);
  assert.deepEqual(s.steps().map((entry) => [entry.delegated, entry.outcome]), [[task, 'budget-stopped']]);
});

test('a delegation marker with an id that delegate does not make is ignored', async () => {
  const s = await setup();
  await delegate(s.asker, { request: 'Do.', agent: 'helper' });
  const comment = s.github.remoteComments.find((c) => c.body.includes('"delegation"'))!;
  const made = comment.body;
  const forged = 'x/../../../../evil';
  comment.body = made.replace(/"id":"d-[0-9a-f]{12}"/, `"id":"${forged}"`).replace('"toAgent":"helper"', '"toHarness":"codex"');
  await s.github.createComment(comment.number, made.replace(/"id":"d-[0-9a-f]{12}"/, `"id":"${forged}"`));
  const worktrees = () => git(s.store.projectDir, 'worktree', 'list');
  const before = worktrees();
  await s.run();
  assert.equal(s.llm.workRequests.length, 0);
  assert.deepEqual(await openTasks(s.session('p-codex')), []);
  assert.equal(worktrees(), before);
  assert.equal(existsSync(join(s.store.projectDir, '..', 'evil')), false);
  assert.equal(s.github.remoteComments.some((c) => c.body.includes('"claim"')), false);
});

test('two tasks of one spec in a parallel run do not pass its budget', async () => {
  const s = await setup();
  s.store.setFlow({ ...s.store.flow, budgets: readBudgets({ spec: { modelRuns: 1 } }) }, { dirty: true });
  await delegate(s.asker, { request: 'First.', agent: 'helper', spec: `#${s.issue}` });
  await delegate(s.asker, { request: 'Second.', agent: 'helper', spec: `#${s.issue}` });
  s.controller.start({ maxParallelBuilds: 2 });
  await s.controller.idle();
  assert.equal(s.llm.workRequests.length, 1);
  assert.deepEqual((await s.tasks()).map((t) => [t.done, t.holder]), [[true, undefined], [false, undefined]]);
  assert.equal(s.store.usage(s.id).modelRuns, 1);
});

test('the time budget of the linked spec stops the agent of a task', { timeout: 30_000 }, async () => {
  const s = await setup();
  s.store.setFlow({ ...s.store.flow, budgets: readBudgets({ spec: { minutes: 1 } }) }, { dirty: true });
  s.store.addUsage(s.id, { seconds: 59 });
  const { task } = await delegate(s.asker, { request: 'Slow.', agent: 'helper', spec: `#${s.issue}` });
  s.llm.work = (request) =>
    new Promise((_resolve, reject) => {
      const abort = (): void => reject(new Error('aborted'));
      if (request.signal!.aborted) abort();
      else request.signal!.addEventListener('abort', abort);
    });
  const run = await s.run();
  assert.deepEqual((await s.tasks()).map((t) => [t.done, t.holder]), [[false, undefined]]);
  assert.deepEqual(s.steps().map((entry) => [entry.delegated, entry.outcome]), [[task, 'budget-stopped']]);
  assert.ok(run.steps.some((step) => /budget reached, spec: time 1\/1 minutes/.test(step.message)));
  assert.equal(s.store.getSpec(s.id)!.humanNeeded, undefined);
});

test('a task that no harness of the list can run is recorded as a failed step', async () => {
  const s = await setup();
  s.store.saveAgent({ ...s.helper, fallbacks: ['agy'] });
  s.runner.lookup = () => false;
  const { task } = await delegate(s.asker, { request: 'Do.', agent: 'helper' });
  const run = await s.run();
  assert.equal(s.llm.workRequests.length, 0);
  assert.deepEqual((await s.tasks()).map((t) => [t.done, t.holder]), [[false, undefined]]);
  const [step] = s.steps();
  assert.deepEqual([step!.delegated, step!.outcome, step!.harness, step!.used?.modelRuns], [task, 'failed', 'agy', 0]);
  assert.ok(run.steps.some((entry) => /No harness of the list can run\. Claude Code.*Google Antigravity/.test(entry.message)));
  const shown =
    'The model request failed. No harness of the list can run. Claude Code is not installed: the `claude` program was not found on the PATH. Google Antigravity is not installed: the `agy` program was not found on the PATH. It is not known whether anything changed. Run agent-mut doctor to check that the model is set up, then try again.';
  assert.deepEqual(run.steps.filter((entry) => entry.message.includes('No harness')).map((entry) => entry.message), [shown]);
  assert.equal(s.store.activity().filter((entry) => entry.message.endsWith(shown)).length, 1);
  assert.equal(run.use.agentRuns, 0);
  // The plain reason of agent-mut stays in the step record too.
  assert.ok(step!.reason!.startsWith('The model request failed. No harness of the list can run.'));
});

test('a failed agent releases the task, which only a later run takes again', async () => {
  const s = await setup();
  const { task } = await delegate(s.asker, { request: 'Do.', agent: 'helper' });
  s.llm.worker = () => {
    throw new Error('SECRET-FAILURE');
  };
  await s.run();
  assert.equal(s.llm.workRequests.length, 1);
  assert.deepEqual((await s.tasks()).map((t) => [t.done, t.holder]), [[false, undefined]]);
  assert.deepEqual(s.steps().map((entry) => [entry.delegated, entry.outcome]), [[task, 'failed']]);
  assert.equal(s.written().includes('SECRET-FAILURE'), false);
  assert.equal(s.steps()[0]!.reason, 'A delegated task failed. An unexpected error occurred, and its details are in the server log. It is not known whether anything changed. Try again, and check the server log if it happens again.');
  assert.ok(s.store.activity().every((entry) => !entry.message.includes('SECRET-FAILURE')));

  s.llm.worker = () => ANSWER;
  await s.run();
  assert.equal((await s.tasks())[0]!.done, true);
});

/** The Activity lines of the run that hold `text`. */
const runLines = (s: Awaited<ReturnType<typeof setup>>, text: string): string[] =>
  s.store.activity().filter((entry) => entry.agent === 'run' && entry.message.includes(text)).map((entry) => entry.message);

test('an empty result of a task is one Activity entry with the public message', async (t: TestContext) => {
  t.mock.method(process.stderr, 'write', () => true);
  const s = await setup();
  await delegate(s.asker, { request: 'Do.', agent: 'helper' });
  s.llm.worker = () => ({ answer: { result: '', summary: '' }, denied: [] });
  const run = await s.run();
  const shown = 'The model gave no usable answer. Its answer was empty or could not be read. It is not known whether anything changed. Try again, or ask in other words.';
  assert.deepEqual(runLines(s, 'usable answer'), [`${run.id}: ${shown}`]);
  assert.deepEqual((await s.tasks()).map((task) => [task.done, task.holder]), [[false, undefined]]);
});

test('a task whose claim is lost is one Activity entry with the sentence of the bus', async (t: TestContext) => {
  t.mock.method(process.stderr, 'write', () => true);
  const s = await setup();
  await delegate(s.asker, { request: 'Do.', agent: 'helper' });
  s.runner.bus.renewClaim = async () => {
    throw new LeaseLostError('the claim of #2 was lost: it lapsed or was released');
  };
  const run = await s.run();
  const shown = 'The result of a delegated task could not be sent. The claim of #2 was lost: it lapsed or was released. It is not known whether anything changed. Try again, and check the server log if it happens again.';
  assert.deepEqual(runLines(s, 'was lost'), [`${run.id}: ${shown}`]);
  assert.equal((await s.tasks())[0]!.done, false);
  assert.deepEqual(s.steps().map((entry) => [entry.outcome, entry.reason]), [['failed', shown]]);
});

type Setup = Awaited<ReturnType<typeof setup>>;
const MARKER = 'marker-9c1e';
const boom = async (): Promise<never> => {
  throw new Error(MARKER);
};

/** Each failure of a delegated task: what its Activity entry starts with, and how it is brought about. */
const FAILING: Array<[string, string, (s: Setup, t: TestContext) => void]> = [
  ['claim', 'A delegated task could not be claimed.', (s) => void (s.runner.bus.take = boom)],
  [
    'renewal',
    'The claim of a delegated task could not be renewed.',
    (s, t) => {
      const renew = s.runner.bus.renewClaim.bind(s.runner.bus);
      let failed = false;
      s.runner.bus.renewClaim = async (...args) => {
        if (failed) return renew(...args);
        failed = true;
        return boom();
      };
      t.mock.timers.enable({ apis: ['setInterval'] });
      s.llm.work = async () => {
        t.mock.timers.tick(RENEW_MS);
        await settle();
        return ANSWER;
      };
    },
  ],
  ['release', 'The claim of a delegated task could not be released.', (s) => void (s.runner.bus.releaseClaim = boom)],
  [
    'step record',
    'The step of a delegated task could not be recorded.',
    (s) => {
      const append = s.store.appendStep.bind(s.store);
      s.store.appendStep = (entry) => {
        if ('delegated' in entry && entry.delegated) throw new Error(MARKER);
        return append(entry);
      };
    },
  ],
  ['result sending', 'The result of a delegated task could not be sent.', (s) => void (s.runner.bus.finishDelegation = boom)],
];

for (const [name, what, breakIt] of FAILING) {
  test(`a failed ${name} of a task is one Activity entry, and its raw error goes to the server log only`, async (t: TestContext) => {
    const serverLog: string[] = [];
    t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
    const s = await setup();
    const { task } = await delegate(s.asker, { request: 'Do.', agent: 'helper' });
    breakIt(s, t);
    await s.run();

    const entries = s.store.activity().filter((entry) => entry.message.includes(what));
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.message.includes(task), false);
    assert.ok(s.store.activity().every((entry) => !entry.message.includes(MARKER)));
    // The step records and the run reports.
    assert.equal(JSON.stringify([s.store.steps(), s.store.runs()]).includes(MARKER), false);
    assert.equal(s.written().includes(MARKER), false);
    const logged = serverLog.filter((line) => line.includes(MARKER));
    assert.equal(logged.length, 1);
    assert.ok(logged[0]!.includes(task));
  });
}

test('a task stopped with its run keeps its own words, and the error goes to the server log only', async (t: TestContext) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const s = await setup();
  const { task } = await delegate(s.asker, { request: 'Slow.', agent: 'helper' });
  let working!: () => void;
  const started = new Promise<void>((resolve) => (working = resolve));
  s.llm.work = (request) =>
    new Promise((_resolve, reject) => {
      request.signal!.addEventListener('abort', () => reject(new Error('marker-7f3a')));
      working();
    });
  const run = s.controller.start();
  await started;
  await s.controller.stop();
  const shown = 'The delegated task was not finished. The run was stopped. It is not known whether anything changed. The task can be taken again.';
  // One text in the step record and in Activity, without the id of the task.
  assert.deepEqual(runLines(s, 'was stopped'), [`${run.id}: ${shown}`]);
  assert.equal(shown.includes(task), false);
  assert.deepEqual(s.steps().map((entry) => [entry.outcome, entry.reason]), [['failed', shown]]);
  assert.ok(s.store.activity().every((entry) => !entry.message.includes('marker-7f3a')));
  assert.ok(serverLog.some((line) => line.includes('marker-7f3a')));
  assert.deepEqual((await s.tasks()).map((one) => [one.done, one.holder]), [[false, undefined]]);
});

test('a claim that a renewal finds lost is the reason of the failed step, not the error of the abort', async (t: TestContext) => {
  t.mock.method(process.stderr, 'write', () => true);
  const s = await setup();
  await delegate(s.asker, { request: 'Do.', agent: 'helper' });
  s.runner.bus.renewClaim = async () => {
    throw new LeaseLostError('the claim of #2 was lost: it lapsed or was released');
  };
  t.mock.timers.enable({ apis: ['setInterval'] });
  s.llm.work = (request) =>
    new Promise((_resolve, reject) => {
      request.signal!.addEventListener('abort', () => reject(new Error('aborted')));
      t.mock.timers.tick(RENEW_MS);
    });
  const run = await s.run();
  const shown = 'A delegated task failed. The claim of #2 was lost: it lapsed or was released. It is not known whether anything changed. Try again, and check the server log if it happens again.';
  assert.deepEqual(s.steps().map((entry) => [entry.outcome, entry.reason]), [['failed', shown]]);
  assert.deepEqual(run.steps.filter((entry) => entry.message.startsWith('A delegated task failed.')).map((entry) => entry.message), [shown]);
});

test('a step of a task that cannot be posted leaves its raw error in the server log only', async (t: TestContext) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const s = await setup();
  await delegate(s.asker, { request: 'Do.', agent: 'helper' });
  const create = s.github.createComment.bind(s.github);
  s.github.createComment = async (number, body) => {
    if (body.startsWith('<!-- agent-mut:step ')) throw new Error(MARKER);
    return create(number, body);
  };
  await s.run();

  assert.equal(s.store.activity().filter((entry) => entry.message.startsWith('a step is not posted yet')).length, 1);
  assert.ok(s.store.activity().every((entry) => !entry.message.includes(MARKER)));
  assert.equal(JSON.stringify(s.store.runs()).includes(MARKER), false);
  assert.ok(serverLog.some((line) => line.includes(MARKER)));
});

test('the claim is renewed while the agent works', async (t: TestContext) => {
  const s = await setup();
  await delegate(s.asker, { request: 'Do.', agent: 'helper' });
  t.mock.timers.enable({ apis: ['setInterval'] });
  let holder: unknown;
  s.llm.work = async () => {
    // 40 minutes in all, more than the 30 that a claim lasts without renewal.
    for (let n = 0; n < 2; n++) {
      s.github.advance(20 * MINUTE);
      t.mock.timers.tick(RENEW_MS);
      await settle();
    }
    holder = (await s.tasks())[0]!.holder;
    return ANSWER;
  };
  await s.run();
  assert.deepEqual(holder, { peer: 'p-run', live: true });
  assert.equal((await s.tasks())[0]!.done, true);
});
