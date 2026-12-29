import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { NO_CUSTOMIZE, NO_SCREENS, isCustomizeRequest, isScreenRequest } from '../src/agents/chat.ts';
import { APP_SURFACE, CHAT_SURFACE, GENERATED_PREFIX, chatComponents } from '../src/agents/dashboard.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { formatConversations } from '../src/cli/chat.ts';
import { FakeLlm, NoModelLlm, settle, tempProject, workspace } from './helpers.ts';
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
const chatShowing = { reply: 'The table lists the specs.', lookups: [], proposals: [], screen: { title: 'Specs', components: table } };

type Panel = {
  messages: Array<{ plain: string; markdown: string; about: string; save: Array<{ message: number }>; opened: Array<{ id: string; label: string; note: string }> }>;
  context: Array<{ label: string }>;
  saveAs: Array<{ message: number }>;
  screens: Array<{ id: string; label: string }>;
  history: { rows: Array<{ id: string; label: string; delete: unknown[]; confirm: Array<{ id: string; text: string }> }>; empty: string };
};
const panelOf = (surfaces: Surfaces): Panel => (surfaces.data(CHAT_SURFACE) as { chat: Panel }).chat;
const viewOf = (surfaces: Surfaces, id: string) => surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === id)!;
const generatedOf = (surfaces: Surfaces): string[] => surfaces.ids().filter((id) => id.startsWith(GENERATED_PREFIX));
const screensOf = (surfaces: Surfaces) => (surfaces.data(APP_SURFACE) as { screens: { rows: Array<{ name: string }> } }).screens;
const appOf = (surfaces: Surfaces): Component[] => viewOf(surfaces, APP_SURFACE).components;
const user = (text: string, time: string) => ({ role: 'user' as const, text, time });

function savedScreens(names: string[]): { dir: string; ids: string[] } {
  const dir = tempProject();
  const views = new ViewStore(viewsDir(join(dir, '.agent-mut')));
  return { dir, ids: names.map((name) => views.save({ name, source: 'chat', components: table }).id) };
}

test('the components of the chat panel still pass the catalog', () => {
  assert.deepEqual(validateComponents(chatComponents(), { requireRoot: true }), []);
});

// Screens in the conversation

test('an answer with a screen has Open screen and Save screen; Save asks for a name, saves without opening a second screen and adds it to the Screens tab', async () => {
  const { store, surfaces, dashboard, act } = space({ llm: new FakeLlm([chatShowing]) });
  await act('chat.open');
  await act('chat.send', { text: 'Show the specs' });
  assert.equal(generatedOf(surfaces).length, 1);
  assert.deepEqual(panelOf(surfaces).messages[1]!.save, [{ message: 1 }]);
  assert.deepEqual(panelOf(surfaces).messages[0]!.save, []);
  const markdown = written({ store, dashboard }, CHAT_SURFACE, { actions: true });
  assert.ok(markdown.includes('Open screen: Specs'), markdown);
  assert.ok(markdown.includes('Save screen'), markdown);

  // Pressing Save screen asks for a name; nothing is saved yet.
  await act('chat.saveScreen', { message: 1 });
  assert.deepEqual(panelOf(surfaces).saveAs, [{ message: 1 }]);
  assert.deepEqual(screensOf(surfaces).rows, []);
  // A refused name keeps the prompt.
  await act('chat.saveScreen', { message: 1, name: '' });
  assert.deepEqual(panelOf(surfaces).saveAs, [{ message: 1 }]);
  await act('chat.saveScreen', { message: 1, name: 'Specs table' });
  assert.deepEqual(screensOf(surfaces).rows.map((row) => row.name), ['Specs table']);
  assert.deepEqual(panelOf(surfaces).saveAs, []);
  // The screen was not opened to be saved.
  assert.equal(generatedOf(surfaces).length, 1);
  assert.deepEqual(panelOf(surfaces).screens.map((screen) => screen.label), ['Specs table']);
});

