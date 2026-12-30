import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { boardState } from '../src/agents/views/state.ts';
import { AREAS } from '../src/api/areas.ts';
import type { ApiContext } from '../src/api/areas.ts';
import { DEFAULT_DONE_MODE } from '../src/core/doneFilter.ts';
import { boardMarkdown } from '../src/markdown/board.ts';
import { createApp } from '../src/server.ts';
import { moveCard } from '../src/agents/pipeline.ts';
import { DEFAULT_LIMITS, RunController } from '../src/agents/run.ts';
import type { Execute } from '../src/agents/run.ts';
import { runColumnAgentOutcome } from '../src/agents/steps/column.ts';
import type { RunLimits } from '../src/core/store.ts';
import { dryRun } from '../src/cli/change.ts';
import { rebuild } from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { activeColumns, checkSwitchOff, defaultFlow, isActiveColumn, nextActiveColumn, normalizeFlow, previousActiveColumn } from '../src/core/flow.ts';
import type { Flow } from '../src/core/flow.ts';
import { encodeDoc, Store } from '../src/core/store.ts';
import { parseAgentIssue } from '../src/github/agent-issue.ts';
import { AGENT_ISSUE_LABEL, connectProject, extractJsonBlock, FLOW_ISSUE_LABEL, syncAll } from '../src/github/sync.ts';
import { anyProgram, FakeGitHub, FakeLlm, settle, tempProject, until, workspace } from './helpers.ts';

/** A workspace written by hand, as one from before columns and agents could be switched off. */
function oldWorkspace(column: object = {}, agent: object = {}): string {
  const project = tempProject();
  const dir = join(project, '.agent-mut');
  for (const sub of ['specs', 'agents']) mkdirSync(join(dir, sub), { recursive: true });
  const flow = defaultFlow();
  Object.assign(flow.columns[1]!, column);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ flowDirty: false, closeIssues: [], nextSpec: 2 }));
  writeFileSync(join(dir, 'flow.json'), JSON.stringify(flow));
  writeFileSync(join(dir, 'agents', 'spec-writer.md'), encodeDoc({ description: 'Writes.', tools: [], dirty: false, ...agent }, 'Write it.'));
  writeFileSync(join(dir, 'specs', '1.md'), encodeDoc({ title: 'A card', column: 'spec', updatedAt: '2026-01-01T00:00:00.000Z' }, 'Text.'));
  return project;
}

/** Every file of the workspace with its content and the time it was last written. */
function files(project: string): string[] {
  const dir = join(project, '.agent-mut');
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => statSync(join(dir, file)).isFile())
    .sort()
    .map((file) => `${file} ${statSync(join(dir, file)).mtimeMs} ${readFileSync(join(dir, file), 'utf8')}`);
}

test('an old workspace loads with every column and agent active, and no file changes', () => {
  const project = oldWorkspace();
  const before = files(project);
  const store = new Store(project);
  store.readChanges();
  assert.deepEqual(store.flow.columns.map((column) => column.id), defaultFlow().columns.map((column) => column.id));
  assert.ok(store.flow.columns.every((column) => !('active' in column)));
  assert.deepEqual(store.agents().map((agent) => agent.name), ['spec-writer']);
  assert.ok(store.agents().every((agent) => !('active' in agent)));
  assert.deepEqual(files(project), before);
});

test('a column and an agent that are switched off load as inactive, with no file change, and are saved so', () => {
  const project = oldWorkspace({ active: false }, { active: false });
  const before = files(project);
  const store = new Store(project);
  store.readChanges();
  const column = store.flow.columns[1]!;
  const agent = store.getAgent('spec-writer')!;
  assert.deepEqual([column.active, column.agent], [false, 'spec-writer']);
  assert.deepEqual([agent.active, agent.instructions], [false, 'Write it.']);
  assert.deepEqual(files(project), before);

  store.setFlow(store.flow, { dirty: true });
  store.saveAgent(agent);
  const again = new Store(project);
  assert.equal(again.flow.columns[1]!.active, false);
  assert.equal(again.getAgent('spec-writer')!.active, false);
});

/** The default flow with the columns of `off` switched off. */
function flowWithOff(...off: string[]): Flow {
  const flow = defaultFlow();
  for (const column of flow.columns) if (off.includes(column.id)) column.active = false;
  return flow;
}

test('the active columns leave out the ones that are switched off', () => {
  const ids = (flow: Flow): string[] => activeColumns(flow).map((column) => column.id);
  assert.deepEqual(ids(defaultFlow()), ['backlog', 'spec', 'plan', 'build', 'review', 'done']);
  const flow = flowWithOff('spec', 'plan', 'review');
  assert.deepEqual(ids(flow), ['backlog', 'build', 'done']);
  assert.deepEqual(flow.columns.map((column) => isActiveColumn(flow, column)), [true, false, false, true, false, true]);
});

test('the next and the previous active column skip several inactive columns in a row', () => {
  const flow = flowWithOff('spec', 'plan', 'build');
  assert.equal(nextActiveColumn(flow, 'backlog')?.id, 'review');
  assert.equal(previousActiveColumn(flow, 'review')?.id, 'backlog');
  // From inside the inactive stretch, as for a card that arrived there through sync.
  assert.equal(nextActiveColumn(flow, 'plan')?.id, 'review');
  assert.equal(previousActiveColumn(flow, 'plan')?.id, 'backlog');
  assert.equal(nextActiveColumn(flow, 'done'), undefined);
  assert.equal(previousActiveColumn(flow, 'backlog'), undefined);
  assert.equal(nextActiveColumn(flow, 'gone'), undefined);
  assert.equal(previousActiveColumn(flow, 'gone'), undefined);
});

test('a first and a closing column that are stored as inactive are active, and the file stays as it is', () => {
  const project = oldWorkspace();
  writeFileSync(join(project, '.agent-mut', 'flow.json'), JSON.stringify(flowWithOff('backlog', 'review', 'done')));
  const before = files(project);
  const store = new Store(project);
  store.readChanges();
  const flow = store.flow;
  assert.deepEqual(activeColumns(flow).map((column) => column.id), ['backlog', 'spec', 'plan', 'build', 'done']);
  assert.equal(nextActiveColumn(flow, 'build')?.id, 'done');
  assert.equal(previousActiveColumn(flow, 'spec')?.id, 'backlog');
  // The stored value is kept: only a change by the owner repairs it.
  assert.deepEqual([flow.columns[0]!.active, flow.columns.at(-1)!.active], [false, false]);
  assert.deepEqual(files(project), before);
});

// Every writer keeps the switches: the plan column and its agent are off, then the writer saves something else.

/** Switches the Plan column and the planner off, as a change of the owner that is not shared yet. */
function switchOff(store: Store): void {
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((column) => (column.id === 'plan' ? { ...column, active: false as const } : column)) }, { dirty: true });
  store.saveAgent({ ...store.getAgent('planner')!, active: false, dirty: true });
}

/** The ids of the columns and the names of the agents that are stored as switched off, as a new start reads them. */
function switchedOff(project: string): { columns: string[]; agents: string[] } {
  const store = new Store(project);
  return {
    columns: store.flow.columns.filter((column) => column.active === false).map((column) => column.id),
    agents: store.agents().filter((agent) => agent.active === false).map((agent) => agent.name),
  };
}

const PLAN_OFF = { columns: ['plan'], agents: ['planner'] };

