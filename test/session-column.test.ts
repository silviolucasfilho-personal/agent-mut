// Columns that a harness session works (`worker: session`): how the setting is stored, changed, kept, shared and shown,
// and that agent-mut starts no agent in such a column.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { ACTIONS } from '../src/agents/action-registry.ts';
import { RunController } from '../src/agents/run.ts';
import { runColumnAgentOutcome } from '../src/agents/steps/column.ts';
import { dryRun } from '../src/cli/change.ts';
import { rebuild } from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { defaultFlow } from '../src/core/flow.ts';
import type { Column, Flow } from '../src/core/flow.ts';
import { Store } from '../src/core/store.ts';
import { FLOW_ISSUE_LABEL, extractJsonBlock, syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { createApp } from '../src/server.ts';
import { FakeGitHub, FakeLlm, anyProgram, settle, tempProject, workspace } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

/** The columns that are stored as worked by a session, as a new start reads them. */
const stored = (project: string): string[] => new Store(project).flow.columns.filter((column) => column.worker === 'session').map((column) => column.id);

const flowFile = (project: string): string => readFileSync(join(project, '.agent-mut', 'flow.json'), 'utf8');

/** Writes `patch` into one column, as a change of the owner that is not shared yet. */
function patch(store: Store, id: string, change: Partial<Column>): void {
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((column) => (column.id === id ? { ...column, ...change } : column)) }, { dirty: true });
}

const statusOf = (made: ReturnType<typeof workspace>): string => (made.state.data('app') as { status: string }).status;

const WAITS = /waits for a session: `work next` or `work take` picks the card up/;

// Stored.

test('loading a workspace writes no file, with and without the field, and only "session" is stored', () => {
  for (const worker of [undefined, 'session', 'agent']) {
    const project = tempProject();
    mkdirSync(join(project, '.agent-mut'), { recursive: true });
    const flow = defaultFlow();
    Object.assign(flow.columns[2]!, worker ? { worker } : {});
    const file = join(project, '.agent-mut', 'flow.json');
    writeFileSync(join(project, '.agent-mut', 'meta.json'), JSON.stringify({ flowDirty: false, closeIssues: [], nextSpec: 1 }));
    writeFileSync(file, JSON.stringify(flow));
    const written = statSync(file).mtimeMs;
    const store = new Store(project);
    store.readChanges();
    assert.equal(store.flow.columns[2]!.worker, worker === 'session' ? 'session' : undefined);
    assert.deepEqual([statSync(file).mtimeMs, readFileSync(file, 'utf8')], [written, JSON.stringify(flow)]);
  }
});

// Every writer keeps the worker.

const tabRows = (store: Store) =>
  store.flow.columns.map((column) => ({ id: column.id, title: column.title, agentSel: [column.agent ?? 'none'], wip: String(column.wipLimit ?? ''), closes: column.closes === true, criticSel: column.critics ?? [], criticRoundsText: '' }));

function sessionWorkspace(llm?: FakeLlm) {
  const made = workspace({ llm });
  patch(made.store, 'plan', { worker: 'session' });
  return made;
}

test("the Flow tab's Save flow, flow.save and a reorder keep the worker, and take none from the request", async () => {
  const { store, act } = sessionWorkspace();
  await act('flow.save', { columns: tabRows(store).map((row) => (row.id === 'plan' ? { ...row, title: 'Design' } : row)), fromTab: true });
  assert.equal(store.flow.columns[2]!.title, 'Design');
  assert.deepEqual(stored(store.projectDir), ['plan']);
  await act('flow.save', { columns: tabRows(store).map((row) => ({ ...row, worker: row.id === 'spec' ? 'session' : 'agent' })) });
  assert.deepEqual(stored(store.projectDir), ['plan']);
  await act('flow.up', { columns: tabRows(store), id: 'plan' });
  assert.equal(store.flow.columns[1]!.id, 'plan');
  assert.deepEqual(stored(store.projectDir), ['plan']);
});

