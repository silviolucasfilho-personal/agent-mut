import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Llm, LlmRequest, WorkResult } from '../src/agents/llm.ts';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { windowIdOf } from '../web/window-id.js';
import { anyProgram, settle, tempProject, workspace } from './helpers.ts';

// What becomes of an action's answer, and the id of the window that sent it.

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
  const { startId } = (await (await fetch(`${base}/api/state`)).json()) as { startId: string };
  const reader = (await fetch(`${base}/api/stream?startId=${startId}`, { signal: abort.signal })).body!.getReader();
  for (const [id, title] of [['one', ''], ['two', 'Login']]) {
    const action = { id, name: 'spec.create', surfaceId: 'app', context: { title, open: false } };
    await fetch(`${base}/api/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: '1.0', action }) });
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
