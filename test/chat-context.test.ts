import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { CUSTOMIZE_WHICH, isCustomizeRequest } from '../src/agents/chat.ts';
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

test('"hide the help here" starts the Customize preview of the tab in view, with Save, Try again and Discard; nothing is stored', async () => {
  const dir = tempProject();
  const llm = new FakeLlm([{ changes: [{ op: 'hide', target: 'screens_intro' }] }]);
  const { surfaces, act } = space({ dir, llm });
  await act('chat.context', { tab: 'Screens' });
  await act('chat.send', { text: 'hide the help here' });
  assert.equal(llm.requests.length, 1);
  const ids = appOf(surfaces).map((component) => component.id);
  for (const id of ['sys_screens_customize_save', 'sys_screens_customize_retry', 'sys_screens_customize_discard']) assert.ok(ids.includes(id), id);
  const screens = appOf(surfaces).find((component) => component.id === 'screens_tab')!;
  assert.ok(!(screens.children as string[]).includes('screens_intro'));
  assert.match(new Store(dir).chatMessages()[1]!.text, /preview on the Screens screen/);
  assert.equal(existsSync(join(dir, '.agent-mut', 'views', 'custom', 'screens.json')), false);
  await act('screens.apply', { screen: 'screens' });
  assert.equal(existsSync(join(dir, '.agent-mut', 'views', 'custom', 'screens.json')), true);
});

test('a chat message that would customize the Board is refused: no model call, no preview, nothing stored', async () => {
  for (const text of ['hide the iteration row here', 'Customize this screen']) {
    const dir = tempProject();
    const llm = new NoModelLlm(() => assert.fail('the model was called'));
    const { store, surfaces, act } = space({ dir, llm });
    await act('chat.context', { tab: 'Board' });
    await act('chat.send', { text });
    const refusal = 'The request was refused. The Board can no longer be customized. Nothing was changed. Customize is being removed with A2UI (#449).';
    assert.equal(store.chatMessages()[1]!.text, refusal, text);
    assert.deepEqual(store.activity().map((line) => line.message).filter((line) => line === refusal), [refusal], text);
    assert.equal(appOf(surfaces).some((component) => /^sys_board_customize_(save|request)$/.test(component.id)), false, text);
    assert.equal(existsSync(join(dir, '.agent-mut', 'views', 'custom', 'board.json')), false, text);
  }
});

for (const [asked, title] of [
  ['Customize the chat', 'Chat'],
  ['Please customize the chat so that it hides the time here', 'Chat'],
  ['Customize the Settings panel', 'Settings'],
  ['customize the health panel', 'Health'],
  ['Customize Langfuse', 'Langfuse'],
  ['Please customize the run report.', 'Run report'],
  ['customise the trace tree dialog', 'Trace tree'],
  ['Customize the Health panel: hide the summary', 'Health'],
  ['customize the run report so that it hides the time here', 'Run report'],
  ['Customize spec panel', 'Spec'],
  ['Please customise the spec panel so that it hides the history here', 'Spec'],
  ['customize the spec editor', 'Spec'],
  ['Customize the spec dialog: history first', 'Spec'],
] as const) {
  test(`a chat message that would customize the ${title} panel is refused: no model call, nothing stored`, async () => {
    const dir = tempProject();
    const llm = new NoModelLlm(() => assert.fail('the model was called'));
    const { store, act } = space({ dir, llm });
    await act('chat.send', { text: asked });
    const refusal = `The request was refused. The ${title} panel can no longer be customized. Nothing was changed. Customize is being removed with A2UI (#449).`;
    assert.equal(store.chatMessages()[1]!.text, refusal);
    assert.deepEqual(store.activity().map((line) => line.message).filter((line) => line === refusal), [refusal]);
    assert.equal(existsSync(join(dir, '.agent-mut', 'views', 'custom')), false);
  });
}

test('a request that names a panel with more words after it starts no preview of the screen in view', async () => {
  const { dir } = savedScreens(['Specs']);
  const llm = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, act } = space({ dir, llm });
  await act('chat.context', { tab: 'Screens' });
  await act('chat.send', { text: 'Customize the Health panel: hide the summary' });
  assert.match(store.chatMessages()[1]!.text, /The Health panel can no longer be customized/);
  assert.equal(existsSync(join(dir, '.agent-mut', 'views', 'custom')), false);
});