function switchedWorkspace(llm?: FakeLlm) {
  const made = workspace({ llm });
  switchOff(made.store);
  return made;
}

/** The rows of the flow as the Flow tab sends them. */
const tabRows = (store: Store) =>
  store.flow.columns.map((column) => ({
    id: column.id,
    title: column.title,
    agentSel: [column.agent ?? 'none'],
    wip: String(column.wipLimit ?? ''),
    closes: column.closes === true,
    criticSel: column.critics ?? [],
    criticRoundsText: '',
  }));

test("the Flow tab's Save flow keeps the switches", async () => {
  const { store, act } = switchedWorkspace();
  const columns = tabRows(store).map((row) => (row.id === 'plan' ? { ...row, title: 'Design' } : row));
  await act('flow.save', { columns, fromTab: true });
  assert.equal(store.flow.columns[2]!.title, 'Design');
  assert.deepEqual(switchedOff(store.projectDir), PLAN_OFF);
});

test('flow.save and a reorder keep the switches, and take none from the request', async () => {
  const { store, act } = switchedWorkspace();
  const columns = tabRows(store).map((row) => (row.id === 'spec' ? { ...row, title: 'Draft', active: false } : row));
  await act('flow.save', { columns });
  assert.equal(store.flow.columns[1]!.title, 'Draft');
  assert.deepEqual(switchedOff(store.projectDir), PLAN_OFF);

  await act('flow.up', { columns: tabRows(store), id: 'plan' });
  assert.equal(store.flow.columns[1]!.id, 'plan');
  assert.deepEqual(switchedOff(store.projectDir), PLAN_OFF);
});

test("the Agents tab's save keeps an agent switched off", async () => {
  const { store, act } = switchedWorkspace();
  await act('agent.save', { name: 'planner', description: 'Plans.', instructions: 'Plan it well.', tools: [], critic: false, external: false, harness: ['claude'], model: '' });
  assert.equal(store.getAgent('planner')!.instructions, 'Plan it well.');
  assert.deepEqual(switchedOff(store.projectDir), PLAN_OFF);
  // A switch that is sent without `config set` counts for nothing.
  await act('agent.save', { name: 'planner', description: 'Plans.', instructions: 'Plan.', tools: [], active: true });
  assert.equal(store.getAgent('planner')!.instructions, 'Plan.');
  assert.deepEqual(switchedOff(store.projectDir), PLAN_OFF);
});

test('rules.save keeps the switches', async () => {
  const { store, act } = switchedWorkspace();
  await act('rules.save', { rules: { allowedMoves: { backlog: ['build'] } } });
  assert.deepEqual(store.flow.rules?.allowedMoves, { backlog: ['build'] });
  assert.deepEqual(switchedOff(store.projectDir), PLAN_OFF);
});

test("the Ask box's column and agent operations keep the switches", async () => {
  // Plan is proposed without its id and Spec as switched off: neither changes a switch.
  const columns = defaultFlow().columns.map((column) =>
    column.id === 'plan' ? { title: column.title, agent: column.agent } : column.id === 'spec' ? { ...column, title: 'Draft', active: false } : column,
  );
  const operations = [
    { op: 'setFlow', columns },
    { op: 'saveAgent', name: 'planner', description: 'Plans.', instructions: 'Plan it well.' },
  ];
  const { store, act } = switchedWorkspace(new FakeLlm([{ reply: 'I will.', lookups: [], proposals: [], operations }]));
  await act('chat.send', { text: 'rename Spec and change the planner' });
  await act('chat.accept', { message: 1, proposal: 0 });
  await act('chat.accept', { message: 1, proposal: 1 });
  assert.equal(store.flow.columns[1]!.title, 'Draft');
  assert.equal(store.getAgent('planner')!.instructions, 'Plan it well.');
  assert.deepEqual(switchedOff(store.projectDir), PLAN_OFF);
});

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

/** Runs the command line in the project, with no running workspace and no GitHub. */
const cli = (cwd: string, args: string[]) => promisify(execFile)('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } });

test('config set keeps the switches', async () => {
  const project = tempProject();
  switchOff(new Store(project));
  const get = async (path: string): Promise<unknown> => JSON.parse((await cli(project, ['config', 'get', path])).stdout) as unknown;

  const columns = (await get('flow.columns')) as Array<{ id: string; title: string }>;
  await cli(project, ['config', 'set', 'flow.columns', JSON.stringify(columns.map((row) => (row.id === 'plan' ? { ...row, title: 'Design' } : row)))]);
  const planner = (await get('agents.planner')) as object;
  await cli(project, ['config', 'set', 'agents.planner', JSON.stringify({ ...planner, instructions: 'Plan it well.' })]);

  const store = new Store(project);
  assert.equal(store.flow.columns[2]!.title, 'Design');
  assert.equal(store.getAgent('planner')!.instructions, 'Plan it well.');
  assert.deepEqual(switchedOff(project), PLAN_OFF);
});

/**
 * A project with `config set` and a check of the stored switches, through the files or, with `live`, through a running
 * workspace.
 */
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
  const run = async (args: string[]): Promise<string> =>
    (await promisify(execFile)('node', [bin, ...args, '--port', String(port), '--no-github'], { cwd: project, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } })).stdout;
  return {
    project,
    store,
    get: async (path: string): Promise<any> => JSON.parse(await run(['config', 'get', path])),
    set: (path: string, value: unknown, ...options: string[]) => run(['config', 'set', path, JSON.stringify(value), ...options]),
  };
}

for (const live of [false, true]) {
  const way = live ? 'through the running workspace' : 'through the files';

  test(`config set switches a column off and on, ${way}, and a dry run shows it`, async (t) => {
    const { project, get, set } = await configWorkspace(t, live);
    const rows = (await get('flow.columns')) as Array<{ id: string }>;
    const plan = (active: boolean) => rows.map((row) => (row.id === 'plan' ? { ...row, active } : row));

    const before = files(project);
    assert.match(await set('flow.columns', plan(false), '--dry-run'), /adds flow\.columns\[2\]\.active: false/);
    assert.deepEqual(files(project), before);
    await set('flow.columns', plan(false));
    assert.deepEqual(switchedOff(project).columns, ['plan']);

    assert.match(await set('flow.columns', plan(true), '--dry-run'), /removes flow\.columns\[2\]\.active/);
    assert.deepEqual(switchedOff(project).columns, ['plan']);
    await set('flow.columns', plan(true));
    assert.deepEqual(switchedOff(project).columns, []);
  });

  test(`config set refuses to switch off a first, a closing and a used column, ${way}`, async (t) => {
    const { project, store, get, set } = await configWorkspace(t, live);
    store.createSpec({ title: 'Half planned', column: 'plan' });
    await settle();
    const rows = (await get('flow.columns')) as Array<{ id: string }>;
    const file = (): string => readFileSync(join(project, '.agent-mut', 'flow.json'), 'utf8');
    const before = file();
    const REFUSALS: Array<[string, unknown, RegExp]> = [
      ['backlog', false, /"Backlog" is the first column, so it cannot be switched off\./],
      ['done', false, /"Done" is the closing column, so it cannot be switched off\./],
      ['plan', false, /"Plan" holds 1 card, so it cannot be switched off\. Move it to another column first\./],
      ['spec', 'no', /The "active" of "Spec" must be true or false\./],
    ];
    for (const [id, active, message] of REFUSALS) {
      const value = rows.map((row) => (row.id === id ? { ...row, active } : row));
      for (const options of [[], ['--dry-run']]) await assert.rejects(set('flow.columns', value, ...options), message);
      assert.equal(file(), before);
    }
  });

  test(`config set switches an agent off and on, ${way}, and a dry run shows it`, async (t) => {
    const { project, get, set } = await configWorkspace(t, live);
    const planner = (await get('agents.planner')) as object;
    // The whole definition as `config get` shows it, and the switch alone.
    for (const value of [(active: boolean) => ({ ...planner, active }), (active: boolean) => ({ active })]) {
      const before = files(project);
      assert.match(await set('agents.planner', value(false), '--dry-run'), /adds agents\.planner\.active: false/);
      assert.deepEqual(files(project), before);
      await set('agents.planner', value(false));
      assert.deepEqual(switchedOff(project).agents, ['planner']);

      assert.match(await set('agents.planner', value(true), '--dry-run'), /removes agents\.planner\.active/);
      assert.deepEqual(switchedOff(project).agents, ['planner']);
      await set('agents.planner', value(true));
      assert.deepEqual(switchedOff(project).agents, []);
    }

    // A refused request is recorded in the activity log, as every refusal is; no other file changes.
    const kept = () => files(project).filter((entry) => !entry.startsWith('activity.jsonl '));
    const before = kept();
    await assert.rejects(set('agents.planner', { ...planner, active: 'no' }), /The "active" of an agent must be true or false\./);
    await assert.rejects(set('agents.nobody', { active: false }), /nobody/);
    assert.deepEqual(kept(), before);
  });
}

