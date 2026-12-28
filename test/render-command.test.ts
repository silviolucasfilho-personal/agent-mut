// `agent-mut status`, `agent-mut render` and the MCP render tool write their answer from the workspace's state: with a
// running workspace, from what it holds in memory (compared with what the converter of the A2UI surfaces prints for the
// same workspace), and from the files without one.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mock, test } from 'node:test';
import type { TestContext } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import { showHealth } from '../src/agents/actions/doctor.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import * as commands from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { Store } from '../src/core/store.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import type { TraceReads } from '../src/langfuse-commands.ts';
import { createTools } from '../src/mcp/tools.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm, tempProject } from './helpers.ts';
import { NOW, renderFixture } from './render-fixture.ts';

process.env.TZ = 'UTC';
mock.timers.enable({ apis: ['Date'], now: NOW });

const app = (store: Store) => createApp({ store, llm: new FakeLlm(), github: undefined, langfuse: noopLangfuse });
type App = ReturnType<typeof app>;
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function listen(t: TestContext, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

/** A command's exit code and what it wrote on stdout; port 1 has no server. */
async function run(command: (ctx: CommandContext) => Promise<number>, dir: string, values: Record<string, unknown> = {}, port = 1): Promise<{ code: number; out: string }> {
  const ctx = { values, positionals: [], port, store: new Store(dir), github: undefined, langfuse: noopLangfuse, langfuseReader: undefined, newLlm: () => new FakeLlm() } as unknown as CommandContext;
  let out = '';
  const write = process.stdout.write;
  // Only strings are the command's: the test runner reports through the same stream in bytes.
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string') return Reflect.apply(write, process.stdout, [chunk, ...rest]) as boolean;
    out += chunk;
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await command(ctx), out };
  } finally {
    process.stdout.write = write;
  }
}

/** The surfaces as the converter prints them, joined as `render` joins them, without the Customize controls. */
function converted(running: App, actions: boolean): string {
  const rendered = surfacesOf(running.surfaces.snapshot()).map((view) => {
    const components = view.components.filter((component) => !/^sys_.+_customize$/.test(component.id));
    return { surface: view.surfaceId, ...renderMarkdown({ ...view, components }, { actions }) };
  });
  return rendered.map((item) => (item.surface === APP_SURFACE || rendered.length === 1 ? item.markdown : `---\n\n**Panel \`${item.surface}\`**\n\n${item.markdown}`)).join('\n\n');
}

/** Without the Customize button that the Screens tab, still drawn by the old code, keeps. */
const withoutCustomize = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\[Customize( →.*)?\]$/.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');

async function workspace(t: TestContext) {
  const built = renderFixture();
  const store = new Store(built.dir);
  const running = app(store);
  const port = await listen(t, running.server);
  await turn();
  return { ...built, store, running, port, dashboard: running.runtime.context.dashboard };
}

async function assertLive(dir: string, port: number, running: App): Promise<string> {
  let out = '';
  for (const actions of [false, true]) {
    const result = await run(commands.render, dir, { actions }, port);
    assert.equal(result.code, 0, result.out);
    out = result.out;
    assert.equal(withoutCustomize(out), withoutCustomize(`${converted(running, actions)}\n\n_live from http://127.0.0.1:${port}_\n`), `actions: ${actions}`);
  }
  return out;
}