test("the Agents tab's save and agent.save keep the worker", async () => {
  const { store, act } = sessionWorkspace();
  await act('agent.save', { name: 'planner', description: 'Plans.', instructions: 'Plan it well.', tools: [], critic: false, external: false, harness: ['claude'], model: '' });
  await act('agent.save', { name: 'planner', description: 'Plans.', instructions: 'Plan.', tools: [] });
  assert.equal(store.getAgent('planner')!.instructions, 'Plan.');
  assert.deepEqual(stored(store.projectDir), ['plan']);
});

test('rules.save keeps the worker', async () => {
  const { store, act } = sessionWorkspace();
  await act('rules.save', { rules: { allowedMoves: { backlog: ['build'] } } });
  assert.deepEqual(store.flow.rules?.allowedMoves, { backlog: ['build'] });
  assert.deepEqual(stored(store.projectDir), ['plan']);
});

test("the Ask box's column operations keep the worker", async () => {
  const columns = defaultFlow().columns.map((column) => (column.id === 'spec' ? { ...column, title: 'Draft', worker: 'session' } : column));
  const { store, act } = sessionWorkspace(new FakeLlm([{ reply: 'I will.', lookups: [], proposals: [], operations: [{ op: 'setFlow', columns }] }]));
  await act('chat.send', { text: 'rename Spec' });
  await act('chat.accept', { message: 1, proposal: 0 });
  assert.equal(store.flow.columns[1]!.title, 'Draft');
  assert.deepEqual(stored(store.projectDir), ['plan']);
});

// The action.

test('flow.setWorker is listed, sets one column and removes the field when it is set back', async () => {
  assert.ok(ACTIONS['flow.setWorker']);
  const { store, act } = workspace();
  await act('flow.setWorker', { id: 'plan', worker: 'session' });
  assert.deepEqual(stored(store.projectDir), ['plan']);
  await act('flow.setWorker', { id: 'plan', worker: 'agent' });
  assert.ok(store.flow.columns.every((column) => !('worker' in column)));
  assert.doesNotMatch(flowFile(store.projectDir), /worker/);
});

test('flow.setWorker for all columns sets every active column that has an agent, both ways', async () => {
  const { store, act } = workspace();
  // Plan is off and keeps what it has; Backlog, Build, Review and Done have no agent.
  patch(store, 'plan', { active: false, worker: 'session' });
  await act('flow.setWorker', { all: true, worker: 'session' });
  assert.deepEqual(stored(store.projectDir), ['spec', 'plan']);
  await act('flow.setWorker', { all: true, worker: 'agent' });
  assert.deepEqual(stored(store.projectDir), ['plan']);
});

test('flow.setWorker refuses what it cannot set, and its dry run writes nothing', async () => {
  const made = workspace();
  const { store, act } = made;
  patch(store, 'plan', { active: false });
  const before = flowFile(store.projectDir);
  const REFUSED: Array<[object, RegExp]> = [
    [{ id: 'spec', worker: 'me' }, /The worker of a column must be "agent" or "session"\./],
    [{ id: 'plan', worker: 'session' }, /"Plan" is switched off, so its worker cannot be set\./],
    [{ id: 'backlog', worker: 'session' }, /"Backlog" has no agent, so its worker cannot be set\./],
    [{ worker: 'session' }, /Name one column with "id", or every column with "all": true\./],
  ];
  for (const [input, message] of REFUSED) {
    await act('flow.setWorker', input as Record<string, unknown>);
    assert.match(statusOf(made), message);
    assert.equal(flowFile(store.projectDir), before);
  }
  await act('flow.setWorker', { id: 'nowhere', worker: 'session' });
  assert.equal(flowFile(store.projectDir), before);

  const dry = await dryRun({ store, github: undefined, llm: new FakeLlm() }, 'flow.setWorker', { id: 'spec', worker: 'session' });
  assert.equal(dry.code, 0, dry.text);
  assert.match(dry.text, /adds flow\.columns\[1\]\.worker: "session"/);
  assert.equal(flowFile(store.projectDir), before);
});

test('a session column stays one when it, or its agent, is switched off and on again', async () => {
  const { store, act } = sessionWorkspace();
  for (const [name, input] of [['flow.switchColumn', { id: 'plan' }], ['agent.switch', { name: 'planner' }]] as const) {
    await act(name, { ...input, active: false });
    assert.equal(store.sessionColumn('plan'), false, name);
    await act(name, { ...input, active: true });
    assert.equal(store.sessionColumn('plan'), true, name);
  }
});