test('sync shares the switches, off and on again', async () => {
  const github = new FakeGitHub();
  const here = new Store(tempProject());
  const there = new Store(tempProject());
  await syncAll(here, github);
  await syncAll(there, github);

  switchOff(here);
  await syncAll(here, github);
  assert.deepEqual(switchedOff(here.projectDir), PLAN_OFF);
  await syncAll(there, github);
  assert.deepEqual(switchedOff(there.projectDir), PLAN_OFF);

  here.setFlow({ ...here.flow, columns: here.flow.columns.map(({ active: _active, ...column }) => column) }, { dirty: true });
  const { active: _active, ...planner } = here.getAgent('planner')!;
  here.saveAgent({ ...planner, dirty: true });
  await syncAll(here, github);
  await syncAll(there, github);
  assert.deepEqual(switchedOff(there.projectDir), { columns: [], agents: [] });
});

test('an agent issue in the old format keeps the local switch and is written with it', async () => {
  const github = new FakeGitHub();
  const definition = { name: 'planner', description: 'Plans.', instructions: 'Plan.' };
  const { number } = await github.createIssue({ title: 'agent: planner', body: `\`\`\`json\n${JSON.stringify(definition)}\n\`\`\``, labels: [AGENT_ISSUE_LABEL] });
  const store = new Store(tempProject());
  store.saveAgent({ ...store.getAgent('planner')!, active: false });
  await syncAll(store, github);
  assert.equal(store.getAgent('planner')!.active, false);
  const parsed = parseAgentIssue(github.issues.find((issue) => issue.number === number)!.body);
  assert.equal(parsed.kind === 'valid' && parsed.agent.active, false);
});

/** Whether the flow issue has the Plan column and the planner's issue has the planner switched off, as GitHub holds them. */
function sharedOff(github: FakeGitHub): { column: unknown; agent: unknown } {
  const flow = extractJsonBlock(github.issues.find((issue) => issue.labels.includes(FLOW_ISSUE_LABEL))!.body) as Flow;
  const planner = parseAgentIssue(github.issues.find((issue) => issue.title === 'agent: planner')!.body);
  assert.ok(planner.kind === 'valid');
  return { column: flow.columns.find((column) => column.id === 'plan')!.active, agent: planner.agent.active };
}

/** Empties the workspace of the project down to the repository name and runs `agent-mut rebuild` in it. */
async function rebuildEmptied(project: string, github: FakeGitHub): Promise<Store> {
  const dir = join(project, '.agent-mut');
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ repo: github.repo }));
  const ctx = { values: {}, positionals: ['rebuild'], port: 1, store: new Store(project), github, langfuse: noopLangfuse, safeLangfuse: () => noopLangfuse } as unknown as CommandContext;
  assert.equal(await rebuild(ctx), 0);
  return new Store(project);
}

/** The Plan column with its flow, and the planner with its instructions and settings. */
function configured(store: Store) {
  const { description, instructions, tools, model, role, active } = store.getAgent('planner')!;
  // A push of a changed flow writes the default budget limits out, which is not what this compares.
  const { budgets: _budgets, ...flow } = store.flow;
  return { flow, planner: { description, instructions, tools, model, role, active } };
}

test('the switches of the actions are shared, and agent-mut rebuild restores them with the configuration', async () => {
  const github = new FakeGitHub();
  const { store, act } = workspace();
  store.saveAgent({ name: 'checker', description: 'Checks', instructions: 'Check.', tools: ['read'], role: 'critic', dirty: true });
  store.saveAgent({ ...store.getAgent('planner')!, instructions: 'Plan it well.', tools: ['read'], model: 'm1', dirty: true });
  const columns = store.flow.columns.map((column) => (column.id === 'plan' ? { ...column, wipLimit: 3, critics: ['checker'], criticRounds: 1 } : column));
  store.setFlow({ ...store.flow, columns, rules: { allowedMoves: { plan: ['build'] }, requiredConditions: { plan: ['all_criteria_checked'] } } }, { dirty: true });
  // Shared once while on, so that the switches alone have to reach GitHub.
  await syncAll(store, github);
  const on = configured(store);

  await act('flow.switchColumn', { id: 'plan', active: false });
  await act('agent.switch', { name: 'planner', active: false });
  const off = configured(store);
  await syncAll(store, github);
  assert.deepEqual(sharedOff(github), { column: false, agent: false });

  const restored = await rebuildEmptied(store.projectDir, github);
  assert.deepEqual(switchedOff(store.projectDir), PLAN_OFF);
  assert.deepEqual(configured(restored), off);

  // On again from the rebuilt workspace: that is shared and restored too.
  const again = workspace({ dir: store.projectDir });
  await again.act('flow.switchColumn', { id: 'plan', active: true });
  await again.act('agent.switch', { name: 'planner', active: true });
  await syncAll(again.store, github);
  assert.deepEqual(sharedOff(github), { column: undefined, agent: undefined });

  const last = await rebuildEmptied(store.projectDir, github);
  assert.deepEqual(switchedOff(store.projectDir), { columns: [], agents: [] });
  assert.deepEqual(configured(last), on);
});

// The switch-off rules: every change of the columns by a person is checked, a sync and a rebuild are not.

test('a change may not newly switch off a first, a closing or a used column', () => {
  const check = (before: Flow, after: Flow, cards: string[] = []) => () => checkSwitchOff(before, after, cards.map((column) => ({ column })));
  const all = defaultFlow();
  assert.throws(check(all, flowWithOff('backlog')), /^Error: "Backlog" is the first column, so it cannot be switched off\.$/);
  assert.throws(check(all, flowWithOff('done')), /^Error: "Done" is the closing column, so it cannot be switched off\.$/);
  assert.throws(check(all, flowWithOff('plan'), ['plan', 'plan', 'spec']), /^Error: "Plan" holds 2 cards, so it cannot be switched off\. Move them to another column first\.$/);
  assert.doesNotThrow(check(all, flowWithOff('plan'), ['spec']));
  // What is so already, as after a sync, is not refused again, and switching on is always possible.
  const broken = flowWithOff('backlog', 'plan', 'done');
  assert.doesNotThrow(check(broken, broken, ['backlog', 'plan', 'done']));
  assert.doesNotThrow(check(broken, all, ['plan']));
});

