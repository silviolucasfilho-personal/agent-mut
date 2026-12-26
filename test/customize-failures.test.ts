import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { screenOf } from '../src/core/customize.ts';
import { invalidScreen, missingItem, modelTimeout, modelUnavailable, partialRequest, refusedRequest, storedFailure, unappliedCustomization, unexpectedFailure, unreadableAnswer } from '../src/core/failures.ts';
import type { Failure } from '../src/core/failures.ts';
import type { Store } from '../src/core/store.ts';
import { NoModelLlm, tempProject, workspace } from './helpers.ts';

// A failure of Customize: its wording, its one Activity line and where it is shown.

const nothing = { outcome: 'nothing' } as const;
/** The status line of a new workspace: a failure that is shown elsewhere leaves it as it was. */
const READY = 'Ready.';
const MISSING = 'A part that the request names is not on this screen.';
const gone = { op: 'hide', target: 'nowhere' };
const iteration = { op: 'hide', target: 'iteration_row' };

class FailingLlm extends NoModelLlm {
  answer: unknown = { changes: [gone] };
  failure: string | undefined;
  override async json(): Promise<unknown> {
    if (this.failure) throw new Error(this.failure);
    return this.answer;
  }
}

/** The text of a component of the tab as it is shown now. */
function textOn(surfaces: Surfaces, id: string, tab = 'board'): unknown {
  const { components } = surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!;
  return screenOf(components, `${tab}_tab`).find((component: Component) => component.id === id)?.text;
}
const answerOn = (surfaces: Surfaces): unknown => textOn(surfaces, 'sys_board_customize_answer');
const statusOf = (surfaces: Surfaces): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
/** How many Activity lines hold exactly the message. */
const logged = (store: Store, message: Failure): number => store.activity().filter((entry) => entry.message === message.text).length;

async function asked(model = new FailingLlm()) {
  const made = workspace({ llm: model });
  await made.act('screens.customize', { screen: 'board' });
  const before = made.store.activity().length;
  const ask = () => made.act('screens.preview', { screen: 'board', request: 'change it' });
  return { ...made, model, ask, added: () => made.store.activity().length - before };
}

test('a refused change shows the refused-request message under the field and stays until the control is used again', async () => {
  const s = await asked();
  const message = refusedRequest(nothing, { reason: MISSING });
  await s.ask();
  assert.equal(answerOn(s.surfaces), message.text);
  assert.equal(statusOf(s.surfaces), READY);
  assert.deepEqual([logged(s.store, message), s.added()], [1, 1]);

  await s.act('chat.context', { tab: 'Board' });
  await s.act('chat.context', { tab: 'Flow' });
  s.store.createSpec({ title: 'Unrelated' });
  assert.equal(answerOn(s.surfaces), message.text);
  await s.act('screens.discard');
  assert.equal(answerOn(s.surfaces), undefined);

  await s.ask();
  await s.act('screens.customize', { screen: 'board' });
  assert.equal(answerOn(s.surfaces), undefined);
});

test('an empty request shows the refused-request message under the field, with one Activity line', async (t) => {
  const s = await asked();
  const calls = t.mock.method(s.model, 'json');
  const message = refusedRequest(nothing, { reason: 'Say what should change on this screen.' });
  const answers: unknown[][] = [];
  await s.runtime.dispatch({ name: 'screens.preview', context: { screen: 'board', request: '' } }, (applied, failure) => answers.push([applied, failure]));
  assert.equal(answerOn(s.surfaces), message.text);
  assert.equal(statusOf(s.surfaces), READY);
  // No model call is started.
  assert.equal(calls.mock.callCount(), 0);
  assert.deepEqual(answers, [[false, message.text]]);
  assert.deepEqual([logged(s.store, message), s.added()], [1, 1]);
});

test('a preview that cannot be saved is answered to its Save button, not said in the status line, and logged once', async () => {
  const s = await asked();
  const message = missingItem(nothing, 'preview');
  const answers: unknown[][] = [];
  await s.runtime.dispatch({ name: 'screens.apply', context: { screen: 'board' } }, (applied, failure) => answers.push([applied, failure]));
  assert.deepEqual(answers, [[false, message.text]]);
  assert.equal(statusOf(s.surfaces), READY);
  assert.deepEqual([logged(s.store, message), s.added()], [1, 1]);
});

test('an error of writing a preview gives the unexpected failure, without its text', async (t) => {
  const s = await asked();
  s.model.answer = { changes: [iteration] };
  await s.ask();
  t.mock.method(s.dashboard, 'saveCustomize', () => {
    throw new Error('EACCES: boom');
  });
  t.mock.method(process.stderr, 'write', () => true);
  const message = unexpectedFailure({ outcome: 'unknown' });
  const answers: unknown[][] = [];
  await s.runtime.dispatch({ name: 'screens.apply', context: { screen: 'board' } }, (applied, failure) => answers.push([applied, failure]));
  assert.deepEqual(answers, [[false, message.text]]);
  assert.doesNotMatch(statusOf(s.surfaces), /went wrong|EACCES/);
  assert.equal(logged(s.store, message), 1);
  assert.doesNotMatch(JSON.stringify(s.store.activity()), /EACCES|boom/);
});

