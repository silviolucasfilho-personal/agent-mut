// Several named flows, one of them active: `flow.copy`, `flow.use`, their refusals, the displays, and sharing.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { actionNames } from '../src/agents/action-registry.ts';
import { runController } from '../src/agents/builtin.ts';
import { boardState } from '../src/agents/views/state.ts';
import { AREAS } from '../src/api/areas.ts';
import { createApp } from '../src/server.ts';
import { Bus } from '../src/bus/bus.ts';
import { dryRun } from '../src/cli/change.ts';
import { rebuild } from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { configOf } from '../src/cli/config.ts';
import { DEFAULT_DONE_MODE } from '../src/core/doneFilter.ts';
import { noPermission } from '../src/core/failures.ts';
import { DEFAULT_BUDGETS, defaultFlow } from '../src/core/flow.ts';
import type { Column, Flow } from '../src/core/flow.ts';
import { createTools } from '../src/mcp/tools.ts';
import { Store } from '../src/core/store.ts';
import { extractJsonBlock, FLOW_ISSUE_LABEL, FLOWS_ISSUE_LABEL, jsonBlock, syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { FakeGitHub, FakeLlm, tempProject, until, workspace } from './helpers.ts';

type Made = ReturnType<typeof workspace>;

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));
const cli = async (cwd: string, ...args: string[]): Promise<string> =>
  (await promisify(execFile)('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } })).stdout;

/** Runs an action and says whether it was applied, and why not. */
async function send(made: Made, name: string, context: Record<string, unknown>): Promise<{ applied: boolean; failure: string }> {
  let result = { applied: false, failure: '' };
  await made.runtime.dispatch({ name, context: context as never }, (applied, failure) => (result = { applied, failure: failure ?? '' }));
  return result;
}

const flowsFile = (store: Store): string => join(store.dir, 'flows.json');
const readFlowsFile = (store: Store): string => (existsSync(flowsFile(store)) ? readFileSync(flowsFile(store), 'utf8') : '');
const ids = (store: Store): string[] => store.flow.columns.map((column) => column.id);

/** Every file but the activity log, with its content and the time it was written. */
function files(store: Store): string[] {
  return readdirSync(store.dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file !== 'activity.jsonl' && statSync(join(store.dir, file)).isFile())
    .sort()
    .map((file) => `${file} ${statSync(join(store.dir, file)).mtimeMs} ${readFileSync(join(store.dir, file), 'utf8')}`);
}

function setColumns(store: Store, change: (column: Column) => Column): void {
  store.setFlow({ ...store.flow, columns: store.flow.columns.map(change) }, { dirty: true });
}

/** `short` is active, with a session column (Build) and a switched-off one (Review). */
async function shortWorkspace(options: Parameters<typeof workspace>[0] = {}): Promise<Made> {
  const made = workspace(options);
  await made.act('flow.use', { id: 'short' });
  setColumns(made.store, (c) => (c.id === 'build' ? { ...c, agent: 'planner', worker: 'session' } : c.id === 'review' ? { ...c, active: false } : c));
  return made;
}

const switches = (store: Store): unknown[] => store.flow.columns.map((c) => [c.id, c.active, c.worker]);
const SHORT_SWITCHES = [['backlog', undefined, undefined], ['build', undefined, 'session'], ['review', false, undefined], ['done', undefined, undefined]];

test('a workspace from before is the flow full, and loading writes nothing', () => {
  const made = workspace();
  const before = files(made.store);
  const store = new Store(made.store.projectDir);
  store.readChanges();
  assert.equal(store.activeFlowId(), 'full');
  assert.equal(store.sharedFlows(), undefined);
  assert.equal('flow' in boardState(store, DEFAULT_DONE_MODE, Date.now()), false);
  assert.deepEqual(files(store), before);
});

test('actions lists flow.use and flow.copy', () => {
  for (const name of ['flow.use', 'flow.copy']) assert.ok(actionNames().includes(name), name);
});

test('flow.copy stores the title, columns and rules of the active flow, and leaves it active', async () => {
  const made = workspace();
  setColumns(made.store, (c) => (c.id === 'plan' ? { ...c, active: false } : c.id === 'spec' ? { ...c, worker: 'session' } : c));
  made.store.setFlow({ ...made.store.flow, rules: { allowedMoves: { backlog: ['spec'] }, requiredConditions: {} } }, { dirty: true });
  const flowJson = readFileSync(join(made.store.dir, 'flow.json'), 'utf8');
  assert.equal((await send(made, 'flow.copy', { id: 'mine-2' })).applied, true);
  const { active, flows } = JSON.parse(readFlowsFile(made.store));
  assert.equal(active, 'full');
  const { name, columns, rules } = made.store.flow;
  assert.deepEqual(flows, { 'mine-2': { name, columns, rules } });
  assert.equal(readFileSync(join(made.store.dir, 'flow.json'), 'utf8'), flowJson);
  assert.equal(made.store.flowsDirty, true);
});

test('flow.copy refuses an invalid, shipped or taken name, and a dry run writes nothing', async () => {
  const made = workspace();
  await made.act('flow.copy', { id: 'mine' });
  await made.act('flow.use', { id: 'mine' });
  await made.act('flow.copy', { id: 'other' });
  made.store.setFlowsDirty(false);
  const before = files(made.store);
  const cases: Array<[string, RegExp]> = [
    ['Mine', /is not a valid flow name/],
    ['a b', /is not a valid flow name/],
    ['a'.repeat(33), /is not a valid flow name/],
    ['full', /is the name of a shipped flow/],
    ['short', /is the name of a shipped flow/],
    ['board', /is the name of a shipped flow/],
    ['mine', /There is already a flow named "mine"/],
    ['other', /There is already a flow named "other"/],
  ];
  for (const [id, message] of cases) {
    assert.match((await send(made, 'flow.copy', { id })).failure, message);
    const tried = await dryRun({ store: made.store, github: undefined, llm: new FakeLlm() }, 'flow.copy', { id });
    assert.equal(tried.code, 1);
    assert.match(tried.text, message);
  }
  assert.equal((await dryRun({ store: made.store, github: undefined, llm: new FakeLlm() }, 'flow.copy', { id: 'third' })).code, 0);
  assert.deepEqual(files(made.store), before);
});

test('flow.copy works while a run is going', async () => {
  const made = workspace();
  Object.defineProperty(runController(made.runtime.context), 'running', { get: () => true });
  assert.equal((await send(made, 'flow.copy', { id: 'mine' })).applied, true);
});

test('flow.use makes short, board and a copy active, in the format of flow.json', async () => {
  const made = workspace();
  const { store } = made;
  setColumns(store, (c) => (c.id === 'build' ? { ...c, agent: 'planner', wipLimit: 5, worker: 'session' } : c));
  await made.act('flow.copy', { id: 'mine' });
  await made.act('flow.use', { id: 'short' });
  assert.equal(store.activeFlowId(), 'short');
  assert.equal(store.flow.name, 'Short flow');
  assert.deepEqual(ids(store), ['backlog', 'build', 'review', 'done']);
  assert.deepEqual(store.flow.columns[1], { id: 'build', title: 'Build', agent: 'planner', wipLimit: 5, worker: 'session' });
  const written = JSON.parse(readFileSync(join(store.dir, 'flow.json'), 'utf8'));
  assert.deepEqual(written, store.flow);
  assert.equal('active' in written || 'id' in written, false);

  await made.act('flow.use', { id: 'board' });
  assert.equal(store.flow.name, 'Plain board');
  assert.deepEqual(ids(store), ['backlog', 'doing', 'done']);
  assert.ok(store.flow.columns.every((c) => c.agent === undefined));

  await made.act('flow.use', { id: 'mine' });
  assert.equal(store.activeFlowId(), 'mine');
  assert.deepEqual(ids(store), defaultFlow().columns.map((c) => c.id));
  assert.equal(new Store(store.projectDir).flow.columns[3]!.worker, 'session');
});

test('an edit of a flow is there after leaving it and coming back', async () => {
  const made = workspace();
  await made.act('rules.save', { rules: { allowedMoves: { backlog: ['spec'] } } });
  await made.act('flow.use', { id: 'short' });
  // Compared as a boolean: asserting on `rules` itself would narrow its type for the rest of the test.
  assert.equal(made.store.flow.rules === undefined, true);
  await made.act('rules.save', { rules: { allowedMoves: { backlog: ['build'] } } });
  await made.act('flow.use', { id: 'full' });
  assert.deepEqual(made.store.flow.rules?.allowedMoves, { backlog: ['spec'] });
  await made.act('flow.use', { id: 'short' });
  assert.deepEqual(made.store.flow.rules?.allowedMoves, { backlog: ['build'] });
});

test('a switch keeps the budgets, checks, guardrails, project, agents and settings', async () => {
  const made = workspace();
  const { store } = made;
  const budgets = { spec: { modelRuns: 7, minutes: 9, attempts: 2 }, run: { modelRuns: 11, hours: 1 } };
  const guardrails = { protectedPaths: ['secret/'], sizeLimits: { maxFiles: 3, maxLines: 40 } };
  const checks = { install: [], commands: [['true']], timeoutSeconds: 5 };
  store.setFlow({ ...store.flow, budgets, guardrails, checks, project: { number: 4 } }, { dirty: true });
  const workspaceParts = () => {
    const { budgets, checks, guardrails, agents, settings } = configOf(store, {});
    return { budgets, checks, guardrails, agents, settings, project: store.flow.project };
  };
  const before = workspaceParts();
  await made.act('flow.use', { id: 'board' });
  assert.equal(store.activeFlowId(), 'board');
  assert.deepEqual(workspaceParts(), before);
});

for (const file of ['flows.json', 'flow.json']) {
  test(`a switch that cannot write ${file} leaves the flows as they were`, async () => {
    const made = workspace();
    await made.act('flow.copy', { id: 'mine' });
    const flowJson = readFileSync(join(made.store.dir, 'flow.json'), 'utf8');
    const flows = readFlowsFile(made.store);
    mkdirSync(join(made.store.dir, `${file}.tmp`));
    const { applied, failure } = await send(made, 'flow.use', { id: 'board' });
    assert.equal(applied, false);
    assert.match(failure, /The flow could not be written/);
    assert.equal(readFlowsFile(made.store), flows);
    assert.equal(readFileSync(join(made.store.dir, 'flow.json'), 'utf8'), flowJson);
    assert.equal(made.store.flow.name, 'Spec-driven development');
  });
}

test('the active flow, a dry run and an unknown name write nothing', async () => {
  const made = workspace();
  const before = files(made.store);
  assert.equal((await send(made, 'flow.use', { id: 'full' })).applied, true);
  assert.equal((await dryRun({ store: made.store, github: undefined, llm: new FakeLlm() }, 'flow.use', { id: 'board' })).code, 0);
  for (const id of ['nope', 'constructor']) assert.match((await send(made, 'flow.use', { id })).failure, new RegExp(`There is no flow named "${id}"`));
  assert.deepEqual(files(made.store), before);
});

test('a switch is refused while a run is going or an agent works', async () => {
  const made = workspace();
  const spec = made.store.createSpec({ title: 'Login' });
  const controller = runController(made.runtime.context);
  Object.defineProperty(controller, 'running', { get: () => true, configurable: true });
  const before = files(made.store);
  assert.match((await send(made, 'flow.use', { id: 'board' })).failure, /A run is going/);
  Object.defineProperty(controller, 'running', { get: () => false });
  made.store.setRunning(spec.id, true);
  assert.match((await send(made, 'flow.use', { id: 'board' })).failure, /An agent is working/);
  assert.deepEqual(files(made.store), before);
});

test('a dry run from the command line reports the run and the working agent of the running workspace', async (t) => {
  const project = tempProject();
  const store = new Store(project);
  const spec = store.createSpec({ title: 'Login' });
  const app = createApp({ store, llm: new FakeLlm(), github: undefined });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => {
    app.server.closeAllConnections();
    app.server.close();
  });
  const { port } = app.server.address() as AddressInfo;
  const commands = [
    ['act', 'flow.use', '{"id":"board"}'],
    ['config', 'set', 'flow.active', '"board"'],
  ];
  const refused = async (message: RegExp): Promise<void> => {
    for (const command of commands) {
      const args = [bin, ...command, '--dry-run', '--port', String(port), '--no-github'];
      await assert.rejects(promisify(execFile)('node', args, { cwd: project, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }), message);
    }
  };
  store.setRunning(spec.id, true);
  await refused(/An agent is working/);
  store.setRunning(spec.id, false);
  Object.defineProperty(runController(app.runtime.context), 'running', { get: () => true });
  await refused(/A run is going/);
  assert.equal(store.activeFlowId(), 'full');
});

/** The app of a new project, listening as a running workspace does; `spec` is a card in Backlog. */
async function running(t: TestContext) {
  const project = tempProject();
  const store = new Store(project);
  const spec = store.createSpec({ title: 'Login' });
  const app = createApp({ store, llm: new FakeLlm(), github: undefined });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => {
    app.server.closeAllConnections();
    app.server.close();
  });
  const { port } = app.server.address() as AddressInfo;
  return { project, store, spec, app, port };
}

