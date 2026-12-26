import assert from 'node:assert/strict';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Llm, LlmRequest, WorkResult } from '../src/agents/llm.ts';
import { APP_SURFACE, ARCHIVE_SURFACE, CHAT_SURFACE, CUSTOM_MODALS, EDITOR_SURFACE, HEALTH_SURFACE, LANGFUSE_SURFACE, RUN_REPORT_SURFACE, SETTINGS_SURFACE, TRACE_TREE_SURFACE, ANSWER_SURFACE } from '../src/agents/dashboard.ts';
import { CUSTOM_TABS } from '../src/agents/views/custom.ts';
import { healthComponents, treeComponents } from '../src/agents/views/panels.ts';
import { screenOf } from '../src/core/customize.ts';
import { dataTarget } from '../src/core/dataview.ts';
import { listFields } from '../web/fields.js';
import { settle, workspace } from './helpers.ts';

// Every screen with Customize, through the actions and with fixed model answers: the 10 tabs, the 9 modals and a
// saved screen.

class AnswerLlm implements Llm {
  readonly name = 'fixed';
  answer: unknown = { changes: [] };
  async json(_request: LlmRequest): Promise<unknown> {
    return structuredClone(this.answer);
  }
  async work(): Promise<WorkResult> {
    throw new Error('no work here');
  }
}

interface Screen {
  id: string;
  root: string;
  surface: string;
  /** The title of the tab, for a tab. */
  tab?: string;
  open(): unknown;
}

async function fixture() {
  const model = new AnswerLlm();
  const space = workspace({ llm: model });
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
      { id: 'note', component: 'TextField', label: 'Note', value: { '@path': '/note' } },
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
    ...CUSTOM_TABS.map((tab) => ({ id: tab.id, root: tab.root, surface: APP_SURFACE, tab: tab.title, open: () => undefined })),
    ...CUSTOM_MODALS.map((modal) => ({ id: modal.id, root: modal.root, surface: modal.surface, open: openers[modal.surface]! })),
    {
      id: `saved-${saved.id}`,
      root: 'root',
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
  return { ...space, model, screens, view };
}

test('the fixture holds every screen with Customize', async () => {
  const { screens } = await fixture();
  assert.equal(CUSTOM_TABS.length, 10);
  assert.equal(CUSTOM_MODALS.length, 9);
  assert.equal(screens.length, 20);
});

test('the field keys are unique and the same between two renders on every screen with Customize', async () => {
  const { screens, view, store } = await fixture();
  const keysOf = (screen: Screen): string[] => {
    const { components, dataModel } = view(screen.surface);
    const tabs = components.find((component) => component.id === 'main_tabs')?.tabs as unknown as Array<{ title: string }> | undefined;
    const active = screen.tab === undefined ? 0 : tabs!.findIndex((tab) => tab.title === screen.tab);
    return listFields(new Map(components.map((component) => [component.id, component])), dataModel, screen.surface.startsWith('gen_') ? 'saved' : screen.surface, () => active).fields.map((one) => one.key);
  };
  const seen = new Map<string, string[]>();
  for (const screen of screens) {
    await screen.open();
    await settle();
    const keys = keysOf(screen);
    assert.equal(new Set(keys).size, keys.length, `${screen.id}: keys are unique`);
    seen.set(screen.id, keys.sort());
  }
  const flow = seen.get('flow')!;
  assert.ok(flow.includes('app|flow_new_title'));
  assert.ok(flow.includes(`app|flow_column_title|${store.flow.columns[0]!.id}`));
  assert.ok(seen.get('spec-editor')!.includes(`${EDITOR_SURFACE}|spec_title`));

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

test('every hide, set and filter on every screen ends in a visible change or a worded refusal', async () => {
  const { screens, view, model, act, dashboard } = await fixture();
  for (const screen of screens) {
    await screen.open();
    await settle();
    const { parts, lists } = dashboard.screenDescription(screen.id);
    const shown = parts.filter((part) => part.state === 'shown' && part.id !== screen.root);
    assert.ok(shown.length > 0, `${screen.id} has a part to change`);
    const named = shown.find((part) => ['TextField', 'CheckBox', 'ChoicePicker', 'Text'].includes(part.kind));
    const list = lists[0]?.id ?? screen.root;
    const operations = {
      hide: { op: 'hide', target: shown[0]!.id },
      set: named ? { op: 'set', target: named.id, props: named.kind === 'Text' ? { text: 'Changed' } : { label: 'Changed' } } : { op: 'set', target: screen.root, props: { justify: 'center' } },
      filter: { op: 'data', target: list, prop: dataTarget(list)?.prop ?? 'children', view: { filter: { field: 'title', op: 'eq', value: 'nothing has this title' } } },
    };
    const key = screen.id.replace(/-/g, '_');
    for (const [name, operation] of Object.entries(operations)) {
      const at = `${screen.id}: ${name}`;
      model.answer = { changes: [operation] };
      await act('screens.customize', { screen: screen.id });
      await act('screens.preview', { screen: screen.id, request: `${name} it` });
      // Only what is on the screen now: the app keeps the components of earlier renders.
      const components: Component[] = screenOf(view(screen.surface).components, 'root');
      const textOf = (id: string): string => String(components.find((component) => component.id === id)?.text ?? '');
      if (components.some((component) => component.id === `sys_${key}_customize_banner`)) {
        const line = textOf(`sys_${key}_customize_line_1`);
        assert.ok(line !== '' && !line.endsWith('(no visible effect right now)'), `${at}: ${line}`);
      } else {
        assert.match(textOf(`sys_${key}_customize_answer`), /^Nothing was changed[.:] \S/, at);
      }
      await act('screens.discard');
    }
  }
});