// `config get` and `config set`.

async function configWorkspace(t: TestContext, live: boolean) {
  const project = tempProject();
  const store = new Store(project);
  let port = 1;
  if (live) {
    const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram });
    await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    t.after(() => app.server.close());
    port = (app.server.address() as AddressInfo).port;
  }
  const cli = async (args: string[], at = port): Promise<string> =>
    (await promisify(execFile)('node', [bin, ...args, '--port', String(at), '--no-github'], { cwd: project, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } })).stdout;
  return {
    project,
    store,
    port,
    cli,
    get: async (): Promise<Array<{ id: string; title: string; worker?: string }>> => JSON.parse(await cli(['config', 'get', 'flow.columns'])),
    set: (rows: unknown, ...options: string[]) => cli(['config', 'set', 'flow.columns', JSON.stringify(rows), ...options]),
  };
}

for (const live of [false, true]) {
  const way = live ? 'through the running workspace' : 'through the files';

  test(`config set turns session on and off, ${way}, with a dry run, and config get shows it`, async (t) => {
    const { project, get, set } = await configWorkspace(t, live);
    const rows = await get();
    const plan = (worker: string) => rows.map((row) => (row.id === 'plan' ? { ...row, worker } : row));

    assert.match(await set(plan('session'), '--dry-run'), /adds flow\.columns\[2\]\.worker: "session"/);
    assert.deepEqual(stored(project), []);
    await set(plan('session'));
    assert.deepEqual(stored(project), ['plan']);
    assert.equal((await get())[2]!.worker, 'session');
    // A row without the field keeps it.
    await set(rows.map((row) => (row.id === 'plan' ? { ...row, title: 'Design' } : row)));
    assert.deepEqual(stored(project), ['plan']);

    assert.match(await set(plan('agent'), '--dry-run'), /removes flow\.columns\[2\]\.worker/);
    await set(plan('agent'));
    assert.deepEqual(stored(project), []);
  });

  test(`config set gives the refusals of the action, and takes back a stored worker of a column that is off, ${way}`, async (t) => {
    const { project, store, get, set } = await configWorkspace(t, live);
    patch(store, 'plan', { active: false, worker: 'session' });
    await settle();
    const rows = await get();
    const before = flowFile(project);
    const REFUSED: Array<[string, string, RegExp]> = [
      ['spec', 'me', /The "worker" of "Spec" must be "agent" or "session"\./],
      ['backlog', 'session', /"Backlog" has no agent, so its worker cannot be set\./],
      ['plan', 'agent', /"Plan" is switched off, so its worker cannot be set\./],
    ];
    for (const [id, worker, message] of REFUSED) {
      const value = rows.map((row) => (row.id === id ? { ...row, worker } : row));
      for (const options of [[], ['--dry-run']]) await assert.rejects(set(value, ...options), message);
      assert.equal(flowFile(project), before);
    }
    await set(rows);
    assert.deepEqual(stored(project), ['plan']);
  });
}

// Shared.

async function rebuildEmptied(project: string, github: FakeGitHub): Promise<Store> {
  const dir = join(project, '.agent-mut');
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ repo: github.repo }));
  const ctx = { values: {}, positionals: ['rebuild'], port: 1, store: new Store(project), github, langfuse: noopLangfuse, safeLangfuse: () => noopLangfuse } as unknown as CommandContext;
  assert.equal(await rebuild(ctx), 0);
  return new Store(project);
}

test('the worker is shared in the flow issue and restored by agent-mut rebuild, set and set back', async () => {
  const github = new FakeGitHub();
  const { store, act } = workspace();
  const shared = (): unknown => (extractJsonBlock(github.issues.find((issue) => issue.labels.includes(FLOW_ISSUE_LABEL))!.body) as Flow).columns[2]!.worker;
  await syncAll(store, github);

  await act('flow.setWorker', { id: 'plan', worker: 'session' });
  await syncAll(store, github);
  assert.equal(shared(), 'session');
  assert.equal((await rebuildEmptied(store.projectDir, github)).flow.columns[2]!.worker, 'session');

  const again = workspace({ dir: store.projectDir });
  await again.act('flow.setWorker', { id: 'plan', worker: 'agent' });
  await syncAll(again.store, github);
  assert.equal(shared(), undefined);
  assert.ok(!('worker' in (await rebuildEmptied(store.projectDir, github)).flow.columns[2]!));
});