test('status and render of a running workspace name the active flow', async (t) => {
  const { project, store, app, port } = await running(t);
  await app.runtime.dispatch({ name: 'flow.use', context: { id: 'board' } as never });
  assert.equal(store.activeFlowId(), 'board');
  for (const command of [['status'], ['render', '--tab', 'board']]) {
    const args = [bin, ...command, '--port', String(port), '--no-github'];
    const { stdout } = await promisify(execFile)('node', args, { cwd: project, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } });
    assert.match(stdout, /Flow: board/, command[0]);
  }
});

/** The MCP tools of a server of their own, and a dry run of `flow.use` through them. */
function mcp(projectDir: string, port: number, llm: FakeLlm = new FakeLlm()) {
  const tools = createTools({ projectDir, port, github: undefined, newLlm: () => llm, apiKeySet: false, langfuse: noopLangfuse, reader: undefined, share: async () => undefined });
  const call = (name: string, args: Record<string, unknown> = {}) => tools.call(`agent_mut_${name}`, args as never, 'mcp:test')!;
  const tryUse = () => call('act', { action: 'flow.use', args: { id: 'board' }, dry_run: true });
  return { tools, call, tryUse };
}

/** A model whose answers wait for `release`, so that a run is still going when the test looks. */
class HeldLlm extends FakeLlm {
  release!: () => void;
  private readonly gate = new Promise<void>((resolve) => (this.release = resolve));
  override async json(request: Parameters<FakeLlm['json']>[0]): Promise<unknown> {
    await this.gate;
    return super.json(request);
  }
}

