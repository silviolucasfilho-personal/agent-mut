import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { CHAT_STOPPED, NO_CUSTOMIZE, NO_SCREENS } from '../src/agents/chat.ts';
import { LOOP_HELP, NEW_CONVERSATION, formatAnswer, formatFailure, localChat, runChatLoop, sendOnce } from '../src/cli/chat.ts';
import type { ChatClient } from '../src/cli/chat.ts';
import { refusedRequest, unexpectedFailure, unreadableAnswer } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import type { ChatMessage } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm, anyProgram, tempProject } from './helpers.ts';

/** A workspace in this process with a fake model, and the chat client the command uses without a running workspace. */
function local(answers: unknown[] = []) {
  const store = new Store(tempProject());
  const llm = new FakeLlm(answers);
  const app = createApp({ store, llm, github: undefined, lookup: anyProgram });
  return { store, llm, client: localChat(app) };
}

/** A stream that keeps what is written to it. */
function sink() {
  let text = '';
  const stream = new Writable({
    write(chunk, _encoding, done) {
      text += String(chunk);
      done();
    },
  });
  return { stream, text: () => text };
}

/** Input that gives these lines, then ends. */
function lines(...items: string[]): PassThrough {
  const input = new PassThrough();
  input.end(items.map((line) => `${line}\n`).join(''));
  return input;
}

const message = (role: ChatMessage['role'], text: string): ChatMessage => ({ role, text, time: '2026-01-01T00:00:00.000Z' });
const proposing = (...titles: string[]) => ({ reply: 'Here is a plan.', lookups: [], proposals: titles.map((title) => ({ title, body: `Build **${title}**.` })) });

test('formatAnswer prints the reply, a Read line with the items separated by commas, then each proposal with the command that accepts it', () => {
  assert.equal(formatAnswer({ message: 1, reply: 'Nothing is blocked.', read: [], proposals: [] }), 'Nothing is blocked.');
  assert.equal(formatAnswer({ message: 1, reply: 'Payments waits.', read: ['spec #92', 'comments of #92'], proposals: [] }), 'Payments waits.\n\nRead: spec #92, comments of #92');
  const text = formatAnswer({ message: 3, reply: 'Here is a plan.', read: ['flow'], proposals: [{ title: 'Export', body: 'Build **Export**.' }, { title: 'Import', body: 'Build **Import**.' }] });
  assert.equal(
    text,
    [
      'Here is a plan.',
      'Read: flow',
      '### Proposal 1: Export',
      'Build **Export**.',
      `Add it: \`agent-mut act chat.accept '{"message":3,"proposal":0}'\``,
      '### Proposal 2: Import',
      'Build **Import**.',
      `Add it: \`agent-mut act chat.accept '{"message":3,"proposal":1}'\``,
    ].join('\n\n'),
  );
});

test('formatAnswer prints the state of a change proposal, and the Apply command only while it is open', () => {
  const change = (state: string, result?: string) => ({ title: 'Change the flow to A → B', body: '- A\n- B', change: { state, ...(result ? { result } : {}) } });
  const open = formatAnswer({ message: 1, reply: 'Ok.', read: [], proposals: [change('open')] });
  assert.ok(open.includes('### Proposal 1: Change the flow to A → B'));
  assert.ok(open.includes('State: open'));
  assert.ok(open.includes(`Apply it: \`agent-mut act chat.accept '{"message":1,"proposal":0}'\``));
  const applied = formatAnswer({ message: 1, reply: 'Ok.', read: [], proposals: [change('applied', 'Added the column B after A')] });
  assert.ok(applied.includes('State: applied (Added the column B after A)'));
  assert.ok(!applied.includes('chat.accept'));
  assert.ok(!formatAnswer({ message: 1, reply: 'Ok.', read: [], proposals: [change('dismissed')] }).includes('chat.accept'));
});

test('an answer that only a screen would meet prints the standard answer; an old message that had a screen shows only its text', async () => {
  const components = [{ id: 'root', component: 'Text', text: 'Hi' }];
  const { store, client } = local([{ reply: 'Here it is.', lookups: [], proposals: [], screenOnly: true }]);
  assert.deepEqual(await client.send('Show it'), { message: 1, reply: 'Screens can no longer be made. Nothing was changed.', read: [], proposals: [] });
  store.addChatMessage({ role: 'assistant', text: 'An old answer.', time: new Date().toISOString(), screen: { title: 'Hello', components: components as never } });
  const out = sink();
  assert.equal(await runChatLoop(client, lines(), out.stream, sink().stream), 0);
  assert.ok(out.text().includes('assistant: An old answer.\n\n'), out.text());
  assert.doesNotMatch(out.text(), /Screen: Hello/);
});

