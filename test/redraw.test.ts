import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServerMessage } from '../src/a2ui/protocol.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { REQUEST_LABEL } from '../src/agents/views/custom.ts';
import { applyUpdate, createRedrawQueue, deepEqual, getPointer, keep } from '../web/redraw.js';
import type { SurfaceState } from '../web/redraw.js';
import { settle, workspace } from './helpers.ts';

/** A queue with a manual frame and manual timers. */
function setup() {
  const redrawn: string[] = [];
  let frame: (() => void) | undefined;
  const timers = new Map<number, () => void>();
  let next = 0;
  const queue = createRedrawQueue<string>({
    schedule: (fn) => {
      frame = fn;
    },
    redraw: (surface) => redrawn.push(surface),
    setTimer: (fn) => {
      timers.set(++next, fn);
      return next;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  });
  const runFrame = () => {
    const fn = frame;
    frame = undefined;
    fn?.();
  };
  const runTimers = () => {
    for (const [handle, fn] of [...timers]) {
      timers.delete(handle);
      fn();
    }
  };
  return { queue, redrawn, runFrame, runTimers };
}

test('each surface is redrawn once per batch', () => {
  const { queue, redrawn, runFrame } = setup();
  queue.mark('app');
  queue.mark('chat');
  queue.mark('app');
  runFrame();
  assert.deepEqual(redrawn, ['app', 'chat']);
});

test('a redraw waits for the end of a press, so the click is not lost', () => {
  const { queue, redrawn, runFrame, runTimers } = setup();
  queue.pressStart();
  queue.mark('app');
  queue.mark('app');
  runFrame();
  assert.deepEqual(redrawn, []);
  queue.pressEnd();
  runTimers(); // the grace after the release
  runFrame();
  assert.deepEqual(redrawn, ['app']);
});

test('a press with no release ends by the timeout', () => {
  const { queue, redrawn, runFrame, runTimers } = setup();
  queue.pressStart();
  queue.mark('app');
  runFrame();
  assert.equal(queue.isPressing(), true);
  runTimers();
  assert.equal(queue.isPressing(), false);
  runFrame();
  assert.deepEqual(redrawn, ['app']);
});

test('deepEqual compares JSON values', () => {
  assert.equal(deepEqual({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] }), true);
  assert.equal(deepEqual({ a: [1] }, { a: [2] }), false);
  assert.equal(deepEqual([1], { 0: 1 }), false);
  assert.equal(deepEqual(undefined, null), false);
});

// The tests below drive what the browser runs for a message: `applyUpdate` (the renderer's `handle` calls it and
// marks the surface when it answers true), the redraw queue, and `keep` (the graph's node). The messages are the
// ones a real workspace sends. Only the drawing itself (DOM) is stood in for.

interface Drawn {
  tab: string;
  graph: unknown;
  customize: Record<string, unknown> | undefined;
  requestField: boolean;
}

