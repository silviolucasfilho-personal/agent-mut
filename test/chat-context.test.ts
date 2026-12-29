import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { NO_CUSTOMIZE, NO_SCREENS, isCustomizeRequest, isScreenRequest } from '../src/agents/chat.ts';
import { isSavedScreenRequest, screenRefusal } from '../src/agents/no-customize.ts';
import { APP_SURFACE, CHAT_SURFACE, chatComponents } from '../src/agents/dashboard.ts';
import { Store } from '../src/core/store.ts';
import { formatConversations } from '../src/cli/chat.ts';
import { FakeLlm, NoModelLlm, settle, tempProject, workspace } from './helpers.ts';
import { SCREEN_NAME, writeSavedScreen } from './owner-files.ts';
import { written } from './written.ts';

/** A workspace whose `act` waits for the dashboard to flush, so that the panel's data is up to date after each action. */
function space(options: Parameters<typeof workspace>[0] = {}) {
  const w = workspace(options);
  return { ...w, act: async (name: string, context: Record<string, unknown> = {}) => { await w.act(name, context); await settle(); } };
}

// Step (d) of the chat: screens in the conversation, the context chip and the History list.

const table: Component[] = [
  { id: 'root', component: 'Column', children: ['heading'] },
  { id: 'heading', component: 'Text', text: 'In Review', variant: 'h3' },
];

type Panel = {
  messages: Array<{ plain: string; markdown: string; about: string }>;
  context: Array<{ label: string }>;
  history: { rows: Array<{ id: string; label: string; delete: unknown[]; confirm: Array<{ id: string; text: string }> }>; empty: string };
};
const panelOf = (surfaces: Surfaces): Panel => (surfaces.data(CHAT_SURFACE) as { chat: Panel }).chat;
const viewOf = (surfaces: Surfaces, id: string) => surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === id)!;
const generatedOf = (surfaces: Surfaces): string[] => surfaces.ids().filter((id) => id.startsWith('gen_'));
const appOf = (surfaces: Surfaces): Component[] => viewOf(surfaces, APP_SURFACE).components;
const user = (text: string, time: string) => ({ role: 'user' as const, text, time });

test('the components of the chat panel still pass the catalog', () => {
  assert.deepEqual(validateComponents(chatComponents(), { requireRoot: true }), []);
});

// Screens in the conversation

test('an old answer that had a screen shows only its text: no Open screen, no Save screen, nothing opened', async () => {
  const { store, surfaces, dashboard, act } = space();
  store.addChatMessage({ role: 'assistant', text: 'The table lists the specs.', time: new Date().toISOString(), screen: { title: 'Specs', components: table } });
  await act('chat.open');
  const markdown = written({ store, dashboard }, CHAT_SURFACE, { actions: true });
  assert.ok(markdown.includes('The table lists the specs.'), markdown);
  assert.doesNotMatch(markdown, /Open screen|Save screen|chat\.screen|chat\.saveScreen/);
  assert.deepEqual(generatedOf(surfaces), []);
});

test('an old answer that opened a saved screen shows only its text, and the chat offers no saved screen', async () => {
  const dir = tempProject();
  writeSavedScreen(join(dir, '.agent-mut'));
  const { surfaces, store, dashboard, act } = space({ dir, llm: new NoModelLlm() });
  const opened = { id: 'amber-otter-1', name: SCREEN_NAME };
  store.addChatMessage({ role: 'assistant', text: 'Here it is.', time: new Date().toISOString(), opened });
  await act('chat.open');
  const markdown = written({ store, dashboard }, CHAT_SURFACE, { actions: true });
  assert.ok(markdown.includes('Here it is.'), markdown);
  assert.doesNotMatch(markdown, /Amber otter|saved screen|screens\.open/);
  assert.deepEqual(generatedOf(surfaces), []);
  // The stored message is not rewritten.
  assert.deepEqual(new Store(store.projectDir).chatMessages()[0]!.opened, opened);
});

/** Whether the app surface shows anything of a customization in progress. */
const customizing = (surfaces: Surfaces): boolean => appOf(surfaces).some((component) => /_customize(_|$)/.test(component.id));