test('the in-process client answers with the index chat.accept takes, lists the newest messages and starts a new conversation', async () => {
  const { store, client } = local([{ reply: 'First.' }, proposing('Export')]);
  assert.deepEqual(await client.send('Hello?'), { message: 1, reply: 'First.', read: [], proposals: [] });
  const second = await client.send('Ideas?');
  assert.equal(second.message, 3);
  assert.deepEqual(second.proposals, [{ title: 'Export', body: 'Build **Export**.' }]);
  assert.deepEqual((await client.history(3)).map((m) => [m.role, m.text]), [['assistant', 'First.'], ['user', 'Ideas?'], ['assistant', 'Here is a plan.']]);
  const old = store.currentChat;
  await client.newConversation();
  assert.notEqual(store.currentChat, old);
  assert.deepEqual(await client.history(6), []);
  await assert.rejects(client.send('   '), /Type a message\./);
});

test('one message prints the answer and gives 0; a failing model gives 1 and the reason on stderr; fresh sends into a new conversation', async () => {
  const { store, llm, client } = local([{ reply: 'Nothing is blocked.' }]);
  const out = sink();
  const err = sink();
  assert.equal(await sendOnce(client, 'What is blocked?', {}, out.stream, err.stream), 0);
  assert.equal(out.text(), 'Nothing is blocked.\n');
  const first = store.currentChat;

  assert.equal(await sendOnce(client, 'And now?', {}, out.stream, err.stream), 1);
  assert.equal(err.text(), `${unexpectedFailure({ outcome: 'nothing' }).text}\n[Try again → \`agent-mut act chat.retry\`]\n`);
  assert.equal(out.text(), 'Nothing is blocked.\n');

  llm.answers.push({ reply: 'Fresh.' });
  assert.equal(await sendOnce(client, 'Start again', { fresh: true }, out.stream, err.stream), 0);
  assert.notEqual(store.currentChat, first);
  assert.deepEqual(store.chatMessages().map((m) => m.text), ['Start again', 'Fresh.']);
});

test('a stopped answer prints "Stopped" without Try again, and a refusal prints only its reason', async () => {
  assert.equal(formatFailure(CHAT_STOPPED), 'Stopped');
  assert.equal(formatFailure('Type a message.'), 'Type a message.');
  const stopped: ChatClient = { send: () => Promise.reject(new Error(CHAT_STOPPED)), newConversation: async () => {}, history: async () => [] };
  const out = sink();
  const err = sink();
  assert.equal(await sendOnce(stopped, 'Hi', {}, out.stream, err.stream), 1);
  assert.equal(err.text(), 'Stopped\n');
  const { client } = local();
  const refused = sink();
  assert.equal(await sendOnce(client, '   ', {}, out.stream, refused.stream), 1);
  assert.equal(refused.text(), `${refusedRequest({ outcome: 'nothing' }, { reason: 'Type a message.' }).text}\n`);
});

test('with steps on, the step line and the Stop hint are printed on stderr while the answer is prepared', async () => {
  const { client } = local([{ reply: '', lookups: [{ kind: 'flow', id: '' }], proposals: [] }, { reply: 'Done.' }]);
  const out = sink();
  const err = sink();
  assert.equal(await sendOnce(client, 'What is the flow?', { steps: true }, out.stream, err.stream), 0);
  assert.equal(out.text().includes('Done.'), true);
  assert.ok(err.text().startsWith('Working: Looking at the flow…\n[Stop → Ctrl-C]\n'), err.text());
  assert.ok(err.text().includes('Working: Asking the model'), err.text());
  // Off by default: a pipe sees only the answer.
  const quiet = local([{ reply: 'Ok.' }]);
  const quietErr = sink();
  await sendOnce(quiet.client, 'Hi', {}, sink().stream, quietErr.stream);
  assert.equal(quietErr.text(), '');
});

