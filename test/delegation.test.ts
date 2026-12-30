import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { delegate, giveUpTask, handInTask, openTasks, takeTask } from '../src/agents/session-tasks.ts';
import { Bus, MAX_BODY } from '../src/bus/bus.ts';
import { DEFAULT_STEPS_FILTER, buildStepsView } from '../src/core/stepsView.ts';
import { Store } from '../src/core/store.ts';
import { refreshSteps } from '../src/github/step-cache.ts';
import { syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { createTools } from '../src/mcp/tools.ts';
import { FakeGitHub, FakeLlm, tempProject, workspace } from './helpers.ts';

const MINUTE = 60_000;

async function setup() {
  const github = new FakeGitHub();
  const { store, runtime } = workspace({ github });
  const agent = { description: 'Helps.', instructions: 'Help.', tools: [], dirty: true };
  store.saveAgent({ ...agent, name: 'helper' });
  store.saveAgent({ ...agent, name: 'outside', external: true });
  const id = store.createSpec({ title: 'Login', column: 'plan', body: 'Spec text.' }).id;
  await syncAll(store, github);
  const issue = store.getSpec(id)!.issue!;
  const session = (peer: string, harness = 'codex') => ({ ...runtime.context, bus: new Bus({ github, dir: tempProject(), id: peer, harness, host: 'host', clock: () => github.now() }) });
  const written = () => JSON.stringify([github.issues, github.remoteComments]);
  return { github, store, id, issue, session, written, asker: session('p-asker', 'claude-code') };
}

const report = { summary: 'Done.' };

test('delegate takes exactly one address, refuses an external agent and posts only the request', async () => {
  const s = await setup();
  await assert.rejects(delegate(s.asker, { request: 'Do.' }), /exactly one/);
  await assert.rejects(delegate(s.asker, { request: 'Do.', agent: 'helper', harness: 'codex' }), /exactly one/);
  await assert.rejects(delegate(s.asker, { request: 'Do.', agent: 'outside' }), /external.*delegate to a harness/);
  await assert.rejects(delegate(s.asker, { request: 'Do.', agent: 'nobody' }), /no agent/);
  await assert.rejects(delegate(s.asker, { request: 'Do.', harness: 'nothing' }), /no harness/);
  await assert.rejects(delegate(s.asker, { request: 'Do.', harness: 'anthropic-api' }), /No session runs on/);
  await assert.rejects(delegate(s.asker, { request: ' ', harness: 'codex' }), /empty/);
  await assert.rejects(delegate(s.asker, { request: 'x'.repeat(MAX_BODY + 1), harness: 'codex' }), /at most/);
  assert.equal(s.github.remoteComments.some((c) => c.body.includes('"delegation"')), false);

  const { task } = await delegate(s.asker, { request: 'List the risks.', agent: 'helper', spec: `#${s.issue}` });
  const [stored] = (await s.session('p-other').bus.delegations()).tasks;
  assert.deepEqual(stored, { id: task, from: 'p-asker', toAgent: 'helper', spec: s.issue, text: 'List the risks.', done: false });
  // A task for an agent is not offered to a session.
  assert.deepEqual(await openTasks(s.session('p-one')), []);
  await assert.rejects(takeTask(s.session('p-one'), task), /for the agent helper/);
});

test('a task for a switched-off agent is refused and nothing is written', async () => {
  const s = await setup();
  s.store.saveAgent({ ...s.store.getAgent('helper')!, active: false });
  const before = s.written();

  await assert.rejects(delegate(s.asker, { request: 'List the risks.', agent: 'helper', spec: `#${s.issue}` }), {
    message: 'The request was refused. The agent "helper" is switched off. Switch it on first, with the action agent.switch. Nothing was changed. Check what you asked for and try again.',
  });
  assert.equal(s.written(), before);
  assert.deepEqual((await s.session('p-other').bus.delegations()).tasks, []);

  const { active: _active, ...helper } = s.store.getAgent('helper')!;
  s.store.saveAgent(helper);
  await delegate(s.asker, { request: 'List the risks.', agent: 'helper' });
  assert.equal((await s.session('p-other').bus.delegations()).tasks.length, 1);
});

test('one session holds a task: a second claim is refused, after give_up or expiry it is free again', async () => {
  const s = await setup();
  const { task } = await delegate(s.asker, { request: 'List the risks.', harness: 'codex', spec: `#${s.issue}` });
  const one = s.session('p-one', 'codex-mcp-client');
  const two = s.session('p-two');
  assert.deepEqual(await openTasks(s.session('p-claude', 'claude-code')), []);
  assert.equal((await openTasks(one)).length, 1);

  const brief = await takeTask(one, task);
  assert.deepEqual([brief.request, brief.spec, brief.handIn], ['List the risks.', { issue: s.issue, title: 'Login', text: 'Spec text.' }, 'result']);
  assert.equal('checkout' in brief, false);
  assert.deepEqual(await openTasks(two), []);
  await assert.rejects(takeTask(two, task), /Task d-\w+ is held by p-one/);
  await assert.rejects(delegate(one, { request: 'More.', harness: 'codex' }), /cannot delegate again/);
  await assert.rejects(handInTask(two, task, brief.claim, 'Mine.', report), /not a claim of yours/);

  await giveUpTask(one, task, brief.claim, 'SECRET-REASON');
  assert.equal(s.written().includes('SECRET-REASON'), false);
  await assert.rejects(handInTask(one, task, brief.claim, 'Late.', report), /released by give_up/);
  const second = await takeTask(two, task);
  s.github.advance(31 * MINUTE);
  assert.equal((await openTasks(one)).length, 1);
  await takeTask(one, task);
  await assert.rejects(handInTask(two, task, second.claim, 'Late.', report), /claimed again/);
});

test('a session is not offered its own task and cannot take it; harness names match in any case', async () => {
  const s = await setup();
  const own = s.session('p-own', 'Codex-MCP-Client');
  const { task } = await delegate(own, { request: 'Do.', harness: 'codex' });
  assert.deepEqual(await openTasks(own), []);
  await assert.rejects(takeTask(own, task), /yourself/);
  assert.deepEqual((await openTasks(s.session('p-two', 'Codex-MCP-Client'))).map((t) => t.id), [task]);
  await takeTask(s.session('p-two', 'CODEX'), task);
});

test('of two sessions that both write a claim before either reads, one wins', async () => {
  const s = await setup();
  const { task } = await delegate(s.asker, { request: 'Do.', harness: 'codex' });
  const sessions = [s.session('p-one'), s.session('p-two')];
  for (const session of sessions) await session.bus.refresh();
  const create = s.github.createComment.bind(s.github);
  const waiting: Array<() => void> = [];
  s.github.createComment = async (number, body) => {
    const comment = await create(number, body);
    if (body.includes('"type":"claim"')) {
      await new Promise<void>((resolve) => {
        if (waiting.push(resolve) === 2) for (const go of waiting) go();
      });
    }
    return comment;
  };
  const results = await Promise.allSettled(sessions.map((session) => takeTask(session, task)));
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
});

test('failed writes of a hand-in of a task leave their raw errors in the server log only', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const s = await setup();
  const { task } = await delegate(s.asker, { request: 'Do.', harness: 'codex' });
  const one = s.session('p-one');
  const { claim } = await takeTask(one, task);
  const boom = async (): Promise<never> => {
    throw new Error('marker-8a5f');
  };
  one.bus.releaseClaim = boom;
  one.bus.endHandIn = boom;
  const create = s.github.createComment.bind(s.github);
  s.github.createComment = async (number, body) => (body.startsWith('<!-- agent-mut:step ') ? boom() : create(number, body));
  await handInTask(one, task, claim, 'Two risks.', report);

  for (const what of ['The claim of a delegated task could not be released.', 'The hand-in record of a delegated task could not be ended; it lapses.', 'a step is not posted yet']) {
    assert.equal(s.store.activity().filter((entry) => entry.message.startsWith(what)).length, 1, what);
  }
  assert.ok(s.store.activity().every((entry) => !entry.message.includes('marker-8a5f')));
  assert.ok(serverLog.some((line) => line.includes('marker-8a5f')));
});