test('a saved-screen suggestion opens the screen with zero model calls; at most three, the most recently used first; none when nothing is saved', async () => {
  const empty = space({ llm: new NoModelLlm() });
  await empty.act('chat.open');
  assert.deepEqual(panelOf(empty.surfaces).screens, []);

  const { dir, ids } = savedScreens(['A', 'B', 'C', 'D']);
  const llm = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, dashboard, act } = space({ dir, llm });
  await act('chat.open');
  assert.equal(panelOf(surfaces).screens.length, 3);
  const a = ids[0]!;
  await act('screens.open', { id: a });
  assert.equal(generatedOf(surfaces).length, 1);
  assert.equal(panelOf(surfaces).screens[0]!.id, a);
  assert.equal(panelOf(surfaces).screens.length, 3);
  assert.equal(llm.calls, 0);
  // The button of the panel is that action.
  const markdown = written({ store, dashboard }, CHAT_SURFACE, { actions: true });
  assert.ok(markdown.includes(`screens.open ${JSON.stringify({ id: a })}`), markdown);
});

test('an answer that opened a saved screen shows Open "<name>" and says it is a saved screen, also after a restart', async () => {
  const { dir, ids } = savedScreens(['Specs table']);
  const llm = new FakeLlm([{ reply: 'Here it is.', lookups: [], proposals: [], screen: { title: '', components: [] }, openScreen: 'Specs table' }]);
  const { surfaces, store, dashboard, act } = space({ dir, llm });
  await act('chat.open');
  await act('chat.send', { text: 'show the specs table' });
  assert.deepEqual(panelOf(surfaces).messages[1]!.opened, [{ id: ids[0], label: 'Open "Specs table"', note: 'This is a saved screen.' }]);
  assert.deepEqual(panelOf(surfaces).messages[1]!.save, []);
  const markdown = written({ store, dashboard }, CHAT_SURFACE, { actions: true });
  assert.ok(markdown.includes('Open "Specs table"') && markdown.includes('This is a saved screen.'), markdown);
  assert.deepEqual(new Store(store.projectDir).chatMessages()[1]!.opened, { id: ids[0], name: 'Specs table' });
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
    const { dir } = savedScreens(['Specs']);
    const llm = new NoModelLlm(() => assert.fail('the model was called'));
    const { store, surfaces, runtime } = space({ dir, llm });
    await runtime.dispatch({ name: 'chat.context', context: { tab: 'Screens' } });
    for (const text of requests) {
      const context: Record<string, string> = askBox ? { text, from: 'header' } : { text };
      await runtime.dispatch({ name: 'chat.send', context, host: askBox });
      await settle();
      const [asked, answer] = store.chatMessages().slice(-2);
      assert.equal(asked!.text, text);
      assert.equal(asked!.textOnly, askBox ? true : undefined, text);
      assert.equal(answer!.text, 'Screens can no longer be customized. Nothing was changed.', text);
    }
    assert.equal(store.chatMessages().length, requests.length * 2);
    assert.equal(customizing(surfaces), false);
    assert.equal(existsSync(join(dir, '.agent-mut', 'views', 'custom')), false);
  }
});

test('a request to customize on any tab is answered the same way, also with no tab in view', async () => {
  for (const tab of [undefined, 'Board', 'Dependencies', 'Archived', 'Flow', 'Agents', 'Activity', 'Steps', 'Insights', 'Files', 'Screens']) {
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

test('no tab of the app surface and no open saved screen has a Customize control', async () => {
  const { dir, ids } = savedScreens(['Specs']);
  const { surfaces, store, act } = space({ dir });
  await act('screens.open', { id: ids[0]! });
  await act('spec.open', { id: store.createSpec({ title: 'Login' }).id });
  const views = surfacesOf(surfaces.snapshot());
  assert.ok(views.length >= 3, views.map((view) => view.surfaceId).join());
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
  assert.deepEqual([question!.about, question!.save, answer!.opened], ['', [], []]);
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
