import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ACTIONS, TOOL_DEFS } from '../src/agents/action-registry.ts';
import { NO_SCREENS } from '../src/agents/no-customize.ts';
import { originSuffix, parseActivity } from '../src/core/activity.ts';
import { Store } from '../src/core/store.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { createTools, toolList } from '../src/mcp/tools.ts';
import { createApp } from '../src/server.ts';
import { anyProgram, FakeGitHub, FakeLlm, tempProject, until } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

interface Reply {
  id: number | null;
  result?: any;
  error?: { code: number; message: string };
}

/** `agent-mut mcp serve` in `dir`. Every line of its stdout must be a JSON-RPC message. */
function serve(t: TestContext, dir: string, port = 1, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [bin, 'mcp', 'serve', '--port', String(port), '--no-github'], { cwd: dir, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off', ...env } });
  t.after(() => void child.kill());
  const replies: Reply[] = [];
  const stray: string[] = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const message = JSON.parse(line) as Reply & { jsonrpc: string };
      assert.equal(message.jsonrpc, '2.0');
      replies.push(message);
    } catch {
      stray.push(line);
    }
  });
  let next = 0;
  const raw = (line: string): void => void child.stdin.write(`${line}\n`);
  const reply = async (id: number | null): Promise<Reply> => {
    await until(() => replies.some((r) => r.id === id), { timeoutMs: 15_000 });
    return replies.splice(replies.findIndex((r) => r.id === id), 1)[0]!;
  };
  const request = (method: string, params?: unknown): Promise<Reply> => {
    const id = ++next;
    raw(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    return reply(id);
  };
  const call = async (name: string, args: unknown = {}): Promise<any> => {
    const answer = await request('tools/call', { name, arguments: args });
    assert.equal(answer.error, undefined, answer.error?.message);
    return answer.result;
  };
  const initialize = (name?: string): Promise<Reply> => request('initialize', { protocolVersion: '2025-06-18', clientInfo: name ? { name } : {} });
  return { child, replies, stray, raw, reply, request, call, initialize };
}

const titles = (dir: string): string[] => new Store(dir).specs().map((spec) => spec.title);

test('over stdio: initialize, ping, tools/list, board, spec_new and a dry-run act that changes nothing', async (t) => {
  const dir = tempProject();
  const server = serve(t, dir);

  const hello = (await server.initialize('harness-x')).result;
  assert.equal(hello.protocolVersion, '2025-06-18');
  assert.equal(hello.serverInfo.name, 'agent-mut');
  assert.match(hello.instructions, /agent-mut is a spec-driven workspace/);
  assert.match(hello.instructions, /dry_run[\s\S]*user says yes/);
  assert.match(hello.instructions, /origin of a change is recorded/);
  server.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.deepEqual((await server.request('ping')).result, {});

  const listed = (await server.request('tools/list')).result.tools.map((tool: { name: string }) => tool.name);
  const expected = ['board', 'spec', 'flow', 'agents', 'steps', 'activity', 'config', 'render', 'act', 'spec_new', 'spec_save', 'spec_move', 'sync', 'run_start', 'run_stop', 'actions', 'next_work', 'take', 'hand_in', 'give_up', 'delegate', 'peers', 'send', 'inbox', 'claim', 'release', 'lease', 'unlease', 'task_split', 'task_update', 'tasks'];
  assert.deepEqual([...listed].sort(), expected.map((name) => `agent_mut_${name}`).sort());

  const board = await server.call('agent_mut_board');
  assert.ok(board.content[0].text.includes('Backlog'));
  assert.equal(board.structuredContent.columns[0].id, 'backlog');

  const created = await server.call('agent_mut_spec_new', { title: 'Login' });
  assert.equal(created.isError, undefined, created.content[0].text);
  assert.equal(created.structuredContent.route, 'the files');
  assert.deepEqual(titles(dir), ['Login']);

  const dry = await server.call('agent_mut_act', { action: 'spec.create', args: { title: 'Export' }, dry_run: true });
  assert.equal(dry.structuredContent.dry_run, true);
  assert.deepEqual(titles(dir), ['Login']);

  const log = new Store(dir).activity().find((entry) => entry.message.includes('created "Login"'))!;
  assert.equal(originSuffix(log), ' · from harness-x over MCP');
  // Nothing but the replies asked for: no reply to the notification, no stray line.
  assert.deepEqual([server.replies, server.stray], [[], []]);
});

