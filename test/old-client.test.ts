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
  // Without a GitHub repository, `repo` is the project's directory.
  return { store, app, base, startId, state: { startId, repo: store.projectDir } };
}

const OLD_TABS = ['Board', 'Dependencies', 'Archived', 'Flow', 'Agents', 'Activity', 'Steps', 'Insights', 'Files', 'Screens'];

/** The screen that says to restart: the text, and every old tab holding it. */
function screen() {
  const tabs = OLD_TABS.map((title) => ({ title, child: `${title.toLowerCase()}_tab` }));
  const components = [
    { id: 'root', component: 'Column', children: ['restart_text', 'tabs'] },
    { id: 'restart_text', component: 'Text', text: TEXT },
    { id: 'tabs', component: 'Tabs', tabs },
    ...tabs.map(({ child }) => ({ id: child, component: 'Text', text: TEXT })),
  ];
  return [{ version: '1.0', createSurface: { surfaceId: 'restart', catalogId: 'urn:agent-mut:catalog:v1', components, dataModel: {} } }];
}

/** What each path answers: the status, the type and the body (of the stream, what it holds while it is open). */
function expected(path: string, state: { startId: string; repo: string }, view = false): { status: number; type: string; body: unknown } {
  if (path === '/a2ui/message') return { status: 410, type: 'application/json', body: { error: TEXT } };
  if (path === '/a2ui/stream') return { status: 200, type: 'text/event-stream', body: `: ${TEXT}\n\n` };
  const shown = view ? { view: { apiKeySet: false, panels: [], board: { columns: [{ title: TEXT, cards: [] }] } } } : {};
  return { status: 200, type: 'application/json', body: { project: state.repo, ...state, messages: screen(), ...shown } };
}

/** The body of an answer; of a stream, which stays open, its first event or comment, after which it is closed. */
async function bodyText(response: Response): Promise<string> {
  if (response.headers.get('content-type') !== 'text/event-stream') return await response.text();
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.endsWith('\n\n')) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}

test('the old paths only say to restart, for every method, with or without a start id, and act on nothing', async (t) => {
  const { store, app, base, startId, state } = await start(t);
  // A copy: the snapshot holds the data that an action would change.
  const before = { activity: store.activity().length, open: structuredClone(app.state.all()) };
  const action = { id: 'a1', name: 'spec.create', surfaceId: 'app', context: { title: 'Login', open: false } };

  for (const path of PATHS) {
    for (const id of [undefined, startId, 'another']) {
      for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
        const query = new URLSearchParams({ wait: '1', origin: 'cli', ...(id ? { startId: id } : {}) });
        const body = method === 'GET' ? undefined : JSON.stringify({ version: '1.0', action: { ...action, ...(id ? { startId: id } : {}) } });
        const response = await fetch(`${base}${path}?${query}`, { method, headers: { 'content-type': 'application/json' }, body });
        const text = await bodyText(response);
        const want = expected(path, state);
        const label = `${method} ${path} ${id ?? 'without a start id'}`;
        assert.equal(response.status, want.status, label);
        assert.equal(response.headers.get('content-type'), want.type, label);
        assert.deepEqual(want.type === 'application/json' ? JSON.parse(text) : text, want.body, label);
      }
    }
  }
  assert.deepEqual(await (await fetch(`${base}/a2ui/snapshot?view=1`)).json(), expected('/a2ui/snapshot', state, true).body);

  await settle();
  assert.deepEqual(store.specs(), []);
  assert.equal(store.activity().length, before.activity);
  assert.deepEqual(app.state.all(), before.open);
});

// The flow of an earlier `act`: it listens to the stream, posts, and takes whichever comes first, the answer of the post
// or the end of the stream. The end means "The connection to the app was lost".
test('an earlier act reads the refusal of its post before the stream ends', async (t) => {
  const { base } = await start(t);
  let ended = false;
  const stream = httpRequest(`${base}/a2ui/stream`);
  t.after(() => stream.destroy());
  const streamEnd = await new Promise<{ done: Promise<'stream ended'> }>((resolve, reject) => {
    stream.on('error', reject);
    stream.on('response', (response) => {
      response.resume();
      resolve({
        done: new Promise((end) =>
          response.on('end', () => {
            ended = true;
            end('stream ended');
          }),
        ),
      });
    });
    stream.end();
  });
  const post = fetch(`${base}/a2ui/message?wait=1&origin=cli`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: '1.0', action: { id: 'a1', name: 'spec.create', surfaceId: 'app', context: { title: 'Login' } } }),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));

  assert.deepEqual(await Promise.race([post, streamEnd.done]), { status: 410, body: { error: TEXT } });
  await settle();
  assert.equal(ended, false);
});

// The flow of an earlier `render` and MCP render: the snapshot with `view=1`, refused as of an earlier workspace without
// its `view`, then the screen written, and "There is no tab" when a tab was asked for and nothing was written for it.
test('an earlier render finds the refusal in the screen, also under each old tab', async (t) => {
  const { store, base } = await start(t);
  const response = await fetch(`${base}/a2ui/snapshot?view=1`);
  assert.equal(response.ok, true);
  const body = (await response.json()) as {
    project: string;
    view?: unknown;
    messages: Array<{ createSurface: { components: Array<{ id: string; component: string; text?: string; children?: string[]; tabs?: Array<{ title: string; child: string }> }> } }>;
  };
  assert.equal(body.project, store.projectDir);
  assert.ok(body.view);
  const components = body.messages[0]!.createSurface.components;
  const byId = (id: string) => components.find((component) => component.id === id);
  const root = byId('root')!.children!.map(byId);
  assert.equal(root[0]?.text, TEXT);
  for (const name of OLD_TABS) {
    const tab = root[1]?.tabs?.find((entry) => entry.title.toLowerCase() === name.toLowerCase());
    assert.equal(tab && byId(tab.child)?.text, TEXT, name);
  }
});

test('the snapshot gives what is open, and the screen that says to restart to a command that reads messages', async (t) => {
  const { base, state } = await start(t);
  const { open, messages } = (await (await fetch(`${base}/api/snapshot`)).json()) as { open: Array<{ id: string }>; messages: unknown };
  assert.deepEqual(open.map((entry) => entry.id), ['app']);
  assert.deepEqual(messages, (expected('/a2ui/snapshot', state).body as { messages: unknown }).messages);
});

// The loop of an earlier page after the app was replaced: the state, then the old snapshot, and both again at once,
// with no wait, for as long as their start ids differ.
test('an earlier page leaves its recovery loop with the first snapshot', async (t) => {
  const { base, state } = await start(t);
  const json = async (path: string) => (await (await fetch(`${base}${path}`)).json()) as { startId?: string; repo?: string; messages?: unknown };
  let rounds = 0;
  let snapshot;
  let answered;
  do {
    rounds += 1;
    answered = await json('/api/state');
    snapshot = await json('/a2ui/snapshot');
  } while (snapshot.startId !== answered.startId && rounds < 5);

  assert.equal(rounds, 1);
  assert.deepEqual({ startId: snapshot.startId, repo: snapshot.repo }, state);
  assert.deepEqual(snapshot.messages, screen());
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
