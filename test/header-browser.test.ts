import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_ASK_SCREENS } from '../src/agents/chat.ts';
import { GENERATED_PREFIX } from '../src/agents/dashboard.ts';
import { Store } from '../src/core/store.ts';
import { CONNECTION_LOST } from '../web/failures.js';
import { CHAT, drawnAgain, markApp, open, serve, skip, withBrowser } from './browser.ts';
import type { Tab } from './browser.ts';
import { FakeGitHub, FakeLlm, tempProject, until } from './helpers.ts';

// The header, the status line and the Ask box (web/header.js).

const control = (key: string): string => `document.querySelector('#app .app-header [data-key="${key}|"]')`;
const FIELD = control('ask_prompt');
const ASK = control('ask_button');
const STATUS = `document.querySelector('#app [data-place="app|status_text|"]')?.textContent`;
/** The message next to the control. */
const besides = (key: string, text: string): string => `${control(key)}?.nextElementSibling?.textContent.includes(${JSON.stringify(text)})`;
/** Presses the control once it is there and enabled. */
const press = (tab: Tab, key: string): Promise<unknown> => tab.wait(`(() => { const node = ${control(key)}; if (!node || node.disabled) return false; node.click(); return true; })()`, 10_000);
/** Types into the Ask box as a person does: a real click, then the text. */
async function type(tab: Tab, value: string): Promise<void> {
  await tab.wait(FIELD);
  await tab.clickAt(FIELD);
  await tab.wait(`document.activeElement === ${FIELD}`);
  await tab.run(`(() => { const field = ${FIELD}; field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input')); })()`);
}
const answer = (more: Record<string, unknown>) => ({ lookups: [], proposals: [], screenOnly: false, openScreen: '', operations: [], ...more });
const chatButton = (label: string): string => `[...(${CHAT}?.querySelectorAll('button') ?? [])].find((node) => node.textContent === ${JSON.stringify(label)})`;
const pressInChat = (tab: Tab, label: string): Promise<unknown> => tab.wait(`(() => { const node = ${chatButton(label)}; if (!node || node.disabled) return false; node.click(); return true; })()`, 10_000);

test('the header shows its state, syncs, switches automatic sync and follows another process', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login' });
  const server = await serve(dir, 0, undefined, { github: new FakeGitHub() });
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await tab.wait(`${control('auto_sync')}?.textContent === 'Automatic sync: on'`, 10_000);
    await tab.wait(`document.querySelector('#app .app-header h2')?.textContent === 'agent-mut'`);
    await tab.wait(`document.querySelector('#app .app-header .text-caption')?.textContent.includes('owner/project')`);
    assert.deepEqual(
      await tab.run(`[...document.querySelectorAll('#app .app-header button')].map((node) => node.textContent)`),
      ['Automatic sync: on', 'Sync with GitHub', 'Chat', 'Settings', 'Health', 'Langfuse', 'Ask'],
    );
    // One header only: the server's copy is not drawn.
    assert.equal(await tab.run(`[...document.querySelectorAll('#app button')].filter((node) => node.textContent === 'Sync with GitHub').length`), 1);

    await press(tab, 'sync_button');
    await until(() => new Store(dir).getSpec(id)?.issue !== undefined, { timeoutMs: 10_000 });
    await tab.wait(`!['', 'Ready.'].includes(${STATUS}) && !${STATUS}.startsWith('Syncing')`, 10_000);

    await press(tab, 'auto_sync');
    await tab.wait(`${control('auto_sync')}.textContent === 'Automatic sync: off'`, 10_000);
    assert.equal(new Store(dir).autoSync, false);
    await tab.wait(`${STATUS}.startsWith('Automatic sync is off.')`, 10_000);
    new Store(dir).setAutoSync(true);
    await tab.wait(`${control('auto_sync')}.textContent === 'Automatic sync: on'`, 10_000);

    await press(tab, 'chat_button');
    await tab.wait(CHAT);
    assert.deepEqual(tab.errors, []);
  });
});