/** A browser's copy of the app surface, fed with the messages of a real workspace. */
function browser(space: ReturnType<typeof workspace>) {
  const app: SurfaceState & { ui: Map<string, unknown> } = { components: new Map(), data: {}, ui: new Map() };
  const start = space.surfaces.snapshot().find((message) => 'createSurface' in message && message.createSurface.surfaceId === APP_SURFACE);
  assert.ok(start && 'createSurface' in start);
  for (const component of start.createSurface.components ?? []) app.components.set(component.id, component as SurfaceState['components'] extends Map<string, infer C> ? C : never);
  app.data = structuredClone(start.createSurface.dataModel ?? {});

  const drawn: Drawn[] = [];
  let layouts = 0;
  let frame: (() => void) | undefined;
  const timers = new Map<number, () => void>();
  let next = 0;
  const graphOf = (): Record<string, unknown> | undefined => [...app.components.values()].find((component) => component.component === 'DependencyGraph');
  const pointer = (value: unknown): unknown => {
    const path = (value as { '@path'?: string } | undefined)?.['@path'];
    return path === undefined ? value : getPointer(app.data, path);
  };
  const draw = (): void => {
    const graph = graphOf()!;
    const nodes = pointer(graph.nodes);
    const edges = pointer(graph.edges);
    // As the renderer's DependencyGraph: the same stamp, and a layout only inside `build`.
    const node = keep(app.ui, 'graph|dependencies', JSON.stringify([nodes, edges, graph.action ?? null]), () => ({ layout: ++layouts }));
    const all = [...app.components.values()];
    drawn.push({
      tab: (app.ui.get('tabs') as string | undefined) ?? 'board',
      graph: node,
      customize: all.find((component) => component.id === 'sys_dependencies_customize_open'),
      requestField: all.some((component) => component.label === REQUEST_LABEL),
    });
  };
  const queue = createRedrawQueue<typeof app>({
    schedule: (fn) => {
      frame = fn;
    },
    redraw: draw,
    setTimer: (fn) => {
      timers.set(++next, fn);
      return next;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  });
  const sent: ServerMessage[] = [];
  /** What the renderer's `handle` does with an update of the app surface. */
  const receive = (message: ServerMessage): void => {
    const update = 'updateComponents' in message ? message.updateComponents : 'updateDataModel' in message ? message.updateDataModel : undefined;
    if (!update || update.surfaceId !== APP_SURFACE) return;
    sent.push(message);
    if (applyUpdate(app, structuredClone(message))) queue.mark(app);
  };
  space.surfaces.on('message', receive);
  return {
    app,
    queue,
    drawn,
    sent,
    receive,
    layouts: () => layouts,
    runFrame: () => {
      const fn = frame;
      frame = undefined;
      fn?.();
    },
    runTimers: () => {
      for (const [handle, fn] of [...timers]) {
        timers.delete(handle);
        fn();
      }
    },
    /** A click on a tab, as in the renderer: the choice is kept in `ui` and drawn at once. */
    selectTab(tab: string) {
      app.ui.set('tabs', tab);
      queue.now(app);
    },
  };
}

async function graphWorkspace() {
  const space = workspace();
  const a = space.store.createSpec({ title: 'Alpha' });
  const b = space.store.createSpec({ title: 'Beta' });
  await space.act('spec.save', { id: b.id, title: 'Beta', dependencies: [a.id] });
  return { space, a, b };
}

test('the messages of one action, delivered in one task, redraw the app once', async () => {
  const { space } = await graphWorkspace();
  await settle();
  const page = browser(space);
  await space.act('spec.create', { title: 'Gamma' });
  await settle();
  // One action sends several messages for the app (the board, the graph, the status, the log…).
  assert.ok(page.sent.length >= 3, `${page.sent.length} messages`);
  assert.equal(page.drawn.length, 0);
  page.runFrame();
  assert.equal(page.drawn.length, 1);
});

test('a message with a value or a component the surface already has redraws nothing', async () => {
  const { space } = await graphWorkspace();
  await settle();
  const page = browser(space);
  await space.act('spec.create', { title: 'Gamma' });
  await settle();
  page.runFrame();
  const before = page.drawn.length;
  // The last message of each part of the data again: every value is already there.
  const last = new Map<string, ServerMessage>();
  for (const message of page.sent) if ('updateDataModel' in message) last.set(message.updateDataModel.path ?? '/', message);
  assert.ok(last.size >= 3);
  for (const message of last.values()) page.receive(message);
  page.runFrame();
  assert.equal(page.drawn.length, before);
  // Deleting what is not there changes nothing either.
  assert.equal(applyUpdate(page.app, { updateDataModel: { surfaceId: APP_SURFACE, path: '/notThere', value: null } }), false);
});

test('a press, messages before the release, then the release: the button is still there for its one click', async () => {
  const { space } = await graphWorkspace();
  await settle();
  const page = browser(space);
  page.runFrame();
  const before = page.drawn.length;
  page.queue.pressStart();
  await space.act('spec.create', { title: 'Gamma' });
  await space.act('spec.create', { title: 'Delta' });
  await settle();
  page.runFrame();
  // Nothing was redrawn while the button was down, so the pressed node is the one that gets the click.
  assert.equal(page.drawn.length, before);
  page.queue.pressEnd();
  page.runTimers();
  page.runFrame();
  assert.equal(page.drawn.length, before + 1);
});

test('a tab chosen while messages arrive is the selected tab after the redraw', async () => {
  const { space } = await graphWorkspace();
  await settle();
  const page = browser(space);
  await space.act('spec.create', { title: 'Gamma' });
  page.selectTab('dependencies');
  assert.equal(page.drawn.at(-1)!.tab, 'dependencies');
  await space.act('spec.create', { title: 'Delta' });
  await settle();
  page.runFrame();
  assert.equal(page.drawn.at(-1)!.tab, 'dependencies');
  assert.ok(page.drawn.every((view) => view.tab === 'dependencies'));
});

test('on Dependencies the graph is laid out again for a change of the graph only', async () => {
  const { space, a } = await graphWorkspace();
  await settle();
  const page = browser(space);
  page.selectTab('dependencies');
  assert.equal(page.layouts(), 1);
  const node = page.drawn.at(-1)!.graph;
  // A change of the status line and one of the board that leaves the graph as it is.
  page.receive({ version: '1.0', updateDataModel: { surfaceId: APP_SURFACE, path: '/status', value: 'Synced.' } } as ServerMessage);
  page.receive({ version: '1.0', updateDataModel: { surfaceId: APP_SURFACE, path: '/board', value: structuredClone((page.app.data as { board: unknown }).board) } } as ServerMessage);
  page.receive({ version: '1.0', updateDataModel: { surfaceId: APP_SURFACE, path: '/log', value: [{ text: 'x' }] } } as ServerMessage);
  page.runFrame();
  assert.equal(page.layouts(), 1);
  assert.equal(page.drawn.at(-1)!.graph, node);
  // A spec that is renamed changes a node of the graph: one layout.
  await space.act('spec.save', { id: a.id, title: 'Alpha renamed' });
  await settle();
  page.runFrame();
  assert.equal(page.layouts(), 2);
});

test('Customize on the Dependencies tab sends screens.customize for that screen and the request field appears', async () => {
  const { space } = await graphWorkspace();
  await settle();
  const page = browser(space);
  page.selectTab('dependencies');
  const control = page.drawn.at(-1)!.customize!;
  const event = (control.action as { event: { name: string; context: Record<string, unknown> } }).event;
  assert.equal(event.name, 'screens.customize');
  assert.deepEqual(event.context, { screen: 'dependencies' });
  assert.equal(page.drawn.at(-1)!.requestField, false);
  // The press holds the redraws; the answer arrives; the release lets the one redraw through.
  page.queue.pressStart();
  await space.runtime.dispatch({ name: event.name, context: event.context, surfaceId: APP_SURFACE, sourceComponentId: String(control.id) });
  await settle();
  page.queue.pressEnd();
  page.runTimers();
  page.runFrame();
  assert.equal(page.drawn.at(-1)!.tab, 'dependencies');
  assert.equal(page.drawn.at(-1)!.requestField, true);
});
