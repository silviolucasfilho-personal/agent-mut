// The whole interface written from state (src/markdown/interface.ts): against what the converter of the A2UI surfaces
// prints for the same workspace, the panels included; and the rule that no file of the writer imports from src/a2ui/.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import { APP_SURFACE, HEALTH_SURFACE, LANGFUSE_SURFACE } from '../src/agents/dashboard.ts';
import { healthData, langfusePanelData } from '../src/agents/views/data.ts';
import { healthComponents, langfuseComponents } from '../src/agents/views/panels.ts';
import { answerState, chatPanelState, fileState, filesState, runReportState, specState } from '../src/agents/views/state.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import type { TraceReads } from '../src/langfuse-commands.ts';
import { TABS, interfaceMarkdown, interfaceState } from '../src/markdown/interface.ts';
import type { HeldInterface, PanelState } from '../src/markdown/interface.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm } from './helpers.ts';
import { NOW, renderFixture } from './render-fixture.ts';

process.env.TZ = 'UTC';
mock.timers.enable({ apis: ['Date'], now: NOW });

const app = (store: Store) => createApp({ store, llm: new FakeLlm(), github: undefined, langfuse: noopLangfuse });
type App = ReturnType<typeof app>;

/** The app over a workspace of the examples, after `prepare` changed its files. */
function workspace(prepare: (store: Store, built: ReturnType<typeof renderFixture>) => void = () => {}) {
  const built = renderFixture();
  app(new Store(built.dir));
  prepare(new Store(built.dir), built);
  const store = new Store(built.dir);
  const running = app(store);
  const info = (running.surfaces.data(APP_SURFACE) as { info: string }).info;
  return { ...built, store, running, dashboard: running.runtime.context.dashboard, info };
}

/** The surfaces as the converter prints them, joined as `render` joins them, without the Customize controls. */
function converted(running: App, actions: boolean, tab?: string): string {
  const rendered = surfacesOf(running.surfaces.snapshot()).map((view) => {
    const components = view.components.filter((component) => !/^sys_.+_customize$/.test(component.id));
    return { view, ...renderMarkdown({ ...view, components }, { tab, actions }) };
  });
  const shown = tab === undefined ? rendered : rendered.filter((item) => item.tabFound);
  return shown.map((item) => (item.view.surfaceId === APP_SURFACE || shown.length === 1 ? item.markdown : `---\n\n**Panel \`${item.view.surfaceId}\`**\n\n${item.markdown}`)).join('\n\n');
}

/** The Screens tab, which the writer does not write itself. */
function screensSection(running: App, actions: boolean): string {
  const markdown = converted(running, actions, 'Screens');
  return markdown.slice(markdown.indexOf('## Screens\n'));
}

/** What the server's app surface holds of the role and the status line; the role is read after a turn. */
function appHeld(running: App): HeldInterface {
  const view = surfacesOf(running.surfaces.snapshot()).find((one) => one.surfaceId === APP_SURFACE)!;
  const { roles, status } = view.dataModel as unknown as { roles: string; status: string };
  return { roles, status, admin: view.components.some((component) => component.id === 'flow_rules_save') };
}

/** Compares the whole interface with the converter's, with and without actions; returns it with actions. */
function assertSame(running: App, store: Store, held: HeldInterface, tab?: string): string {
  let written = '';
  for (const actions of [false, true]) {
    const state = interfaceState(store, { ...appHeld(running), ...held, screens: screensSection(running, actions) }, Date.now());
    written = interfaceMarkdown(state, { actions, tab }).markdown;
    assert.equal(written, converted(running, actions, tab), `tab: ${tab}, actions: ${actions}`);
  }
  return written;
}

test('the writer has the tabs of the app surface, in its order', () => {
  const { running } = workspace();
  const view = surfacesOf(running.surfaces.snapshot()).find((one) => one.surfaceId === APP_SURFACE)!;
  const tabs = view.components.find((component) => component.component === 'Tabs')!.tabs as Array<{ title: string }>;
  assert.deepEqual([...TABS], tabs.map((tab) => tab.title));
});