test('bad input gets a JSON-RPC error and the next request is answered', async (t) => {
  const server = serve(t, tempProject());
  server.raw('{not json');
  assert.equal((await server.reply(null)).error!.code, -32700);
  assert.equal((await server.request('nope')).error!.code, -32601);
  assert.equal((await server.request('tools/call', { name: 'agent_mut_nope' })).error!.code, -32602);
  assert.deepEqual((await server.request('ping')).result, {});
});

test('every read tool answers with text and structuredContent', async (t) => {
  const dir = tempProject();
  new Store(dir).createSpec({ title: 'Login', body: 'Nobody can sign in.' });
  const server = serve(t, dir);
  await server.initialize();
  const calls: Array<[string, unknown]> = [
    ['board', {}],
    ['spec', { spec: 's1' }],
    ['flow', {}],
    ['agents', {}],
    ['steps', {}],
    ['activity', {}],
    ['config', { path: 'budgets' }],
    ['render', { tab: 'Board' }],
    ['actions', {}],
    ['actions', { name: 'spec.move' }],
  ];
  for (const [name, args] of calls) {
    const answer = await server.call(`agent_mut_${name}`, args);
    assert.equal(answer.isError, undefined, `${name}: ${answer.content[0].text}`);
    assert.equal(typeof answer.content[0].text, 'string', name);
    assert.equal(typeof answer.structuredContent, 'object', name);
  }
  assert.match((await server.call('agent_mut_spec', { spec: 's1' })).content[0].text, /Nobody can sign in\./);
});

test('a wrong input or a refused action names the problem and changes nothing', async (t) => {
  const dir = tempProject();
  new Store(dir).createSpec({ title: 'Login' });
  const server = serve(t, dir);
  await server.initialize();
  const error = async (name: string, args: unknown): Promise<string> => {
    const answer = await server.call(name, args);
    assert.equal(answer.isError, true, name);
    return answer.content[0].text;
  };
  assert.match(await error('agent_mut_spec', {}), /field spec: missing/);
  assert.match(await error('agent_mut_spec_new', { title: 7 }), /field title: got 7/);
  assert.match(await error('agent_mut_act', { action: 'spec.mvoe' }), /field action: got "spec\.mvoe"/);
  assert.match(await error('agent_mut_act', { action: 'spec.move', args: { card: 's1' } }), /field args\.column: missing/);
  assert.match(await error('agent_mut_act', { action: 'spec.move', args: { card: 's1', column: 'nowhere' } }), /That column was not found\./);
  assert.match(await error('agent_mut_run_stop', { id: 'r1' }), /field id: not a field/);
  const spec = new Store(dir).specs()[0]!;
  assert.deepEqual([spec.title, spec.column, titles(dir).length], ['Login', 'backlog', 1]);
});

test('changes sent back to back are all kept, in order, and a failed one does not block the next', async (t) => {
  const dir = tempProject();
  const server = serve(t, dir);
  await server.initialize();
  const answers = await Promise.all([
    server.call('agent_mut_spec_new', { title: 'One' }),
    server.call('agent_mut_spec_move', { card: 's9', column: 'build' }),
    server.call('agent_mut_act', { action: 'spec.create', args: { title: 'Two' } }),
  ]);
  assert.deepEqual(answers.map((answer) => answer.isError === true), [false, true, false]);
  assert.deepEqual(titles(dir), ['One', 'Two']);
});