test('a refused Sync says why next to its button', { skip, timeout: 60_000 }, async () => {
  const server = await serve(tempProject());
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await press(tab, 'sync_button');
    await tab.wait(besides('sync_button', 'No GitHub repository was found'), 10_000);
  });
});

test('the Ask box answers in the chat, and a proposal is confirmed or dismissed there', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const llm = new FakeLlm([
    answer({ reply: 'One spec proposed.', operations: [{ op: 'createSpec', title: 'Export data' }] }),
    answer({ reply: 'Another one.', operations: [{ op: 'createSpec', title: 'Import data' }] }),
  ]);
  const server = await serve(dir, 0, llm);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    await type(tab, 'Add an export spec.');
    await tab.press('Enter');
    await tab.wait(`${CHAT}?.textContent.includes('One spec proposed.')`, 10_000);
    await tab.wait(`${FIELD}.value === ''`);
    assert.equal(new Store(dir).specs().length, 0);
    await pressInChat(tab, 'Apply');
    await until(() => new Store(dir).specs().some((spec) => spec.title === 'Export data'), { timeoutMs: 10_000 });

    await type(tab, 'And an import spec.');
    await press(tab, 'ask_button');
    await tab.wait(`${CHAT}?.textContent.includes('Another one.')`, 10_000);
    await pressInChat(tab, 'Dismiss');
    await until(() => new Store(dir).chatMessages().at(-1)?.proposals?.[0]?.state === 'dismissed', { timeoutMs: 10_000 });
    assert.deepEqual(new Store(dir).specs().map((spec) => spec.title), ['Export data']);
    assert.deepEqual([...tab.errors, ...other.errors], []);
  });
});

test('a request that only a screen could meet shows the standard wording and stores no screen', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const llm = new FakeLlm([answer({ reply: '', screenOnly: true }), answer({ reply: 'Here.', screen: { title: 'Specs', components: [{ id: 'root', component: 'Text', text: 'A screen' }] } })]);
  const server = await serve(dir, 0, llm);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const said = `(${CHAT}?.textContent.split(${JSON.stringify(NO_ASK_SCREENS)}).length ?? 1) - 1`;
    for (const times of [1, 2]) {
      await type(tab, 'Show me a dashboard.');
      await press(tab, 'ask_button');
      await tab.wait(`${said} === ${times}`, 10_000);
    }
    assert.equal(server.app.surfaces.ids().some((id) => id.startsWith(GENERATED_PREFIX)), false);
    assert.equal(new Store(dir).chatMessages().some((message) => message.screen !== undefined), false);
  });
});

test('what is typed in the Ask box survives a redraw and a restart, and stays when it is not taken', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    await type(tab, 'half a thought');
    // A change from outside draws the app and its header again.
    new Store(dir).createSpec({ title: 'From outside' });
    await tab.wait(`document.querySelector('.board-host')?.textContent.includes('From outside')`, 10_000);
    assert.equal(await tab.run(`document.activeElement === ${FIELD}`), true);
    assert.equal(await tab.run(`${FIELD}.value`), 'half a thought');

    await markApp(tab);
    await server.stop();
    server = await serve(dir, server.port);
    await drawnAgain(tab);
    await tab.wait(`${FIELD}?.value === 'half a thought'`, 10_000);

    // Refused: the message is too long.
    const long = 'x'.repeat(4001);
    await type(tab, long);
    await press(tab, 'ask_button');
    await tab.wait(besides('ask_button', 'longer than 4,000 characters'), 10_000);
    assert.equal(await tab.run(`${FIELD}.value.length`), 4001);
    assert.equal(await tab.run(`${ASK}.disabled`), false);

    // Not accepted: the server cannot be reached.
    await type(tab, 'still here');
    await server.stop();
    await press(tab, 'ask_button');
    await tab.wait(`[...document.querySelectorAll('.failure-note span')].some((node) => node.textContent === ${JSON.stringify(CONNECTION_LOST)})`, 10_000);
    assert.equal(await tab.run(`${FIELD}.value`), 'still here');
    assert.equal(await tab.run(`${ASK}.disabled`), false);
    server = await serve(dir, server.port);
  });
});
