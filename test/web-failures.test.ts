import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { unexpectedFailure } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { CONNECTION_LOST, STATUS, UNEXPECTED, createFailures, keepNotes } from '../web/failures.js';
import type { Answer, Failures } from '../web/failures.js';
import { NoModelLlm, anyProgram, tempProject } from './helpers.ts';

// Which failures the page shows and where (web/failures.js), with plain objects and no page.

const ok: Answer = { reached: true, status: 202, body: {} };
const gone: Answer = { reached: false };
const at = (failures: Failures, place: string): string | undefined => failures.list().find((entry) => entry.place === place)?.text;
const shown = (failures: Failures): number => failures.list().length;
/** An action sent from the control `button`. */
const sent = (name = 'spec.create', place = 'button'): Failures => {
  const failures = createFailures();
  failures.send('a', place, name);
  return failures;
};

test('a status line failure is kept through later progress and success messages', () => {
  const failures = createFailures();
  failures.status('⚠ It broke.');
  failures.status('Working…');
  failures.status('Done.');
  failures.status('');
  assert.equal(at(failures, STATUS), 'It broke.');
});

test('a failure of Save stays next to its button after a later unrelated action succeeds', () => {
  const failures = sent('spec.save', 'save');
  failures.answer('a', ok);
  failures.result({ id: 'a', applied: false, failure: 'The name is taken.' });
  failures.status('⚠ The name is taken.');
  failures.act('other');
  failures.send('b', 'other', 'spec.create');
  failures.answer('b', ok);
  failures.result({ id: 'b', applied: true });
  failures.status('Created the spec.');
  assert.deepEqual(failures.list(), [{ place: 'save', text: 'The name is taken.' }]);
});

test('a refusal of the header or the Ask box stands next to its button; the chat shows its own', () => {
  // The server writes the same text to the status line, which gives it up to the button.
  for (const place of ['app|ask_button|', 'app|chat_button|']) {
    const failures = sent('chat.send', place);
    failures.answer('a', ok);
    failures.status('⚠ Too long.');
    failures.result({ id: 'a', applied: false, failure: 'Too long.' });
    assert.deepEqual(failures.list(), [{ place, text: 'Too long.' }]);
  }
  const chat = sent('chat.send', 'chat|chat_send|');
  chat.answer('a', ok);
  chat.result({ id: 'a', applied: false, failure: 'Too long.' });
  assert.equal(shown(chat), 0);
});

test('a newer failure replaces an older one in the same place only', () => {
  const failures = createFailures();
  failures.report('one', 'first');
  failures.report('two', 'other');
  failures.report('one', 'second');
  assert.equal(at(failures, 'one'), 'second');
  assert.equal(at(failures, 'two'), 'other');
});

test('closing removes a failure and no older one returns', () => {
  const failures = createFailures();
  failures.status('⚠ first');
  failures.status('⚠ second');
  failures.close(STATUS);
  assert.equal(shown(failures), 0);
});

test("acting again on a control removes that control's failure only", () => {
  const failures = createFailures();
  failures.report('one', 'first');
  failures.report('two', 'other');
  failures.report(STATUS, 'status');
  failures.act('one');
  failures.act(STATUS);
  assert.deepEqual(failures.list().map((entry) => entry.text), ['other', 'status']);
});

test('a failure of a vanished control moves to the status line, the later one wins, and it does not return', () => {
  for (const first of ['control', STATUS]) {
    const failures = createFailures();
    failures.report(first, 'older');
    failures.report(first === STATUS ? 'control' : STATUS, 'newer');
    failures.fallback(() => false);
    assert.deepEqual(failures.list(), [{ place: STATUS, text: 'newer' }]);
    failures.act('control');
    failures.fallback(() => true);
    assert.deepEqual(failures.list(), [{ place: STATUS, text: 'newer' }]);
  }
});