const PLAN_AND_DONE_OFF = ['plan', 'done'];

/** Changes of the columns that are refused, with Plan and Done switched off and a card in Done. */
const REFUSED: Array<{ order?: string[]; open?: string; message: RegExp }> = [
  { order: ['plan', 'backlog', 'spec', 'build', 'review', 'done'], message: /"Plan" is switched off, so it cannot be the first column\. Switch "Plan" on first, with the action flow\.switchColumn\./ },
  { order: ['backlog', 'spec', 'build', 'review', 'done', 'plan'], message: /"Plan" is switched off, so it cannot be the last column\. Switch "Plan" on first, with the action flow\.switchColumn\./ },
  // Without "closes the issue" Done is switched off in effect, with its card in it.
  { open: 'done', message: /"Done" holds 1 card, so it cannot be switched off\. Move it to another column first\./ },
];

/** The rows as `change` of `REFUSED` proposes them. */
function changed<T extends { id: string }>(rows: T[], { order, open }: (typeof REFUSED)[number]): T[] {
  const ordered = order ? order.map((id) => rows.find((row) => row.id === id)!) : rows;
  return ordered.map((row) => (row.id === open ? { ...row, closes: false } : row));
}

function switchColumnsOff(store: Store, ids: string[]): void {
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((column) => (ids.includes(column.id) ? { ...column, active: false as const } : column)) }, { dirty: true });
}

/** A workspace with the columns of `REFUSED`, its status line, and a check that the flow is still as it was. */
function refusingWorkspace(llm?: FakeLlm) {
  const made = workspace({ llm });
  switchColumnsOff(made.store, PLAN_AND_DONE_OFF);
  made.store.createSpec({ title: 'Shipped', column: 'done' });
  const file = (): string => readFileSync(join(made.store.dir, 'flow.json'), 'utf8');
  const before = file();
  return {
    ...made,
    status: (): string => (made.state.data('app') as { status: string }).status,
    unchanged: () => assert.equal(file(), before),
  };
}

test("the Flow tab's Save flow and flow.save refuse what would switch a column off", async () => {
  for (const change of REFUSED) {
    for (const fromTab of [true, false]) {
      const { store, act, status, unchanged } = refusingWorkspace();
      await act('flow.save', { columns: changed(tabRows(store), change), fromTab });
      assert.match(status(), change.message);
      unchanged();
    }
  }
});

test('a reorder and a removal refuse to leave an inactive column first', async () => {
  const { store, act, status } = refusingWorkspace();
  const first = /"Plan" is switched off, so it cannot be the first column/;
  await act('flow.up', { columns: tabRows(store), id: 'plan' });
  await act('flow.remove', { columns: tabRows(store), id: 'spec' });
  const ids = store.flow.columns.map((column) => column.id);
  assert.deepEqual(ids, ['backlog', 'plan', 'build', 'review', 'done']);

  await act('flow.up', { columns: tabRows(store), id: 'plan' });
  assert.match(status(), first);
  await act('flow.remove', { columns: tabRows(store), id: 'backlog' });
  assert.match(status(), first);
  assert.deepEqual(store.flow.columns.map((column) => column.id), ids);
});

test("the Ask box's column operation refuses what would switch a column off", async () => {
  for (const change of REFUSED) {
    const columns = changed(defaultFlow().columns, change);
    const llm = new FakeLlm([{ reply: 'I will.', lookups: [], proposals: [], operations: [{ op: 'setFlow', columns }] }]);
    const { act, status, unchanged } = refusingWorkspace(llm);
    await act('chat.send', { text: 'change the columns' });
    await act('chat.accept', { message: 1, proposal: 0 });
    assert.match(status(), change.message);
    unchanged();
  }
});

test('config set refuses what would switch a column off', async () => {
  const project = tempProject();
  const store = new Store(project);
  switchColumnsOff(store, PLAN_AND_DONE_OFF);
  store.createSpec({ title: 'Shipped', column: 'done' });
  const file = (): string => readFileSync(join(store.dir, 'flow.json'), 'utf8');
  const before = file();
  const rows = JSON.parse((await cli(project, ['config', 'get', 'flow.columns'])).stdout) as Array<{ id: string }>;
  for (const change of REFUSED) {
    await assert.rejects(cli(project, ['config', 'set', 'flow.columns', JSON.stringify(changed(rows, change))]), change.message);
    assert.equal(file(), before);
  }
});

test('an unrelated save passes on a flow that has inactive columns first, closing and with cards', async () => {
  const { store, act } = workspace();
  // The cards are there before the columns are switched off: an inactive column takes none.
  const cards = ['backlog', 'plan', 'done'].map((column) => store.createSpec({ title: column, column }).id);
  switchColumnsOff(store, ['backlog', 'plan', 'done']);
  await act('flow.save', { columns: tabRows(store).map((row) => (row.id === 'spec' ? { ...row, title: 'Draft' } : row)), fromTab: true });
  assert.equal(store.flow.columns[1]!.title, 'Draft');
  assert.deepEqual(switchedOff(store.projectDir).columns, ['backlog', 'plan', 'done']);
  assert.deepEqual(cards.map((id) => store.getSpec(id)!.column), ['backlog', 'plan', 'done']);
});

test('sync and rebuild accept an inactive first or closing column, and an inactive column with cards', async () => {
  const github = new FakeGitHub();
  const here = new Store(tempProject());
  const there = new Store(tempProject());
  await syncAll(here, github);
  await syncAll(there, github);
  const card = there.createSpec({ title: 'Half planned', column: 'plan' });
  await syncAll(there, github);

  const off = ['backlog', 'plan', 'done'];
  switchColumnsOff(here, off);
  await syncAll(here, github);
  await syncAll(there, github);
  assert.deepEqual(switchedOff(there.projectDir).columns, off);
  assert.equal(there.getSpec(card.id)!.column, 'plan');

  rmSync(there.dir, { recursive: true });
  mkdirSync(there.dir);
  writeFileSync(join(there.dir, 'meta.json'), JSON.stringify({ repo: github.repo }));
  await syncAll(new Store(there.projectDir), github, { restore: true });
  assert.deepEqual(switchedOff(there.projectDir).columns, off);
  assert.deepEqual(new Store(there.projectDir).specs().map((spec) => spec.column), ['plan']);
});

// The action that switches one column off and on.

test('switching a column off and on again restores its agent, critics, limit and rules', async () => {
  const { store, act } = workspace();
  const columns = store.flow.columns.map((column) => (column.id === 'plan' ? { ...column, wipLimit: 3, critics: ['a-critic'], criticRounds: 1 } : column));
  store.setFlow({ ...store.flow, columns, rules: { allowedMoves: { plan: ['build'] }, requiredConditions: { plan: ['all_criteria_checked'] } } }, { dirty: true });
  const stored = (): unknown => JSON.parse(readFileSync(join(store.dir, 'flow.json'), 'utf8')) as unknown;
  const before = stored();

  await act('flow.switchColumn', { id: 'plan', active: false });
  assert.deepEqual(switchedOff(store.projectDir).columns, ['plan']);
  await act('flow.switchColumn', { id: 'plan', active: true });
  assert.deepEqual(stored(), before);
});