test('the server ends when its input ends', async (t) => {
  const server = serve(t, tempProject());
  const ended = new Promise<number | null>((resolve) => server.child.on('exit', resolve));
  server.child.stdin.end();
  assert.equal(await ended, 0);
});

const exitOf = (server: ReturnType<typeof serve>): Promise<number | null> => new Promise((resolve) => server.child.on('exit', resolve));
const noSignals = process.platform === 'win32' && 'there are no POSIX signals';

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`${signal} stops the run of the server, which then exits`, { skip: noSignals, timeout: 30_000 }, async (t) => {
    const dir = tempProject();
    new Store(dir).createSpec({ title: 'Login' });
    // A `claude` that never answers, so that the run is still going when the signal arrives.
    const programs = tempProject();
    const started = join(programs, 'started');
    writeFileSync(join(programs, 'claude'), `#!/bin/sh\n: > '${started}'\nexec sleep 60\n`);
    chmodSync(join(programs, 'claude'), 0o755);
    const server = serve(t, dir, 1, { PATH: `${programs}:/usr/bin:/bin` });
    await server.initialize();
    await server.call('agent_mut_run_start');
    await until(() => existsSync(started), { timeoutMs: 15_000 });

    const ended = exitOf(server);
    server.child.kill(signal);
    assert.equal(await ended, 0);
    assert.equal(new Store(dir, { readOnly: true }).runs()[0]?.status, 'stopped');
  });

  test(`${signal} with no run going lets the queued changes finish and exits`, { skip: noSignals, timeout: 30_000 }, async (t) => {
    const dir = tempProject();
    const server = serve(t, dir);
    await server.initialize();
    for (const [id, title] of [[101, 'One'], [102, 'Two']] as const) {
      server.raw(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'agent_mut_spec_new', arguments: { title } } }));
    }
    // Lines are taken in order, so both changes are queued once the ping is answered.
    await server.request('ping');

    const ended = exitOf(server);
    server.child.kill(signal);
    assert.equal(await ended, 0);
    assert.deepEqual(titles(dir), ['One', 'Two']);
  });
}

test('render writes nothing: no workspace is made, and an existing one is left as it is', async (t) => {
  const empty = tempProject();
  const first = serve(t, empty);
  await first.initialize();
  const none = await first.call('agent_mut_render');
  assert.equal(none.isError, undefined, none.content[0].text);
  assert.match(none.content[0].text, /no workspace yet/);
  assert.deepEqual(readdirSync(empty), []);

  const dir = tempProject();
  new Store(dir).createSpec({ title: 'Login' });
  const files = (): string[] =>
    (readdirSync(dir, { recursive: true }) as string[]).sort().map((path) => (statSync(join(dir, path)).isFile() ? `${path}\n${readFileSync(join(dir, path), 'utf8')}` : path));
  const before = files();
  const second = serve(t, dir);
  await second.initialize();
  assert.match((await second.call('agent_mut_render', { tab: 'Board' })).content[0].text, /Login/);
  assert.deepEqual(files(), before);
});

test('with the web app running a change goes through it, reaches a browser and names the MCP client', async (t) => {
  const dir = tempProject();
  const store = new Store(dir);
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => void app.server.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const messages: string[] = [];
  app.surfaces.on('message', (message) => messages.push(JSON.stringify(message)));

  const server = serve(t, dir, address.port);
  // A client that sends no name is still marked as MCP.
  await server.initialize();
  const created = await server.call('agent_mut_spec_new', { title: 'Through the app' });
  assert.equal(created.structuredContent.route, 'the running workspace');
  assert.deepEqual(store.specs().map((spec) => spec.title), ['Through the app']);
  await until(() => messages.some((message) => message.includes('Through the app')));
  assert.equal(store.activity().find((entry) => entry.message.includes('created'))!.origin, 'mcp:unknown');
});

test('an origin over MCP is read back from the log, with the name cleaned', () => {
  const [entry] = parseActivity(JSON.stringify({ time: 't', agent: 'spec', message: 'm', origin: 'mcp:**bad**\nname' }));
  assert.equal(originSuffix(entry!), ' · from badname over MCP');
});

