import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unexpectedFailure } from '../src/core/failures.ts';
import { createBoardReads } from '../web/board-reads.js';
import type { BoardAsk } from '../web/board-reads.js';
import { createViewState } from '../web/view-state.js';

// Which answer of the Board's reads is drawn, and what a window keeps of what it shows.

type Answer = { status: number; body?: string };

/** Reads whose requests are answered by the test, in any order. */
function reads() {
  const asked: Array<BoardAsk & { answer: (answer: Answer) => Promise<void> }> = [];
  const drawn: string[] = [];
  const state = { done: 'default', startId: 'one', held: false, stale: 0 };
  const failures: string[] = [];
  const board = createBoardReads<string>({
    current: () => ({ done: state.done, startId: state.startId }),
    request: (ask) =>
      new Promise((resolve) => {
        const answer = async (given: Answer): Promise<void> => {
          resolve(given);
          // The reads go on after the answer in a later microtask.
          await new Promise((done) => setImmediate(done));
        };
        asked.push({ ...ask, answer });
      }),
    draw: (body) => drawn.push(body),
    held: () => state.held,
    stale: () => state.stale++,
    failed: (message) => failures.push(message),
  });
  return { board, asked, drawn, state, failures };
}
const ok = (body: string): Answer => ({ status: 200, body });

test('an older answer that comes late is not drawn', async () => {
  const { board, asked, drawn } = reads();
  void board.read();
  void board.read();
  await asked[1]!.answer(ok('newer'));
  await asked[0]!.answer(ok('older'));
  assert.deepEqual(drawn, ['newer']);
});

test("an answer for another Done filter, or for an earlier start, is not drawn", async () => {
  const { board, asked, drawn, state } = reads();
  void board.read();
  state.done = 'all';
  void board.read();
  await asked[1]!.answer(ok('all'));
  await asked[0]!.answer(ok('default'));
  void board.read();
  state.startId = 'two';
  await asked[2]!.answer(ok('old start'));
  assert.deepEqual(drawn, ['all']);
});

test('a read asked before an action was answered does not put a moved card back', async () => {
  const { board, asked, drawn } = reads();
  void board.read();
  board.outdate();
  await asked[0]!.answer(ok('before the move'));
  void board.read();
  await asked[1]!.answer(ok('after the move'));
  assert.deepEqual(drawn, ['after the move']);
});

test('while a card is dragged only the newest answer waits, and it is drawn at the end', async () => {
  const { board, asked, drawn, state } = reads();
  state.held = true;
  void board.read();
  void board.read();
  await asked[0]!.answer(ok('first'));
  await asked[1]!.answer(ok('second'));
  assert.deepEqual(drawn, []);
  state.held = false;
  board.flush();
  assert.deepEqual(drawn, ['second']);
});

test('a 409 is told and draws nothing', async () => {
  const { board, asked, drawn, state } = reads();
  void board.read();
  await asked[0]!.answer({ status: 409 });
  assert.equal(state.stale, 1);
  assert.deepEqual(drawn, []);
});

test('a first read that gets no board is told in the standard wording; a later failure leaves the board as it is', async () => {
  const { board, asked, drawn, failures } = reads();
  void board.read();
  void board.read();
  await asked[0]!.answer({ status: 500 });
  assert.deepEqual(failures, [], 'a newer read is on its way');
  await asked[1]!.answer({ status: 500 });
  assert.deepEqual(failures, [unexpectedFailure({ outcome: 'nothing' }).text]);
  void board.read();
  await asked[2]!.answer(ok('board'));
  void board.read();
  await asked[3]!.answer({ status: 500 });
  assert.equal(failures.length, 1);
  assert.deepEqual(drawn, ['board']);
});

test('a first read that cannot reach the server says that the connection was lost', async () => {
  const failures: string[] = [];
  const board = createBoardReads<string>({
    current: () => ({ done: '', startId: 'one' }),
    request: () => Promise.reject(new TypeError('fetch failed')),
    draw: () => assert.fail('nothing to draw'),
    held: () => false,
    stale: () => assert.fail('not stale'),
    failed: (message) => failures.push(message),
  });
  await board.read();
  assert.deepEqual(failures, [unexpectedFailure({ outcome: 'nothing' }, { cause: 'lost connection' }).text]);
});

test('the tab, the Done filter and the scroll positions are read back by a later page of the window', () => {
  const held = new Map<string, string>();
  const storage = { getItem: (key: string) => held.get(key) ?? null, setItem: (key: string, value: string) => void held.set(key, value) };
  const view = createViewState(storage);
  assert.deepEqual([view.tab(), view.done(), view.scroll()], ['', '', { x: 0, columns: {} }]);
  view.setTab('Flow');
  view.setDone('all');
  view.setScroll({ x: 40, columns: { backlog: 12 } });
  const again = createViewState(storage);
  assert.deepEqual([again.tab(), again.done(), again.scroll()], ['Flow', 'all', { x: 40, columns: { backlog: 12 } }]);
});

test('what a tab holds is kept per window and read back by a later page of it', () => {
  const held = new Map<string, string>();
  const storage = { getItem: (key: string) => held.get(key) ?? null, setItem: (key: string, value: string) => void held.set(key, value) };
  const view = createViewState(storage);
  assert.deepEqual(view.part('activity'), {});
  view.setPart('activity', { text: 'sync' });
  view.setPart('activity', { agent: 'builder' });
  view.setPart('files', { path: 'a.md' });
  assert.deepEqual(createViewState(storage).part('activity'), { text: 'sync', agent: 'builder' });
  assert.deepEqual(createViewState(storage).part('files'), { path: 'a.md' });
});

test('with `replaces`, a failed read of another question says so in place of the old answer', async () => {
  let url = 'a';
  let status = 200;
  const seen: string[] = [];
  const asked = createBoardReads<string, { url: string; startId: string }>({
    current: () => ({ url, startId: '1' }),
    request: async () => ({ status, body: url }),
    draw: (body) => seen.push(body),
    held: () => false,
    stale: () => {},
    failed: () => seen.push('failed'),
    replaces: true,
  });
  await asked.read();
  status = 500;
  // The same question: what was drawn stays.
  await asked.read();
  url = 'b';
  await asked.read();
  assert.deepEqual(seen, ['a', 'failed']);
});