test('the action refuses the first, the closing and a used column, and writes nothing', async () => {
  const REFUSALS = [
    { id: 'backlog', message: /"Backlog" is the first column, so it cannot be switched off\./ },
    { id: 'done', message: /"Done" is the closing column, so it cannot be switched off\./ },
    { id: 'plan', message: /"Plan" holds 1 card, so it cannot be switched off\. Move it to another column first\./ },
  ];
  // The second time the first and closing columns are stored as off, as after a sync: they are active all the same.
  for (const stored of [[], ['backlog', 'done']]) {
    const { store, state, act } = workspace();
    switchColumnsOff(store, stored);
    store.createSpec({ title: 'Half planned', column: 'plan' });
    const file = (): string => readFileSync(join(store.dir, 'flow.json'), 'utf8');
    const before = file();
    for (const { id, message } of REFUSALS) {
      await act('flow.switchColumn', { id, active: false });
      assert.match((state.data('app') as { status: string }).status, message);
      assert.equal(file(), before);
    }
  }
});

test('a dry run of the switch says what would change, or why not, and writes nothing', async () => {
  const project = tempProject();
  const store = new Store(project);
  const dry = (id: string) => dryRun({ store, github: undefined, llm: new FakeLlm() }, 'flow.switchColumn', { id, active: false });
  const before = files(project);

  const accepted = await dry('plan');
  assert.equal(accepted.code, 0, accepted.text);
  assert.match(accepted.text, /adds flow\.columns\[2\]\.active: false/);
  const refused = await dry('backlog');
  assert.equal(refused.code, 1);
  assert.match(refused.text, /"Backlog" is the first column/);
  assert.deepEqual(files(project), before);
});

// The action that switches one agent off and on.

test('switching an agent off and on again restores its instructions and settings', async () => {
  const { store, act } = workspace();
  store.saveAgent({ ...store.getAgent('planner')!, tools: ['read'], harness: 'pi', fallbacks: ['claude'], model: 'm1' });
  const before = { ...store.getAgent('planner')!, dirty: true };
  const stored = (): unknown => new Store(store.projectDir).getAgent('planner');
  const loaded = stored() as object;

  await act('agent.switch', { name: 'planner', active: false });
  assert.deepEqual(stored(), { ...loaded, active: false, dirty: true });
  await act('agent.switch', { name: 'planner', active: true });
  assert.deepEqual(stored(), { ...loaded, dirty: true });
  assert.deepEqual(store.getAgent('planner'), before);
});

test('a dry run of the agent switch says what would change and writes nothing', async () => {
  const project = tempProject();
  const store = new Store(project);
  const before = files(project);

  const outcome = await dryRun({ store, github: undefined, llm: new FakeLlm() }, 'agent.switch', { name: 'planner', active: false });
  assert.equal(outcome.code, 0, outcome.text);
  assert.match(outcome.text, /adds agents\.planner\.active: false/);
  assert.deepEqual(files(project), before);
});

// An inactive column takes no card, by any route but a sync and a rebuild (tested above and below).

const PLAN_TAKES_NONE = /"Plan" is switched off, so it takes no card\. Switch "Plan" on first, with the action flow\.switchColumn\./;

/** The cards as they are stored: what a refusal leaves as it was. */
const cardsOf = (store: Store): unknown => new Store(store.projectDir).specs().map(({ id, title, body, column }) => [id, title, body, column]);

test('a move and a save refuse an inactive column, forward and backward, and write nothing', async () => {
  const { store, state, act } = workspace();
  const early = store.createSpec({ title: 'Early', column: 'spec' });
  const late = store.createSpec({ title: 'Late', column: 'build' });
  switchColumnsOff(store, ['plan']);
  const before = cardsOf(store);
  for (const { id } of [early, late]) {
    await act('spec.move', { card: id, column: 'plan' });
    assert.match((state.data('app') as { status: string }).status, PLAN_TAKES_NONE);
    assert.deepEqual(cardsOf(store), before);
  }
  await act('spec.save', { id: early.id, title: 'Renamed', body: 'New.', column: 'plan' });
  assert.match((state.data('app') as { status: string }).status, PLAN_TAKES_NONE);
  assert.deepEqual(cardsOf(store), before);
});

test("the Ask box's card operations refuse an inactive column and write nothing", async () => {
  const operations = [
    { op: 'createSpec', title: 'New', column: 'plan' },
    { op: 'updateSpec', id: 's1', title: 'Renamed', column: 'plan' },
  ];
  const { store, state, act } = workspace({ llm: new FakeLlm([{ reply: 'I will.', lookups: [], proposals: [], operations }]) });
  store.createSpec({ title: 'Early', column: 'spec' });
  switchColumnsOff(store, ['plan']);
  const before = cardsOf(store);
  await act('chat.send', { text: 'add a card to Plan and move the other there' });
  for (const proposal of [0, 1]) {
    await act('chat.accept', { message: 1, proposal });
    assert.match((state.data('app') as { status: string }).status, PLAN_TAKES_NONE);
    assert.deepEqual(cardsOf(store), before);
  }
  // Not even a number was taken for the refused card.
  assert.equal(store.createSpec({ title: 'Next' }).id, 's2');
});

test('the store puts no card into an inactive column, but saves one that is in it and lets it out', () => {
  const { store, runtime } = workspace();
  const card = store.createSpec({ title: 'Early', column: 'spec' });
  switchColumnsOff(store, ['plan']);
  assert.throws(() => store.createSpec({ title: 'New', column: 'plan' }), PLAN_TAKES_NONE);
  assert.throws(() => store.saveSpec({ ...card, column: 'plan' }), PLAN_TAKES_NONE);
  // As a run and a hand-in move a card.
  const refused = moveCard(runtime.context, card.id, 'spec', store.flow.columns[2]!, { actor: 'run' });
  assert.match(refused!.message, /^was not moved to Plan: "Plan" is switched off/);
  assert.equal(store.getSpec(card.id)!.column, 'spec');

  // A card that arrived there through a sync.
  const arrived = store.createSpec({ title: 'Arrived', column: 'plan' }, { arrived: true });
  store.saveSpec({ ...arrived, title: 'Still there' });
  assert.equal(store.getSpec(arrived.id)!.column, 'plan');
  store.saveSpec({ ...store.getSpec(arrived.id)!, column: 'spec' });
  assert.equal(store.getSpec(arrived.id)!.column, 'spec');
});

/** A workspace with the columns of `off` switched off, these allowed moves and no column agents, so a move starts none. */
function movingWorkspace(off: string[], allowedMoves: Record<string, string[]>) {
  const made = workspace();
  const { store } = made;
  store.setFlow({ ...store.flow, columns: store.flow.columns.map(({ agent: _agent, ...column }) => column), rules: { allowedMoves, requiredConditions: {} } }, { dirty: true });
  switchColumnsOff(store, off);
  /** Moves the card by hand and tells the column it is in afterwards. */
  const move = async (card: string, column: string): Promise<string> => {
    await made.act('spec.move', { card, column });
    return store.getSpec(card)!.column;
  };
  return { ...made, move, status: (): string => (made.state.data('app') as { status: string }).status };
}

