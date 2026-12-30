// The server's copy of what is open (docs/panel-host.md), and the paths the command line reads it by.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PANEL_NOT_OPEN } from '../src/agents/dashboard.ts';
import { OpenState } from '../src/agents/open-state.ts';
import type { OpenChange } from '../src/agents/open-state.ts';
import { OLDER_WORKSPACE } from '../src/cli/live.ts';
import { Store } from '../src/core/store.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import type { TraceReads } from '../src/langfuse-commands.ts';
import { createTools } from '../src/mcp/tools.ts';
import { OLD_PATHS, OLD_SNAPSHOT } from '../src/old-client.ts';
import { createApp } from '../src/server.ts';
import { anyProgram, FakeLlm, tempProject } from './helpers.ts';
import { renderFixture } from './render-fixture.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, port: number, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile('node', [bin, ...args, '--port', String(port), '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off', AGENT_MUT_DEBUG: '' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
    child.stdin?.end('');
  });
}

test('the open state keeps its own copy, and tells a watcher what was set and closed', () => {
  const state = new OpenState();
  const changes: OpenChange[] = [];
  state.watch((change) => changes.push(change));
  const data = { health: { rows: [] as string[] } };
  state.open('health', data);
  data.health.rows.push('changed by the caller');
  assert.deepEqual(state.data('health'), { health: { rows: [] } });
  state.set('health', '/health/rows', ['one']);
  state.close('health');
  state.close('health');
  assert.deepEqual(changes, [{ id: 'health', path: '/health/rows', value: ['one'] }, { id: 'health', closed: true }]);
  assert.throws(() => state.set('health', '/health', null), /Not open: health/);
});