test('a result reaches the asker once, and the step is recorded without unreported numbers', async () => {
  const s = await setup();
  const { task } = await delegate(s.asker, { request: 'List the risks.', harness: 'codex', spec: `#${s.issue}` });
  const one = s.session('p-one');
  const { claim } = await takeTask(one, task);
  await assert.rejects(handInTask(one, task, claim, ' ', report), /result/);
  // A lapsed claim that nobody followed is accepted.
  s.github.advance(31 * MINUTE);
  const hand = () => handInTask(one, task, claim, 'Two risks.', report);
  const results = await Promise.allSettled([hand(), hand()]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  await assert.rejects(hand(), /released by hand_in/);
  await assert.rejects(takeTask(s.session('p-two'), task), /is done/);

  const messages = await s.asker.bus.inbox();
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.body, /is done: Done\.\n\nTwo risks\./);
  assert.equal(s.store.getSpec(s.id)!.column, 'plan');
  assert.equal(s.github.pullRequests.length, 0);

  const steps = s.store.steps().filter((e) => e.kind === 'step');
  assert.equal(steps.length, 1);
  const { issue, spec, delegated, harness, peer, host, tokens, cost, used } = steps[0] as Extract<(typeof steps)[number], { kind: 'step' }>;
  assert.deepEqual([issue, spec, delegated, harness, peer, host, tokens, cost], [s.issue, s.id, task, 'codex', 'p-one', 'host', undefined, undefined]);
  // It counts nothing against the budget, and it is no round of the column.
  assert.deepEqual(used, { modelRuns: 0, attempts: 0, seconds: 0 });
  assert.equal(await one.bus.stepBaseline(s.issue, 'plan'), undefined);
  const [row] = buildStepsView(s.store.steps(), DEFAULT_STEPS_FILTER, 10).rows;
  assert.deepEqual([row!.agent, row!.column, row!.tokensIn, row!.cost], ['delegated (codex on host)', 'delegated', '', '']);
});