test('a request to customize the spec panel from the Screens tab starts no preview', async () => {
  const { dir } = savedScreens(['Specs']);
  const llm = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, surfaces, act } = space({ dir, llm });
  await act('chat.context', { tab: 'Screens' });
  await act('chat.send', { text: 'Customize the spec panel: hide the history here' });
  assert.match(store.chatMessages()[1]!.text, /The Spec panel can no longer be customized/);
  assert.equal(appOf(surfaces).some((component) => component.id === 'sys_screens_customize_save' || component.id === 'sys_screens_customize_request'), false);
  assert.equal(existsSync(join(dir, '.agent-mut', 'views', 'custom')), false);
});

test('a chat message that would customize a tab the web app draws itself is refused the way it is for the Board', async () => {
  for (const title of ['Dependencies', 'Archived', 'Flow', 'Agents', 'Activity', 'Steps', 'Insights', 'Files']) {
    const dir = tempProject();
    const llm = new NoModelLlm(() => assert.fail('the model was called'));
    const { store, surfaces, act } = space({ dir, llm });
    const id = title.toLowerCase();
    await act('chat.context', { tab: title });
    await act('chat.send', { text: 'Customize this screen' });
    const refusal = `The request was refused. The ${title} tab can no longer be customized. Nothing was changed. Customize is being removed with A2UI (#449).`;
    assert.equal(store.chatMessages()[1]!.text, refusal, title);
    assert.deepEqual(store.activity().map((line) => line.message).filter((line) => line === refusal), [refusal], title);
    assert.equal(appOf(surfaces).some((component) => component.id === `sys_${id}_customize_save` || component.id === `sys_${id}_customize_request`), false, title);
    assert.equal(existsSync(join(dir, '.agent-mut', 'views', 'custom', `${id}.json`)), false, title);
  }
});

test('"show only specs with dependencies here" starts the Customize preview of the tab in view with the request text; nothing is stored', async () => {
  const { dir } = savedScreens(['Specs']);
  const view = { filter: { field: 'name', op: 'ne', value: 'Specs' } };
  const llm = new FakeLlm([{ changes: [{ op: 'data', target: 'screens_rows', prop: 'children', view }] }]);
  const { surfaces, act } = space({ dir, llm });
  await act('chat.context', { tab: 'Screens' });
  await act('chat.send', { text: 'show only specs with dependencies here' });
  assert.equal(llm.requests.length, 1);
  assert.match(JSON.stringify(llm.requests[0]), /show only specs with dependencies here/);
  assert.ok(appOf(surfaces).some((component) => component.id === 'sys_screens_customize_save'));
  assert.match(new Store(dir).chatMessages()[1]!.text, /preview on the Screens screen/);
  assert.equal(existsSync(join(dir, '.agent-mut', 'views', 'custom', 'screens.json')), false);
});

test('data phrasings that end with "here" are customize requests; questions and plain show requests are not', () => {
  for (const text of ['show only specs with dependencies here', 'Please sort the specs by cost here', 'filter the specs in Review here', 'show the 10 newest specs on this screen', 'list just the blocked specs here.']) assert.equal(isCustomizeRequest(text), true, text);
  for (const text of ['show me the specs', 'show the specs here', 'Which specs are shown only here?', 'sort of unclear?', 'show only specs with dependencies']) assert.equal(isCustomizeRequest(text), false, text);
});

test('a customize request with no screen or tab in view asks which screen, without a model call; ordinary questions are not customize requests', async () => {
  const llm = new NoModelLlm(() => assert.fail('the model was called'));
  const { store, act } = space({ llm });
  await act('chat.send', { text: 'customize this screen' });
  assert.equal(store.chatMessages()[1]!.text, CUSTOMIZE_WHICH);
  assert.equal(llm.calls, 0);
  for (const text of ['hide the iteration row here', 'Customize this screen', 'remove the Done column from this tab.']) assert.equal(isCustomizeRequest(text), true, text);
  for (const text of ['What is hidden here?', 'Which specs are blocked here?', 'Please summarise this screen', 'Hide nothing, what is blocked here?', 'move on']) assert.equal(isCustomizeRequest(text), false, text);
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