test('tool schemas come from the registry, and an action without one fails', () => {
  const schemas = new Map(toolList().map((tool) => [tool.name, tool.inputSchema]));
  assert.equal(schemas.get('agent_mut_spec_move'), ACTIONS['spec.move']!.input);
  assert.equal(schemas.get('agent_mut_act'), TOOL_DEFS.act!.input);
  const { 'spec.move': _removed, ...without } = ACTIONS;
  assert.throws(() => toolList(without), /no schema for the action spec\.move/);
});

// The tools, called without a process and without a web app (port 1 has none).

/** A model whose first answer waits for `release`, so that a run is still going when the test looks. */
class HeldLlm extends FakeLlm {
  release!: () => void;
  private readonly gate = new Promise<void>((resolve) => (this.release = resolve));
  override async json(request: Parameters<FakeLlm['json']>[0]): Promise<unknown> {
    await this.gate;
    return super.json(request);
  }
}

function offline(options: { llm?: FakeLlm; github?: FakeGitHub } = {}) {
  const dir = tempProject();
  const shared: string[][] = [];
  const tools = createTools({
    projectDir: dir,
    port: 1,
    github: options.github,
    newLlm: () => options.llm ?? new FakeLlm(),
    apiKeySet: false,
    langfuse: noopLangfuse,
    reader: undefined,
    share: async (store) => {
      shared.push(store.specs().map((spec) => spec.title));
      return undefined;
    },
  });
  const call = (name: string, args: Record<string, unknown> = {}) => tools.call(`agent_mut_${name}`, args as never, 'mcp:test')!;
  return { dir, tools, call, shared, spec: (title: string) => new Store(dir).specs().find((s) => s.title === title)! };
}

test('a request for a screen over MCP gets the standard answer from assistant.prompt and chat.send, without a model call or a step', async () => {
  const llm = new FakeLlm();
  const t = offline({ llm });
  for (const [action, args] of [['assistant.prompt', { prompt: 'Show me a dashboard' }], ['chat.send', { text: 'Show me a dashboard' }]] as const) {
    const answer = await t.call('act', { action, args });
    assert.equal(answer.isError, undefined, answer.content[0]!.text);
    assert.equal(answer.content[0]!.text, NO_SCREENS, action);
  }
  assert.equal(llm.requests.length, 0);
  assert.deepEqual(new Store(t.dir).steps(), []);
});

test('spec_save and spec_move change the files, and each successful change is shared; a refused one is not', async () => {
  const t = offline();
  await t.call('spec_new', { title: 'Login', body: 'v1' });
  const id = t.spec('Login').id;
  assert.equal(t.shared.length, 1);

  const saved = await t.call('spec_save', { id, title: 'Sign in', body: 'v2' });
  assert.equal(saved.isError, undefined, saved.content[0]!.text);
  assert.deepEqual([t.spec('Sign in').body, t.shared.length], ['v2', 2]);
  // The edit leaves a line in Activity that names the harness.
  const edit = new Store(t.dir, { readOnly: true }).activity().at(-1)!;
  assert.deepEqual([edit.message, edit.origin], ['edited "Sign in" (title, body)', 'mcp:test']);

  // No agent on Build in a fresh flow, so the move starts nothing.
  const moved = await t.call('spec_move', { card: id, column: 'build' });
  assert.equal(moved.isError, undefined, moved.content[0]!.text);
  assert.deepEqual([t.spec('Sign in').column, t.shared.length], ['build', 3]);

  const refused = await t.call('spec_move', { card: id, column: 'nowhere' });
  assert.equal(refused.isError, true);
  assert.deepEqual([t.spec('Sign in').column, t.shared.length], ['build', 3]);
});