test('a workspace as it opens is written as the converter prints it, whole and one tab at a time', () => {
  const { running, store, info } = workspace();
  const whole = assertSame(running, store, { info });
  assert.match(whole, /## Flow[\s\S]*\(disabled\)[\s\S]*## Agents[\s\S]*Only an admin[\s\S]*## Files/);
  for (const tab of TABS) assertSame(running, store, { info }, tab.toUpperCase());
  const state = interfaceState(store, { info }, Date.now());
  assert.equal(interfaceMarkdown(state, { tab: 'nothing' }).tabFound, false);
  assert.equal(interfaceMarkdown(state, { tab: ' flow ' }).tabFound, true);
});

test('what only the running workspace holds, and what an admin sees, are written as the converter prints them', () => {
  const { running, store, dashboard, info } = workspace((files) => {
    files.saveAgent({ name: 'checker', description: 'Checks *it*', instructions: 'Check.', tools: ['read'], role: 'critic', dirty: true });
    const columns = files.flow.columns.map((column) => (column.id === 'plan' ? { ...column, critics: ['checker'], criticRounds: 3 } : column));
    files.setFlow(
      {
        ...files.flow,
        columns,
        rules: { allowedMoves: { backlog: ['spec'] }, requiredConditions: { done: ['all_criteria_checked'] } },
        checks: { install: [['npm', 'ci']], commands: [['npx', 'tsc', '--noEmit'], ['npm', 'test']], timeoutSeconds: 30 },
      },
      { dirty: true },
    );
  });
  dashboard.setAdmin(true);
  dashboard.status('Saved *the* flow.');
  dashboard.setAppData('/prompt', 'Show a table');
  dashboard.setAppData('/healthLabel', 'Health · 1 failed');
  const draft = { name: 'tester', description: 'Tests', instructions: 'Line one.\n\n# Two', tools: ['read', 'edit'], critic: true, harness: 'pi', model: 'm_1' };
  dashboard.setAppData('/agentDraft', { ...draft, harness: ['pi'] });
  assert.equal(dashboard.openFile('docs/notes.md'), undefined);
  const held: HeldInterface = { info, admin: true, status: 'Saved *the* flow.', prompt: 'Show a table', health: 'Health · 1 failed', draft, files: fileState(store, 'docs/notes.md') };
  const markdown = assertSame(running, store, held);
  for (const part of [/☑ checker/, /\*\*Install commands[^\n]*\n\n> npm ci/, /#### Flow rules \(admins only\)/, /\[x\] Only allow moves to:/, /# Two/, /Back to the files/]) assert.match(markdown, part);

  dashboard.listFiles();
  assertSame(running, store, { ...held, files: filesState(store) });
});

test('the open panels are written as the converter prints them, in the order they were opened', async () => {
  const now = new Date(NOW).toISOString();
  const { running, store, dashboard, info, plain } = workspace((files, built) => {
    files.saveRun({ id: 'run-1', status: 'finished', startedAt: now, endedAt: now, limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [built.plain], steps: [], use: { agentRuns: 1, seconds: 2 } });
  });
  const panels: PanelState[] = [];

  dashboard.openSpec(plain);
  panels.push({ view: 'spec', state: specState(store, store.getSpec(plain)!) });

  dashboard.openSettings('Calls go to the CLI.');
  panels.push({ view: 'settings', state: { harness: 'claude', model: '', current: 'Calls go to the CLI.' } });

  const health = {
    running: false,
    last: { at: NOW, checks: [{ name: 'git *x*', level: 'warn' as const, found: 'old_version\nsecond', todo: 'Update.' }, { name: 'gh', level: 'ok' as const, found: '2.0' }] },
  };
  running.surfaces.create(HEALTH_SURFACE, healthComponents(), { health: healthData(health) });
  panels.push({ view: 'health', state: healthData(health) as never });

  await running.runtime.dispatch({ name: 'run.report', context: { id: 'run-1' } });
  panels.push({ view: 'runReport', state: runReportState(store, store.getRun('run-1')!, 10) });

  dashboard.confirmArchive(plain);
  panels.push({ view: 'archive', state: { id: plain, title: 'Login' } });

  const nodes = [{ id: 'n1', label: 'Root *step*', detail: 'Detail_one\ntwo', children: [{ id: 'n2', label: 'Child', detail: '', children: [{ id: 'n3', label: 'Leaf', detail: '', children: [] }] }] }];
  dashboard.setTraceReads({ rows: async () => ({ ok: true, value: { rows: [] } }), nodes: async () => ({ ok: true, value: { nodes, expanded: ['n1'] } }) } as unknown as TraceReads);
  await dashboard.showTraceTree('t_1');
  panels.push({ view: 'traceTree', state: { trace: 't_1', text: '', nodes, expanded: ['n1'], selected: 'n1', detail: 'Detail_one\ntwo' } });

  const langfuse = {
    ...langfusePanelData(true, 'Reading from Langfuse…'),
    traces: { state: '1 trace', rows: [{ traceId: 't1', time: '2026-01-15 12:00', step: 'builder *build*', issue: '#1', outcome: 'done', duration: '1 min', open: '[Open](https://langfuse.example/t1)' }] },
  };
  running.surfaces.create(LANGFUSE_SURFACE, langfuseComponents(true), langfuse);
  panels.push({ view: 'langfuse', state: { ...langfuse, on: true } });

  // The app surface is refreshed after a turn.
  await new Promise((resolve) => setImmediate(resolve));
  const markdown = assertSame(running, store, { info, panels });
  for (const part of [/\*\*Panel `spec_editor`\*\*/, /\*\*Panel `settings`\*\*/, /### Health/, /### Run report/, /Archive this spec\?/, /▸ Child/, /#### Traces/]) assert.match(markdown, part);
  // With a tab asked for, the panels are left out.
  assert.doesNotMatch(assertSame(running, store, { info, panels }, 'board'), /\*\*Panel/);
});

test('the answer form is written as the converter prints it, beside the tabs', () => {
  const { running, store, dashboard, info, waiting } = workspace();
  dashboard.openSpec(waiting);
  const markdown = assertSame(running, store, { info, panels: [{ view: 'answers', state: answerState(store, store.getSpec(waiting)!) }] });
  assert.match(markdown, /\*\*Panel `spec_answers`\*\*\n\n### Answer needed/);
});

test('the chat panel is written as the converter prints it', () => {
  const now = new Date(NOW).toISOString();
  const empty = workspace();
  empty.dashboard.openChat();
  const open = (store: Store, held: Parameters<typeof chatPanelState>[1] = {}): PanelState => ({ view: 'chat', state: { ...chatPanelState(store, held), input: '', saveName: '' } });
  const screens = empty.dashboard.screenSuggestions();
  assert.match(assertSame(empty.running, empty.store, { info: empty.info, panels: [open(empty.store, { screens })] }), /_Nothing here\._[\s\S]*I have an idea…/);

  const { running, store, dashboard, info, plain } = workspace((files, built) => {
    files.addChatMessage({ role: 'user', text: 'What *is* blocked?\nAnd why', time: now, about: { label: 'About: #1 Login' } });
    files.addChatMessage({
      role: 'assistant',
      text: '**Export** waits.\n\n- a person',
      time: now,
      read: ['spec #1', 'run run-1'],
      proposals: [
        { title: 'Add *one*', body: 'Body with `code`.', state: 'open' },
        { title: 'Done', body: 'x', state: 'added', card: built.plain },
        { title: 'No', body: 'y', state: 'dismissed' },
      ],
    });
  });
  dashboard.setViewingTab('Board');
  dashboard.openChat();
  dashboard.toggleChatHistory();
  dashboard.askDeleteChat(store.currentChat!);
  dashboard.fillChatInput('I have an idea: ');
  const chat = store.chatList()[0]!;
  const history = {
    rows: [{ id: chat.id, label: `15/01/2026 12:00:00 · What *is* blocked? And why (current)`, delete: [], confirm: [{ id: chat.id, text: 'Delete this conversation? This cannot be undone.' }] }],
    empty: '',
  };
  const state = { ...chatPanelState(store, { context: 'About: Board', screens: dashboard.screenSuggestions(), history }), input: 'I have an idea: ', saveName: '' };
  const markdown = assertSame(running, store, { info, panels: [{ view: 'chat', state }] });
  for (const part of [/Add to Backlog → `chat\.accept/, new RegExp(`Added as ${plain}`), /_Dismissed_/, /_Read: spec \\#1, run run-1_/, /> I have an idea:/, /_About: Board_ · \[Remove/]) assert.match(markdown, part);
});

test('a panel with a stored customization is written as the default view, and the file stays as it is', () => {
  const { dir, running, store, dashboard, info, plain } = workspace((files) => {
    new ViewStore(viewsDir(files.dir)).saveCustomization('spec-editor', [{ op: 'hide', target: 'spec_body' }]);
  });
  const file = join(dir, '.agent-mut', 'views', 'custom', 'spec-editor.json');
  const before = readFileSync(file, 'utf8');
  dashboard.openSpec(plain);
  // The customization is one that shows: the converter leaves the field out.
  assert.doesNotMatch(converted(running, false), /\*\*Spec \(Markdown\):\*\*/);
  const state = interfaceState(store, { info, panels: [{ view: 'spec', state: specState(store, store.getSpec(plain)!) }] }, Date.now());
  assert.match(interfaceMarkdown(state).markdown, /\*\*Spec \(Markdown\):\*\*\n\n> ## Problem/);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('no file of the writer imports from src/a2ui, types included', () => {
  const dir = fileURLToPath(new URL('../src/markdown/', import.meta.url));
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'));
  assert.ok(files.includes('interface.ts'));
  for (const name of files) {
    // Every `from '…'`, `import '…'` and `import('…')`.
    const imported = [...readFileSync(join(dir, name), 'utf8').matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)].map((match) => match[1]!);
    assert.deepEqual(imported.filter((path) => path.includes('a2ui')), [], name);
  }
});