test('over MCP: a task without a spec is delegated, taken and handed in, and another workspace sees its step', async () => {
  const s = await setup();
  const dir = tempProject();
  const tools = createTools({
    projectDir: dir,
    port: 1,
    github: s.github,
    newLlm: () => new FakeLlm(),
    apiKeySet: false,
    langfuse: noopLangfuse,
    reader: undefined,
    share: async () => undefined,
    newBus: () => new Bus({ github: s.github, dir: join(dir, '.agent-mut'), id: 'p-mcp', harness: 'grok', host: 'host', clock: () => s.github.now() }),
  });
  const call = async (name: string, args: Record<string, string | number> = {}) => {
    const answer = await tools.call(`agent_mut_${name}`, args, 'mcp:test')!;
    assert.equal(answer.isError, undefined, answer.content[0]!.text);
    return answer.structuredContent;
  };
  // Asked by another session: nobody is offered a task of its own.
  const { task } = await delegate(s.asker, { request: 'SECRET-REQUEST', harness: 'grok' });
  await call('delegate', { request: 'Mine.', harness: 'grok' });
  const listing = await tools.call('agent_mut_next_work', {}, 'mcp:test')!;
  assert.equal(JSON.stringify(listing).includes('SECRET-REQUEST'), false);
  assert.deepEqual((listing.structuredContent.tasks as Array<{ task: string; from: string }>).map((t) => [t.task, t.from]), [[task, 'p-asker']]);
  const others: Array<[string, Record<string, string>]> = [
    ['take', {}],
    ['hand_in', { claim: 'c-0123456789ab', summary: 'S.' }],
    ['give_up', { claim: 'c-0123456789ab', reason: 'R.' }],
  ];
  for (const [name, rest] of others) {
    for (const which of [{}, { spec: `#${s.issue}`, task: task }] as Array<Record<string, string>>) {
      const refused = await tools.call(`agent_mut_${name}`, { ...rest, ...which }, 'mcp:test')!;
      assert.equal(refused.isError, true);
      assert.match(refused.content[0]!.text, /exactly one of `spec` or `task`/);
    }
  }
  const brief = await call('take', { task });
  assert.equal(brief.spec, undefined);
  await call('hand_in', { task, claim: brief.claim as string, summary: 'Named.', text: 'Mux.', tokensIn: 5, cost: 0.5 });

  const other = new Store(tempProject());
  await refreshSteps(other, s.github);
  const step = other.steps().find((e) => e.kind === 'step');
  assert.ok(step?.kind === 'step');
  assert.deepEqual([step.spec, step.issue, step.tokens, step.cost], [`task:${task}`, undefined, { input: 5 }, 0.5]);
});