test('the loop prints the last 6 messages with their roles, answers two messages, starts a new conversation on /new and stops at /exit', async () => {
  const { store, llm, client } = local();
  for (let i = 1; i <= 8; i++) store.addChatMessage(message(i % 2 ? 'user' : 'assistant', `earlier ${i}`));
  llm.answers.push({ reply: 'Answer one.' }, { reply: 'Answer two.' });
  const first = store.currentChat!;
  const out = sink();
  const err = sink();
  const code = await runChatLoop(client, lines('First?', '', '/new', 'Second?', '/exit', 'Never sent'), out.stream, err.stream);
  assert.equal(code, 0);
  const text = out.text();
  assert.ok(!text.includes('earlier 1') && !text.includes('earlier 2'), text);
  assert.ok(text.includes('user: earlier 3\n') && text.includes('assistant: earlier 8\n'), text);
  const at = ['earlier 8', 'Answer one.', NEW_CONVERSATION, 'Answer two.'].map((part) => text.indexOf(part));
  assert.ok(at.every((index, i) => index >= 0 && (i === 0 || index > at[i - 1]!)), `out of order: ${at.join(', ')}`);
  assert.equal(err.text(), '');
  assert.equal(llm.requests.length, 2);
  // The second message went into a new conversation; the first one kept its own.
  assert.notEqual(store.currentChat, first);
  assert.deepEqual(store.chatMessages().map((m) => m.text), ['Second?', 'Answer two.']);
  const old = JSON.parse(readFileSync(join(store.dir, 'chats', `${first}.json`), 'utf8')) as ChatMessage[];
  assert.deepEqual(old.slice(-2).map((m) => m.text), ['First?', 'Answer one.']);
});

test('in the loop /help lists the commands, empty lines and unknown / commands are not sent, and a failure prints the reason and the next line is read', async () => {
  // The first answer has no reply, so that message fails.
  const { store, llm, client } = local([{ reply: '' }, { reply: 'Recovered.' }]);
  const out = sink();
  const err = sink();
  const code = await runChatLoop(client, lines('/help', '   ', '/x', 'Fails?', 'Works?'), out.stream, err.stream);
  assert.equal(code, 0);
  assert.ok(out.text().includes(LOOP_HELP), out.text());
  assert.match(out.text(), /Unknown command \/x\. Type \/help for the commands\./);
  const failure = unreadableAnswer({ outcome: 'nothing' }).text;
  assert.equal(err.text(), `${failure}\n[Try again → \`agent-mut act chat.retry\`]\n`);
  assert.ok(out.text().includes('Recovered.'), out.text());
  assert.equal(llm.requests.length, 2);
  assert.deepEqual(store.chatMessages().map((m) => m.text), ['Fails?', failure, 'Works?', 'Recovered.']);
});

test('a request to customize a screen prints that screens can no longer be customized, without a model call', async () => {
  const store = new Store(tempProject());
  const llm = new FakeLlm();
  const app = createApp({ store, llm, github: undefined, lookup: anyProgram });
  await app.runtime.dispatch({ name: 'chat.context', context: { tab: 'Screens' } });
  const out = sink();
  const err = sink();
  // With an origin, as in a running workspace.
  assert.equal(await store.withOrigin('cli', () => sendOnce(localChat(app), 'hide the help and add a column QA here', {}, out.stream, err.stream)), 0);
  assert.ok(out.text().includes(NO_CUSTOMIZE), out.text());
  assert.equal(err.text(), '');
  const named = sink();
  assert.equal(await store.withOrigin('cli', () => sendOnce(localChat(app), 'Customize the board: hide the iteration row', {}, named.stream, err.stream)), 0);
  assert.ok(named.text().includes(NO_CUSTOMIZE), named.text());
  assert.equal(llm.requests.length, 0);
});

test('a request for a screen prints that screens can no longer be made, without a model call or a step', async () => {
  const store = new Store(tempProject());
  const llm = new FakeLlm();
  const app = createApp({ store, llm, github: undefined, lookup: anyProgram });
  const out = sink();
  const err = sink();
  assert.equal(await store.withOrigin('cli', () => sendOnce(localChat(app), 'Show me a dashboard', {}, out.stream, err.stream)), 0);
  assert.ok(out.text().includes(NO_SCREENS), out.text());
  assert.equal(err.text(), '');
  assert.equal(llm.requests.length, 0);
  assert.deepEqual(store.steps(), []);
});

test('the loop started fresh prints no earlier message and talks in a new conversation', async () => {
  const { store, client } = local();
  store.addChatMessage(message('user', 'Old question'));
  const old = store.currentChat;
  const out = sink();
  const code = await runChatLoop(client, lines(), out.stream, sink().stream, { fresh: true });
  assert.equal(code, 0);
  assert.ok(!out.text().includes('Old question'), out.text());
  assert.ok(out.text().includes(NEW_CONVERSATION));
  assert.notEqual(store.currentChat, old);
  assert.deepEqual(store.chatMessages(), []);
});
