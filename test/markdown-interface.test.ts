// The whole interface written from state (src/markdown/interface.ts): against the stored examples, the panels included;
// and the rule that no file imports from src/a2ui/.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { healthData, langfusePanelData } from '../src/agents/views/data.ts';
import { answerState, chatPanelState, fileState, filesState, runReportState, specState } from '../src/agents/views/state.ts';
import { Store } from '../src/core/store.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { TABS, interfaceMarkdown, interfaceState } from '../src/markdown/interface.ts';
import type { HeldInterface, PanelState } from '../src/markdown/interface.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm } from './helpers.ts';
import { writeCustomization } from './owner-files.ts';
import { EXAMPLES, NOW, assertExample, exampleNames, renderFixture } from './render-fixture.ts';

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
  const info = running.runtime.context.dashboard.held().info!;
  return { ...built, store, running, info };
}

/**
 * Compares the whole interface with its examples, with and without actions; returns it with actions. The role, the
 * status line and whether this is an admin are the running workspace's, where `held` does not say.
 */
function assertStored(running: App, store: Store, held: HeldInterface, tab?: string): string {
  let written = '';
  for (const actions of [false, true]) {
    const { roles, status, admin } = running.runtime.context.dashboard.held();
    const state = interfaceState(store, { roles: roles!, status: status!, admin: admin!, ...held }, Date.now());
    written = interfaceMarkdown(state, { actions, tab }).markdown;
    assertExample(written);
  }
  return written;
}

