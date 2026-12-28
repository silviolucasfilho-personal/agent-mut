import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { STALE_PAGE, createApp } from '../src/server.ts';
import { loadDraft, projectStorage, saveDraft } from '../web/chat-input.js';
import { createRecovery, pendingCloses, stateOf, waitForState } from '../web/recover.js';
import type { State } from '../web/recover.js';
import { NoModelLlm, anyProgram, settle, tempProject } from './helpers.ts';

// The start id and the state request of the server, and how a page gets back in step (web/recover.js).

async function serve(t: { after(run: () => void): void }, options: { webDir?: string } = {}) {
  const store = new Store(tempProject());
  const app = createApp({ store, llm: new NoModelLlm(), github: undefined, lookup: anyProgram, ...options });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    app.server.closeAllConnections();
    app.server.close();
  });
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const state = async (): Promise<State> => stateOf(await (await fetch(`${base}/api/state`)).json());
  return { store, app, base, state };
}

test('each start of the app has its own id, which the state, the snapshot and the stream give', async (t) => {
  const first = await serve(t);
  const second = await serve(t);
  const state = await first.state();
  assert.equal(state.repo, first.store.projectDir);
  assert.notEqual(state.startId, (await second.state()).startId);
  const snapshot = (await (await fetch(`${first.base}/a2ui/snapshot`)).json()) as State;
  assert.equal(snapshot.startId, state.startId);
  const reader = (await fetch(`${first.base}/a2ui/stream`)).body!.getReader();
  let text = '';
  while ((text.match(/\n\n/g) ?? []).length < 2) text += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  assert.deepEqual(JSON.parse(text.split('\n\n')[1]!.slice('data: '.length)), { version: '1.0', appState: state });
});

test('an action of a page of another start is refused and changes nothing', async (t) => {
  const { store, base, state } = await serve(t);
  const post = (startId: string | undefined, origin?: string) =>
    fetch(`${base}/a2ui/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
      body: JSON.stringify({ version: '1.0', action: { name: 'spec.create', surfaceId: 'app', startId, context: { title: 'Login' } } }),
    });
  const mine = await state();
  for (const startId of ['another', undefined]) {
    const response = await post(startId, base);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: STALE_PAGE, ...mine });
  }
  // A caller that is no page may leave the id out, but not send a wrong one.
  assert.equal((await post('another')).status, 409);
  await settle();
  assert.equal(store.specs().length, 0);
  assert.equal((await post(mine.startId, base)).status, 202);
  assert.equal((await post(undefined)).status, 202);
});

test('a running app serves the files of web/ as they were when it started', async (t) => {
  const webDir = mkdtempSync(join(tempProject(), 'web-'));
  writeFileSync(join(webDir, 'renderer.js'), 'before');
  const { base } = await serve(t, { webDir });
  writeFileSync(join(webDir, 'renderer.js'), 'after');
  writeFileSync(join(webDir, 'new.js'), 'new');
  assert.equal(await (await fetch(`${base}/renderer.js`)).text(), 'before');
  assert.equal((await fetch(`${base}/new.js`)).status, 404);
});

/** A sessionStorage or localStorage. */
function storage() {
  const held = new Map<string, string>();
  return {
    held,
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
    removeItem: (key: string) => void held.delete(key),
  };
}

test('the chat is kept under the repository name, and the keys without it are ignored', () => {
  const browser = storage();
  browser.setItem('agent-mut.chat.draft', 'from before');
  const one = projectStorage(browser, 'owner/one');
  assert.equal(loadDraft(one), '');
  saveDraft(one, 'mine');
  assert.equal(loadDraft(projectStorage(browser, 'owner/one')), 'mine');
  assert.equal(loadDraft(projectStorage(browser, 'owner/two')), '');
});

test('a pending close outlives the page and a restart, but that of a generated screen', () => {
  const session = storage();
  const closes = pendingCloses(session, 'owner/one');
  closes.add('chat', 'a');
  closes.add('gen_1', 'a');
  assert.deepEqual(pendingCloses(session, 'owner/two').ids('a'), []);
  assert.deepEqual(pendingCloses(session, 'owner/one').ids('a'), ['chat', 'gen_1']);
  assert.equal(closes.has('gen_1', 'b'), false);
  assert.equal(closes.has('chat', 'b'), true);
  closes.remove('chat');
  assert.equal(session.held.size, 0);
  // A close of a spec panel keeps its spec, and the answer to an earlier close of another spec does not take it out.
  closes.add('spec_editor', 'a', 's2');
  assert.equal(pendingCloses(session, 'owner/one').spec('spec_editor'), 's2');
  closes.remove('spec_editor', 's1');
  assert.deepEqual(closes.ids('b'), ['spec_editor']);
  closes.remove('spec_editor', 's2');
  assert.equal(session.held.size, 0);
  session.setItem('agent-mut.closing:owner/one', '{"app":"a"}');
  assert.deepEqual(pendingCloses(session, 'owner/one').ids('a'), []);
  assert.equal(session.held.size, 0);
});

/** A page of the start `a` and a server that answers with `server`; `down` requests fail first. */
function page(server: State, { down = 0, breaks = false, guard = storage() } = {}) {
  const done: string[] = [];
  let left = down;
  const answer = async (): Promise<State> => {
    if (left-- > 0) throw new Error('no answer');
    return server;
  };
  const recovery = createRecovery({
    identity: () => ({ startId: 'a', repo: 'owner/one' }),
    requestState: answer,
    requestSnapshot: async () => server,
    rebuild: () => {
      if (breaks) throw new Error('broken');
      done.push('rebuild');
    },
    keepDraft: () => done.push('keep draft'),
    reload: () => done.push('reload'),
    guard,
    wait: async () => void done.push('wait'),
    unanswered: () => done.push('unanswered'),
    failed: () => done.push('failed'),
  });
  return { done, start: () => recovery.start() };
}

test('recovery waits for a server that does not answer, without a reload', async () => {
  const one = page({ startId: 'b', repo: 'owner/one' }, { down: 2 });
  await one.start();
  assert.deepEqual(one.done, ['unanswered', 'wait', 'wait', 'rebuild']);
});

test('a page that cannot be rebuilt reloads once for each start of the app, keeping the draft', async (t) => {
  t.mock.method(console, 'error', () => {});
  const guard = storage();
  // With and without a restart.
  for (const [startId, reloads] of [['a', true], ['a', false], ['b', true], ['b', false], ['c', true]] as const) {
    const one = page({ startId, repo: 'owner/one' }, { breaks: true, guard });
    await one.start();
    assert.deepEqual(one.done, ['failed', 'keep draft', ...(reloads ? ['reload'] : [])], startId);
  }
});

test('another project on the port: the page starts fresh and saves no draft', async () => {
  const one = page({ startId: 'b', repo: 'owner/two' });
  await one.start();
  assert.deepEqual(one.done, ['reload']);
});

test('the state request on load is tried until it is answered', async () => {
  const done: string[] = [];
  let left = 2;
  const state = await waitForState({
    requestState: async () => {
      if (left-- > 0) throw new Error('no answer');
      return { startId: 'a', repo: 'owner/one' };
    },
    wait: async () => void done.push('wait'),
    unanswered: () => done.push('unanswered'),
    answered: () => done.push('answered'),
  });
  assert.equal(state.startId, 'a');
  assert.deepEqual(done, ['unanswered', 'wait', 'wait', 'answered']);
});