test('a request to customize, in the chat or the Ask box, is answered that nothing was changed: no model call, no control, nothing stored', async () => {
  const requests = [
    'Customize this screen',
    'hide the iteration row here',
    'show only specs with dependencies here',
    'Customize the chat',
    'Please customize the chat so that it hides the time here',
    'Customize the Settings panel',
    'customize the health panel',
    'Customize Langfuse',
    'Please customize the run report.',
    'customise the trace tree dialog',
    'Customize the Health panel: hide the summary',
    'customize the run report so that it hides the time here',
    'Customize spec panel',
    'Please customise the spec panel so that it hides the history here',
    'customize the spec editor',
    'Customize the spec dialog: history first',
  ];
  // The Ask box is a message of a browser window from the header.
  for (const askBox of [false, true]) {
    const dir = tempProject();
    writeSavedScreen(join(dir, '.agent-mut'));
    const llm = new NoModelLlm(() => assert.fail('the model was called'));
    const { store, surfaces, runtime } = space({ dir, llm });
    await runtime.dispatch({ name: 'chat.context', context: { tab: 'Files' } });
    for (const text of requests) {
      const context: Record<string, string> = askBox ? { text, from: 'header' } : { text };
      await runtime.dispatch({ name: 'chat.send', context, host: askBox });
      await settle();
      const [asked, answer] = store.chatMessages().slice(-2);
      assert.equal(asked!.text, text);
      assert.equal(answer!.text, 'Screens can no longer be customized. Nothing was changed.', text);
    }
    assert.equal(store.chatMessages().length, requests.length * 2);
    assert.equal(customizing(surfaces), false);
    assert.equal(existsSync(join(dir, '.agent-mut', 'views', 'custom')), false);
  }
});

test('a request to customize on any tab is answered the same way, also with no tab in view', async () => {
  for (const tab of [undefined, 'Board', 'Dependencies', 'Archived', 'Flow', 'Agents', 'Activity', 'Steps', 'Insights', 'Files']) {
    const llm = new NoModelLlm(() => assert.fail('the model was called'));
    const { store, surfaces, act } = space({ llm });
    if (tab) await act('chat.context', { tab });
    await act('chat.send', { text: 'Customize this screen' });
    assert.equal(store.chatMessages()[1]!.text, NO_CUSTOMIZE, tab);
    assert.equal(customizing(surfaces), false, tab);
  }
});

test('"customize" and a tab name, with or without more text, is refused by chat.send, the Ask box and assistant.prompt without a model call', async () => {
  const names = ['Board', 'Dependencies', 'Archived', 'Activity', 'Steps', 'Insights', 'Files', 'Flow', 'Agents', 'Screens'];
  const requests = names.flatMap((name) => [`customize ${name}`, `Please customise the ${name.toLowerCase()} tab`, `Customize the ${name} screen: hide the iteration row`]);
  requests.push('Customize the board: hide the iteration row');
  const llm = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, runtime, dashboard } = space({ llm });
  for (const text of requests) {
    for (const context of [{ text }, { text, from: 'header' }] as Array<Record<string, string>>) {
      await runtime.dispatch({ name: 'chat.send', context, host: context.from !== undefined });
      await settle();
      assert.equal(store.chatMessages().at(-1)!.text, NO_CUSTOMIZE, text);
    }
    dashboard.status('');
    await runtime.dispatch({ name: 'assistant.prompt', context: { prompt: text } });
    await settle();
    assert.equal((surfaces.data(APP_SURFACE) as { status: string }).status, NO_CUSTOMIZE, text);
  }
  assert.equal(llm.calls, 0);
  assert.equal(customizing(surfaces), false);
});

test('no prompt of the chat or the Ask box names Customize', async () => {
  const llm = new FakeLlm([{ reply: 'One.' }, { reply: 'Two.' }, { reply: 'Three.', operations: [] }]);
  const { runtime, act } = space({ llm });
  await act('chat.send', { text: 'What is blocked?' });
  await runtime.dispatch({ name: 'chat.send', context: { text: 'And now?', from: 'header' }, host: true });
  await settle();
  await act('assistant.prompt', { prompt: 'What is the flow?' });
  assert.equal(llm.requests.length, 3);
  for (const { system, prompt, schema } of llm.requests) assert.doesNotMatch([system, prompt, JSON.stringify(schema)].join('\n'), /customi[sz]/i);
});