async function listen(t: TestContext, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

async function workspace(t: TestContext, answers: unknown[] = []) {
  const built = renderFixture();
  const store = new Store(built.dir);
  const running = createApp({ store, llm: new FakeLlm(answers), github: undefined, langfuse: noopLangfuse, lookup: anyProgram });
  const port = await listen(t, running.server);
  const base = `http://127.0.0.1:${port}`;
  const { startId } = (await (await fetch(`${base}/api/state`)).json()) as { startId: string };
  /** An action as a window sends it (with the host mark), or as `agent-mut act` does (without). */
  const send = async (name: string, context: Record<string, unknown>, host = true): Promise<{ applied: boolean; failure?: string }> => {
    const action = { id: `a-${name}`, name, context, ...(host ? { host, startId } : {}) };
    const response = await fetch(`${base}/api/message?wait=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
    assert.equal(response.status, 200, name);
    const { result } = (await response.json()) as { result: { applied: boolean; failure?: string } };
    // What a window sends here is all accepted: a refusal would leave the panels as they were for the wrong reason.
    if (host) assert.equal(result.failure, undefined, name);
    return result;
  };
  /** The panels that `agent-mut render` writes, in their order. */
  const panels = async (): Promise<string[]> => {
    const { view } = (await (await fetch(`${base}/api/snapshot?view=1`)).json()) as { view: { panels: Array<{ view: string }> } };
    return view.panels.map((panel) => panel.view);
  };
  return { ...built, store, running, port, base, startId, send, panels, dashboard: running.runtime.context.dashboard };
}

test('what a window reads, opens and closes shows in render as docs/panel-host.md says', async (t) => {
  const { plain, waiting, base, startId, send, panels, dashboard } = await workspace(t, [{ reply: 'Hello.' }]);
  dashboard.setTraceReads({ nodes: async () => ({ ok: true, value: { nodes: [{ id: 'n1', label: 'Root', detail: '', children: [] }], expanded: [] } }) } as unknown as TraceReads);

  // The chat and Settings: a window reads them and tells the server nothing.
  for (const area of ['settings', 'chat']) assert.equal((await fetch(`${base}/api/areas/${area}?startId=${startId}`)).status, 200);
  assert.deepEqual(await panels(), []);

  // What a window sends to read the trace tree and Langfuse opens the server's copy, which stays until it is closed.
  await send('spec.tree', { trace: 't1' });
  await send('langfuse.open', {});
  assert.deepEqual(await panels(), ['traceTree', 'langfuse']);
  await send('surface.close', { surfaceId: 'trace_tree' }, false);
  assert.deepEqual(await panels(), ['langfuse']);
  await send('surface.close', { surfaceId: 'langfuse' }, false);

  // The archive confirmation of a window makes none on the server.
  assert.equal((await send('spec.archive', { id: plain })).applied, true);
  assert.deepEqual(await panels(), []);

  // The answer form follows, and a close counts only while the server shows that spec.
  await send('spec.open', { id: waiting });
  assert.deepEqual(await panels(), ['answers']);
  await send('surface.close', { surfaceId: 'spec_answers', spec: plain });
  assert.deepEqual(await panels(), ['answers']);
  await send('surface.close', { surfaceId: 'spec_answers', spec: waiting });
  assert.deepEqual(await panels(), []);

  // An accepted message of the Ask box opens the server's chat.
  await send('chat.send', { text: 'What is blocked?', from: 'header' });
  assert.deepEqual(await panels(), ['chat']);
});

test('an unmarked request for the dependency picker goes by the spec that is open now', async (t) => {
  const { plain, send } = await workspace(t);
  const toggle = async (): Promise<string | undefined> => (await send('spec.depToggle', { id: plain }, false)).failure;
  assert.ok((await toggle())?.includes(PANEL_NOT_OPEN));
  await send('spec.open', { id: plain });
  assert.equal(await toggle(), undefined);
  await send('surface.close', { surfaceId: 'spec_editor', spec: plain });
  assert.ok((await toggle())?.includes(PANEL_NOT_OPEN));
});

test('the command line and MCP request no old path of a running app', async (t) => {
  const { dir, port, running } = await workspace(t);
  const urls: string[] = [];
  running.server.on('request', (request) => urls.push(request.url ?? ''));

  const commands = [['status'], ['render'], ['act', 'spec.create', '{"title":"One"}'], ['spec', 'new', 'Two'], ['run', 'status'], ['run', 'stop'], ['iteration', 'status'], ['config', 'set', 'budgets', '{"spec":{"modelRuns":30}}'], ['sync']];
  for (const args of commands) await cli(dir, port, args);
  const tools = createTools({ projectDir: dir, port, github: undefined, newLlm: () => new FakeLlm(), apiKeySet: false, langfuse: noopLangfuse, reader: undefined, share: async () => undefined });
  await tools.call('agent_mut_render', {}, 'cli');
  await tools.call('agent_mut_spec_new', { title: 'Three' }, 'cli');

  assert.deepEqual(urls.filter((url) => OLD_PATHS.has(url.split('?')[0]!)), []);
  assert.ok(urls.includes('/api/snapshot?view=1'), urls.join('\n'));
  assert.ok(urls.includes('/api/message?wait=1&origin=cli'), urls.join('\n'));
  // The commands did reach the workspace.
  const titles = new Store(dir).specs().map((spec) => spec.title);
  for (const title of ['One', 'Two', 'Three']) assert.ok(titles.includes(title), title);
});

/** The two kinds of earlier version, by the one path that says whose workspace each is. */
const EARLIER: Array<[string, string, object]> = [
  ['with a step ledger', '/api/steps', { entries: [] }],
  ['without /api/steps', OLD_SNAPSHOT, { messages: [] }],
];

/** As a workspace of an earlier version answers: that one path, and no `/api/snapshot` or `/api/message`. */
const earlier = (project: string, path: string, body: object): Server =>
  createServer((request, response) => {
    if (request.url === path) return void response.end(JSON.stringify({ project, ...body }));
    response.writeHead(request.method === 'GET' ? 404 : 405);
    response.end('Not found');
  });

/** Every folder and file of the project, each file with its content. */
const contents = (dir: string): string[][] =>
  readdirSync(dir, { encoding: 'utf8', recursive: true })
    .sort()
    .map((path) => [path, statSync(join(dir, path)).isFile() ? readFileSync(join(dir, path), 'utf8') : '']);

for (const [kind, path, body] of EARLIER) {
  test(`a command newer than the running app (${kind}) is refused with "restart it", and changes no file`, async (t) => {
    const dir = tempProject();
    // The running app has made the workspace of the project.
    new Store(dir).createSpec({ title: 'Kept' });
    const port = await listen(t, earlier(dir, path, body));
    const before = contents(dir);
    const commands = [
      ['status'],
      ['render'],
      ['act', 'spec.create', '{"title":"Login"}'],
      ['spec', 'new', 'Login'],
      ['config', 'set', 'budgets', '{"spec":{"modelRuns":30}}'],
      ['run', 'stop'],
      ['run', 'status'],
      ['iteration', 'start', 'One'],
      ['chat', 'Hello'],
      ['sync'],
      ['rebuild'],
    ];
    for (const args of commands) {
      const result = await cli(dir, port, args);
      assert.equal(result.code, 1, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
      assert.ok(result.stderr.includes(OLDER_WORKSPACE), `${args.join(' ')}: ${result.stderr}`);
    }
    const tools = createTools({ projectDir: dir, port, github: undefined, newLlm: () => new FakeLlm(), apiKeySet: false, langfuse: noopLangfuse, reader: undefined, share: async () => undefined });
    const made = await tools.call('agent_mut_spec_new', { title: 'Login' }, 'cli');
    assert.ok(made);
    assert.equal(made.isError, true);
    assert.ok(made.content[0]!.text.includes(OLDER_WORKSPACE), made.content[0]!.text);
    assert.deepEqual(contents(dir), before);
  });

  test(`doctor says that an earlier workspace (${kind}) is running`, async (t) => {
    const dir = tempProject();
    const port = await listen(t, earlier(dir, path, body));
    const result = await cli(dir, port, ['doctor', '--json']);
    const checks = JSON.parse(result.stdout) as Array<{ name: string; found: string }>;
    assert.match(checks.find((check) => check.name === 'workspace')!.found, new RegExp(`^running on port ${port};`), result.stderr);
  });

  test(`an earlier workspace (${kind}) of another project on the port is not this one’s`, async (t) => {
    const port = await listen(t, earlier(tempProject(), path, body));
    const dir = tempProject();
    const result = await cli(dir, port, ['status']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Backlog/);
    const doctor = await cli(dir, port, ['doctor', '--json']);
    const checks = JSON.parse(doctor.stdout) as Array<{ name: string; found: string }>;
    assert.match(checks.find((check) => check.name === 'workspace')!.found, /^not running on port/);
  });
}