test('a move by hand skips inactive columns, forward and backward, also under the allowed moves', async () => {
  for (const off of [['plan'], ['plan', 'build']]) {
    // The allowed moves name Plan, which is off: they lead past it, to the next or the previous active column.
    const { store, move, status } = movingWorkspace(off, { spec: ['plan'], review: ['plan'] });
    const next = off.includes('build') ? 'review' : 'build';
    const forward = store.createSpec({ title: 'Forward', column: 'spec' }).id;
    assert.equal(await move(forward, 'done'), 'spec');
    assert.match(status(), new RegExp(`Spec can only move to ${next === 'build' ? 'Build' : 'Review'}, not to Done\\.`));
    assert.equal(await move(forward, next), next);

    const back = store.createSpec({ title: 'Back', column: 'review' }).id;
    assert.equal(await move(back, 'backlog'), 'review');
    assert.match(status(), /Review can only move to Spec, not to Backlog\./);
    assert.equal(await move(back, 'spec'), 'spec');
  }
});

test('a card in an inactive column can be moved out, forward and backward, whatever its allowed moves say', async () => {
  const RULES: Array<Record<string, string[]>> = [{}, { plan: ['build'] }, { plan: [] }];
  for (const rules of RULES) {
    for (const to of ['spec', 'build']) {
      const { store, move } = movingWorkspace(['plan'], rules);
      // As after a sync.
      const card = store.createSpec({ title: 'Arrived', column: 'plan' }, { arrived: true }).id;
      assert.equal(await move(card, to), to, JSON.stringify(rules));
    }
  }
  // Only the nearest active column on either side is added to the allowed moves.
  const { store, move, status } = movingWorkspace(['plan'], { plan: [] });
  const card = store.createSpec({ title: 'Arrived', column: 'plan' }, { arrived: true }).id;
  assert.equal(await move(card, 'review'), 'plan');
  assert.match(status(), /Plan can only move to Spec or Build, not to Review\./);
});

// The routes on which nobody names a column: the card goes to the first one, which is active whatever is stored.
test('a new card, a restored card and the card of a removed column go to the first column, not to an inactive one', async () => {
  const { store, act } = workspace();
  const arrived = store.createSpec({ title: 'Arrived', column: 'plan' }, { arrived: true });
  const moved = store.createSpec({ title: 'Moved', column: 'spec' });
  switchColumnsOff(store, ['backlog', 'plan']);

  await act('spec.create', { title: 'New' });
  assert.equal(store.specs().find((spec) => spec.title === 'New')?.column, 'backlog');

  await act('spec.archiveConfirm', { id: arrived.id });
  await act('spec.restore', { id: arrived.id });
  assert.equal(store.getSpec(arrived.id)!.column, 'backlog');

  await act('flow.remove', { columns: tabRows(store), id: 'spec' });
  assert.equal(store.getSpec(moved.id)!.column, 'backlog');
});

test('a move on the GitHub Project into an inactive column is undone', async () => {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await connectProject(store, github);
  const card = store.createSpec({ title: 'Login', column: 'build' });
  await syncAll(store, github);
  switchColumnsOff(store, ['plan']);
  await syncAll(store, github);

  const project = github.projects.get(1)!;
  const option = (name: string): string => project.status.options.find((o) => o.name === name)!.id;
  project.items[0]!.optionId = option('Plan');
  project.items[0]!.setBy = 'bob';
  await syncAll(store, github, { move: (id, column) => store.saveSpec({ ...store.getSpec(id)!, column }) });
  assert.equal(store.getSpec(card.id)!.column, 'build');
  assert.equal(project.items[0]!.optionId, option('Build'));
  assert.match(github.comments.at(-1)!.body, /The move was undone: "Plan" is switched off/);
});

test('a sync pulls a move into a column that is switched off here', async () => {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  const card = store.createSpec({ title: 'Login', column: 'build' });
  await syncAll(store, github);
  switchColumnsOff(store, ['plan']);
  await syncAll(store, github);

  await github.editIssue(store.getSpec(card.id)!.issue!, { addLabels: ['flow:plan'], removeLabels: ['flow:build'] });
  await syncAll(store, github);
  assert.equal(store.getSpec(card.id)!.column, 'plan');
});

test('status and render leave out an empty inactive column, mark one with cards and name what is off', async (t) => {
  const project = tempProject();
  const store = new Store(project);
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.server.close());
  const { port } = app.server.address() as AddressInfo;
  store.createSpec({ title: 'Held', column: 'plan' });
  await settle();
  // Port 1 has no server, so the files are read; `port` asks the running workspace.
  const run = async (args: string[], at = 1): Promise<string> =>
    (await promisify(execFile)('node', [bin, ...args, '--port', String(at), '--no-github'], { cwd: project, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } })).stdout;
  const status = await run(['status']);
  const rendered = await run(['render', '--tab', 'board']);
  assert.doesNotMatch(status + rendered, /switched off|Switched off/);

  // The Spec column is empty, the Plan column holds a card.
  switchColumnsOff(store, ['spec', 'plan']);
  store.saveAgent({ ...store.getAgent('planner')!, active: false, dirty: true });
  await settle();

  const off = await run(['status']);
  assert.match(off, /^Plan \(planner\) \[switched off\]: 1\n {2}local {2}Held/m);
  assert.doesNotMatch(off, /^Spec /m);
  assert.match(off, /^Switched off — columns: Spec, Plan; agents: planner$/m);
  assert.equal(await run(['status'], port), off);

  for (const at of [1, port]) {
    const board = await run(['render', '--tab', 'board'], at);
    assert.match(board, /^### Plan · planner · switched off \(1\)$/m);
    assert.doesNotMatch(board, /^### Spec/m);
    assert.match(board, /^Switched off — columns: Spec, Plan; agents: planner$/m);
  }
  // A column that takes no card offers no move to it.
  const actions = boardMarkdown(boardState(store, DEFAULT_DONE_MODE, Date.now()), { actions: true });
  assert.match(actions, /^### Plan · planner · switched off \(1\)$/m);
  assert.match(actions, /^### Build.*move a card here/m);

  store.setFlow({ ...store.flow, columns: store.flow.columns.map(({ active: _active, ...column }) => column) }, { dirty: true });
  const { active: _active, ...planner } = store.getAgent('planner')!;
  store.saveAgent(planner);
  await settle();
  assert.equal(await run(['status']), status);
  assert.equal(await run(['render', '--tab', 'board']), rendered);
});

test('the board, flow and agents areas flag what is switched off, and nothing when nothing is', () => {
  const store = new Store(tempProject());
  const context = { store, apiKeySet: false, admin: () => true, roles: () => '' } as unknown as ApiContext;
  type Flagged = Array<{ id?: string; name?: string; off?: true }>;
  const read = (name: string): any => AREAS.find((area) => area.name === name)!.read(context, new URLSearchParams());
  const flagged = (rows: Flagged): unknown[] => rows.filter((row) => 'off' in row).map((row) => row.id ?? row.name);
  const all = (): unknown[] => {
    const flow = read('flow');
    return [flagged(read('board').columns), flagged(flow.columns), flagged(flow.agents), flagged(read('agents').agents), read('board').switchedOff];
  };
  assert.deepEqual(all(), [[], [], [], [], undefined]);

  // The first column is only stored as off, so it counts as active.
  switchColumnsOff(store, ['backlog', 'plan']);
  store.saveAgent({ ...store.getAgent('planner')!, active: false, dirty: true });
  assert.deepEqual(all(), [['plan'], ['plan'], ['planner'], ['planner'], { columns: ['Plan'], agents: ['planner'] }]);
});

// An agent that is switched off is never started, whoever asks for the work.

function switchAgentOff(store: Store, name: string): void {
  store.saveAgent({ ...store.getAgent(name)!, active: false });
}

/**
 * A workspace whose model records which agent each call is for. `during` runs while that agent works, and the critics
 * `judge` and `second` answer with `verdict`.
 */
function startsWorkspace(during: (agent: string, store: Store) => void = () => {}, verdict: 'pass' | 'changes' = 'pass') {
  const starts: string[] = [];
  const llm = new FakeLlm();
  const made = workspace({ llm });
  const critics = ['judge', 'second'];
  for (const name of critics) made.store.saveAgent({ name, description: 'Judges.', instructions: 'Judge.', tools: [], role: 'critic', dirty: true });
  llm.json = async (request) => {
    const agent = /^You are "([^"]+)"/.exec(request.system)![1]!;
    starts.push(agent);
    during(agent, made.store);
    if (!critics.includes(agent)) return { body: 'Written.', comment: 'Done.' };
    return { verdict, findings: verdict === 'changes' ? [{ problem: 'Thin.', where: 'Plan' }] : [], summary: 'Seen.' };
  };
  return { ...made, starts };
}