test('no tab of the app surface and no open panel has a Customize control', async () => {
  const { surfaces, store, act } = space();
  await act('spec.open', { id: store.createSpec({ title: 'Login' }).id });
  const views = surfacesOf(surfaces.snapshot());
  assert.ok(views.length >= 2, views.map((view) => view.surfaceId).join());
  for (const view of views) assert.deepEqual(view.components.filter((component) => /_customize(_|$)/.test(component.id)), [], view.surfaceId);
});

test('data phrasings that end with "here" are customize requests; questions and plain show requests are not', () => {
  for (const text of ['show only specs with dependencies here', 'Please sort the specs by cost here', 'filter the specs in Review here', 'show the 10 newest specs on this screen', 'list just the blocked specs here.']) assert.equal(isCustomizeRequest(text), true, text);
  for (const text of ['show me the specs', 'show the specs here', 'Which specs are shown only here?', 'sort of unclear?', 'show only specs with dependencies']) assert.equal(isCustomizeRequest(text), false, text);
});

test('ordinary questions are not customize requests', () => {
  for (const text of ['hide the iteration row here', 'Customize this screen', 'remove the Done column from this tab.']) assert.equal(isCustomizeRequest(text), true, text);
  for (const text of ['What is hidden here?', 'Which specs are blocked here?', 'Please summarise this screen', 'Hide nothing, what is blocked here?', 'move on', 'customize the spec of the login']) assert.equal(isCustomizeRequest(text), false, text);
});

// Requests for a screen

test('a request for a screen, in the chat, the Ask box or assistant.prompt, gets the standard answer: no model call, no step, no screen', async () => {
  const llm = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, runtime, dashboard } = space({ llm });
  const spec = store.createSpec({ title: 'Login' });
  for (const text of ['Show me a dashboard.', 'Make a screen of the blocked specs', 'Can you show the specs as a screen?']) {
    for (const context of [{ text }, { text, from: 'header' }] as Array<Record<string, string>>) {
      await runtime.dispatch({ name: 'chat.send', context, host: context.from !== undefined });
      await settle();
      assert.equal(store.chatMessages().at(-1)!.text, 'Screens can no longer be made. Nothing was changed.', text);
    }
    dashboard.status('');
    await runtime.dispatch({ name: 'assistant.prompt', context: { prompt: text } });
    await settle();
    assert.equal((surfaces.data(APP_SURFACE) as { status: string }).status, NO_SCREENS, text);
  }
  assert.equal(llm.calls, 0);
  assert.deepEqual(store.steps(), []);
  assert.deepEqual(generatedOf(surfaces), []);
  assert.deepEqual(store.specs().map((one) => one.title), [spec.title]);
});

test('a request to open a saved screen is answered that its file is kept: no model call, nothing changed', async () => {
  const llm = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, runtime, dashboard } = space({ llm });
  const said = 'Saved screens can no longer be opened. Their files are kept on disk. Nothing was changed.';
  for (const text of ['open my saved screen', 'Can you show me the saved screens?', 'Please reopen the saved dashboard "Specs".']) {
    for (const context of [{ text }, { text, from: 'header' }] as Array<Record<string, string>>) {
      await runtime.dispatch({ name: 'chat.send', context, host: context.from !== undefined });
      await settle();
      assert.equal(store.chatMessages().at(-1)!.text, said, text);
    }
    dashboard.status('');
    await runtime.dispatch({ name: 'assistant.prompt', context: { prompt: text } });
    await settle();
    assert.equal((surfaces.data(APP_SURFACE) as { status: string }).status, said, text);
  }
  assert.equal(llm.calls, 0);
  assert.deepEqual(store.steps(), []);
  for (const text of ['Why were saved screens removed?', 'open the spec about saved screens', 'Where are my saved screens kept?']) assert.equal(isSavedScreenRequest(text), false, text);
});

test('every example of the Ask box can still be answered, and the three places show the same ones', () => {
  const places = ['web/header.js', 'src/agents/views/app.ts', 'src/markdown/interface.ts'];
  const examples = places.map((path) => /'e\.g\. ([^']+)'/.exec(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'))?.[1]);
  assert.equal(new Set(examples).size, 1, JSON.stringify(examples));
  const quoted = [...examples[0]!.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
  assert.equal(quoted.length, 2);
  for (const text of quoted) assert.equal(screenRefusal(text), undefined, text);
  // What `isScreenRequest` does not catch and only a screen could answer.
  for (const text of quoted) assert.doesNotMatch(text, /\b(table|screen|dashboard|chart)\b/i);
});