test("a dry run through MCP is refused while the MCP server's own run is going", async () => {
  const project = tempProject();
  const llm = new HeldLlm([{ body: 'rewritten', comment: 'done' }]);
  const { tools, call, tryUse } = mcp(project, 1, llm);
  await call('spec_new', { title: 'Login', body: 'v1' });
  assert.equal((await tryUse()).isError, undefined);
  assert.equal((await call('run_start')).isError, undefined);
  try {
    await until(() => new Store(project, { readOnly: true }).specs().some((spec) => spec.column === 'spec'));
    const refused = await tryUse();
    assert.equal(refused.isError, true);
    assert.match(refused.content[0]!.text, /A run is going/);
  } finally {
    const stopping = call('run_stop');
    llm.release();
    await stopping;
    await tools.idle();
  }
});

test('a dry run through MCP is refused while the running workspace is busy', async (t) => {
  const { project, store, spec, port } = await running(t);
  const { tryUse } = mcp(project, port);
  assert.equal((await tryUse()).isError, undefined);
  store.setRunning(spec.id, true);
  const refused = await tryUse();
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /An agent is working/);
});

/** A workspace on GitHub with one shared card in Backlog, so that a switch reads the claims on it. */
async function claimable() {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const spec = made.store.createSpec({ title: 'Login' });
  const { number } = await github.createIssue({ title: 'Login', body: '', labels: ['spec'] });
  made.store.saveSpec({ ...spec, issue: number });
  return { github, made };
}

test('a switch made while the claims are read is not made again over a later edit', async () => {
  const { github, made } = await claimable();
  await made.act('flow.copy', { id: 'mine' });
  const readComments = github.readComments.bind(github);
  let ran = false;
  github.readComments = async (query) => {
    if (!ran) {
      ran = true;
      await made.act('flow.use', { id: 'mine' });
      setColumns(made.store, (c) => (c.id === 'plan' ? { ...c, title: 'Design' } : c));
    }
    return readComments(query);
  };
  await made.act('flow.use', { id: 'mine' });
  assert.equal(ran, true);
  assert.equal(made.store.flow.columns.find((c) => c.id === 'plan')!.title, 'Design');
});

test('an unknown name is refused without reading the claims', async () => {
  const { github, made } = await claimable();
  let reads = 0;
  const readComments = github.readComments.bind(github);
  github.readComments = async (query) => {
    reads++;
    return readComments(query);
  };
  assert.match((await send(made, 'flow.use', { id: 'nope' })).failure, /There is no flow named "nope"/);
  assert.equal(reads, 0);
});

test('a member can neither switch nor copy a flow', async () => {
  for (const [name, id] of [['flow.use', 'board'], ['flow.copy', 'mine']] as const) {
    const github = new FakeGitHub();
    github.permissions.set('carol', 'write');
    github.user = 'carol';
    const made = workspace({ github });
    await made.act(name, { id });
    assert.equal(made.store.activeFlowId(), 'full', name);
    assert.equal(made.store.sharedFlows(), undefined, name);
    assert.ok(made.store.activity().some((entry) => entry.message === noPermission({ outcome: 'nothing' }).text), name);
  }
});