test('screens.apply with changes gives the same words in the status line and answers that nothing was applied', async () => {
  const { store, surfaces, runtime } = workspace();
  const message = refusedRequest(nothing, { reason: MISSING });
  const answers: unknown[][] = [];
  await runtime.dispatch({ name: 'screens.apply', context: { screen: 'board', changes: [gone] } }, (applied, failure) => answers.push([applied, failure]));
  assert.deepEqual(answers, [[false, message.text]]);
  assert.equal(statusOf(surfaces), `⚠ ${message.text}`);
  assert.equal(logged(store, message), 1);
});

test('a change that fails the screen check is an invalid screen; stored, it has the same what and why beside the screen', async () => {
  const huge = { op: 'set', target: 'screens_intro', props: { variant: 'huge' } };
  const s = await asked();
  s.model.answer = { changes: [huge] };
  const message = invalidScreen(nothing, { name: 'Screens', reason: 'A part of the screen has a value that is not allowed.' });
  await s.act('screens.preview', { screen: 'screens', request: 'make it huge' });
  assert.equal(textOn(s.surfaces, 'sys_screens_customize_answer', 'screens'), message.text);
  assert.deepEqual([statusOf(s.surfaces), logged(s.store, message), s.added()], [READY, 1, 1]);

  const dir = tempProject();
  mkdirSync(join(dir, '.agent-mut', 'views', 'custom'), { recursive: true });
  writeFileSync(join(dir, '.agent-mut', 'views', 'custom', 'screens.json'), JSON.stringify({ screenId: 'screens', changes: [huge] }));
  const stored = workspace({ dir });
  const note = storedFailure(message);
  assert.equal(textOn(stored.surfaces, 'sys_screens_note', 'screens'), note.text);
  assert.deepEqual([note.what, note.why], [message.what, message.why]);
  stored.store.createSpec({ title: 'Redraw' });
  assert.equal(logged(stored.store, note), 1);
  assert.equal(statusOf(stored.surfaces), READY);
});

test('a refused stored customization has the same what and why as the refused change on the model path', async () => {
  const s = await asked();
  s.model.answer = { changes: [{ op: 'hide', target: 'sys_board_customize_open' }] };
  const message = refusedRequest(nothing, { reason: 'The controls of agent-mut cannot be changed.' });
  await s.ask();
  assert.equal(answerOn(s.surfaces), message.text);

  const dir = tempProject();
  mkdirSync(join(dir, '.agent-mut', 'views', 'custom'), { recursive: true });
  writeFileSync(join(dir, '.agent-mut', 'views', 'custom', 'board.json'), JSON.stringify({ screenId: 'board', changes: [{ op: 'hide', target: 'sys_board_customize_open' }] }));
  const stored = workspace({ dir });
  const note = storedFailure(message);
  assert.equal(textOn(stored.surfaces, 'sys_board_note'), note.text);
  assert.deepEqual([note.what, note.why], [message.what, message.why]);
  assert.equal(logged(stored.store, note), 1);
});

test('a stored failure that comes back after a reset or a clean apply is logged again', async () => {
  const dir = tempProject();
  const file = join(dir, '.agent-mut', 'views', 'custom', 'board.json');
  mkdirSync(join(dir, '.agent-mut', 'views', 'custom'), { recursive: true });
  const write = (changes: unknown[]) => writeFileSync(file, JSON.stringify({ screenId: 'board', changes }));
  write([gone]);
  const { store, act } = workspace({ dir });
  const redraw = () => act('screens.customize', { screen: 'board' });
  const message = unappliedCustomization(1, 0);
  await redraw();
  assert.equal(logged(store, message), 1);

  await act('screens.reset', { screen: 'board', confirm: true });
  write([gone]);
  await redraw();
  assert.equal(logged(store, message), 2);

  write([iteration]);
  await redraw();
  write([gone]);
  await redraw();
  assert.equal(logged(store, message), 3);
});

test('a partly refused preview from the command line says each reason once', async () => {
  const model = new FailingLlm();
  model.answer = { changes: [iteration, gone] };
  const { store, surfaces, runtime } = workspace({ llm: model });
  const answers: unknown[][] = [];
  await store.withOrigin('cli', () => runtime.dispatch({ name: 'screens.preview', context: { screen: 'board', request: 'change it' } }, (applied, failure) => answers.push([applied, failure])));
  // `act` prints this message to stderr and the status line to stdout.
  assert.deepEqual(answers, [[true, partialRequest({ outcome: 'previewed', leftOut: 1 }, MISSING).text]]);
  assert.match(statusOf(surfaces), /^Preview, not saved\./);
  assert.doesNotMatch(statusOf(surfaces), /Not applied|not on this screen/);
});