test('render prints what the running workspace holds: the filters of its tabs and its open panels', async (t) => {
  const { dir, running, port, dashboard, plain, waiting } = await workspace(t);
  const trace = { traceId: 't1', time: '2026-01-15 12:00', step: 'builder', outcome: 'done', duration: '1 min', url: 'https://langfuse.example/t1' };
  const nodes = [{ id: 'n1', label: 'Root', detail: 'Detail', children: [{ id: 'n2', label: 'Child', detail: '', children: [] }] }];
  dashboard.setTraceReads({
    rows: async () => ({ ok: true, value: { rows: [trace] } }),
    nodes: async () => ({ ok: true, value: { nodes, expanded: ['n1'] } }),
  } as unknown as TraceReads);

  dashboard.setDoneFilter('all');
  dashboard.setActivityFilter('person', undefined);
  dashboard.setInsightsPeriod('all');
  assert.equal(dashboard.openFile('docs/notes.md'), undefined);
  dashboard.status('Saved.');
  dashboard.openSpec(plain);
  dashboard.toggleDepPicker(plain);
  dashboard.openSettings('Calls go to the CLI.');
  showHealth(running.runtime.context, true);
  dashboard.confirmArchive(plain);
  await dashboard.showTraceTree('t1');
  dashboard.openChat();
  await turn();

  const out = await assertLive(dir, port, running);
  for (const part of [/Saved\./, /\*\*Filter:\*\* person/, /Back to the files/, /Done adding/, /Show the tree/, /Calls go to the CLI\./, /### Health/, /Archive this spec\?/, /▸|▾/, /### Chat/]) assert.match(out, part);

  dashboard.openSpec(waiting);
  await turn();
  assert.match(await assertLive(dir, port, running), /\*\*Panel `spec_answers`\*\*/);

  // One tab leaves the panels out; one surface is printed without the line that names it.
  const tab = await run(commands.render, dir, { tab: 'board' }, port);
  assert.match(tab.out, /## Board/);
  assert.doesNotMatch(tab.out, /\*\*Panel|## Flow/);
  const panel = await run(commands.render, dir, { surface: 'settings' }, port);
  assert.match(panel.out, /^### Settings/);
  assert.equal((await run(commands.render, dir, { surface: 'settings', tab: 'board' }, port)).code === 0, false);
});

test('what a browser window changes of the server’s copy of the open spec, panels and tab shows in the next render', async (t) => {
  const { dir, store, port, plain } = await workspace(t);
  const base = `http://127.0.0.1:${port}`;
  const other = store.specs().find((spec) => spec.title === 'Logout')!.id;
  const { startId } = (await (await fetch(`${base}/api/state`)).json()) as { startId: string };
  // As the panel host of a window tells the server (`tellSpec` of web/renderer.js).
  const tell = async (name: string, context: Record<string, unknown>): Promise<void> => {
    const body = JSON.stringify({ action: { id: 'a1', name, context, startId, host: true } });
    const response = await fetch(`${base}/a2ui/message?wait=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { failure?: string }).failure, undefined, name);
    await turn();
  };
  const next = async (): Promise<string> => {
    const { code, out } = await run(commands.render, dir, {}, port);
    assert.equal(code, 0, out);
    assert.match(out, /_live from [^\n]*_\n$/);
    return out;
  };

  assert.doesNotMatch(await next(), /\*\*Panel/);
  await tell('spec.open', { id: plain });
  assert.match(await next(), /\*\*Panel `spec_editor`\*\*[\s\S]*\*\*Title:\*\* Login/);

  await tell('spec.open', { id: other });
  const switched = await next();
  assert.match(switched, /\*\*Title:\*\* Logout/);
  assert.doesNotMatch(switched, /\*\*Title:\*\* Login/);

  // A close that names another spec leaves the server's panel open.
  await tell('surface.close', { surfaceId: 'spec_editor', spec: plain });
  assert.match(await next(), /\*\*Title:\*\* Logout/);
  await tell('surface.close', { surfaceId: 'spec_editor', spec: other });
  assert.doesNotMatch(await next(), /\*\*Panel|\*\*Title:\*\*/);

  await tell('settings.open', {});
  await tell('chat.open', {});
  await tell('chat.context', { tab: 'Flow' });
  const opened = await next();
  assert.match(opened, /\*\*Panel `settings`\*\*[\s\S]*\*\*Panel `chat`\*\*[\s\S]*_About: Flow_/);
  await tell('chat.context', { tab: 'Agents' });
  await tell('surface.close', { surfaceId: 'settings' });
  const changed = await next();
  assert.match(changed, /_About: Agents_/);
  assert.doesNotMatch(changed, /_About: Flow_|\*\*Panel `settings`\*\*/);
});

test('render without a running workspace: each option, from the files', async () => {
  const { dir, plain } = renderFixture();
  app(new Store(dir));
  const source = /_read from \.agent-mut \(the workspace is not running\)_\n$/;

  const whole = await run(commands.render, dir);
  assert.match(whole.out, /## Board[\s\S]*## Files/);
  assert.match(whole.out, source);
  assert.match((await run(commands.render, dir, { actions: true })).out, /→ `spec\.open/);
  assert.match((await run(commands.render, dir, { tab: 'flow' })).out, /## Flow/);
  assert.match((await run(commands.render, dir, { spec: plain })).out, /### Spec[\s\S]*#### History/);
  assert.match((await run(commands.render, dir, { file: 'docs/notes.md' })).out, /One line about the project\./);
  assert.match((await run(commands.render, dir, { surface: 'chat' })).out, /### Chat[\s\S]*_the current conversation, read from \.agent-mut_/);
  assert.match((await run(commands.render, dir, { surface: 'health' })).out, /### Health[\s\S]*_the Health panel is not open/);
  assert.match((await run(commands.render, dir, { surface: 'langfuse' })).out, /_the Langfuse panel is not open/);
  assert.ok(Array.isArray(JSON.parse((await run(commands.render, dir, { data: '/flow/columns' })).out)));
  for (const values of [{ surface: 'nope' }, { tab: 'nope' }, { spec: plain, tab: 'board' }, { data: '/nope' }]) {
    assert.notEqual((await run(commands.render, dir, values)).code, 0, JSON.stringify(values));
  }
});

test('status prints the board, from a running workspace and from the files', async (t) => {
  const { dir, port, store } = await workspace(t);
  const live = await run(commands.status, dir, {}, port);
  const files = await run(commands.status, dir);
  for (const { code, out } of [live, files]) {
    assert.equal(code, 0);
    assert.match(out, /^Backlog[^\n]*: \d/);
    assert.match(out, /#1 {2}Login\n/);
    assert.match(out, /Export {2}\[human needed/);
  }
  // Only the running workspace knows that an agent works.
  store.running.add(store.specs().find((spec) => spec.title === 'Logout')!.id);
  assert.match((await run(commands.status, dir, {}, port)).out, /Logout {2}\[agent working\]/);
});

test('the MCP render tool prints the same Markdown, without the lines that name a panel or a source', async (t) => {
  const { dir, port, dashboard } = await workspace(t);
  const tool = async (at: number, input: Record<string, string> = {}) => {
    const tools = createTools({ projectDir: dir, port: at, github: undefined, newLlm: () => new FakeLlm(), apiKeySet: false, langfuse: noopLangfuse, reader: undefined, share: async () => undefined });
    return await tools.call('agent_mut_render', input, 'cli')!;
  };
  dashboard.openSettings('Calls go to the CLI.');
  const live = await tool(port);
  assert.equal(live.isError, undefined, live.content[0]!.text);
  assert.equal(live.structuredContent.markdown, live.content[0]!.text);
  assert.match(live.content[0]!.text, /## Board[\s\S]*### Settings[\s\S]*Calls go to the CLI\./);
  assert.doesNotMatch(live.content[0]!.text, /\*\*Panel|_live from/);

  const files = await tool(1, { tab: 'Board' });
  assert.match(files.content[0]!.text, /## Board[\s\S]*Login/);
  assert.doesNotMatch(files.content[0]!.text, /### Settings|## Flow/);
  assert.equal((await tool(1, { tab: 'nope' })).isError, true);
  assert.equal((await tool(1, { surface: 'nope' })).isError, true);
});

test('a running workspace that cannot give its state is not read as if it were stopped', async (t) => {
  const dir = tempProject();
  // As a workspace of an earlier version answers: its surfaces, and no state.
  const messages = [{ version: '1.0', createSurface: { surfaceId: APP_SURFACE, catalogId: 'c', components: [], dataModel: {} } }];
  const port = await listen(t, createServer((_request, response) => void response.end(JSON.stringify({ project: dir, messages }))));
  for (const command of [commands.render, commands.status]) {
    const result = await run(command, dir, {}, port);
    assert.notEqual(result.code, 0);
    assert.equal(result.out, '');
  }
});
