import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { HarnessError } from '../src/agents/harness.ts';
import type { LlmRequest } from '../src/agents/llm.ts';
import { NOTHING_WORKED_OUT } from '../src/agents/customize-eval.ts';
import { APP_SURFACE, CHAT_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { CHAT_OPERATIONS, areaWords } from '../src/core/chatOperations.ts';
import { parseAnswer, screenOf } from '../src/core/customize.ts';
import { invalidScreen, modelTimeout, refusedRequest, unexpectedFailure, unreadableAnswer, unsentHandOff } from '../src/core/failures.ts';
import { windowIdOf } from '../web/window-id.js';
import { NoModelLlm, settle, tempProject, until, workspace } from './helpers.ts';

// What Customize answers at its field, and the hand-off of a workspace change to the chat.

/** Answers the Customize call with `customize` and the chat call with `chat`; `hold` keeps a kind of call open. */
class HandOffLlm extends NoModelLlm {
  customize: unknown;
  chat: unknown;
  failure: { customize?: string; chat?: string } = {};
  hold: { customize?: Promise<void>; chat?: Promise<void> } = {};
  /** Thrown by the chat call as it is, with its class and mark. */
  chatError: Error | undefined;
  readonly customizeRequests: LlmRequest[] = [];
  readonly chatRequests: LlmRequest[] = [];
  override async json(request: LlmRequest): Promise<unknown> {
    const kind = request.system.startsWith('You change one screen') ? 'customize' : 'chat';
    (kind === 'customize' ? this.customizeRequests : this.chatRequests).push(request);
    await this.hold[kind];
    const failure = this.failure[kind];
    if (failure) throw new Error(failure);
    if (kind === 'chat' && this.chatError) throw this.chatError;
    return this[kind];
  }
}

const workspacePart = (areas: string[], request = 'add a new column') => ({ kind: 'workspace', changes: [], workspace: { areas, request } });
const mixed = { kind: 'both', changes: [{ op: 'hide', target: 'iteration_row' }], workspace: { areas: ['flow'], request: 'add a column QA' } };
const reply = (operations: unknown[] = []) => ({ reply: 'Here it is.', lookups: [], proposals: [], screen: { title: '', components: [] }, openScreen: '', operations });
const ASKED = 'I asked the chat to propose it: see the chat.';
/** What takes its place in the row once the chat has proposed it. */
const PROPOSED = 'The chat proposed it: see the chat.';

function space(llm = new HandOffLlm()) {
  const dir = tempProject();
  const made = workspace({ dir, llm });
  llm.chat = reply([{ op: 'setFlow', columns: [...made.store.flow.columns.map((c) => ({ id: c.id, title: c.title, closes: c.closes })), { title: 'QA' }] }]);
  const status = (): string => (made.surfaces.data(APP_SURFACE) as { status: string }).status;
  const titles = (): string[] => made.store.flow.columns.map((c) => c.title);
  const ask = async (screen: string, request: string): Promise<void> => {
    await made.act('screens.customize', { screen });
    await made.act('screens.preview', { screen, request });
    await settle();
  };
  return { ...made, dir, llm, status, titles, ask };
}

/** The components that the surface shows now, from its top one. */
function shownOn(surfaces: Surfaces, surfaceId = APP_SURFACE, root = 'root'): Component[] {
  return screenOf(surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === surfaceId)!.components, root);
}
/** The answer in the Customize row of a tab, when it is shown. */
const answerOn = (surfaces: Surfaces, tab: string): string | undefined =>
  shownOn(surfaces, APP_SURFACE, `${tab}_tab`).find((component) => component.id === `sys_${tab}_customize_answer`)?.text as string | undefined;
const chatButtonOn = (surfaces: Surfaces, tab: string): Component | undefined => shownOn(surfaces, APP_SURFACE, `${tab}_tab`).find((component) => component.id === `sys_${tab}_customize_chat`);