test('a partial failure is a success that carries the message and is shared; with nothing applied it is an error', async (context) => {
  context.mock.method(process.stderr, 'write', () => true);
  const t = offline({ llm: new FakeLlm([{ operations: [{ op: 'createSpec', title: 'Export' }] }, null]) });
  const unreadable = (changed: string): string => `The model gave no usable answer. Its answer was empty or could not be read. ${changed} Try again, or ask in other words.`;

  const partial = await t.call('act', { action: 'assistant.prompt', args: { prompt: 'go' } });
  const message = unreadable('This change was made: created the spec "Export".');
  assert.equal(partial.isError, undefined, partial.content[0]!.text);
  assert.equal(partial.content[0]!.text, message);
  assert.equal(partial.structuredContent.failure, message);
  assert.deepEqual(t.shared, [['Export']]);

  const full = await t.call('act', { action: 'assistant.prompt', args: { prompt: 'go' } });
  assert.equal(full.isError, true);
  assert.equal(full.content[0]!.text, unreadable('Nothing was changed.'));
  assert.equal(t.shared.length, 1);
});

test('sync sends the specs to GitHub', async () => {
  const github = new FakeGitHub();
  const t = offline({ github });
  await t.call('spec_new', { title: 'Login', body: 'v1' });
  const synced = await t.call('sync');
  assert.equal(synced.isError, undefined, synced.content[0]!.text);
  assert.ok(github.issues.some((issue) => issue.title === 'Login'));
  assert.equal(typeof t.spec('Login').issue, 'number');
});