test('short takes the agent, critics, rounds and limit of a column it shares with the flow before, and closes Done', async () => {
  const made = workspace();
  const own = { agent: 'planner', critics: ['checker'], criticRounds: 1, wipLimit: 5 };
  setColumns(made.store, (c) => (c.id === 'build' ? { ...c, ...own } : c));
  await made.act('flow.use', { id: 'short' });
  assert.deepEqual(made.store.flow.columns, [
    { id: 'backlog', title: 'Backlog' },
    { id: 'build', title: 'Build', ...own },
    { id: 'review', title: 'Review' },
    { id: 'done', title: 'Done', closes: true },
  ]);

  const plain = workspace();
  await plain.act('flow.use', { id: 'board' });
  assert.equal(plain.store.flow.columns.at(-1)!.closes, true);
  await plain.act('flow.use', { id: 'short' });
  assert.equal(plain.store.flow.columns.find((c) => c.id === 'build')!.wipLimit, 3);
});

test('a flows.json edited by hand keeps only valid ids and flows, and its active id cannot be copied to', async () => {
  const made = workspace();
  const write = (value: unknown): void => writeFileSync(flowsFile(made.store), JSON.stringify(value));
  write({ active: 'No Way', flows: { ok: defaultFlow(), 'Bad Id': defaultFlow(), empty: { columns: [] } }, extra: 1 });
  const { active, flows } = made.store.flows();
  assert.equal(active, 'full');
  assert.deepEqual(Object.keys(flows), ['ok']);
  assert.equal('budgets' in flows.ok!, false);

  write({ active: 'solo', flows: {} });
  assert.match((await send(made, 'flow.copy', { id: 'solo' })).failure, /There is already a flow named "solo"/);
});

test('a switch without a flows.json that cannot write flow.json leaves none behind', async () => {
  const made = workspace();
  mkdirSync(join(made.store.dir, 'flow.json.tmp'));
  assert.equal((await send(made, 'flow.use', { id: 'board' })).applied, false);
  assert.equal(existsSync(flowsFile(made.store)), false);
  assert.equal(made.store.flowDirty, false);
});

test('a copy and a switch tell the listeners of the store, the switch once flow.json holds the new flow', async () => {
  const made = workspace();
  const heard: string[] = [];
  made.store.on('change', (what) => void (what === 'flow' && heard.push(made.store.flow.name)));
  await made.act('flow.copy', { id: 'mine' });
  assert.deepEqual(heard, ['Spec-driven development']);
  await made.act('flow.use', { id: 'board' });
  assert.equal(heard.at(-1), 'Plain board');
});

test('a copy counts as not yet shared', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  await syncAll(made.store, github);
  assert.doesNotMatch(made.store.unshared(), /^flows:/m);
  await made.act('flow.copy', { id: 'mine' });
  assert.match(made.store.unshared(), /^flows:/m);
});

test('the active flow that was last shared is kept for the next process', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  await made.act('flow.use', { id: 'board' });
  await syncAll(made.store, github);
  assert.equal(new Store(made.store.projectDir).flowsBase, 'board');
});

test('a flows issue without a readable block is reported and ignored', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  await github.createIssue({ title: 'agent-mut flows', body: 'Nothing here.', labels: [FLOWS_ISSUE_LABEL] });
  const { notes } = await syncAll(made.store, github);
  assert.ok(notes.some((note) => /it holds no readable block/.test(note)), notes.join('\n'));
  assert.equal(made.store.sharedFlows(), undefined);
});

test('config set of a part it cannot change names flow.active among those it can', async () => {
  const project = tempProject();
  new Store(project);
  await assert.rejects(cli(project, 'config', 'set', 'nope', '1'), /settings\.assistant, flow\.active/);
});

test('a claim on a card in a closing column does not block a switch', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const spec = made.store.createSpec({ title: 'Shipped', column: 'done' });
  const { number } = await github.createIssue({ title: 'Shipped', body: '', labels: ['spec'] });
  made.store.saveSpec({ ...spec, issue: number });
  await new Bus({ github, dir: join(tempProject(), '.agent-mut'), id: 'p-one', harness: 'unknown', host: 'host', clock: () => github.now() }).take(number);
  assert.equal((await send(made, 'flow.use', { id: 'board' })).applied, true);
  assert.equal(made.store.activeFlowId(), 'board');
});

test('an issue of the stored flows is never imported as a card, also with the spec label', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  await github.createIssue({ title: 'agent-mut flows', body: jsonBlock({ active: 'full', flows: {} }), labels: [FLOWS_ISSUE_LABEL, 'spec'] });
  await syncAll(made.store, github);
  assert.deepEqual(made.store.allSpecs(), []);
});

test('a flows.json written by another process is told to the Board', () => {
  assert.ok(AREAS.find((area) => area.name === 'board')!.stored.includes('flows.json'));
});

test('a copy made in one workspace does not erase the flow that another one stored', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const there = workspace({ github });
  await syncAll(made.store, github);
  await syncAll(there.store, github);

  await made.act('flow.copy', { id: 'mine' });
  await there.act('flow.use', { id: 'board' });
  await syncAll(there.store, github);
  await syncAll(made.store, github);
  const shared = extractJsonBlock(issueOf(github, FLOWS_ISSUE_LABEL)!.body) as { flows: object };
  assert.deepEqual(Object.keys(shared.flows).sort(), ['full', 'mine']);
  assert.deepEqual(Object.keys(made.store.flows().flows).sort(), ['full', 'mine']);

  await syncAll(there.store, github);
  assert.deepEqual(Object.keys(there.store.flows().flows).sort(), ['full', 'mine']);
  assertActive(github, [made.store, there.store], 'board', ['backlog', 'doing', 'done']);

  await made.act('flow.use', { id: 'mine' });
  assert.deepEqual(made.store.flows().flows.full!.columns.map((c) => c.id), defaultFlow().columns.map((c) => c.id));
});