// No agent is started.

/** A workspace whose model counts its calls and writes a spec; `during` runs while an agent works. */
function startsWorkspace(during: (store: Store) => void = () => {}) {
  const llm = new FakeLlm();
  const made = workspace({ llm });
  llm.json = async (request) => {
    llm.requests.push(request);
    during(made.store);
    return { body: 'Written.', comment: 'Done.' };
  };
  return { ...made, llm };
}

async function runBoard(made: ReturnType<typeof workspace>) {
  const { context } = made.runtime;
  const controller = new RunController(context, (id, run) => runColumnAgentOutcome(context, id, run));
  controller.start();
  await controller.idle();
  return controller.current!;
}

test('a move, spec.run and a run start no agent in a session column, and the card stays without failing', async () => {
  const made = startsWorkspace();
  const { store, act, llm } = made;
  patch(store, 'plan', { worker: 'session' });
  const card = store.createSpec({ title: 'Early', column: 'backlog' }).id;
  const untouched = (): void => {
    const spec = store.getSpec(card)!;
    assert.deepEqual([spec.column, spec.humanNeeded, store.running.has(card), store.usage(card).attempts, llm.requests.length], ['plan', undefined, false, 0, 0]);
  };

  await act('spec.move', { card, column: 'plan' });
  await settle();
  untouched();
  await act('spec.run', { id: card });
  await settle();
  assert.match(statusOf(made), WAITS);
  untouched();
  const run = await runBoard(made);
  assert.equal(run.status, 'finished');
  assert.ok(run.steps.some((step) => WAITS.test(step.message)));
  untouched();
});

test('a column set to session while an agent works gets the result, and no agent starts in the next one', async () => {
  const made = startsWorkspace((store) => {
    patch(store, 'spec', { worker: 'session' });
    patch(store, 'plan', { worker: 'session' });
  });
  const { store, llm } = made;
  const card = store.createSpec({ title: 'Early', column: 'spec' }).id;
  const run = await runBoard(made);
  assert.equal(llm.requests.length, 1);
  const spec = store.getSpec(card)!;
  assert.deepEqual([spec.body.trim(), spec.column, spec.humanNeeded], ['Written.', 'plan', undefined]);
  assert.ok(run.steps.some((step) => WAITS.test(step.message)));
});

test('a session column that is switched off, or whose agent is, is passed as a column without an agent', async () => {
  for (const off of ['column', 'agent']) {
    const made = startsWorkspace();
    const { store, llm } = made;
    patch(store, 'plan', { worker: 'session', ...(off === 'column' ? { active: false as const } : {}) });
    if (off === 'agent') store.saveAgent({ ...store.getAgent('planner')!, active: false });
    // A card that a sync brought into the column.
    const card = store.createSpec({ title: 'Arrived', column: 'plan' }, { arrived: true }).id;
    await runBoard(made);
    assert.deepEqual([store.getSpec(card)!.column, llm.requests.length], ['review', 0], off);
    assert.deepEqual(stored(store.projectDir), ['plan'], off);
  }
});

// Shown.

test('status and render name the session columns, and have no such line without one', async (t) => {
  const { store, cli, port } = await configWorkspace(t, true);
  const all = async (): Promise<string[]> => {
    const texts: string[] = [];
    for (const at of [1, port]) texts.push(await cli(['status'], at), await cli(['render', '--tab', 'board'], at));
    return texts;
  };
  for (const text of await all()) assert.doesNotMatch(text, /Worked by a session/);

  // Build has no agent, so its stored worker counts for nothing.
  patch(store, 'plan', { worker: 'session' });
  patch(store, 'build', { worker: 'session' });
  await settle();
  for (const text of await all()) assert.match(text, /^Worked by a session — columns: Plan$/m);

  store.saveAgent({ ...store.getAgent('planner')!, active: false });
  await settle();
  for (const text of await all()) assert.doesNotMatch(text, /Worked by a session/);
});