test('each failure of the model call has its own message, without the raw detail', async (t) => {
  // The server log is the process's stderr.
  let serverLog = '';
  t.mock.method(process.stderr, 'write', (chunk: unknown) => {
    serverLog += String(chunk);
    return true;
  });
  const cases: Array<[string, Failure]> = [
    ['claude was stopped (SIGTERM) after 420000 ms', modelTimeout(nothing, 420_000)],
    ['The language model failed: overloaded_error', modelUnavailable(nothing)],
    ['The language model gave no readable answer: <html>', unreadableAnswer(nothing)],
    ['The model gave an answer that is not valid JSON.', unreadableAnswer(nothing)],
    ['Pi gave no JSON answer.', unreadableAnswer(nothing)],
    ['boom at x.ts:1', unexpectedFailure(nothing)],
  ];
  for (const [raw, message] of cases) {
    const s = await asked();
    s.model.failure = raw;
    serverLog = '';
    await s.ask();
    assert.ok(serverLog.includes(raw), raw);
    assert.equal(answerOn(s.surfaces), message.text, raw);
    assert.deepEqual([statusOf(s.surfaces), logged(s.store, message), s.added()], [READY, 1, 1], raw);
    assert.doesNotMatch(JSON.stringify(s.store.activity()), /SIGTERM|420000|overloaded|<html>|boom/, raw);
  }
  assert.match(modelTimeout(nothing, 420_000).text, /took longer than 7 minutes\./);
});

test('an empty model answer is a failure', async () => {
  const s = await asked();
  s.model.answer = {};
  const message = unreadableAnswer(nothing);
  await s.ask();
  assert.equal(answerOn(s.surfaces), message.text);
  assert.deepEqual([statusOf(s.surfaces), logged(s.store, message), s.added()], [READY, 1, 1]);
});

test('a partly applied request keeps its result and says what was left out', async () => {
  const s = await asked();
  s.model.answer = { changes: [iteration, gone] };
  const previewed = partialRequest({ outcome: 'previewed', leftOut: 1 }, MISSING);
  await s.ask();
  assert.equal(answerOn(s.surfaces), previewed.text);
  assert.ok(textOn(s.surfaces, 'sys_board_customize_banner'));
  assert.deepEqual([logged(s.store, previewed), s.added()], [1, 1]);

  const direct = workspace();
  const saved = partialRequest({ outcome: 'partial', leftOut: 1 }, MISSING);
  const answers: unknown[][] = [];
  await direct.runtime.dispatch({ name: 'screens.apply', context: { screen: 'board', changes: [iteration, gone] } }, (applied, failure) => answers.push([applied, failure]));
  assert.deepEqual(answers, [[true, saved.text]]);
  assert.ok(statusOf(direct.surfaces).endsWith(saved.text), statusOf(direct.surfaces));
  assert.equal(logged(direct.store, saved), 1);
});

test('a stored customization that applies in part says so beside the Customized mark, logged once', () => {
  const dir = tempProject();
  mkdirSync(join(dir, '.agent-mut', 'views', 'custom'), { recursive: true });
  writeFileSync(join(dir, '.agent-mut', 'views', 'custom', 'board.json'), JSON.stringify({ screenId: 'board', changes: [iteration, gone] }));
  const { store, surfaces } = workspace({ dir });
  const message = unappliedCustomization(1, 0);
  assert.equal(textOn(surfaces, 'sys_board_mark_text'), `Customized · ${message.text}`);
  store.createSpec({ title: 'Redraw' });
  assert.equal(logged(store, message), 1);
  assert.equal(statusOf(surfaces), READY);
});

test('a stored customization names the missing parts that have a name', () => {
  const dir = tempProject();
  mkdirSync(join(dir, '.agent-mut', 'views', 'custom'), { recursive: true });
  const added = { op: 'add', parent: 'nowhere', index: 0, components: [{ id: 'user_t', component: 'Text', text: 'Read me' }] };
  writeFileSync(join(dir, '.agent-mut', 'views', 'custom', 'board.json'), JSON.stringify({ screenId: 'board', changes: [added, gone] }));
  const { store, surfaces } = workspace({ dir });
  const message = unappliedCustomization(2, 0, ['the added "Read me"']);
  assert.match(message.why, /^2 customized parts are not on the screen right now\. Not found, among others: the added "Read me"\.$/);
  assert.equal(textOn(surfaces, 'sys_board_mark_text'), `Customized · ${message.text}`);
  assert.equal(logged(store, message), 1);
});