test('a switch of the syncing workspace wins over the one that another workspace shared', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const there = workspace({ github });
  await syncAll(made.store, github);
  await syncAll(there.store, github);

  await made.act('flow.use', { id: 'short' });
  await there.act('flow.use', { id: 'board' });
  await syncAll(there.store, github);
  await syncAll(made.store, github);
  await syncAll(there.store, github);
  assertActive(github, [made.store, there.store], 'short', ['backlog', 'build', 'review', 'done']);
});

test('a column edit that wins over a switch of another workspace keeps its active flow', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const there = workspace({ github });
  await syncAll(made.store, github);
  await syncAll(there.store, github);

  setColumns(made.store, (c) => (c.id === 'plan' ? { ...c, title: 'Design' } : c));
  await there.act('flow.use', { id: 'board' });
  await syncAll(there.store, github);
  await syncAll(made.store, github);
  await syncAll(there.store, github);
  assertActive(github, [made.store, there.store], 'full', defaultFlow().columns.map((c) => c.id));
});

/** The issue and every workspace name `active`, and `flow.json` holds its columns. */
function assertActive(github: FakeGitHub, stores: Store[], active: string, columns: string[]): void {
  assert.equal((extractJsonBlock(github.issues.find((issue) => issue.labels.includes(FLOWS_ISSUE_LABEL))!.body) as { active: string }).active, active);
  for (const store of stores) {
    assert.equal(store.activeFlowId(), active);
    assert.deepEqual(ids(store), columns);
  }
}

test('a switch is refused while a session holds a claim on a card', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const spec = made.store.createSpec({ title: 'Login' });
  const { number } = await github.createIssue({ title: 'Login', body: '', labels: ['spec'] });
  made.store.saveSpec({ ...spec, issue: number });
  await new Bus({ github, dir: join(tempProject(), '.agent-mut'), id: 'p-one', harness: 'unknown', host: 'host', clock: () => github.now() }).take(number);
  assert.match((await send(made, 'flow.use', { id: 'board' })).failure, /A session holds a claim on "Login"/);
  assert.equal(made.store.activeFlowId(), 'full');
  assert.equal(made.store.flowsDirty, false);
});

test('a switch that would strand cards lists them, for a missing and a switched-off column', async () => {
  const made = workspace();
  const { store } = made;
  await made.act('flow.copy', { id: 'mine' });
  await made.act('flow.use', { id: 'mine' });
  setColumns(store, (c) => (c.id === 'plan' ? { ...c, active: false } : c));
  await made.act('flow.use', { id: 'full' });
  store.createSpec({ title: 'First', column: 'plan' });
  store.createSpec({ title: 'Second', column: 'spec', issue: 12 });
  const before = files(store);
  const missing = (await send(made, 'flow.use', { id: 'board' })).failure;
  assert.match(missing, /"First" in "Plan", "Second" \(#12\) in "Spec"\. Move them first to one of: Backlog, Doing, Done\./);
  const off = (await send(made, 'flow.use', { id: 'mine' })).failure;
  assert.match(off, /strand cards: "First" in "Plan"\. Move them first to one of: Backlog, Spec, Build, Review, Done\./);
  assert.match((await dryRun({ store, github: undefined, llm: new FakeLlm() }, 'flow.use', { id: 'mine' })).text, /strand cards/);
  assert.deepEqual(files(store), before);
});

test('an archived card does not block a switch, stays in its column, and shows and syncs after it', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const { store } = made;
  const spec = store.createSpec({ title: 'Old idea', column: 'plan' });
  await syncAll(store, github);
  store.archiveSpec(spec.id);
  await made.act('flow.use', { id: 'board' });
  assert.equal(store.activeFlowId(), 'board');
  assert.equal(boardState(store, DEFAULT_DONE_MODE, Date.now()).flow, 'board');
  assert.match(await cli(store.projectDir, 'render'), /Flow: board/);
  assert.match(await cli(store.projectDir, 'status'), /Flow: board/);
  assert.deepEqual((await syncAll(store, github)).notes, []);
  assert.equal(store.getSpec(spec.id)!.column, 'plan');
});

test('config set flow.active switches with the refusals of flow.use, and config get names the flows', async () => {
  const project = tempProject();
  new Store(project);
  assert.doesNotMatch(await cli(project, 'status'), /Flow: /);
  assert.doesNotMatch(await cli(project, 'render'), /Flow: full/);
  await assert.rejects(cli(project, 'config', 'set', 'flow.active', '"nope"'), /There is no flow named "nope"/);
  await cli(project, 'config', 'set', 'flow.active', '"short"');
  assert.equal(JSON.parse(await cli(project, 'config', 'get', 'flow.active')), 'short');
  assert.deepEqual(JSON.parse(await cli(project, 'config', 'get', 'flows')), [{ id: 'full' }, { id: 'short', active: true }]);
  assert.match(await cli(project, 'status'), /Flow: short/);
});

/** The rows of the flow as the Flow tab sends them, with Build renamed. */
const tabRows = (store: Store) =>
  store.flow.columns.map((column) => ({
    id: column.id,
    title: column.id === 'build' ? 'Make' : column.title,
    agentSel: [column.agent ?? 'none'],
    wip: String(column.wipLimit ?? ''),
    closes: column.closes === true,
    criticSel: column.critics ?? [],
    criticRoundsText: '',
  }));

const WRITERS: Array<[string, (made: Made) => Promise<unknown>]> = [
  ["the Flow tab's Save flow", (made) => made.act('flow.save', { columns: tabRows(made.store), fromTab: true })],
  ["the Agents tab's save", (made) => made.act('agent.save', { name: 'planner', description: 'Plans.', instructions: 'Plan well.', tools: [], harness: ['claude'], model: '' })],
  ['flow.save', (made) => made.act('flow.save', { columns: tabRows(made.store) })],
  ['rules.save', (made) => made.act('rules.save', { rules: { allowedMoves: { backlog: ['build'] } } })],
  ['config set of another key', (made) => cli(made.store.projectDir, 'config', 'set', 'budgets', '{"spec":{"modelRuns":30}}')],
];

for (const [writer, write] of WRITERS) {
  test(`${writer} keeps the stored flows, the active one and the column switches`, async () => {
    const made = await shortWorkspace();
    const flows = readFlowsFile(made.store);
    await write(made);
    const store = new Store(made.store.projectDir);
    assert.equal(readFlowsFile(store), flows);
    assert.equal(store.activeFlowId(), 'short');
    assert.deepEqual(switches(store), SHORT_SWITCHES);
  });
}

test("the Ask box's column operations keep the stored flows and the column switches", async () => {
  const columns = [{ id: 'backlog', title: 'Ideas' }, { id: 'build', title: 'Build', agent: 'planner' }, { id: 'review', title: 'Review' }, { id: 'done', title: 'Done', closes: true }];
  const made = await shortWorkspace({ llm: new FakeLlm([{ reply: 'I will.', lookups: [], proposals: [], operations: [{ op: 'setFlow', columns }] }]) });
  const flows = readFlowsFile(made.store);
  await made.act('chat.send', { text: 'rename Backlog' });
  await made.act('chat.accept', { message: 1, proposal: 0 });
  assert.equal(made.store.flow.columns[0]!.title, 'Ideas');
  assert.equal(readFlowsFile(made.store), flows);
  assert.equal(made.store.activeFlowId(), 'short');
  assert.deepEqual(switches(made.store), SHORT_SWITCHES);
});

const issueOf = (github: FakeGitHub, label: string) => github.issues.find((issue) => issue.labels.includes(label));

test('sync shares a switch and a later copy, and a second workspace gets them', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const there = new Store(tempProject());
  await syncAll(made.store, github);
  await syncAll(there, github);
  assert.equal(issueOf(github, FLOWS_ISSUE_LABEL), undefined);

  await made.act('flow.use', { id: 'board' });
  await syncAll(made.store, github);
  assert.ok(github.labels.has('flow:doing'));
  const shared = issueOf(github, FLOWS_ISSUE_LABEL)!;
  assert.ok(github.labels.has(FLOWS_ISSUE_LABEL));
  assert.equal(shared.title, 'agent-mut flows');
  assert.deepEqual(extractJsonBlock(shared.body), JSON.parse(readFlowsFile(made.store)));
  assert.equal((extractJsonBlock(issueOf(github, FLOW_ISSUE_LABEL)!.body) as { name: string }).name, 'Plain board');

  await made.act('flow.copy', { id: 'mine' });
  await syncAll(made.store, github);
  assert.ok('mine' in (extractJsonBlock(issueOf(github, FLOWS_ISSUE_LABEL)!.body) as { flows: object }).flows);
  assert.ok('mine' in made.store.flows().flows);

  await syncAll(there, github);
  assert.equal(readFlowsFile(there), readFlowsFile(made.store));
  assert.deepEqual(ids(there), ['backlog', 'doing', 'done']);

  const { updatedAt } = issueOf(github, FLOWS_ISSUE_LABEL)!;
  await syncAll(made.store, github);
  assert.equal(issueOf(github, FLOWS_ISSUE_LABEL)!.updatedAt, updatedAt);
});