test('a message that only mentions a screen is not a request for one', () => {
  for (const text of ['show me a dashboard', 'Please draw another panel', 'give me a screen of the run costs', 'Build a dashboard.', 'list the specs as a dashboard']) assert.equal(isScreenRequest(text), true, text);
  for (const text of ['What is on this screen?', 'show the settings panel', 'Build a login screen', 'create a screen for the password reset', 'Why did a screen test fail?', 'Show the specs in Review as a table', 'I have an idea: a dashboard']) assert.equal(isScreenRequest(text), false, text);
});

// The chat knows where the user is

test('with spec #92 open, the message is sent with it and the chip says so; after Remove the next message has no context, and the chip is back after it', async () => {
  const llm = new FakeLlm([{ reply: 'About 92.' }, { reply: 'Which spec?' }, { reply: 'About 92 again.' }]);
  const { store, surfaces, act } = space({ llm });
  const spec = store.createSpec({ title: 'Chat screens', issue: 92 });
  await act('chat.open');
  await act('chat.context', { tab: 'Board' });
  assert.deepEqual(panelOf(surfaces).context, [{ label: 'About: Board' }]);
  await act('spec.open', { id: spec.id });
  assert.deepEqual(panelOf(surfaces).context, [{ label: 'About: #92 Chat screens' }]);

  await act('chat.send', { text: 'summarise this spec' });
  assert.ok(llm.requests[0]!.prompt.includes(`<context>\n{"tab":"Board","spec":{"id":"${spec.id}","title":"Chat screens","issue":92}}\n</context>`), llm.requests[0]!.prompt);
  assert.equal(panelOf(surfaces).messages[0]!.about, 'About: #92 Chat screens');
  assert.match(llm.requests[0]!.system, /ask which spec is meant/);

  await act('chat.removeContext');
  assert.deepEqual(panelOf(surfaces).context, []);
  await act('chat.send', { text: 'summarise this spec' });
  assert.doesNotMatch(llm.requests[1]!.prompt, /<context>/);
  assert.equal(panelOf(surfaces).messages[2]!.about, '');
  // Only that message: the chip is back, and the next message has the context again.
  assert.deepEqual(panelOf(surfaces).context, [{ label: 'About: #92 Chat screens' }]);
  await act('chat.send', { text: 'and now?' });
  assert.match(llm.requests[2]!.prompt, /<context>/);
  // The context is kept with the message, so a restart shows it.
  assert.equal(new Store(store.projectDir).chatMessages()[0]!.about?.label, 'About: #92 Chat screens');
});

test('chat.context accepts only the names of tabs', async () => {
  const { surfaces, act } = space();
  await act('chat.open');
  await act('chat.context', { tab: 'Nowhere' });
  assert.deepEqual(panelOf(surfaces).context, []);
  await act('chat.context', { tab: 'Steps' });
  assert.deepEqual(panelOf(surfaces).context, [{ label: 'About: Steps' }]);
});

// Conversations