test('the writer has the tabs of the interface, in their order', () => {
  const whole = readFileSync(join(EXAMPLES, 'states', 'interface-opened-1.md'), 'utf8');
  assert.deepEqual([...TABS], [...whole.matchAll(/^## (.+)$/gm)].map((match) => match[1]!));
});

test('a workspace as it opens is written as stored, whole and one tab at a time', () => {
  exampleNames('interface-opened');
  const { running, store, info } = workspace();
  const whole = assertStored(running, store, { info });
  assert.match(whole, /## Flow[\s\S]*\(disabled\)[\s\S]*## Agents[\s\S]*Only an admin[\s\S]*## Files/);
  for (const tab of TABS) assertStored(running, store, { info }, tab.toUpperCase());
  const state = interfaceState(store, { info }, Date.now());
  assert.equal(interfaceMarkdown(state, { tab: 'nothing' }).tabFound, false);
  assert.equal(interfaceMarkdown(state, { tab: ' flow ' }).tabFound, true);
});

test('what only the running workspace holds, and what an admin sees, are written as stored', () => {
  exampleNames('interface-held');
  const { running, store, info } = workspace((files) => {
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
  const draft = { name: 'tester', description: 'Tests', instructions: 'Line one.\n\n# Two', tools: ['read', 'edit'], critic: true, harness: 'pi', model: 'm_1' };
  const held: HeldInterface = { info, admin: true, status: 'Saved *the* flow.', prompt: 'Show a table', health: 'Health · 1 failed', draft, files: fileState(store, 'docs/notes.md') };
  const markdown = assertStored(running, store, held);
  for (const part of [/☑ checker/, /\*\*Install commands[^\n]*\n\n> npm ci/, /#### Flow rules \(admins only\)/, /\[x\] Only allow moves to:/, /# Two/, /Back to the files/]) assert.match(markdown, part);

  assertStored(running, store, { ...held, files: filesState(store) });
});

test('the open panels are written as stored, in the order they were opened', async () => {
  exampleNames('interface-panels');
  const now = new Date(NOW).toISOString();
  const { running, store, info, plain } = workspace((files, built) => {
    files.saveRun({ id: 'run-1', status: 'finished', startedAt: now, endedAt: now, limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [built.plain], steps: [], use: { agentRuns: 1, seconds: 2 } });
  });
  const panels: PanelState[] = [];

  panels.push({ view: 'spec', state: specState(store, store.getSpec(plain)!) });

  panels.push({ view: 'settings', state: { harness: 'claude', model: '', current: 'Calls go to the CLI.' } });

  const health = {
    running: false,
    last: { at: NOW, checks: [{ name: 'git *x*', level: 'warn' as const, found: 'old_version\nsecond', todo: 'Update.' }, { name: 'gh', level: 'ok' as const, found: '2.0' }] },
  };
  panels.push({ view: 'health', state: healthData(health) as never });

  panels.push({ view: 'runReport', state: runReportState(store, store.getRun('run-1')!, 10) });

  panels.push({ view: 'archive', state: { id: plain, title: 'Login' } });

  const nodes = [{ id: 'n1', label: 'Root *step*', detail: 'Detail_one\ntwo', children: [{ id: 'n2', label: 'Child', detail: '', children: [{ id: 'n3', label: 'Leaf', detail: '', children: [] }] }] }];
  panels.push({ view: 'traceTree', state: { trace: 't_1', text: '', nodes, expanded: ['n1'], selected: 'n1', detail: 'Detail_one\ntwo' } });

  const langfuse = {
    ...langfusePanelData(true, 'Reading from Langfuse…'),
    traces: { state: '1 trace', rows: [{ traceId: 't1', time: '2026-01-15 12:00', step: 'builder *build*', issue: '#1', outcome: 'done', duration: '1 min', open: '[Open](https://langfuse.example/t1)' }] },
  };
  panels.push({ view: 'langfuse', state: { ...langfuse, on: true } });

  // The role is read after a turn.
  await new Promise((resolve) => setImmediate(resolve));
  const markdown = assertStored(running, store, { info, panels });
  for (const part of [/\*\*Panel `spec_editor`\*\*/, /\*\*Panel `settings`\*\*/, /### Health/, /### Run report/, /Archive this spec\?/, /▸ Child/, /#### Traces/]) assert.match(markdown, part);
  // With a tab asked for, the panels are left out.
  assert.doesNotMatch(assertStored(running, store, { info, panels }, 'board'), /\*\*Panel/);
});

test('the answer form is written as stored, beside the tabs', () => {
  exampleNames('interface-answers');
  const { running, store, info, waiting } = workspace();
  const markdown = assertStored(running, store, { info, panels: [{ view: 'answers', state: answerState(store, store.getSpec(waiting)!) }] });
  assert.match(markdown, /\*\*Panel `spec_answers`\*\*\n\n### Answer needed/);
});

test('the chat panel is written as stored', () => {
  exampleNames('interface-chat');
  const now = new Date(NOW).toISOString();
  const empty = workspace();
  const open = (store: Store, held: Parameters<typeof chatPanelState>[1] = {}): PanelState => ({ view: 'chat', state: { ...chatPanelState(store, held), input: '' } });
  assert.match(assertStored(empty.running, empty.store, { info: empty.info, panels: [open(empty.store)] }), /_Nothing here\._[\s\S]*I have an idea…/);

  const { running, store, info, plain } = workspace((files, built) => {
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
  const chat = store.chatList()[0]!;
  const history = {
    rows: [{ id: chat.id, label: `15/01/2026 12:00:00 · What *is* blocked? And why (current)`, delete: [], confirm: [{ id: chat.id, text: 'Delete this conversation? This cannot be undone.' }] }],
    empty: '',
  };
  const state = { ...chatPanelState(store, { context: 'About: Board', history }), input: 'I have an idea: ' };
  const markdown = assertStored(running, store, { info, panels: [{ view: 'chat', state }] });
  for (const part of [/Add to Backlog → `chat\.accept/, new RegExp(`Added as ${plain}`), /_Dismissed_/, /_Read: spec \\#1, run run-1_/, /> I have an idea:/, /_About: Board_ · \[Remove/]) assert.match(markdown, part);
});

test('a panel with a stored customization is written as the default view, and the file stays as it is', () => {
  const { dir, store, info, plain } = workspace((files) => {
    writeCustomization(files.dir, 'spec-editor', [{ op: 'hide', target: 'spec_body' }]);
  });
  const file = join(dir, '.agent-mut', 'views', 'custom', 'spec-editor.json');
  const before = readFileSync(file, 'utf8');
  const state = interfaceState(store, { info, panels: [{ view: 'spec', state: specState(store, store.getSpec(plain)!) }] }, Date.now());
  assert.match(interfaceMarkdown(state).markdown, /\*\*Spec \(Markdown\):\*\*\n\n> ## Problem/);
  assert.equal(readFileSync(file, 'utf8'), before);
});

/** What a source imports from a2ui: every `from '…'`, `import '…'` and `import('…')` that names it. */
const bannedImports = (source: string): string[] =>
  [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)].map((match) => match[1]!).filter((path) => path.includes('a2ui'));

test('no file imports from src/a2ui, types included', () => {
  // The check itself finds such an import; `\u0066` keeps this line from being one.
  assert.deepEqual(bannedImports(`import type { X } \u0066rom '../a2ui/protocol.ts';`), ['../a2ui/protocol.ts']);
  for (const [folder, known] of [['src', 'server.ts'], ['bin', 'agent-mut.ts'], ['test', 'helpers.ts'], ['web', 'app.js']] as const) {
    const dir = fileURLToPath(new URL(`../${folder}/`, import.meta.url));
    const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts') || name.endsWith('.js'));
    assert.ok(files.includes(known), `${folder}/${known}`);
    for (const name of files) assert.deepEqual(bannedImports(readFileSync(join(dir, name), 'utf8')), [], `${folder}/${name}`);
  }
});