test('config set flow.active marks both issues to be shared', async () => {
  const github = new FakeGitHub();
  const project = tempProject();
  await syncAll(new Store(project), github);
  await cli(project, 'config', 'set', 'flow.active', '"board"');
  const store = new Store(project);
  assert.deepEqual([store.flowDirty, store.flowsDirty], [true, true]);
  await syncAll(store, github);
  assert.ok(github.labels.has('flow:doing'));
  assert.equal((extractJsonBlock(issueOf(github, FLOWS_ISSUE_LABEL)!.body) as { active: string }).active, 'board');
});

test("the flows issue: a local change wins, then only an admin's edit of the lowest one is taken", async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const { store } = made;
  await made.act('flow.copy', { id: 'mine' });
  await syncAll(store, github);
  const issue = issueOf(github, FLOWS_ISSUE_LABEL)!;
  const other = jsonBlock({ active: 'full', flows: { theirs: defaultFlow() } });

  await github.editIssue(issue.number, { body: other });
  await made.act('flow.copy', { id: 'two' });
  await syncAll(store, github);
  assert.deepEqual(Object.keys(store.flows().flows), ['theirs', 'mine', 'two']);
  assert.deepEqual(Object.keys((extractJsonBlock(issueOf(github, FLOWS_ISSUE_LABEL)!.body) as { flows: object }).flows), ['theirs', 'mine', 'two']);

  await github.createIssue({ title: 'agent-mut flows', body: jsonBlock({ active: 'full', flows: {} }), labels: [FLOWS_ISSUE_LABEL] });
  github.editors.set(issue.number, 'bob');
  await github.editIssue(issue.number, { body: other });
  await syncAll(store, github);
  assert.deepEqual(Object.keys(store.flows().flows), ['theirs', 'mine', 'two']);

  github.editors.set(issue.number, 'alice');
  await github.editIssue(issue.number, { body: other });
  await syncAll(store, github);
  assert.deepEqual(Object.keys(store.flows().flows), ['theirs']);
});

type Wait = 'createIssue' | 'editIssue' | 'lastEditor';

/** Runs `act` inside the next `wait` of the sync on the issue with `label`, and says whether it ran. */
function during(github: FakeGitHub, wait: Wait, label: string, act: () => Promise<unknown>): () => boolean {
  let ran = false;
  const fake = github as unknown as Record<Wait, (...args: unknown[]) => Promise<unknown>>;
  const original = fake[wait].bind(github);
  fake[wait] = async (...args) => {
    const found = wait === 'createIssue' ? (args[0] as { labels: string[] }).labels.includes(label) : issueOf(github, label)?.number === args[0];
    if (!ran && found) {
      ran = true;
      await act();
    }
    return original(...args);
  };
  return () => ran;
}

