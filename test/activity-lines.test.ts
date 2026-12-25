// Every action that changes the workspace leaves a line in the activity log when it has an origin (command line or
// MCP). An action of the registry is either run here or listed with the reason why it is not: a new one fails the test
// until it is in one of the two.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIONS } from '../src/agents/action-registry.ts';
import { runController } from '../src/agents/builtin.ts';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { FakeGitHub, FakeLlm, anyProgram, tempProject, until } from './helpers.ts';

/** A model whose calls end only when they are stopped, so that a run is still going. */
class HangingLlm extends FakeLlm {
  override json(request: Parameters<FakeLlm['json']>[0]): Promise<unknown> {
    this.requests.push(request);
    return new Promise((_, reject) => request.signal?.addEventListener('abort', () => reject(new Error('stopped'))));
  }
}

function fresh(llm: FakeLlm) {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const app = createApp({ store, llm, github, lookup: anyProgram });
  app.runtime.context.git = { branch: async () => 'main', head: async () => undefined, since: async () => undefined };
  const act = (name: string, input: object = {}): Promise<void> => app.runtime.dispatch({ name, context: input as never });
  return { store, github, llm, app, act, dashboard: app.runtime.context.dashboard };
}
type Workspace = ReturnType<typeof fresh>;

const SCREEN = [{ id: 'root', component: 'Text', text: 'Hi' }];
const spec = (w: Workspace, column?: string): string => w.store.createSpec({ title: 'Login', body: 'v1', column }).id;
const columns = (w: Workspace): object[] =>
  w.store.flow.columns.map((column) => ({ id: column.id, title: column.title, agentSel: [column.agent ?? 'none'], wip: '', closes: column.closes === true }));
const message = (w: Workspace, extra: object = {}): void => w.store.addChatMessage({ role: 'assistant', text: 'x', time: new Date().toISOString(), ...extra });
const screen = (w: Workspace): string => w.dashboard.views.save({ name: 'Mine', source: 'ask', components: SCREEN as never }).id;
const answer = (w: Workspace, value: unknown): void => void w.llm.answers.push(value);
const iterationRow = [{ op: 'hide', target: 'iteration_row' }];

/** A spec whose text changed both here and on its issue. */
async function conflict(w: Workspace): Promise<object> {
  const id = spec(w);
  await w.act('sync.run');
  await w.github.editIssue(w.store.getSpec(id)!.issue!, { body: 'theirs' });
  w.store.saveSpec({ ...w.store.getSpec(id)!, body: 'mine', dirty: true });
  await w.act('sync.run');
  assert.ok(w.store.getSpec(id)!.theirs, 'the spec is in conflict');
  return { id };
}

/** Per changing action: what it needs first (without an origin), and its input. */
const CASES: Record<string, (w: Workspace) => object | Promise<object>> = {
  'spec.create': () => ({ title: 'Login', open: false }),
  'spec.save': (w) => ({ id: spec(w), title: 'Sign in' }),
  'spec.keepMine': conflict,
  'spec.takeTheirs': conflict,
  'spec.move': (w) => ({ card: spec(w), column: 'build' }),
  'spec.run': (w) => (answer(w, { body: 'v2', comment: 'done' }), { id: spec(w, 'spec') }),
  'spec.archiveConfirm': (w) => ({ id: spec(w) }),
  'spec.restore': (w) => {
    const id = spec(w);
    w.store.archiveSpec(id);
    return { id };
  },
  'spec.clear': (w) => {
    const id = spec(w);
    w.store.setHumanNeeded(id, 'why');
    return { id };
  },
  'spec.answer': (w) => {
    const id = spec(w);
    w.store.setHumanNeeded(id, 'why');
    return { id, answers: { q1: { text: 'Yes' } } };
  },
  'flow.save': (w) => ({ columns: columns(w) }),
  'flow.add': (w) => ({ title: 'QA', columns: columns(w) }),
  'flow.remove': (w) => ({ id: 'plan', columns: columns(w) }),
  'flow.up': (w) => ({ id: 'plan', columns: columns(w) }),
  'flow.down': (w) => ({ id: 'spec', columns: columns(w) }),
  'budget.save': () => ({ spec: { modelRuns: 30 } }),
  'rules.save': () => ({ rules: { allowedMoves: { backlog: ['spec'] } } }),
  'guardrails.save': () => ({ sizeLimits: { maxFiles: 20 } }),
  'checks.save': () => ({ commands: 'npm test' }),
  'agent.save': () => ({ name: 'a11y-checker', instructions: 'Check.' }),
  'agent.draft': (w) => (answer(w, { name: 'tester', description: 'Tests.', instructions: 'Test.' }), { description: 'Tests a spec.' }),
  'agent.delete': () => ({ name: 'planner' }),
  'run.start': () => ({}),
  'run.stop': async (w) => {
    spec(w);
    await w.act('run.start');
    await until(() => w.llm.requests.length === 1);
    return {};
  },
  'sync.run': () => ({}),
  'sync.auto': () => ({ on: false }),
  'iteration.start': () => ({ title: 'Fix' }),
  'iteration.end': (w) => {
    w.store.setIteration({ title: 'Fix', startedAt: new Date().toISOString(), commit: '', branch: 'main' });
    return {};
  },
  'settings.save': () => ({ harness: 'claude', model: '' }),
  'screens.save': (w) => ({ surfaceId: w.dashboard.showGenerated(SCREEN as never, undefined, { source: 'ask' }), name: 'Mine' }),
  'screens.rename': (w) => ({ id: screen(w), name: 'Yours' }),
  'screens.delete': (w) => ({ id: screen(w), confirm: true }),
  'screens.preview': (w) => (answer(w, { changes: iterationRow }), { screen: 'board', request: 'Hide the iteration row' }),
  'screens.apply': () => ({ screen: 'board', changes: iterationRow }),
  'screens.reset': async (w) => {
    await w.act('screens.apply', { screen: 'board', changes: iterationRow });
    return { screen: 'board', confirm: true };
  },
  'assistant.prompt': (w) => (answer(w, { reply: 'Nothing to do.', operations: [] }), { prompt: 'Hello' }),
  'chat.send': (w) => (answer(w, { reply: 'Hello.' }), { text: 'Hello' }),
  'chat.retry': async (w) => {
    // No answer is queued, so the first try fails.
    await w.act('chat.send', { text: 'Hello' });
    answer(w, { reply: 'Hello.' });
    return {};
  },
  'chat.new': () => ({}),
  'chat.reopen': (w) => {
    message(w);
    const id = w.store.currentChat!;
    w.store.newChat();
    return { id };
  },
  'chat.delete': (w) => (message(w), { id: w.store.currentChat!, confirm: true }),
  'chat.saveScreen': (w) => (message(w, { screen: { title: 'Mine', components: SCREEN } }), { message: 0, name: 'Mine' }),
  'chat.accept': (w) => (message(w, { proposals: [{ title: 'Add T', body: '', state: 'open', operation: { op: 'createSpec', title: 'T' } }] }), { message: 0, proposal: 0 }),
  'chat.dismiss': (w) => (message(w, { proposals: [{ title: 'T', body: 'B', state: 'open' }] }), { message: 0, proposal: 0 }),
};

