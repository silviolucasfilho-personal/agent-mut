// What the browser takes from the JSON API and its stream besides the areas of its tabs and panels: the result of an
// action, status line changes, the request pills, the "generating" loader, the Board's change signal, the app frame
// and its tabs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { anyProgram, FakeLlm, tempProject, until } from './helpers.ts';

type Sent = {
  all?: boolean;
  areas: string[];
  status?: string;
  actionResult?: { id: string; applied: boolean; failure?: string; view?: unknown };
};

async function start(t: TestContext) {
  const dir = tempProject();
  const store = new Store(dir);
  const spec = store.createSpec({ title: 'Login' });
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    app.server.closeAllConnections();
    app.server.close();
  });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const { startId } = (await (await fetch(`${base}/api/state`)).json()) as { startId: string };
  const read = async (area: string): Promise<any> => (await fetch(`${base}/api/areas/${area}?startId=${startId}`)).json();
  const listen = async (): Promise<Sent[]> => {
    const abort = new AbortController();
    t.after(() => abort.abort());
    const reader = (await fetch(`${base}/api/stream?startId=${startId}`, { signal: abort.signal })).body!.getReader();
    const events: Sent[] = [];
    void (async () => {
      let buffer = '';
      const decoder = new TextDecoder();
      try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          buffer += decoder.decode(chunk.value, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop()!;
          for (const part of parts) if (part.startsWith('data: ')) events.push(JSON.parse(part.slice(6)));
        }
      } catch {
        // Closed by the test.
      }
    })();
    await until(() => events.length > 0);
    return events;
  };
  const post = (action: Record<string, unknown>) =>
    fetch(`${base}/a2ui/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: '1.0', action: { startId, surfaceId: 'app', ...action } }) });
  return { dir, spec: spec.id, app, base, read, listen, post, dashboard: app.runtime.context.dashboard };
}

const resultOf = (events: Sent[], id: string) => events.find((event) => event.actionResult?.id === id)?.actionResult;

test('the result of an action is on the state stream, with its view, also for a connection that comes later', async (t) => {
  const { spec, listen, post } = await start(t);
  const events = await listen();
  await post({ id: 'a1', name: 'spec.create', context: { title: '', open: false } });
  await post({ id: 'a2', name: 'spec.open', context: { id: spec }, host: true });
  await until(() => resultOf(events, 'a1') !== undefined && resultOf(events, 'a2') !== undefined);
  assert.equal(resultOf(events, 'a1')!.applied, false);
  assert.ok(resultOf(events, 'a1')!.failure);
  assert.deepEqual(resultOf(events, 'a2'), { id: 'a2', applied: true, view: { open: 'spec', id: spec } });

  const later = await listen();
  await until(() => resultOf(later, 'a1') !== undefined && resultOf(later, 'a2') !== undefined);
  assert.equal(later[0]!.all, true);
});

test('each write of the status line is on the state stream, without local paths, and is not sent again', async (t) => {
  const { dir, listen, dashboard } = await start(t);
  const events = await listen();
  dashboard.status('⚠ Could not read /etc/hosts.');
  dashboard.status('⚠ Could not read /etc/hosts.');
  dashboard.status(`Wrote ${dir}/notes.md`);
  await until(() => events.filter((event) => event.status !== undefined).length === 3);
  const lines = events.flatMap((event) => event.status ?? []);
  assert.deepEqual(lines.slice(0, 2), ['⚠ Could not read [path].', '⚠ Could not read [path].']);
  assert.ok(!lines[2]!.includes(dir), lines[2]);
  const later = await listen();
  assert.equal(later.some((event) => event.status !== undefined), false);
});

test('the request pills and the loader are read from the header area, which the stream names', async (t) => {
  const { read, listen, dashboard } = await start(t);
  const events = await listen();
  const named = () => events.slice(1).filter((event) => event.areas.includes('header')).length;
  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const running = dashboard.trackAction('test.slow', () => dashboard.trackGeneration(() => held));
  await until(() => named() > 0);
  const during = await read('header');
  assert.equal(during.generating, 1);
  assert.deepEqual(during.pendingActions.map((action: { name: string }) => action.name), ['test.slow']);

  const before = named();
  release();
  await running;
  await until(() => named() > before);
  const after = await read('header');
  assert.deepEqual([after.generating, after.pendingActions], [0, []]);
});

test("a change of a spec names the Board's area", async (t) => {
  const { listen, post } = await start(t);
  const events = await listen();
  await post({ id: 'a1', name: 'spec.create', context: { title: 'New', open: false } });
  await until(() => events.slice(1).some((event) => event.areas.includes('board')));
});

test("the app area holds the tabs of the app surface's frame, in order", async (t) => {
  const { read, app } = await start(t);
  const messages = app.surfaces.snapshot();
  const surface = messages.flatMap((message) => ('createSurface' in message && message.createSurface.surfaceId === 'app' ? [message.createSurface] : []))[0]!;
  const tabs = surface.components!.find((component) => component.id === 'main_tabs')!.tabs as unknown as Array<{ title: string; child: string }>;
  assert.deepEqual((await read('app')).tabs, tabs.map((tab) => ({ id: tab.child, title: tab.title })));
});

test('the agent that agent.edit loaded into the form is in the agents area', async (t) => {
  const { read, listen, post } = await start(t);
  const events = await listen();
  await post({ id: 'a1', name: 'agent.edit', context: { name: 'planner' } });
  await until(() => resultOf(events, 'a1') !== undefined);
  assert.equal((await read('agents')).draft.name, 'planner');
});

test('the new requests and the stream of an earlier start are refused with 409', async (t) => {
  const { base } = await start(t);
  for (const path of ['/api/areas/app', '/api/areas/agents', '/api/areas/header', '/api/stream']) {
    assert.equal((await fetch(`${base}${path}?startId=old`)).status, 409, path);
  }
});