/** What makes a sync reach each wait. */
const WAITS: Array<[Wait, string, (made: Made, github: FakeGitHub) => Promise<unknown>]> = [
  ['createIssue', FLOW_ISSUE_LABEL, async () => {}],
  [
    'createIssue',
    FLOWS_ISSUE_LABEL,
    async (made, github) => {
      await syncAll(made.store, github);
      await made.act('flow.copy', { id: 'first' });
    },
  ],
  [
    'editIssue',
    FLOW_ISSUE_LABEL,
    async (made, github) => {
      await syncAll(made.store, github);
      setColumns(made.store, (c) => (c.id === 'spec' ? { ...c, title: 'Describe' } : c));
    },
  ],
  [
    'editIssue',
    FLOWS_ISSUE_LABEL,
    async (made, github) => {
      await made.act('flow.copy', { id: 'first' });
      await syncAll(made.store, github);
      await made.act('flow.copy', { id: 'second' });
    },
  ],
  [
    'lastEditor',
    FLOW_ISSUE_LABEL,
    async (made, github) => {
      await syncAll(made.store, github);
      const issue = issueOf(github, FLOW_ISSUE_LABEL)!;
      await github.editIssue(issue.number, { body: issue.body.replace('"Build"', '"Make"') });
    },
  ],
  [
    'lastEditor',
    FLOWS_ISSUE_LABEL,
    async (made, github) => {
      await made.act('flow.copy', { id: 'first' });
      await syncAll(made.store, github);
      const { flows } = made.store.flows();
      const body = jsonBlock({ active: 'full', flows: { ...flows, theirs: defaultFlow() } });
      await github.editIssue(issueOf(github, FLOWS_ISSUE_LABEL)!.number, { body });
    },
  ],
];

for (const [wait, label, prepare] of WAITS) {
  for (const action of ['flow.copy', 'flow.use']) {
    test(`${action} during ${wait} of ${label} is not lost`, async () => {
      const github = new FakeGitHub();
      const made = workspace({ github });
      const { store } = made;
      await prepare(made, github);
      const ran = during(github, wait, label, () => made.act(action, { id: action === 'flow.copy' ? 'during' : 'board' }));
      await syncAll(store, github);
      assert.equal(ran(), true);
      // The issue that was made while the flows changed is recorded at once.
      if (wait === 'createIssue' && label === FLOW_ISSUE_LABEL) assert.equal(store.flowIssue, issueOf(github, label)!.number);
      await syncAll(store, github);

      const shared = extractJsonBlock(issueOf(github, FLOWS_ISSUE_LABEL)!.body) as { active: string; flows: Record<string, { columns: Column[] }> };
      const columns = (extractJsonBlock(issueOf(github, FLOW_ISSUE_LABEL)!.body) as { columns: Column[] }).columns;
      assert.deepEqual(columns.map((c) => c.id), ids(store));
      if (action === 'flow.copy') {
        assert.ok('during' in store.flows().flows);
        assert.ok('during' in shared.flows);
        assertActive(github, [store], 'full', defaultFlow().columns.map((c) => c.id));
      } else {
        assertActive(github, [store], 'board', ['backlog', 'doing', 'done']);
        const full = defaultFlow().columns.map((c) => c.id);
        assert.deepEqual(store.flows().flows.full!.columns.map((c) => c.id), full);
        assert.deepEqual(shared.flows.full!.columns.map((c) => c.id), full);
      }
    });
  }
}

/** What stops the sync at the flows issue, after it pushed `flow.json`. */
const STOPS: Array<[string, (made: Made) => Promise<unknown>]> = [
  [
    'its editor cannot be checked',
    async () => {
      throw new Error('HTTP 502');
    },
  ],
  ['flow.copy runs meanwhile', (made) => made.act('flow.copy', { id: 'during' })],
];

for (const [stop, act] of STOPS) {
  test(`a column edit still wins over a switch of another workspace after a sync stopped: ${stop}`, async () => {
    const github = new FakeGitHub();
    const made = workspace({ github });
    const there = workspace({ github });
    await syncAll(made.store, github);
    await syncAll(there.store, github);
    for (const id of ['board', 'full', 'board']) await there.act('flow.use', { id });
    await syncAll(there.store, github);

    setColumns(made.store, (c) => (c.id === 'plan' ? { ...c, title: 'Design' } : c));
    const ran = during(github, 'lastEditor', FLOWS_ISSUE_LABEL, () => act(made));
    await syncAll(made.store, github);
    assert.equal(ran(), true);
    // Another process reads what is left to do from the files.
    const store = new Store(made.store.projectDir);
    assert.equal(store.flowPushed, true);
    await syncAll(store, github);

    assertActive(github, [store], 'full', defaultFlow().columns.map((c) => c.id));
    assert.equal(store.flow.columns.find((c) => c.id === 'plan')!.title, 'Design');
    assert.deepEqual(store.flows().flows.board!.columns.map((c) => c.id), ['backlog', 'doing', 'done']);
    assert.equal(store.flowPushed, false);
    await syncAll(there.store, github);
    assertActive(github, [store, there.store], 'full', defaultFlow().columns.map((c) => c.id));
  });
}