test('one outage gives one message, and an error after a reconnect a new one', () => {
  const failures = createFailures();
  failures.streamError();
  assert.equal(at(failures, STATUS), CONNECTION_LOST);
  failures.close(STATUS);
  failures.streamError();
  assert.equal(shown(failures), 0);
  failures.streamOpen();
  failures.streamError();
  assert.equal(at(failures, STATUS), CONNECTION_LOST);
});

test('one outage in several tabs is logged by the tab that has the stream only', () => {
  const leader = createFailures();
  const follower = createFailures();
  leader.streamError(true);
  follower.send('early', 'one', 'spec.create');
  follower.answer('early', gone);
  follower.streamError(false);
  follower.send('late', 'two', 'spec.create');
  follower.answer('late', gone);
  assert.equal(at(follower, STATUS), CONNECTION_LOST);
  assert.equal(at(follower, 'two'), CONNECTION_LOST);
  assert.equal(leader.streamOpen().length, 1);
  assert.deepEqual(follower.streamOpen(), []);
});

test('a tab that takes over the stream during an outage logs it', () => {
  const failures = createFailures();
  failures.streamError(false);
  failures.close(STATUS);
  failures.streamError(true);
  failures.streamError(true);
  assert.equal(shown(failures), 0);
  assert.equal(failures.streamOpen().length, 1);
});

test('a status line that comes back after an empty one, as agent-mut act restores it, is not reported again', () => {
  const failures = createFailures();
  failures.status('⚠ X');
  failures.close(STATUS);
  failures.status('');
  failures.status('⚠ X');
  assert.equal(shown(failures), 0);
  failures.report(STATUS, 'newer');
  failures.status('');
  failures.status('⚠ X');
  failures.status('⚠ X', false);
  assert.equal(at(failures, STATUS), 'newer');
  // The same failure after progress, or another one after an empty line, is a new failure.
  failures.status('Working…');
  failures.status('⚠ X');
  assert.equal(at(failures, STATUS), 'X');
  failures.status('');
  failures.status('⚠ Y');
  assert.equal(at(failures, STATUS), 'Y');
});

test('a failure that did not change keeps its element; only what differs is removed or made', () => {
  const removed: string[] = [];
  const notes = new Map<string, { text: string; node: { remove(): void } }>();
  const draw = (list: Array<{ place: string; text: string }>) =>
    keepNotes(notes, list, ({ place, text }) => ({ remove: () => void removed.push(`${place}:${text}`) })).map((note) => note.node);
  const [one, two] = draw([{ place: 'one', text: 'a' }, { place: 'two', text: 'b' }]);
  const again = draw([{ place: 'one', text: 'a' }, { place: 'two', text: 'c' }]);
  assert.equal(again[0], one);
  assert.notEqual(again[1], two);
  assert.deepEqual(removed, ['two:b']);
  draw([]);
  assert.deepEqual(removed, ['two:b', 'one:a', 'two:c']);
});

test('the close control keeps Enter and Space from the control around it', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const element = app.slice(app.indexOf('function failureElement('), app.indexOf('function drawFailures('));
  assert.match(element, /onkeydown: \(event\) => \{\s*if \(event\.key === 'Enter' \|\| event\.key === ' '\) event\.stopPropagation\(\);/);
});

