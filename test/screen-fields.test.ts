import assert from 'node:assert/strict';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Llm, LlmRequest, WorkResult } from '../src/agents/llm.ts';
import { APP_SURFACE, ARCHIVE_SURFACE, CHAT_SURFACE, EDITOR_SURFACE, HEALTH_SURFACE, LANGFUSE_SURFACE, RUN_REPORT_SURFACE, SETTINGS_SURFACE, TRACE_TREE_SURFACE, ANSWER_SURFACE } from '../src/agents/dashboard.ts';
import { healthComponents, treeComponents } from '../src/agents/views/panels.ts';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { forgetSent, listFields, merge, readPage, sentValues } from '../web/fields.js';
import { getPointer } from '../web/redraw.js';
import { windowIdOf } from '../web/window-id.js';
import { anyProgram, settle, tempProject, workspace } from './helpers.ts';

// The form fields of every server-drawn screen (the tabs, the modals and a saved screen), and what becomes of typed
// text and of an action's answer.

const TABS = ['Board', 'Flow', 'Agents', 'Activity', 'Steps', 'Archived', 'Dependencies', 'Insights', 'Screens', 'Files'];
const MODALS = [
  { id: 'spec-editor', surface: EDITOR_SURFACE },
  { id: 'answers', surface: ANSWER_SURFACE },
  { id: 'chat', surface: CHAT_SURFACE },
  { id: 'trace-tree', surface: TRACE_TREE_SURFACE },
  { id: 'health', surface: HEALTH_SURFACE },
  { id: 'settings', surface: SETTINGS_SURFACE },
  { id: 'run-report', surface: RUN_REPORT_SURFACE },
  { id: 'archive', surface: ARCHIVE_SURFACE },
  { id: 'langfuse', surface: LANGFUSE_SURFACE },
];

class AnswerLlm implements Llm {
  readonly name = 'fixed';
  answer: unknown = { reply: 'ok', operations: [] };
  async json(_request: LlmRequest): Promise<unknown> {
    return structuredClone(this.answer);
  }
  async work(): Promise<WorkResult> {
    throw new Error('no work here');
  }
}

interface Screen {
  id: string;
  surface: string;
  /** The title of the tab, for a tab. */
  tab?: string;
  open(): unknown;
}

async function fixture() {
  const space = workspace({ llm: new AnswerLlm() });
  const { store, dashboard, surfaces, act } = space;
  dashboard.setAdmin(true);
  const spec = store.createSpec({ title: 'Login', body: 'Body' });
  const asking = store.createSpec({ title: 'Signup' });
  store.setHumanNeeded(asking.id, 'Unsure', {
    askedBy: 'agent',
    askedAt: '2026-01-01T00:00:00Z',
    questions: [
      { id: 'q1', text: 'Which?', kind: 'one', options: ['Yes', 'No'] },
      { id: 'q2', text: 'Why?', kind: 'text' },
    ],
  });
  store.saveRun({ id: 'r1', status: 'finished', startedAt: '2026-01-01T00:00:00.000Z', limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 0, seconds: 0 } });
  const saved = dashboard.views.save({
    name: 'Notes',
    source: 'ask',
    components: [
      { id: 'root', component: 'Column', children: ['note', 'list'] },
      { id: 'note', component: 'TextField', label: 'Note', value: { '@path': '/settings/model' } },
      { id: 'list', component: 'List', children: { path: '/specs', componentId: 'row' } },
      { id: 'row', component: 'Text', text: { '@path': 'title' } },
    ],
  });
  await settle();

  const openers: Record<string, () => unknown> = {
    [EDITOR_SURFACE]: () => dashboard.openEditor(spec.id),
    [ANSWER_SURFACE]: () => dashboard.openSpec(asking.id),
    [CHAT_SURFACE]: () => dashboard.openChat(),
    [TRACE_TREE_SURFACE]: () =>
      surfaces.create(TRACE_TREE_SURFACE, treeComponents(), { tree: { trace: 't1', text: '' }, trace: { nodes: [{ id: 'n1', label: 'Root', children: [] }], expanded: [], selected: 'n1', detail: 'Detail' } }),
    [HEALTH_SURFACE]: () => surfaces.create(HEALTH_SURFACE, healthComponents(), { health: { state: 'Not checked yet.', summary: '', rows: [] } }),
    [SETTINGS_SURFACE]: () => dashboard.openSettings('Claude Code'),
    [RUN_REPORT_SURFACE]: () => act('run.report'),
    [ARCHIVE_SURFACE]: () => dashboard.confirmArchive(spec.id),
    [LANGFUSE_SURFACE]: () => dashboard.openLangfuse(true),
  };
  let savedSurface = '';
  const screens: Screen[] = [
    ...TABS.map((title) => ({ id: title.toLowerCase(), surface: APP_SURFACE, tab: title, open: () => undefined })),
    ...MODALS.map((modal) => ({ ...modal, open: openers[modal.surface]! })),
    {
      id: `saved-${saved.id}`,
      get surface() {
        return savedSurface;
      },
      open: async () => {
        await act('screens.open', { id: saved.id });
        savedSurface = surfaces.ids().filter((id) => id.startsWith('gen_')).at(-1)!;
      },
    },
  ];
  const view = (surface: string) => surfacesOf(surfaces.snapshot()).find((one) => one.surfaceId === surface)!;
  return { ...space, screens, view };
}