/** A run with the real column step, or with `execute` in its place, to its end. */
async function runBoard(made: ReturnType<typeof workspace>, execute?: Execute, limits: Partial<RunLimits> = {}) {
  const { context } = made.runtime;
  const controller = new RunController(context, execute ?? ((id, run) => runColumnAgentOutcome(context, id, run)));
  controller.start(limits);
  await controller.idle();
  return controller.current!;
}

const DONE_STEP = { ok: true, denied: [], commands: [] };

function planCritics(store: Store, critics: string[]): void {
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((column) => (column.id === 'plan' ? { ...column, critics } : column)) }, { dirty: true });
}

/** Puts a reviewer on Review and a builder, which changes files, on Build. */
function reviewingFlow(store: Store): void {
  store.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Build.', tools: ['read', 'edit'], dirty: true });
  store.saveAgent({ name: 'reviewer', description: 'Reviews.', instructions: 'Review.', tools: ['read', 'review'], dirty: true });
  const agents: Record<string, string> = { build: 'builder', review: 'reviewer' };
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((column) => (agents[column.id] ? { ...column, agent: agents[column.id] } : column)) }, { dirty: true });
}

test('a move by hand and spec.run start no switched-off agent', async () => {
  const { store, state, act, starts } = startsWorkspace();
  switchAgentOff(store, 'planner');
  const card = store.createSpec({ title: 'Early', column: 'spec' }).id;

  await act('spec.move', { card, column: 'plan' });
  await settle();
  const moved = store.getSpec(card)!;
  assert.deepEqual([moved.column, moved.humanNeeded, store.running.has(card), store.usage(card).attempts], ['plan', undefined, false, 0]);

  await act('spec.run', { id: card });
  await settle();
  assert.match((state.data('app') as { status: string }).status, /The column "Plan" has no agent\./);
  assert.deepEqual(starts, []);

  // An external agent that is off has no card waiting for it.
  store.saveAgent({ ...store.getAgent('planner')!, external: true });
  assert.equal(store.externalAgent('plan'), undefined);
});

test('a run after a cut-off one takes a card past the columns of switched-off agents and starts none', async () => {
  const made = startsWorkspace();
  const { store, starts } = made;
  const card = store.createSpec({ title: 'Early', column: 'spec' }).id;
  switchAgentOff(store, 'spec-writer');
  switchAgentOff(store, 'planner');
  store.saveRun({ id: 'r0', status: 'running', startedAt: new Date().toISOString(), host: 'another', limits: DEFAULT_LIMITS, specs: [card], current: card, steps: [], use: { agentRuns: 0, seconds: 0, modelRuns: 0 } });

  const run = await runBoard(made);
  assert.deepEqual(starts, []);
  assert.deepEqual([store.getSpec(card)!.column, run.status, run.use.agentRuns], ['review', 'finished', 0]);
  assert.equal(store.getRun('r0')!.status, 'stopped');
});

test('an agent switched off while its spec waits for its turn is not started, and the card stays', async () => {
  const made = startsWorkspace();
  const { store } = made;
  const first = store.createSpec({ title: 'First', column: 'plan' }).id;
  const queued = store.createSpec({ title: 'Queued', column: 'spec' }).id;
  const started: string[] = [];
  const run = await runBoard(
    made,
    async (id, { runId }) => {
      started.push(id);
      // The other spec has its agent run counted and waits for this one to end.
      await until(() => store.getRun(runId!)!.steps.some((step) => step.spec === queued && step.message.includes('works on')));
      switchAgentOff(store, 'spec-writer');
      return DONE_STEP;
    },
    { maxParallelBuilds: 2 },
  );
  assert.deepEqual(started, [first]);
  assert.deepEqual([store.getSpec(queued)!.column, store.getSpec(queued)!.humanNeeded, run.status, run.use.agentRuns], ['spec', undefined, 'finished', 1]);
  assert.ok(run.steps.some((step) => step.message === 'stays in Spec: the agent "spec-writer" is switched off'));
});

test('a review that is to be done again is not started for a switched-off agent, and the card stays', async () => {
  const made = startsWorkspace();
  const { store } = made;
  reviewingFlow(store);
  const card = store.createSpec({ title: 'Late', column: 'review' }).id;
  let started = 0;
  const run = await runBoard(made, async () => {
    started++;
    switchAgentOff(store, 'reviewer');
    // Approved, but GitHub cannot merge it: the review would be done again.
    return { ...DONE_STEP, verdict: 'approve', stale: true };
  });
  assert.equal(started, 1);
  assert.deepEqual([store.getSpec(card)!.column, store.getSpec(card)!.humanNeeded, run.status], ['review', undefined, 'finished']);
});

test('a rejected change is not sent to a switched-off builder, and the card stays with the review', async () => {
  const made = startsWorkspace();
  const { store } = made;
  reviewingFlow(store);
  switchAgentOff(store, 'builder');
  const card = store.createSpec({ title: 'Late', column: 'review' }).id;
  const started: string[] = [];
  await runBoard(made, async (id) => {
    started.push(store.getSpec(id)!.column);
    return { ...DONE_STEP, verdict: 'reject', review: 'It does not work.' };
  });
  assert.deepEqual(started, ['review']);
  assert.equal(store.getSpec(card)!.column, 'review');
  assert.match(store.getSpec(card)!.humanNeeded ?? '', /It does not work\./);
});

test('a rework round of a switched-off agent does not start: the card stays with the findings of the critic', async () => {
  const made = startsWorkspace((agent, store) => agent === 'judge' && switchAgentOff(store, 'planner'), 'changes');
  const { store, act, starts } = made;
  planCritics(store, ['judge']);
  const card = store.createSpec({ title: 'Early', column: 'plan' }).id;

  const run = await runBoard(made);
  assert.deepEqual(starts, ['planner', 'judge']);
  const spec = store.getSpec(card)!;
  assert.deepEqual([spec.column, spec.humanNeeded, store.running.has(card), run.status], ['plan', undefined, false, 'finished']);
  assert.match(spec.pendingComments.join('\n'), /asked for changes in Plan/);
  await act('spec.move', { card, column: 'spec' });
  assert.equal(store.getSpec(card)!.column, 'spec');
});

