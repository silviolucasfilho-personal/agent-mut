import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANSWERING, SCREEN_ONLY, STOPPED, chatRequest, chatView, clearsDraft } from '../web/chat-view.js';
import { createFailures } from '../web/failures.js';

const time = '2026-01-02T10:11:12.000Z';

/** A message of the `chat` area (src/api/areas.ts). */
const message = (more: Record<string, unknown> = {}) => ({ index: 0, role: 'assistant', time, text: '', about: '', read: [], failed: false, hadScreen: false, opened: null, proposals: [], ...more });

const proposal = (more: Record<string, unknown> = {}) => ({ proposal: 0, title: 'Title', body: 'Body', state: 'open', apply: 'Add to Backlog', card: null, result: '', link: null, ...more });

const area = (more: Record<string, unknown> = {}) => ({
  current: 'c1',
  messages: [],
  busy: false,
  run: null,
  queued: [],
  history: [],
  suggestions: ['What is blocked?'],
  idea: { text: 'I have an idea…', fill: 'I have an idea: ' },
  about: '',
  savedScreens: [],
  ...more,
});

test('an answer with text shows it, also when it had a screen', () => {
  const [one] = chatView(area({ messages: [message({ text: 'Two specs.', hadScreen: true, read: ['spec #92', 'flow'] })] })).messages;
  assert.deepEqual([one!.author, one!.markdown, one!.plain, one!.read], ['agent-mut', 'Two specs.', '', 'Read: spec #92, flow']);
  assert.equal(one!.time, new Date(time).toLocaleTimeString('en-GB'));
});

test('an answer with only a screen says that screens are being removed', () => {
  assert.equal(SCREEN_ONLY, 'Screens are being removed, so this answer has nothing to show.');
  const [screen, empty] = chatView(area({ messages: [message({ text: '  \n', hadScreen: true }), message({ index: 1 })] })).messages;
  assert.deepEqual([screen!.plain, screen!.markdown], [SCREEN_ONLY, '']);
  assert.equal(empty!.plain, '');
});

test('the text of a person is plain, with what it was about', () => {
  const [one] = chatView(area({ messages: [message({ role: 'user', text: '**Why?**', about: 'About: #92 Chat' })] })).messages;
  assert.deepEqual([one!.author, one!.plain, one!.markdown, one!.about], ['You', '**Why?**', '', 'About: #92 Chat']);
});

test('a proposal is open, added, applied or dismissed', () => {
  const proposals = [
    proposal(),
    proposal({ proposal: 1, state: 'added', card: 's3' }),
    proposal({ proposal: 2, state: 'applied', result: 'Saved the agent qa', link: { kind: 'agent', id: 'qa' } }),
    proposal({ proposal: 3, state: 'applied', link: { kind: 'spec', id: 's4' } }),
    proposal({ proposal: 4, state: 'applied', result: 'Added a column (see the Flow tab)' }),
    proposal({ proposal: 5, state: 'dismissed' }),
  ];
  const [one] = chatView(area({ messages: [message({ text: 'Ideas.', proposals })] })).messages;
  assert.deepEqual(
    one!.proposals.map(({ apply, link, state }) => [apply, link?.label ?? null, state]),
    [
      ['Add to Backlog', null, ''],
      [null, 'Added as s3', ''],
      [null, 'Open the agent qa', 'Saved the agent qa'],
      [null, 'Open s4', 'Applied'],
      [null, null, 'Added a column (see the Flow tab)'],
      [null, null, 'Dismissed'],
    ],
  );
});

test('a running, a stopped and a failed answer', () => {
  const state = (more: Record<string, unknown>) => {
    const view = chatView(area(more));
    return [view.answering, view.stop, view.notice, view.retry];
  };
  assert.deepEqual(state({ busy: true, run: { state: 'running', step: 'Asking the model', reason: '' } }), ['Asking the model…', true, '', false]);
  assert.deepEqual(state({ busy: true }), [ANSWERING, false, '', false]);
  assert.deepEqual(state({ run: { state: 'stopped', step: '', reason: '' } }), ['', false, STOPPED, false]);
  assert.deepEqual(state({ run: { state: 'failed', step: '', reason: 'No answer.' } }), ['', false, '', true]);
  // The failure of an answer is a message of the conversation, in the standard wording it was stored with.
  const [failure] = chatView(area({ messages: [message({ text: 'The model did not answer.', failed: true })] })).messages;
  assert.equal(failure!.markdown, 'The model did not answer.');
});

test('suggestions show in an empty conversation only; queued messages and the history are one line each', () => {
  const empty = chatView(area());
  assert.deepEqual([empty.suggestions, empty.idea?.fill], [['What is blocked?'], 'I have an idea: ']);
  const view = chatView(area({ messages: [message({ text: 'Hi.' })], queued: ['a\nb', 'x'.repeat(90)], history: [{ id: 'c1', time, first: 'What\n is it?' }, { id: 'c0', time, first: 'Older' }] }));
  assert.deepEqual([view.suggestions, view.idea], [[], null]);
  assert.deepEqual(view.queued, ['Queued: a b', `Queued: ${'x'.repeat(79)}…`]);
  assert.match(view.history[0]!.label, / · What is it\? \(current\)$/);
  assert.match(view.history[1]!.label, / · Older$/);
});

test('a request of a message is the host\'s and names the given spec, or none', () => {
  assert.deepEqual(chatRequest('Hi', 's2'), { name: 'chat.send', context: { text: 'Hi', spec: 's2' }, host: true });
  assert.deepEqual(chatRequest('Hi', ''), { name: 'chat.send', context: { text: 'Hi' }, host: true });
  assert.deepEqual(chatRequest('Hi', 's2', 'header').context, { text: 'Hi', from: 'header', spec: 's2' });
});

test('the draft is cleared only when the message is accepted and nothing was typed since', () => {
  assert.equal(clearsDraft(true, 'Hi', 'Hi'), true);
  assert.equal(clearsDraft(false, 'Hi', 'Hi'), false);
  assert.equal(clearsDraft(true, 'Hi', 'Hi there'), false);
});

test('a refusal of the chat panel is shown beside its control', () => {
  const failures = createFailures();
  failures.send('1', 'panel-chat|chat_apply_c1_1_0|', 'chat.accept');
  failures.result({ id: '1', applied: false, failure: 'That proposal was dismissed.' });
  assert.deepEqual(failures.list(), [{ place: 'panel-chat|chat_apply_c1_1_0|', text: 'That proposal was dismissed.' }]);
});