test('a switch of another workspace wins once its flow.json was taken after a sync stopped', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const there = workspace({ github });
  const { store } = made;
  await syncAll(store, github);
  await syncAll(there.store, github);
  // Each side has a flow that the other lacks, so the push of `made` has to check the editor of the flows issue.
  await there.act('flow.copy', { id: 'theirs' });
  await syncAll(there.store, github);
  await made.act('flow.copy', { id: 'mine' });
  setColumns(store, (c) => (c.id === 'plan' ? { ...c, title: 'Design' } : c));
  const ran = during(github, 'lastEditor', FLOWS_ISSUE_LABEL, async () => {
    throw new Error('HTTP 502');
  });
  await syncAll(store, github);
  assert.equal(ran(), true);
  assert.equal(store.flowPushed, true);

  await syncAll(there.store, github);
  await there.act('flow.use', { id: 'board' });
  await syncAll(there.store, github);
  await syncAll(store, github);

  assertActive(github, [store, there.store], 'board', ['backlog', 'doing', 'done']);
  assert.equal(store.flows().flows.full!.columns.find((c) => c.id === 'plan')!.title, 'Design');
  assert.equal(store.flowPushed, false);
});

for (const shared of [false, true]) {
  test(`a synced column edit leaves no pushed mark, ${shared ? 'with' : 'without'} a flows issue`, async () => {
    const github = new FakeGitHub();
    const made = workspace({ github });
    if (shared) await made.act('flow.copy', { id: 'mine' });
    await syncAll(made.store, github);
    assert.equal(issueOf(github, FLOWS_ISSUE_LABEL) !== undefined, shared);
    setColumns(made.store, (c) => (c.id === 'plan' ? { ...c, title: 'Design' } : c));
    await syncAll(made.store, github);
    assert.equal(made.store.flowDirty, false);
    assert.equal(made.store.flowPushed, false);
  });
}

test('an editor of the flows issue that cannot be checked stops the push, and the mark stays', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const { store } = made;
  await made.act('flow.copy', { id: 'mine' });
  await syncAll(store, github);
  const issue = issueOf(github, FLOWS_ISSUE_LABEL)!;
  await github.editIssue(issue.number, { body: jsonBlock({ active: 'full', flows: { theirs: defaultFlow() } }) });
  await made.act('flow.copy', { id: 'two' });
  const { body } = issueOf(github, FLOWS_ISSUE_LABEL)!;
  const lastEditor = github.lastEditor.bind(github);
  github.lastEditor = async () => {
    throw new Error('HTTP 502');
  };
  await syncAll(store, github);
  assert.equal(issueOf(github, FLOWS_ISSUE_LABEL)!.body, body);
  assert.equal(store.flowsDirty, true);
  github.lastEditor = lastEditor;
  await syncAll(store, github);
  assert.deepEqual(Object.keys(store.flows().flows).sort(), ['mine', 'theirs', 'two']);
});

test("an admin's budget limit survives a push of the flow issue that a copy interrupted", async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const { store } = made;
  await syncAll(store, github);
  const issue = issueOf(github, FLOW_ISSUE_LABEL)!;
  const budgets = { ...DEFAULT_BUDGETS, spec: { ...DEFAULT_BUDGETS.spec, modelRuns: 33 } };
  await github.editIssue(issue.number, { body: jsonBlock({ ...(extractJsonBlock(issue.body) as Flow), budgets }) });
  setColumns(store, (c) => (c.id === 'plan' ? { ...c, title: 'Design' } : c));

  const ran = during(github, 'editIssue', FLOW_ISSUE_LABEL, () => made.act('flow.copy', { id: 'during' }));
  await syncAll(store, github);
  assert.equal(ran(), true);
  await syncAll(store, github);

  assert.equal(store.flow.budgets!.spec.modelRuns, 33);
  assert.equal((extractJsonBlock(issueOf(github, FLOW_ISSUE_LABEL)!.body) as Flow).budgets!.spec.modelRuns, 33);
});

test('a flow issue made from a local change keeps the active flow over a flows issue that names another', async () => {
  const github = new FakeGitHub();
  const made = workspace({ github });
  const { store } = made;
  await github.createIssue({ title: 'agent-mut flows', body: jsonBlock({ active: 'board', flows: { full: defaultFlow() } }), labels: [FLOWS_ISSUE_LABEL] });
  setColumns(store, (c) => (c.id === 'plan' ? { ...c, title: 'Design' } : c));
  assert.deepEqual([store.flowDirty, store.flowsDirty, issueOf(github, FLOW_ISSUE_LABEL)], [true, false, undefined]);

  await syncAll(store, github);

  assertActive(github, [store], 'full', defaultFlow().columns.map((c) => c.id));
});

test('sync of the flow issue keeps the stored flows and the column switches', async () => {
  const github = new FakeGitHub();
  const made = await shortWorkspace({ github });
  await syncAll(made.store, github);
  const flows = readFlowsFile(made.store);
  const issue = issueOf(github, FLOW_ISSUE_LABEL)!;
  await github.editIssue(issue.number, { body: issue.body.replace('"Build"', '"Make"') });
  await syncAll(made.store, github);
  assert.equal(made.store.flow.columns[1]!.title, 'Make');
  assert.equal(readFlowsFile(made.store), flows);
  assert.deepEqual(switches(made.store), SHORT_SWITCHES);
});

test('agent-mut rebuild restores the flows and which one is active', async () => {
  const github = new FakeGitHub();
  const made = await shortWorkspace({ github });
  await syncAll(made.store, github);
  await made.act('flow.copy', { id: 'mine' });
  await syncAll(made.store, github);
  const flows = readFlowsFile(made.store);
  const { dir, projectDir } = made.store;

  const restore = async (): Promise<Store> => {
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ repo: github.repo }));
    const ctx = { values: {}, positionals: ['rebuild'], port: 1, store: new Store(projectDir), github, langfuse: noopLangfuse, safeLangfuse: () => noopLangfuse } as unknown as CommandContext;
    assert.equal(await rebuild(ctx), 0);
    return new Store(projectDir);
  };
  const restored = await restore();
  assert.equal(readFlowsFile(restored), flows);
  assert.equal(restored.activeFlowId(), 'short');
  assert.deepEqual(switches(restored), SHORT_SWITCHES);

  await github.setState(issueOf(github, FLOWS_ISSUE_LABEL)!.number, 'closed');
  const without = await restore();
  assert.equal(without.sharedFlows(), undefined);
  assert.equal(without.activeFlowId(), 'full');
});