/** A promise that a test releases, to keep a model call open. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

test('"add a new column" on the Flow tab proposes it in the chat: one call each, nothing changed before Apply, the row says so with a button', async () => {
  const s = space();
  s.llm.customize = workspacePart(['flow']);
  const before = s.titles();
  await s.ask('flow', 'add a new column');
  assert.deepEqual([s.llm.customizeRequests.length, s.llm.chatRequests.length], [1, 1]);
  assert.equal(answerOn(s.surfaces, 'flow'), `This changes the flow, not the screen. ${PROPOSED}`);
  assert.deepEqual(chatButtonOn(s.surfaces, 'flow')!.action, { event: { name: 'chat.open', context: {} } });
  assert.ok(s.surfaces.has(CHAT_SURFACE));
  assert.deepEqual(s.titles(), before);
  const [asked, answered] = s.store.chatMessages();
  assert.deepEqual([asked!.text, asked!.about?.tab], ['add a new column', 'Flow']);
  assert.equal(answered!.proposals![0]!.state, 'open');
  assert.equal(existsSync(join(s.dir, '.agent-mut', 'views', 'custom', 'flow.json')), false);
  await s.act('chat.accept', { message: 1, proposal: 0 });
  assert.deepEqual(s.titles(), [...before, 'QA']);
});

test('Dismiss of a handed-over proposal changes nothing', async () => {
  const s = space();
  s.llm.customize = workspacePart(['flow']);
  const before = s.titles();
  await s.ask('flow', 'add a new column');
  await s.act('chat.dismiss', { message: 1, proposal: 0 });
  assert.deepEqual(s.titles(), before);
});

test('a request that neither can do is refused in the row, stays after a data update, and nothing is sent to the chat', async () => {
  const s = space();
  s.llm.customize = { kind: 'neither', changes: [], reason: 'nothing can play music.' };
  await s.ask('flow', 'play music');
  const refusal = NOTHING_WORKED_OUT;
  assert.equal(answerOn(s.surfaces, 'flow'), refusal);
  assert.equal(s.status(), `⚠ ${refusal}`);
  s.store.createSpec({ title: 'Unrelated' });
  s.store.setFlow({ ...s.store.flow }, { dirty: true });
  await s.act('chat.open');
  await settle();
  assert.equal(answerOn(s.surfaces, 'flow'), refusal);
  assert.equal(chatButtonOn(s.surfaces, 'flow'), undefined);
  assert.equal(s.llm.chatRequests.length, 0);
});

test('the answer is gone after another request, after Cancel and after leaving the tab', async () => {
  const s = space();
  s.llm.customize = { kind: 'neither', changes: [], reason: 'no.' };
  await s.ask('flow', 'first');
  s.llm.customize = { kind: 'layout', changes: [{ op: 'hide', target: 'flow_help' }] };
  await s.act('screens.preview', { screen: 'flow', request: 'second' });
  assert.equal(answerOn(s.surfaces, 'flow'), undefined);

  s.llm.customize = { kind: 'neither', changes: [], reason: 'no.' };
  await s.ask('flow', 'third');
  await s.act('screens.discard');
  assert.equal(answerOn(s.surfaces, 'flow'), undefined);

  await s.act('chat.context', { tab: 'Flow' });
  await s.ask('flow', 'fourth');
  await s.act('chat.context', { tab: 'Board' });
  assert.equal(answerOn(s.surfaces, 'flow'), undefined);
});

test('an abandoned request is not sent to the chat and writes nothing: Cancel, leaving the tab, a new request', async () => {
  const abandon: Array<[string, (s: ReturnType<typeof space>) => Promise<void>]> = [
    ['Cancel', (s) => s.act('screens.discard')],
    ['leaving the tab', (s) => s.act('chat.context', { tab: 'Board' })],
    ['a new request', (s) => s.act('screens.preview', { screen: 'flow', request: '' })],
  ];
  for (const [name, leave] of abandon) {
    const s = space();
    const held = gate();
    s.llm.hold.customize = held.wait;
    s.llm.customize = workspacePart(['flow']);
    await s.act('chat.context', { tab: 'Flow' });
    await s.act('screens.customize', { screen: 'flow' });
    const running = s.act('screens.preview', { screen: 'flow', request: 'add a new column' });
    await until(() => s.llm.customizeRequests.length === 1);
    await leave(s);
    const status = s.status();
    held.open();
    await running;
    await settle();
    assert.equal(s.llm.chatRequests.length, 0, name);
    assert.deepEqual(s.store.chatMessages(), [], name);
    assert.equal(s.surfaces.has(CHAT_SURFACE), false, name);
    assert.equal(s.status(), status, name);
    assert.doesNotMatch(answerOn(s.surfaces, 'flow') ?? '', /chat/, name);
  }
});

test('closing a modal abandons its request and drops its answer', async () => {
  const s = space();
  const spec = s.store.createSpec({ title: 'Login' });
  const answer = (): Component | undefined => shownOn(s.surfaces, EDITOR_SURFACE).find((component) => component.id === 'sys_spec_editor_customize_answer');
  s.dashboard.openEditor(spec.id);
  s.llm.customize = { kind: 'neither', changes: [], reason: 'no.' };
  await s.ask('spec-editor', 'first');
  assert.ok(answer());
  await s.act('surface.close', { surfaceId: EDITOR_SURFACE });
  s.dashboard.openEditor(spec.id);
  assert.equal(answer(), undefined);

  const held = gate();
  s.llm.hold.customize = held.wait;
  s.llm.customize = workspacePart(['specs']);
  const running = s.act('screens.preview', { screen: 'spec-editor', request: 'rename this spec' });
  await until(() => s.llm.customizeRequests.length === 2);
  await s.act('surface.close', { surfaceId: EDITOR_SURFACE });
  held.open();
  await running;
  assert.equal(s.llm.chatRequests.length, 0);
});

test('a mixed request gives a preview and a proposal; the chat gets the workspace part only and the row names both', async () => {
  const s = space();
  s.llm.customize = { ...mixed, impossible: [{ part: 'play music', reason: 'nothing can play it' }] };
  await s.ask('board', 'add a column QA, hide the iteration row and play music');
  assert.equal(answerOn(s.surfaces, 'board'), `Previewed on this screen: Hidden: a row without a title. "add a column QA" changes the flow, not the screen. ${PROPOSED} Not done: "play music": nothing can play it`);
  assert.ok(shownOn(s.surfaces, APP_SURFACE, 'board_tab').some((component) => component.id === 'sys_board_customize_save'));
  assert.equal(s.store.chatMessages()[0]!.text, 'add a column QA');
  assert.equal(s.store.chatMessages()[1]!.proposals!.length, 1);
});

test('when the chat does not accept the message, the row gives the reason and does not say it was asked; a mixed request keeps its preview', async () => {
  const s = space();
  s.llm.customize = mixed;
  s.store.setChatBusy(true);
  for (let i = 0; i < 5; i++) s.store.queueChatMessage(`waiting ${i}`);
  await s.ask('board', 'add a column QA and hide the iteration row');
  const refused = refusedRequest({ outcome: 'nothing' }, { reason: 'Five messages are already waiting for the chat.' }).text;
  assert.equal(answerOn(s.surfaces, 'board'), `Previewed on this screen: Hidden: a row without a title. "add a column QA" changes the flow, not the screen. ${refused}`);
  // Under the field only, and once in the Activity log.
  assert.doesNotMatch(s.status(), /Five messages/);
  assert.equal(s.store.activity().filter((entry) => entry.message === refused).length, 1);
  assert.doesNotMatch(answerOn(s.surfaces, 'board')!, /I asked the chat/);
  assert.equal(chatButtonOn(s.surfaces, 'board'), undefined);
  assert.ok(shownOn(s.surfaces, APP_SURFACE, 'board_tab').some((component) => component.id === 'sys_board_customize_save'));
});

test('an unexpected error of sending to the chat is in the row and Activity without its text', async (t) => {
  const s = space();
  s.llm.customize = workspacePart(['flow']);
  t.mock.method(s.store, 'startChatRun', () => {
    throw new Error('EACCES: boom');
  });
  t.mock.method(process.stderr, 'write', () => true);
  await s.ask('flow', 'add a new column');
  const { text } = unexpectedFailure({ outcome: 'nothing' });
  assert.equal(answerOn(s.surfaces, 'flow'), `This changes the flow, not the screen. ${text}`);
  assert.equal(s.store.activity().filter((entry) => entry.message === text).length, 1);
  assert.doesNotMatch(JSON.stringify([s.status(), s.store.activity(), s.store.chatMessages()]), /EACCES|boom/);
});

test('a failed Customize call is shown in the row', async () => {
  const s = space();
  s.llm.failure.customize = 'model down';
  await s.ask('flow', 'add a new column');
  assert.equal(answerOn(s.surfaces, 'flow'), unexpectedFailure({ outcome: 'nothing' }).text);
  // The status line of a new workspace, untouched.
  assert.equal(s.status(), 'Ready.');
});

test('a failure of a screen that was closed meanwhile is in the status line, logged once', async () => {
  const s = space();
  s.dashboard.openEditor(s.store.createSpec({ title: 'Login' }).id);
  const held = gate();
  s.llm.hold.customize = held.wait;
  s.llm.failure.customize = 'model down';
  await s.act('screens.customize', { screen: 'spec-editor' });
  const running = s.act('screens.preview', { screen: 'spec-editor', request: 'change it' });
  await until(() => s.llm.customizeRequests.length === 1);
  await s.act('surface.close', { surfaceId: EDITOR_SURFACE });
  held.open();
  await running;
  const { text } = unexpectedFailure({ outcome: 'nothing' });
  assert.equal(s.status(), `⚠ ${text}`);
  assert.equal(s.store.activity().filter((entry) => entry.message === text).length, 1);
});

test('a chat call that fails after the message was accepted shows in the chat and in the row', async () => {
  const s = space();
  s.llm.customize = workspacePart(['flow']);
  s.llm.failure.chat = 'chat down';
  await s.ask('flow', 'add a new column');
  assert.equal(answerOn(s.surfaces, 'flow'), `This changes the flow, not the screen. ${unexpectedFailure({ outcome: 'nothing' }).text}`);
  assert.equal(s.store.chatRun?.state, 'failed');
  assert.doesNotMatch(s.status(), /chat down|went wrong/);
  const failures = s.store.activity().filter((entry) => /failed|chat down|went wrong/.test(entry.message));
  assert.deepEqual(failures.map((entry) => entry.message), [unexpectedFailure({ outcome: 'nothing' }).text]);
});

test('a hand-off has the wording of its kind: an unreadable proposal, and a timeout that only its mark tells', async () => {
  const unreadable = space();
  unreadable.llm.customize = workspacePart(['flow']);
  unreadable.llm.chat = { ...reply(), proposals: [{}] };

  const late = space();
  late.llm.customize = workspacePart(['flow']);
  late.llm.chatError = new HarnessError('Anthropic API request failed: Connection error.', 'other', 'timeout');

  const nothing = { outcome: 'nothing' } as const;
  for (const [s, { text }] of [[unreadable, unreadableAnswer(nothing)], [late, modelTimeout(nothing)]] as const) {
    await s.ask('flow', 'add a new column');
    assert.equal(answerOn(s.surfaces, 'flow'), `This changes the flow, not the screen. ${text}`);
    assert.equal(s.store.activity().filter((entry) => entry.message === text).length, 1);
  }
});

test('a failed hand-off leaves no progress in the status line', async () => {
  const refused = { ...mixed, changes: [...mixed.changes, { op: 'hide', target: 'nowhere' }] };
  for (const [screen, customize] of [['flow', workspacePart(['flow'])], ['board', refused]] as const) {
    const s = space();
    s.llm.customize = customize;
    s.llm.failure.chat = 'chat down';
    await s.ask(screen, 'add a column QA');
    assert.equal(s.status(), '', screen);
  }
});

test('Stop of a hand-off from the command line is cancelled, not a failure', async () => {
  const s = space();
  const held = gate();
  s.llm.hold.chat = held.wait;
  s.llm.customize = workspacePart(['flow']);
  const answers: unknown[][] = [];
  const running = s.store.withOrigin('cli', () =>
    s.runtime.dispatch({ name: 'screens.preview', context: { screen: 'flow', request: 'add a new column' } }, (applied, failure) => answers.push([applied, failure])),
  );
  await until(() => s.llm.chatRequests.length === 1);
  await s.act('chat.stop');
  await running;
  held.open();
  assert.equal(s.status(), 'This changes the flow, not the screen. Failed: cancelled.');
  assert.deepEqual(answers, [[true, undefined]]);
  assert.doesNotMatch(JSON.stringify(s.store.activity()), /went wrong/);
});

test('the row says when the chat proposed nothing, or only what was refused', async () => {
  const cases: Array<[unknown, string]> = [
    [reply(), 'There was nothing to propose.'],
    [{ ...reply(), reply: 'Which column do you mean?' }, 'There was nothing to propose.'],
    [{ ...reply(), screen: { title: 'T', components: [{ id: 'root', component: 'Html' }] } }, invalidScreen({ outcome: 'nothing' }, { name: 'T', reason: 'The screen uses a kind of part that does not exist.' }).text],
  ];
  for (const [answer, outcome] of cases) {
    const s = space();
    s.llm.customize = workspacePart(['flow']);
    s.llm.chat = answer;
    await s.ask('flow', 'add a new column');
    assert.equal(answerOn(s.surfaces, 'flow'), `This changes the flow, not the screen. ${outcome}`);
  }
});

test('a failure of the chat’s answer to a hand-off is logged once, with the text that the chat and the row show', async () => {
  const cases: Array<[unknown, string]> = [
    [
      { ...reply(), screen: { title: 'T', components: [{ id: 'root', component: 'Html' }] } },
      invalidScreen({ outcome: 'nothing' }, { name: 'T', reason: 'The screen uses a kind of part that does not exist.' }).text,
    ],
    [
      reply([{ op: 'unknown' }, { op: 'createSpec' }]),
      'The request was refused. Left out: 2 changes. A change asked for something that the chat cannot propose, or lacked a detail it needs. Nothing was changed. Check what you asked for and try again.',
    ],
  ];
  const failures = (s: ReturnType<typeof space>): string[] => s.store.activity().map((entry) => entry.message).filter((line) => /refused|could not be|usable answer/.test(line));
  for (const [answer, failure] of cases) {
    const field = space();
    field.llm.customize = workspacePart(['flow']);
    field.llm.chat = answer;
    await field.ask('flow', 'add a new column');
    assert.equal(field.store.chatMessages()[1]!.text, `Here it is.\n\n${failure}`);
    assert.equal(answerOn(field.surfaces, 'flow'), `This changes the flow, not the screen. ${failure}`);
    assert.deepEqual(failures(field), [failure]);

    const command = space();
    command.llm.customize = workspacePart(['flow']);
    command.llm.chat = answer;
    await command.store.withOrigin('cli', () => command.act('screens.preview', { screen: 'flow', request: 'add a new column' }));
    await settle();
    assert.equal(command.store.chatMessages()[1]!.text, `Here it is.\n\n${failure}`);
    assert.deepEqual(failures(command), [failure]);
  }
});

test('the row says when the hand-off was stopped or got no answer in time', async () => {
  const stopped = space();
  const held = gate();
  stopped.llm.hold.chat = held.wait;
  stopped.llm.customize = workspacePart(['flow']);
  await stopped.ask('flow', 'add a new column');
  assert.equal(answerOn(stopped.surfaces, 'flow'), `This changes the flow, not the screen. ${ASKED}`);
  await stopped.act('chat.stop');
  await settle();
  assert.equal(answerOn(stopped.surfaces, 'flow'), 'This changes the flow, not the screen. Failed: cancelled.');
  held.open();

  const late = space();
  late.llm.customize = workspacePart(['flow']);
  late.llm.failure.chat = 'claude was stopped (SIGTERM) after 300000 ms';
  await late.ask('flow', 'add a new column');
  assert.equal(answerOn(late.surfaces, 'flow'), `This changes the flow, not the screen. ${modelTimeout({ outcome: 'nothing' }, 300_000).text}`);
});

test('the outcome of a hand-off that the row has moved on from is dropped', async () => {
  const s = space();
  const held = gate();
  s.llm.hold.chat = held.wait;
  s.llm.customize = workspacePart(['flow']);
  await s.ask('flow', 'add a new column');
  s.llm.customize = { kind: 'neither', changes: [] };
  await s.ask('flow', 'play music');
  held.open();
  await settle();
  assert.equal(answerOn(s.surfaces, 'flow'), NOTHING_WORKED_OUT);
});

test('a message handed to a busy chat waits its turn and keeps the screen as its context', async () => {
  const s = space();
  const held = gate();
  s.llm.hold.chat = held.wait;
  s.llm.customize = workspacePart(['flow'], 'remove the Done column from this tab');
  const first = s.act('chat.send', { text: 'Hello' });
  await s.act('screens.preview', { screen: 'flow', request: 'remove the Done column from this tab' });
  assert.deepEqual(s.store.chatQueue, ['remove the Done column from this tab']);
  held.open();
  await first;
  await settle();
  assert.equal(s.store.chatMessages()[2]!.about?.tab, 'Flow');
  // It is answered by the chat, never routed back to Customize.
  assert.deepEqual([s.llm.customizeRequests.length, s.llm.chatRequests.length], [1, 2]);
});

test('from the command line the answer has the same words and the id of the chat message, and nothing is opened', async () => {
  const s = space();
  s.llm.customize = workspacePart(['flow']);
  const fromCli = () => s.store.withOrigin('cli', () => s.act('screens.preview', { screen: 'flow', request: 'add a new column' }));
  await fromCli();
  assert.equal(s.status(), `This changes the flow, not the screen. ${ASKED} The proposal is in chat message 1.`);
  assert.equal(s.surfaces.has(CHAT_SURFACE), false);
  assert.equal(answerOn(s.surfaces, 'flow'), undefined);

  s.llm.chat = reply();
  await fromCli();
  assert.match(s.status(), /The chat answered in message 3, which holds no proposal\.$/);

  s.llm.failure.chat = 'chat down';
  await fromCli();
  assert.equal(s.status(), `⚠ ${unexpectedFailure({ outcome: 'nothing' }).text} The request is chat message 4; there is no proposal.`);
  assert.equal(s.surfaces.has(CHAT_SURFACE), false);
});

test('switching tabs or loading in another window abandons no request and drops no answer; leaving in the window that asked does', async () => {
  const s = space();
  const held = gate();
  s.llm.hold.customize = held.wait;
  s.llm.customize = workspacePart(['flow']);
  const from = (windowId: string, name: string, context: Record<string, string> = {}) => s.runtime.dispatch({ name, context, windowId });
  await from('a', 'chat.context', { tab: 'Flow' });
  await from('a', 'screens.customize', { screen: 'flow' });
  const running = from('a', 'screens.preview', { screen: 'flow', request: 'add a new column' });
  await until(() => s.llm.customizeRequests.length === 1);
  // The other window loads (it reports its first tab), opens Flow and leaves it.
  for (const tab of ['Board', 'Flow', 'Board']) await from('b', 'chat.context', { tab });
  held.open();
  await running;
  await settle();
  assert.equal(s.llm.chatRequests.length, 1);
  assert.match(answerOn(s.surfaces, 'flow')!, /The chat proposed it/);
  for (const tab of ['Flow', 'Board']) await from('b', 'chat.context', { tab });
  assert.match(answerOn(s.surfaces, 'flow')!, /The chat proposed it/);
  await from('a', 'chat.context', { tab: 'Board' });
  assert.equal(answerOn(s.surfaces, 'flow'), undefined);
});

test('a typed message that Customize finds to be a workspace change is proposed in its answer, with no field left open', async () => {
  const s = space();
  s.llm.customize = workspacePart(['flow'], 'remove the Done column from this tab');
  const before = s.titles();
  await s.act('chat.context', { tab: 'Screens' });
  await s.act('chat.send', { text: 'remove the Done column from this tab' });
  await settle();
  assert.deepEqual([s.llm.customizeRequests.length, s.llm.chatRequests.length], [1, 1]);
  const messages = s.store.chatMessages();
  assert.equal(messages.length, 2);
  assert.equal(messages[1]!.text, 'Here it is.');
  assert.equal(messages[1]!.proposals![0]!.state, 'open');
  const ids = shownOn(s.surfaces, APP_SURFACE, 'screens_tab').map((component) => component.id);
  assert.ok(ids.includes('sys_screens_customize_open'));
  assert.equal(ids.includes('sys_screens_customize_request'), false);
  assert.deepEqual(s.titles(), before);
});

test('a typed mixed message gives a preview, asks the chat for the workspace part only, and the answer starts with the preview line', async () => {
  const s = space();
  s.llm.customize = { ...mixed, changes: [{ op: 'hide', target: 'screens_intro' }] };
  const before = s.titles();
  await s.act('chat.context', { tab: 'Screens' });
  await s.act('chat.send', { text: 'hide the help and add a column QA here' });
  await settle();
  assert.deepEqual([s.llm.customizeRequests.length, s.llm.chatRequests.length], [1, 1]);
  assert.ok(s.llm.chatRequests[0]!.prompt.includes('<message>\nadd a column QA\n</message>'));
  assert.ok(shownOn(s.surfaces, APP_SURFACE, 'screens_tab').some((component) => component.id === 'sys_screens_customize_save'));
  const answer = s.store.chatMessages()[1]!;
  assert.equal(answer.text, 'Here is a preview on the Screens screen. Save, Try again or Discard it there; nothing is saved until you press Save.\n\nHere it is.');
  assert.equal(answer.proposals![0]!.state, 'open');
  assert.deepEqual(s.titles(), before);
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

test('Try again of a handed-over message asks the chat again and never goes back to Customize', async () => {
  const s = space();
  s.llm.customize = workspacePart(['flow']);
  s.llm.failure.chat = 'chat down';
  // These words are ones the chat would route to Customize, had they been typed there.
  await s.ask('flow', 'remove the Done column from this tab');
  assert.equal(s.store.chatRun?.state, 'failed');
  s.llm.failure = {};
  await s.act('chat.retry');
  await settle();
  assert.deepEqual([s.llm.customizeRequests.length, s.llm.chatRequests.length], [1, 2]);
  // The message, the failure that answered it, and the answer of the second try.
  assert.equal(s.store.chatMessages().length, 3);
});

test('a saved screen shows the answer with a button that may open the chat; its own components may not', async () => {
  const s = space();
  s.llm.customize = workspacePart(['flow']);
  const entry = s.dashboard.views.save({
    name: 'Notes',
    source: 'ask',
    components: [
      { id: 'root', component: 'Column', children: ['note'] },
      { id: 'note', component: 'Text', text: 'Old' },
    ],
  });
  await s.act('screens.open', { id: entry.id });
  const surfaceId = s.surfaces.ids().find((id) => id.startsWith('gen_'))!;
  const screen = `saved-${entry.id}`;
  const key = `sys_saved_${entry.id.replace(/-/g, '_')}_customize`;
  const from = (name: string, sourceComponentId: string, context: Record<string, string> = {}) => s.runtime.dispatch({ name, context, surfaceId, sourceComponentId });
  await from('screens.customize', `${key}_open`, { screen });
  await from('screens.preview', `${key}_send`, { screen, request: 'add a new column' });
  await settle();
  const shown = (id: string): Component | undefined => shownOn(s.surfaces, surfaceId).find((component) => component.id === id);
  assert.equal(shown(`${key}_answer`)?.text, `This changes the flow, not the screen. ${PROPOSED}`);
  assert.ok(shown(`${key}_chat`));

  await s.act('surface.close', { surfaceId: CHAT_SURFACE });
  await from('chat.open', 'note');
  assert.match(s.status(), /may not send the action "chat\.open"/);
  assert.equal(s.surfaces.has(CHAT_SURFACE), false);
  await from('chat.open', `${key}_chat`);
  assert.ok(s.surfaces.has(CHAT_SURFACE));
});

test('a mixed answer that does not name the workspace part sends nothing to the chat and keeps the preview', async () => {
  const s = space();
  s.llm.customize = { ...mixed, workspace: { areas: ['flow'] } };
  await s.ask('board', 'add a column QA and hide the iteration row');
  assert.equal(s.llm.chatRequests.length, 0);
  const unsent = unsentHandOff({ outcome: 'previewed', leftOut: 1 }, 'the flow').text;
  assert.equal(unsent, 'Part of the request was not made. Part of the request changes the flow, but it could not be told apart from the rest, so nothing was sent to the chat. The other changes are previewed and not saved, and 1 change was left out. Ask again for the rest.');
  assert.ok(answerOn(s.surfaces, 'board')!.endsWith(unsent), answerOn(s.surfaces, 'board'));
  assert.doesNotMatch(s.status(), /nothing was sent/);
  assert.ok(shownOn(s.surfaces, APP_SURFACE, 'board_tab').some((component) => component.id === 'sys_board_customize_save'));
});

test('a preview that left a change out and cannot tell the workspace part apart says so in one message with one count', async () => {
  const s = space();
  s.llm.customize = { ...mixed, changes: [...mixed.changes, { op: 'hide', target: 'nowhere' }], workspace: { areas: ['flow'] } };
  await s.ask('board', 'add a column QA, hide the iteration row and hide the footer');
  const message = 'Part of the request was not made. A part that the request names is not on this screen. Part of the request changes the flow, but it could not be told apart from the rest, so nothing was sent to the chat. The other changes are previewed and not saved, and 2 changes were left out. Ask again for the rest.';
  const answer = answerOn(s.surfaces, 'board')!;
  assert.ok(answer.startsWith('Previewed on this screen: ') && answer.endsWith(message), answer);
  assert.equal(answer.split('Part of the request was not made.').length, 2, answer);
  assert.equal(s.store.activity().filter((entry) => entry.message === message).length, 1);
});

test('parseAnswer reads the four kinds, and returns no operation', () => {
  const changes = [{ op: 'hide', target: 'a' }];
  assert.deepEqual(parseAnswer({ kind: 'layout', changes, workspace: { areas: ['flow'] } }), { changes });
  assert.deepEqual(parseAnswer({ kind: 'workspace', changes, workspace: { areas: ['flow'], request: ' agents on columns ', operations: [{ op: 'setFlow' }] } }), { changes: [], workspace: { areas: ['flow'], request: 'agents on columns' } });
  assert.deepEqual(parseAnswer({ kind: 'both', changes, workspace: { areas: ['limits'] } }), { changes, workspace: { areas: ['limits'] } });
  assert.deepEqual(parseAnswer({ kind: 'neither', changes, reason: 'no' }), { changes: [], reason: 'no' });
  // An area that no operation of the chat has is not a change it may propose.
  assert.deepEqual(parseAnswer({ kind: 'workspace', changes: [], workspace: { areas: ['rules'] } }), { changes: [] });
});

test('every operation of the chat has an area and is in the Customize prompt', async () => {
  const s = space();
  s.llm.customize = { kind: 'neither', changes: [] };
  await s.ask('flow', 'anything');
  const system = s.llm.customizeRequests[0]!.system;
  for (const [op, changes] of Object.entries(CHAT_OPERATIONS)) {
    assert.ok(changes.length > 0, op);
    assert.ok(system.includes(`(${op})`), op);
  }
  assert.equal(areaWords(['flow']), 'the flow');
  assert.equal(areaWords(['flow', 'limits', 'specs']), 'the flow, the limits and the specs');
});
