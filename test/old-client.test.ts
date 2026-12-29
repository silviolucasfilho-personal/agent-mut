// The paths an earlier command line, `mcp serve` or page still requests: each only says to restart it.

import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { anyProgram, NoModelLlm, settle, tempProject } from './helpers.ts';

const TEXT =
  'The request was refused. It comes from an earlier version of agent-mut than the running app. Nothing was changed. Restart the command or the harness session, or reload the page in a browser, then try again.';
const PATHS = ['/a2ui/message', '/a2ui/snapshot', '/a2ui/stream'];

async function start(t: TestContext) {
  const store = new Store(tempProject());
  const app = createApp({ store, llm: new NoModelLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    app.server.closeAllConnections();
    app.server.close();
  });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const { startId } = (await (await fetch(`${base}/api/state`)).json()) as { startId: string };
  return { store, app, base, startId };
}

/** What each path answers: the status, the type and the whole body. */
function expected(path: string, project: string, view = false): { status: number; type: string; body: unknown } {
  if (path === '/a2ui/message') return { status: 410, type: 'application/json', body: { error: TEXT } };
  if (path === '/a2ui/stream') return { status: 200, type: 'text/event-stream', body: `: ${TEXT}\n\n` };
  const surface = { surfaceId: 'restart', catalogId: 'urn:agent-mut:catalog:v1', components: [{ id: 'root', component: 'Text', text: TEXT }], dataModel: {} };
  const shown = view ? { view: { apiKeySet: false, panels: [], board: { columns: [{ title: TEXT, cards: [] }] } } } : {};
  return { status: 200, type: 'application/json', body: { project, messages: [{ version: '1.0', createSurface: surface }], ...shown } };
}

test('the old paths only say to restart, for every method, with or without a start id, and act on nothing', async (t) => {
  const { store, app, base, startId } = await start(t);
  // A copy: the snapshot holds the data that an action would change.
  const before = { activity: store.activity().length, snapshot: structuredClone(app.surfaces.snapshot()) };
  const action = { id: 'a1', name: 'spec.create', surfaceId: 'app', context: { title: 'Login', open: false } };

  for (const path of PATHS) {
    for (const id of [undefined, startId, 'another']) {
      for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
        const query = new URLSearchParams({ wait: '1', origin: 'cli', ...(id ? { startId: id } : {}) });
        const body = method === 'GET' ? undefined : JSON.stringify({ version: '1.0', action: { ...action, ...(id ? { startId: id } : {}) } });
        // The body ends: no stream is left open.
        const response = await fetch(`${base}${path}?${query}`, { method, headers: { 'content-type': 'application/json' }, body });
        const text = await response.text();
        const want = expected(path, store.projectDir);
        const label = `${method} ${path} ${id ?? 'without a start id'}`;
        assert.equal(response.status, want.status, label);
        assert.equal(response.headers.get('content-type'), want.type, label);
        assert.deepEqual(want.type === 'application/json' ? JSON.parse(text) : text, want.body, label);
      }
    }
  }
  assert.deepEqual(await (await fetch(`${base}/a2ui/snapshot?view=1`)).json(), expected('/a2ui/snapshot', store.projectDir, true).body);

  await settle();
  assert.deepEqual(store.specs(), []);
  assert.equal(store.activity().length, before.activity);
  assert.deepEqual(app.surfaces.snapshot(), before.snapshot);
});

test('the snapshot gives what is open, and the screen that says to restart to a command that reads messages', async (t) => {
  const { store, base } = await start(t);
  const { open, messages } = (await (await fetch(`${base}/api/snapshot`)).json()) as { open: Array<{ id: string }>; messages: unknown };
  assert.deepEqual(open.map((entry) => entry.id), ['app']);
  assert.deepEqual(messages, (expected('/a2ui/snapshot', store.projectDir).body as { messages: unknown }).messages);
});

test('the old paths keep the checks of the host and the origin', async (t) => {
  const { base } = await start(t);
  for (const path of PATHS) {
    const other = await fetch(`${base}${path}`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(other.status, 403, path);
    assert.deepEqual(await other.json(), { error: 'forbidden origin' }, path);
    // fetch() does not let a caller choose the Host header, so this request is made by hand.
    const rebound = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${base}${path}`, { headers: { host: 'evil.example' } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on('error', reject);
      request.end();
    });
    assert.equal(rebound, 403, path);
  }
});