test('a switched-off critic is left out, also one that is switched off while the round goes on', async () => {
  for (const off of ['before', 'during']) {
    const made = startsWorkspace((agent, store) => off === 'during' && agent === 'judge' && switchAgentOff(store, 'second'));
    const { store, starts } = made;
    planCritics(store, ['judge', 'second']);
    if (off === 'before') switchAgentOff(store, 'second');
    const card = store.createSpec({ title: 'Early', column: 'plan' }).id;
    await runBoard(made);
    assert.deepEqual(starts, ['planner', 'judge'], off);
    assert.equal(store.getSpec(card)!.column, 'review', off);
  }
});

test('an agent that is switched off while it works finishes, and its card moves on', async () => {
  const made = startsWorkspace((agent, store) => switchAgentOff(store, agent));
  const { store, starts } = made;
  const card = store.createSpec({ title: 'Early', column: 'plan' }).id;
  await runBoard(made);
  assert.deepEqual(starts, ['planner']);
  assert.deepEqual([store.getSpec(card)!.body.trim(), store.getSpec(card)!.column], ['Written.', 'review']);
});

// A run and `spec.run` treat a switched-off column as a column without an agent.

/** An agent run that records the column it was started in; `answer` may replace the outcome of a step. */
function recording(store: Store, answer: (column: string) => object = () => ({})) {
  const started: string[] = [];
  const execute: Execute = async (id) => {
    const { column } = store.getSpec(id)!;
    started.push(column);
    return { ...DONE_STEP, ...answer(column) };
  };
  return { started, execute };
}

test('a run skips each switchable column that is off, the one before the closing column too', async () => {
  const CASES = [
    { off: 'spec', started: ['plan', 'build', 'review'], end: 'review' },
    { off: 'plan', started: ['spec', 'build', 'review'], end: 'review' },
    { off: 'build', started: ['spec', 'plan', 'review'], end: 'review' },
    { off: 'review', started: ['spec', 'plan', 'build'], end: 'build' },
  ];
  for (const { off, started, end } of CASES) {
    const made = workspace();
    const { store } = made;
    reviewingFlow(store);
    const card = store.createSpec({ title: 'Early', column: 'backlog' }).id;
    switchColumnsOff(store, [off]);
    const steps = recording(store);
    await runBoard(made, steps.execute);
    assert.deepEqual(steps.started, started, off);
    assert.equal(store.getSpec(card)!.column, end, off);
    assert.match(store.getSpec(card)!.humanNeeded ?? '', /a person reviews and merges it/, off);
  }
});

test('a change that is sent back skips each switchable column that is off', async () => {
  // Plan has an agent that changes files too, so that there is a column to send back to when Build or Review is off.
  const CASES = [
    { off: 'spec', from: 'review', started: ['review', 'build', 'review'], end: 'review' },
    { off: 'plan', from: 'review', started: ['review', 'build', 'review'], end: 'review' },
    { off: 'build', from: 'review', started: ['review', 'plan', 'review'], end: 'review' },
    { off: 'review', from: 'build', started: ['build', 'plan', 'build'], end: 'build' },
  ];
  for (const { off, from, started, end } of CASES) {
    const made = workspace();
    const { store } = made;
    reviewingFlow(store);
    store.setFlow({ ...store.flow, columns: store.flow.columns.map((column) => (column.id === 'plan' ? { ...column, agent: 'builder' } : column)) }, { dirty: true });
    const card = store.createSpec({ title: 'Late', column: from }).id;
    switchColumnsOff(store, [off]);
    let rejected = false;
    const steps = recording(store, () => {
      if (rejected) return {};
      rejected = true;
      return { verdict: 'reject', review: 'It does not work.' };
    });
    await runBoard(made, steps.execute);
    assert.deepEqual(steps.started, started, off);
    assert.equal(store.getSpec(card)!.column, end, off);
  }
});

test('a column switched off or on while a run goes is skipped or taken from then on', async () => {
  for (const active of [false, true]) {
    const made = workspace();
    const { store } = made;
    const card = store.createSpec({ title: 'Early', column: 'spec' }).id;
    if (active) switchColumnsOff(store, ['plan']);
    const steps = recording(store, (column) => {
      if (column !== 'spec') return {};
      if (active) store.setFlow({ ...store.flow, columns: store.flow.columns.map(({ active: _active, ...one }) => one) }, { dirty: true });
      else switchColumnsOff(store, ['plan']);
      return {};
    });
    await runBoard(made, steps.execute);
    assert.deepEqual(steps.started, active ? ['spec', 'plan'] : ['spec'], String(active));
    assert.equal(store.getSpec(card)!.column, 'review', String(active));
    assert.doesNotMatch(store.getSpec(card)!.pendingComments.join('\n'), /was not moved/);
  }
});

test('a card in a switched-off column starts no agent: a run moves it on, and spec.run answers as for no agent', async () => {
  for (const external of [false, true]) {
    const made = startsWorkspace();
    const { store, state, act, starts } = made;
    store.saveAgent({ ...store.getAgent('planner')!, ...(external ? { external: true as const } : {}), dirty: true });
    switchColumnsOff(store, ['plan']);
    // As after a sync.
    const card = store.createSpec({ title: 'Arrived', column: 'plan' }, { arrived: true }).id;

    await act('spec.run', { id: card });
    await settle();
    assert.match((state.data('app') as { status: string }).status, /The column "Plan" has no agent\./);
    await runColumnAgentOutcome(made.runtime.context, card);
    assert.deepEqual([store.getSpec(card)!.column, store.usage(card).attempts], ['plan', 0]);

    await runBoard(made);
    assert.deepEqual(starts, []);
    assert.equal(store.getSpec(card)!.column, 'review');
  }
});

test('a column switched off while its spec waits for its turn starts no agent, and the card goes on', async () => {
  const made = workspace();
  const { store } = made;
  store.createSpec({ title: 'First', column: 'plan' });
  const queued = store.createSpec({ title: 'Queued', column: 'spec' }).id;
  const started: string[] = [];
  await runBoard(
    made,
    async (id, { runId }) => {
      started.push(`${id === queued ? 'queued' : 'first'} in ${store.getSpec(id)!.column}`);
      if (id !== queued) {
        await until(() => store.getRun(runId!)!.steps.some((step) => step.spec === queued && step.message.includes('works on')));
        // As a sync may do it: the column holds a card.
        switchColumnsOff(store, ['spec']);
      }
      return DONE_STEP;
    },
    { maxParallelBuilds: 2 },
  );
  assert.deepEqual(started, ['first in plan', 'queued in plan']);
});

test('only an explicit false switches a column or an agent off', () => {
  for (const active of [true, null, 0, 'false', 'off']) {
    const columns = normalizeFlow({ columns: [{ id: 'backlog', title: 'Backlog', active }] }).columns;
    assert.ok(!('active' in columns[0]!), `column with ${JSON.stringify(active)}`);
    const store = new Store(oldWorkspace({}, { active }));
    assert.ok(!('active' in store.getAgent('spec-writer')!), `agent with ${JSON.stringify(active)}`);
  }
});