test('a run without the web app: run_start returns at once, a change during it is kept, run_stop reaches it, and idle waits', async () => {
  const llm = new HeldLlm([{ body: 'rewritten', comment: 'done' }]);
  const t = offline({ llm });
  await t.call('spec_new', { title: 'Login', body: 'v1' });
  const sharedBefore = t.shared.length;

  const started = await t.call('run_start');
  assert.equal(started.isError, undefined, started.content[0]!.text);
  await until(() => new Store(t.dir).specs().some((spec) => spec.title === 'Login' && spec.column === 'spec'));

  // The run is still going: its agent waits for the model. A change now uses the same workspace.
  const during = await t.call('spec_new', { title: 'Second', body: '' });
  assert.equal(during.isError, undefined, during.content[0]!.text);
  let idle = false;
  void t.tools.idle().then(() => (idle = true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(idle, false);

  // run_stop answers once the agent has ended; this fake model ends when it is released, a real one when it is aborted.
  const stopping = t.call('run_stop');
  await new Promise((resolve) => setTimeout(resolve, 50));
  llm.release();
  const stopped = await stopping;
  assert.equal(stopped.isError, undefined, stopped.content[0]!.text);
  await t.tools.idle();
  assert.equal(idle, true);

  const after = new Store(t.dir);
  assert.deepEqual(after.specs().map((spec) => spec.title).sort(), ['Login', 'Second']);
  assert.equal(after.runs()[0]?.status, 'stopped');
  // Shared again once the run has ended.
  assert.ok(t.shared.length > sharedBefore);
  assert.ok(t.shared.at(-1)!.includes('Second'));
});

/** A model whose every answer waits for its own release, in the order the calls arrived. */
class GatedLlm extends FakeLlm {
  readonly releases: Array<() => void> = [];
  override async json(request: Parameters<FakeLlm['json']>[0]): Promise<unknown> {
    await new Promise<void>((resolve) => this.releases.push(resolve));
    return super.json(request);
  }
}

test('an agent started by a change during a run outlives the run: idle waits for it, and its change is shared', async () => {
  const llm = new GatedLlm([{ body: 'first', comment: 'done' }, { body: 'second, rewritten', comment: 'done' }]);
  const t = offline({ llm });
  // Only Spec has an agent, so the run ends by itself once the first spec has passed it.
  const setup = new Store(t.dir);
  setup.setFlow({ ...setup.flow, columns: setup.flow.columns.map((column) => (column.id === 'spec' ? column : { ...column, agent: undefined })) }, { dirty: true });
  await t.call('spec_new', { title: 'First', body: 'v1' });
  await t.call('spec_new', { title: 'Second', body: 'v1' });
  const second = t.spec('Second').id;
  await t.call('run_start', { maxSpecs: 1 });
  await until(() => llm.releases.length === 1);

  // Moved by hand while the run goes: its agent is not part of the run.
  const moved = await t.call('spec_move', { card: second, column: 'spec' });
  assert.equal(moved.isError, undefined, moved.content[0]!.text);
  await until(() => llm.releases.length === 2);

  let idle = false;
  const waiting = t.tools.idle().then(() => (idle = true));
  llm.releases[0]!();
  await until(() => new Store(t.dir, { readOnly: true }).runs()[0]?.status === 'finished');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(idle, false, 'the agent started by the move is still working');

  const sharedBefore = t.shared.length;
  llm.releases[1]!();
  await waiting;
  assert.equal(t.spec('Second').body, 'second, rewritten');
  assert.ok(t.shared.length > sharedBefore);
});

test('a line written after the action has returned, because the login was asked first, still names the harness', async () => {
  const github = new FakeGitHub();
  let answer!: (login: string) => void;
  github.currentLogin = () => new Promise<string>((resolve) => (answer = resolve));
  const dir = tempProject();
  const tools = createTools({ projectDir: dir, port: 1, github, newLlm: () => new FakeLlm(), apiKeySet: false, langfuse: { ...noopLangfuse, enabled: true }, reader: undefined, share: async () => undefined });
  const created = await tools.call('agent_mut_spec_new', { title: 'Login', body: 'v1' }, 'mcp:late')!;
  assert.equal(created.isError, undefined, created.content[0]!.text);
  const lines = (): Array<string | undefined> => new Store(dir, { readOnly: true }).activity().filter((entry) => entry.message.startsWith('created "Login"')).map((entry) => entry.origin);
  assert.deepEqual(lines(), []);
  answer('someone');
  await until(() => lines().length === 1);
  assert.deepEqual(lines(), ['mcp:late']);
});

test('two changes that overlap each keep their own origin, and none is left afterwards', async () => {
  const store = new Store(tempProject());
  let endFirst!: () => void;
  let endSecond!: () => void;
  const first = store.withOrigin('mcp:one', async () => {
    await new Promise<void>((resolve) => (endFirst = resolve));
    store.log('test', 'first');
  });
  const second = store.withOrigin('mcp:two', async () => {
    await new Promise<void>((resolve) => (endSecond = resolve));
    store.log('test', 'second');
  });
  // The first ends first: with one shared field the second would have restored the first's origin for good.
  endFirst();
  await first;
  endSecond();
  await second;
  assert.equal(store.origin, undefined);
  store.log('test', 'a person, later');
  assert.deepEqual(store.activity().slice(-3).map((entry) => [entry.message, entry.origin]), [['first', 'mcp:one'], ['second', 'mcp:two'], ['a person, later', undefined]]);
});

test('work that an action started and that goes on after it writes its lines without the origin', async () => {
  const store = new Store(tempProject());
  let go!: () => void;
  let done!: () => void;
  const late = new Promise<void>((resolve) => (done = resolve));
  await store.withOrigin('mcp:one', async () => {
    void new Promise<void>((resolve) => (go = resolve)).then(() => {
      store.log('agent', 'worked on it');
      done();
    });
  });
  go();
  await late;
  assert.equal(store.activity().at(-1)!.origin, undefined);
});

test('turning automatic sync on or off over MCP leaves an Activity line with the origin', async () => {
  const t = offline({ github: new FakeGitHub() });
  const answer = await t.call('act', { action: 'sync.auto', args: { on: false } });
  assert.equal(answer.isError, undefined, answer.content[0]!.text);
  const line = new Store(t.dir, { readOnly: true }).activity().at(-1)!;
  assert.deepEqual([line.message, line.origin], ['turned automatic sync off', 'mcp:test']);
});