test('a chat message sent with Enter has its failure at the Send button, as one sent with a click', async () => {
  const chat = await readFile(new URL('../web/chat-input.js', import.meta.url), 'utf8');
  // Both go through `send`, which sends as the Send button, `chat_send`.
  assert.match(chat, /panel\.act\('chat_send', request\.name, /);
  assert.match(chat, /else if \(field\.value\.trim\(\)\) send\(\);/);
  assert.match(chat, /ui\.button\('chat_send', 'Send', send, /);
  // What cannot be sent, or is refused, stands at that place either way.
  const failures = createFailures();
  failures.send('a', 'panel-chat|chat_send|', 'chat.send');
  failures.answer('a', gone);
  assert.equal(at(failures, 'panel-chat|chat_send|'), CONNECTION_LOST);
  const refused = sent('chat.send', 'panel-chat|chat_send|');
  refused.answer('a', ok);
  refused.result({ id: 'a', applied: false, failure: 'Too long.' });
  assert.equal(at(refused, 'panel-chat|chat_send|'), 'Too long.');
});

test('each action that cannot reach the server shows the connection-lost message', () => {
  const failures = createFailures();
  failures.streamError();
  for (const id of ['a', 'b']) {
    failures.send(id, id, 'spec.create');
    failures.answer(id, gone);
    assert.equal(at(failures, id), CONNECTION_LOST);
  }
});

test('a report made while offline is handed over once, and requeued when the write fails', () => {
  const failures = createFailures();
  failures.streamError();
  failures.send('a', 'one', 'spec.create');
  failures.answer('a', gone);
  const reports = failures.streamOpen();
  assert.deepEqual(reports.map((report) => report.text), [CONNECTION_LOST]);
  failures.written(reports[0]!, true);
  assert.deepEqual(failures.streamOpen(), []);
  failures.written(reports[0]!, false);
  assert.equal(failures.streamOpen().length, 1);
});

test('identical reports on either side of a handover are not merged', () => {
  const failures = createFailures();
  const lose = (id: string): void => {
    failures.send(id, STATUS, 'spec.create');
    failures.answer(id, gone);
  };
  lose('a');
  const [first] = failures.streamOpen();
  lose('b');
  failures.written(first!, false);
  assert.equal(failures.streamOpen().length, 2);
});

test('with no open outage an answered action hands over what waits; during an outage it does not', () => {
  const failures = createFailures();
  failures.send('a', STATUS, 'spec.create');
  failures.answer('a', gone);
  failures.send('b', STATUS, 'spec.create');
  const [report] = failures.answer('b', ok);
  assert.equal(report?.text, CONNECTION_LOST);
  failures.written(report!, false);
  failures.send('c', STATUS, 'spec.create');
  assert.equal(failures.answer('c', ok).length, 1);
  failures.streamError();
  failures.send('d', STATUS, 'spec.create');
  assert.deepEqual(failures.answer('d', ok), []);
});

test('what the server answered is never queued', () => {
  const failures = sent();
  failures.answer('a', { reached: true, status: 500, body: { error: 'internal error' } });
  assert.deepEqual(failures.streamOpen(), []);
});

test('each answer shows the server text, the unexpected-failure text or nothing', () => {
  const cases: Array<[Answer, string | undefined]> = [
    [gone, CONNECTION_LOST],
    [{ reached: true, status: 403, body: { error: 'forbidden origin' } }, 'forbidden origin'],
    [{ reached: true, status: 500, body: {} }, UNEXPECTED],
    [{ reached: true, status: 202 }, UNEXPECTED],
    [{ reached: true, status: 200, body: { failure: 'Refused.' } }, 'Refused.'],
    [{ reached: true, status: 200, body: { result: 1, failure: 'Partly.' } }, 'Partly.'],
    [ok, undefined],
  ];
  for (const [answer, text] of cases) {
    const failures = sent();
    failures.answer('a', answer);
    assert.equal(at(failures, 'button'), text);
  }
});

test('the unexpected-failure text is that of the message module', () => {
  assert.equal(UNEXPECTED, unexpectedFailure({ outcome: 'unknown' }).text);
});

test('a result not applied shows exactly one failure, with the server text next to the control', () => {
  const failures = sent();
  failures.answer('a', ok);
  failures.status('⚠ Refused.');
  failures.result({ id: 'a', applied: false, failure: 'Refused.' });
  assert.deepEqual(failures.list(), [{ place: 'button', text: 'Refused.' }]);
  const without = sent();
  without.result({ id: 'a', applied: false });
  without.answer('a', ok);
  assert.deepEqual(without.list(), [{ place: 'button', text: UNEXPECTED }]);
});

test('a status line failure that an action claims gives back the one it displaced', () => {
  const failures = sent();
  failures.status('⚠ Older.');
  failures.status('⚠ Refused.');
  failures.result({ id: 'a', applied: false, failure: 'Refused.' });
  assert.equal(at(failures, STATUS), 'Older.');
  assert.equal(at(failures, 'button'), 'Refused.');
});

test('a result that arrives before the answer shows its text once, and a partial failure is shown', () => {
  const failures = sent();
  failures.result({ id: 'a', applied: true, failure: 'Partly.' });
  failures.answer('a', ok);
  assert.deepEqual(failures.list(), [{ place: 'button', text: 'Partly.' }]);
});

test('server text takes the place of the unexpected-failure text, but not after it was closed or replaced', () => {
  const unread = sent();
  unread.answer('a', { reached: true, status: 202 });
  unread.result({ id: 'a', applied: false, failure: 'Refused.' });
  assert.deepEqual(unread.list(), [{ place: 'button', text: 'Refused.' }]);
  for (const remove of [(f: Failures) => f.close('button'), (f: Failures) => f.act('button')]) {
    const failures = sent();
    failures.answer('a', { reached: true, status: 202 });
    remove(failures);
    failures.result({ id: 'a', applied: false, failure: 'Refused.' });
    assert.equal(shown(failures), 0);
  }
  const moved = sent();
  moved.answer('a', { reached: true, status: 202 });
  moved.fallback(() => false);
  moved.result({ id: 'a', applied: false, failure: 'Refused.' });
  assert.deepEqual(moved.list(), [{ place: STATUS, text: 'Refused.' }]);
});

test('a failed Save shows next to its button, not in the status line, and goes with the next Save', () => {
  const failures = sent('spec.save', 'save');
  failures.answer('a', ok);
  failures.result({ id: 'a', applied: false, failure: 'Not saved.' });
  assert.deepEqual(failures.list(), [{ place: 'save', text: 'Not saved.' }]);
  failures.act('save');
  assert.equal(shown(failures), 0);
});

test('the chat shows its own results, but a lost connection is said for it too', () => {
  const failures = sent('chat.send');
  failures.result({ id: 'a', applied: false, failure: 'Refused.' });
  assert.equal(shown(failures), 0);
  const lost = sent('chat.send');
  lost.answer('a', gone);
  assert.equal(at(lost, 'button'), CONNECTION_LOST);
});

test('the server sends the status line of a refusal with the result, and logs a report unchanged', async (t) => {
  const store = new Store(tempProject());
  const app = createApp({ store, llm: new NoModelLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const abort = new AbortController();
  t.after(() => {
    abort.abort();
    app.server.close();
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  const { startId } = (await (await fetch(`${base}/api/state`)).json()) as { startId: string };
  const reader = (await fetch(`${base}/api/stream?startId=${startId}`, { signal: abort.signal })).body!.getReader();
  await post('/api/message',{ version: '1.0', action: { id: 'one', name: 'spec.create', surfaceId: 'app', context: { title: '', open: false } } });
  let text = '';
  while (!/"id":"one","applied":false[^\n]*\n/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
  assert.match(text, /"actionResult":\{"id":"one","applied":false,"failure":"[^"]+"\}/);

  assert.equal((await post('/api/activity', { text: CONNECTION_LOST })).status, 202);
  assert.equal(store.activity().filter((entry) => entry.message === CONNECTION_LOST).length, 1);
  assert.equal((await post('/api/activity', { text: 'x' }, { origin: 'http://elsewhere.example' })).status, 403);
  assert.equal((await post('/api/activity', {})).status, 400);
  // A page of another project that ran at this address.
  assert.equal((await post('/api/activity', { text: 'of another', repo: 'another' })).status, 409);
  assert.ok(!store.activity().some((entry) => entry.message === 'of another'));
});