test('the field keys are unique and the same between two renders on every screen', async () => {
  const { screens, view, store } = await fixture();
  assert.equal(screens.length, 20);
  const keysOf = (screen: Screen): string[] => {
    const { components, dataModel } = view(screen.surface);
    const tabs = components.find((component) => component.id === 'main_tabs')?.tabs as unknown as Array<{ title: string }> | undefined;
    const active = screen.tab === undefined ? 0 : tabs!.findIndex((tab) => tab.title === screen.tab);
    return listFields(new Map(components.map((component) => [component.id, component])), dataModel, screen.surface.startsWith('gen_') ? 'saved' : screen.surface, () => active).fields.map((one) => one.key);
  };
  // A field of each screen that has one of its own: a screen that lists none would pass the other checks.
  const expected: Record<string, string[]> = {
    board: ['board_new_title'],
    flow: ['flow_new_title'],
    agents: ['agents_critic'],
    activity: ['activity_filter'],
    steps: ['steps_agent'],
    insights: ['insights_period'],
    screens: ['screens_name'],
    'spec-editor': ['spec_title'],
    answers: ['answer_q1_pick', 'answer_q2_text'],
    chat: ['chat_input'],
    settings: ['settings_model'],
    'run-report': ['report_runs'],
    langfuse: ['langfuse_show_cost'],
  };
  const seen = new Map<string, string[]>();
  for (const screen of screens) {
    await screen.open();
    await settle();
    const keys = keysOf(screen);
    assert.equal(new Set(keys).size, keys.length, `${screen.id}: keys are unique`);
    // `#2` is what `listFields` appends to a key it already has: it depends on position, so no screen may need it.
    assert.deepEqual(keys.filter((key) => /#\d+$/.test(key)), [], screen.id);
    for (const id of expected[screen.id] ?? []) assert.ok(keys.some((key) => key.split('|')[1] === id), `${screen.id}: ${id}`);
    seen.set(screen.id, keys.sort());
  }
  assert.ok(seen.get('flow')!.includes(`app|flow_column_title|${store.flow.columns[0]!.id}`));

  // The columns are relabelled and two of them change places: the rows keep their keys.
  const [one, two, ...rest] = store.flow.columns;
  store.setFlow({ ...store.flow, columns: [two!, one!, ...rest].map((column) => ({ ...column, title: `${column.title} 2` })) }, { dirty: true });
  await settle();
  for (const screen of screens) {
    await screen.open();
    await settle();
    assert.deepEqual(keysOf(screen).sort(), seen.get(screen.id), screen.id);
  }
});

test('a refused submit keeps the typed text over a redraw; an applied one shows the server value', async () => {
  const { view, runtime, store } = await fixture();
  const drawn = () => {
    const { components, dataModel } = view(APP_SURFACE);
    const tabs = components.find((component) => component.id === 'main_tabs')!.tabs as unknown as Array<{ title: string }>;
    const active = tabs.findIndex((tab) => tab.title === 'Flow');
    const byId = new Map(components.map((component) => [component.id, component]));
    return { ...listFields(byId, dataModel, APP_SURFACE, () => active), byId, data: dataModel };
  };
  /** Sends the action of a button with its context as the page holds it, typed columns included, and answers its result. */
  const press = async (button: string, columns: unknown): Promise<{ action: unknown; applied: boolean | undefined }> => {
    const { byId, data } = drawn();
    const action = byId.get(button)!.action as { event: { name: string; context: Record<string, unknown> } };
    const context = Object.fromEntries(
      Object.entries(action.event.context).map(([name, value]) => {
        const path = (value as { '@path'?: string })?.['@path'];
        return [name, path === '/flow/columns' ? columns : path === undefined ? value : getPointer(data, path)];
      }),
    );
    let applied: boolean | undefined;
    await runtime.dispatch({ name: action.event.name, context: context as never, surfaceId: APP_SURFACE }, (result) => (applied = result));
    await settle();
    return { action, applied };
  };

  const key = `app|flow_column_title|${store.flow.columns[0]!.id}`;
  let page = merge({}, {}, drawn().fields);
  const original = page.values[key];
  page = { record: page.record, values: { ...page.values, [key]: '  Typed  ' } };
  const columns = structuredClone(getPointer(drawn().data, '/flow/columns')) as Array<{ title: string }>;
  columns[0]!.title = '  Typed  ';

  const refused = await press('flow_add_button', columns);
  assert.equal(refused.applied, false);
  store.createSpec({ title: 'Another' });
  await settle();
  page = merge(page.record, page.values, drawn().fields);
  assert.equal(page.values[key], '  Typed  ');
  assert.notEqual(original, '  Typed  ');

  const record = readPage(page.record, page.values);
  const saved = await press('flow_save_button', columns);
  assert.equal(saved.applied, true);
  const sent = sentValues(record, saved.action, '');
  assert.equal(sent[key], '  Typed  ');
  page = merge(page.record, page.values, drawn().fields);
  const after = forgetSent(page.record, sent);
  assert.equal(merge(after.record, { ...page.values, ...after.values }, drawn().fields).values[key], store.flow.columns[0]!.title);
  assert.equal(store.flow.columns[0]!.title, 'Typed');
});

test('Clear filters on the Steps tab empties what was typed and not applied', async () => {
  const { view, runtime } = await fixture();
  const drawn = () => {
    const { components, dataModel } = view(APP_SURFACE);
    const tabs = components.find((component) => component.id === 'main_tabs')!.tabs as unknown as Array<{ title: string }>;
    const active = tabs.findIndex((tab) => tab.title === 'Steps');
    const byId = new Map(components.map((component) => [component.id, component]));
    return { ...listFields(byId, dataModel, APP_SURFACE, () => active), byId };
  };
  const key = 'app|steps_spec';
  let page = merge({}, {}, drawn().fields);
  const record = readPage(page.record, { ...page.values, [key]: '121' });
  const action = drawn().byId.get('steps_clear')!.action as { event: { name: string } };
  const sent = sentValues(record, action, '');
  assert.equal(sent[key], '121');

  let applied: boolean | undefined;
  await runtime.dispatch({ name: action.event.name, context: {} }, (result) => (applied = result));
  await settle();
  assert.equal(applied, true);
  page = merge(record, { ...page.values, [key]: '121' }, drawn().fields);
  const after = forgetSent(page.record, sent);
  assert.equal(merge(after.record, { ...page.values, ...after.values }, drawn().fields).values[key], '');
});

test('a refusal that does not throw is answered as not applied, and an accepted chat message at once', async () => {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const model = new (class extends AnswerLlm {
    override async json(): Promise<unknown> {
      await gate;
      return { reply: 'ok', operations: [] };
    }
  })();
  const { runtime } = workspace({ llm: model });
  const answers: boolean[] = [];
  const answer = (applied: boolean): void => void answers.push(applied);

  // An empty title, and an end with no open iteration: both only say so in the status line.
  await runtime.dispatch({ name: 'iteration.start', context: { title: ' ' } }, answer);
  await runtime.dispatch({ name: 'iteration.end', context: { outcome: 'Done' } }, answer);
  assert.deepEqual(answers, [false, false]);

  // The model has not answered yet: the field the message came from is free already.
  const sending = runtime.dispatch({ name: 'chat.send', context: { text: 'What is in Review?' } }, answer);
  await settle();
  assert.deepEqual(answers, [false, false, true]);
  release();
  await sending;
  assert.deepEqual(answers, [false, false, true]);
});

test('an action with an id is answered on the stream with whether it was applied', async (t) => {
  const app = createApp({ store: new Store(tempProject()), llm: new AnswerLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const abort = new AbortController();
  t.after(() => {
    abort.abort();
    app.server.close();
  });
  const reader = (await fetch(`${base}/a2ui/stream`, { signal: abort.signal })).body!.getReader();
  for (const [id, title] of [['one', ''], ['two', 'Login']]) {
    const action = { id, name: 'spec.create', surfaceId: 'app', context: { title, open: false } };
    await fetch(`${base}/a2ui/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: '1.0', action }) });
  }
  let text = '';
  while (!/"id":"two","applied":(true|false)/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
  assert.match(text, /"actionResult":\{"id":"one","applied":false[,}]/);
  assert.match(text, /"actionResult":\{"id":"two","applied":true\}/);
});

test('the window id is kept over a reload, and a duplicated tab gets its own', () => {
  // A tab: its sessionStorage, and the listeners of the page that is loaded in it.
  const tab = (copied: Iterable<[string, string]> = []) => {
    const stored = new Map(copied);
    const listeners = new Map<string, () => void>();
    const win = {
      sessionStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
        removeItem: (key: string) => void stored.delete(key),
      },
      addEventListener: (type: string, listener: () => void) => void listeners.set(type, listener),
    };
    return { stored, win, fire: (type: string) => listeners.get(type)?.() };
  };
  const original = tab();
  const id = windowIdOf(original.win);
  assert.notEqual(windowIdOf(tab(original.stored).win), id);
  original.fire('pagehide');
  assert.equal(windowIdOf(original.win), id);
  // Left and shown again without a load (the back/forward cache): a duplicate still gets its own.
  original.fire('pagehide');
  original.fire('pageshow');
  assert.notEqual(windowIdOf(tab(original.stored).win), id);
});