const SHOWS = 'changes only what is shown, kept in memory';
const READS = 'only reads';

/** The actions that are not run, and why. */
const LEFT_OUT: Record<string, string> = {
  'spec.open': SHOWS,
  'spec.edit': SHOWS,
  'spec.archive': 'only asks; spec.archiveConfirm changes',
  'spec.doneFilter': SHOWS,
  'spec.release': 'ends a claim on GitHub and needs a bus; test/claim.test.ts',
  'spec.traces': READS,
  'spec.traceCosts': READS,
  'spec.tree': READS,
  'spec.treeSelect': SHOWS,
  'spec.depToggle': SHOWS,
  'spec.depFilter': SHOWS,
  'spec.depAdd': 'changes the picker; spec.save keeps it',
  'spec.depRemove': 'changes the picker; spec.save keeps it',
  'agent.edit': SHOWS,
  'run.status': READS,
  'run.report': READS,
  'settings.open': SHOWS,
  'surface.close': SHOWS,
  'doctor.run': READS,
  'langfuse.open': READS,
  'langfuse.push': 'writes to Langfuse, not to the workspace, and needs Langfuse',
  'langfuse.traces': READS,
  'activity.filter': SHOWS,
  'activity.more': SHOWS,
  'steps.filter': SHOWS,
  'steps.clear': SHOWS,
  'steps.more': SHOWS,
  'steps.focus': SHOWS,
  'insights.period': SHOWS,
  'files.list': READS,
  'files.open': READS,
  'screens.open': SHOWS,
  'screens.keep': SHOWS,
  'screens.customize': SHOWS,
  'screens.retry': SHOWS,
  'screens.discard': SHOWS,
  'screens.showAll': SHOWS,
  'screens.showView': SHOWS,
  'chat.open': SHOWS,
  'chat.stop': 'stops an answer, which is kept in memory only',
  'chat.history': SHOWS,
  'chat.keep': SHOWS,
  'chat.removeContext': SHOWS,
  'chat.context': SHOWS,
  'chat.fill': SHOWS,
  'chat.screen': SHOWS,
};

test('every action of the registry is run below or left out with a reason', () => {
  assert.deepEqual([...Object.keys(CASES), ...Object.keys(LEFT_OUT)].sort(), Object.keys(ACTIONS).sort());
});

for (const [name, setUp] of Object.entries(CASES)) {
  test(`${name} with an origin leaves an Activity line`, async (t) => {
    const w = fresh(name === 'run.stop' ? new HangingLlm() : new FakeLlm());
    t.after(() => w.app.autoSync?.stop());
    const input = await setUp(w);
    const before = w.store.activity().length;
    await w.store.withOrigin('cli', () => w.act(name, input));
    await runController(w.app.runtime.context).idle();
    await until(() => w.store.running.size === 0);
    const lines = w.store.activity().slice(before);
    // An agent that run.stop interrupted says so: that is the stop, not a failure of the action.
    assert.deepEqual(lines.filter((line) => line.message.startsWith('failed') && !(name === 'run.stop' && line.message.endsWith(': stopped'))), []);
    assert.ok(lines.some((line) => line.origin === 'cli'), `${name}: ${JSON.stringify(lines)}`);
  });
}