test('History lists the conversations newest first, reopens one after a restart so that it can be continued, and Delete asks first', async () => {
  const dir = tempProject();
  const first = new Store(dir);
  const olderId = first.newChat(new Date(Date.UTC(2026, 0, 1)));
  first.addChatMessage(user('first question', '2026-01-01T10:00:00.000Z'));
  first.addChatMessage({ role: 'assistant', text: 'first answer', time: '2026-01-01T10:00:01.000Z' });
  const newerId = first.newChat(new Date(Date.UTC(2026, 0, 2)));
  first.addChatMessage(user('second question', '2026-01-02T10:00:00.000Z'));

  // After a restart.
  const llm = new FakeLlm([{ reply: 'continued' }]);
  const { store, surfaces, act } = space({ dir, llm });
  assert.deepEqual(store.chatList().map((chat) => [chat.id, chat.first]), [[newerId, 'second question'], [olderId, 'first question']]);
  await act('chat.open');
  assert.deepEqual(panelOf(surfaces).history, { rows: [], empty: '' });
  await act('chat.history');
  const rows = panelOf(surfaces).history.rows;
  assert.deepEqual(rows.map((row) => row.id), [newerId, olderId]);
  assert.ok(rows[0]!.label.includes('second question') && rows[0]!.label.includes('(current)'));
  assert.ok(rows[1]!.label.includes('first question'));

  await act('chat.reopen', { id: olderId });
  assert.equal(store.currentChat, olderId);
  assert.deepEqual(panelOf(surfaces).messages.map((m) => m.plain || m.markdown), ['first question', 'first answer']);
  assert.deepEqual(panelOf(surfaces).history, { rows: [], empty: '' });
  await act('chat.send', { text: 'follow-up' });
  assert.equal(JSON.parse(readFileSync(join(dir, '.agent-mut', 'chats', `${olderId}.json`), 'utf8')).length, 4);
  assert.match(llm.requests[0]!.prompt, /first question/);

  // Delete: the first press only asks; Cancel keeps it; confirming deletes the file.
  await act('chat.history');
  await act('chat.delete', { id: newerId });
  assert.deepEqual(panelOf(surfaces).history.rows.find((row) => row.id === newerId)!.confirm.map((c) => c.id), [newerId]);
  assert.equal(existsSync(join(dir, '.agent-mut', 'chats', `${newerId}.json`)), true);
  await act('chat.keep');
  assert.deepEqual(panelOf(surfaces).history.rows.find((row) => row.id === newerId)!.confirm, []);
  await act('chat.delete', { id: newerId });
  await act('chat.delete', { id: newerId, confirm: true });
  assert.equal(existsSync(join(dir, '.agent-mut', 'chats', `${newerId}.json`)), false);
  assert.deepEqual(new Store(dir).chatList().map((chat) => chat.id), [olderId]);
  assert.deepEqual(panelOf(surfaces).history.rows.map((row) => row.id), [olderId]);
});

test('deleting the current conversation empties the chat, and the next message starts a new one; an unknown id is refused', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  const id = seed.newChat(new Date(Date.UTC(2026, 0, 1)));
  seed.addChatMessage(user('hello', '2026-01-01T10:00:00.000Z'));
  const { store, surfaces, act } = space({ dir, llm: new FakeLlm([{ reply: 'ok' }]) });
  await act('chat.open');
  await act('chat.delete', { id: 'nope' });
  assert.match((surfaces.data(APP_SURFACE) as { status: string }).status, /no longer exists/);
  await act('chat.delete', { id, confirm: true });
  assert.deepEqual(store.chatMessages(), []);
  assert.equal(store.currentChat, undefined);
  assert.equal(new Store(dir).currentChat, undefined);
  await act('chat.send', { text: 'again' });
  assert.notEqual(store.currentChat, id);
  assert.equal(store.chatMessages().length, 2);
});

test('a conversation stored before this change (no about, opened or screen fields) reopens and can be continued', async () => {
  const dir = tempProject();
  const seed = new Store(dir);
  mkdirSync(join(dir, '.agent-mut', 'chats'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-mut', 'chats', '20250101-000000.json'),
    JSON.stringify([{ role: 'user', text: 'old question', time: '2025-01-01T00:00:00.000Z' }, { role: 'assistant', text: 'old answer', time: '2025-01-01T00:00:01.000Z', read: ['flow'] }]),
  );
  assert.deepEqual(seed.chatList().map((chat) => chat.id), ['20250101-000000']);
  const { store, surfaces, act } = space({ dir, llm: new FakeLlm([{ reply: 'still here' }]) });
  await act('chat.open');
  await act('chat.reopen', { id: '20250101-000000' });
  const [question, answer] = panelOf(surfaces).messages;
  assert.deepEqual([question!.about, answer!.markdown], ['', 'old answer']);
  await act('chat.send', { text: 'more' });
  assert.equal(store.chatMessages().length, 4);
  await settle();
});

test('agent-mut chat prints the History list as text', async () => {
  assert.equal(formatConversations([]), 'No earlier conversations.');
  const text = formatConversations([{ id: '20260102-000000', first: 'second question', time: '2026-01-02T10:00:00.000Z' }]);
  assert.ok(text.includes('2026-01-02 10:00  second question'), text);
  assert.ok(text.includes(`chat.reopen '{"id":"20260102-000000"}'`) && text.includes('chat.delete'), text);
});
