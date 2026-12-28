import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GENERATED_PREFIX } from '../src/agents/dashboard.ts';
import { Store } from '../src/core/store.ts';
import { SCREEN_ONLY } from '../web/chat-view.js';
import { CHAT, FIELD, open, serve, skip, withBrowser } from './browser.ts';
import type { Tab } from './browser.ts';
import { FakeLlm, tempProject, until } from './helpers.ts';

// The chat of the panel host (web/chat-input.js), docked and modal. A restart under an open chat, at 800 px and 1200 px,
// is in test/restart-browser.test.ts.

const control = (key: string): string => `${CHAT}?.querySelector('[data-key="${key}"]')`;
/** The Apply or Dismiss of the `at`th open proposal of the conversation. */
const offered = (kind: 'apply' | 'dismiss', at: number): string => `${CHAT}?.querySelectorAll('[data-key^="chat_${kind}_"]')[${at}]`;
const proposals = `(${CHAT}?.querySelectorAll('[data-key^="chat_apply_"]').length ?? 0)`;
const has = (text: string): string => `${CHAT}?.textContent.includes(${JSON.stringify(text)})`;
const spec = `document.querySelector('[data-surface-type="spec"]')`;
/** True once the element is there, enabled, and in the same place over two frames: what is drawn can be pressed. */
const still = (element: string): string => `(async () => {
  const place = () => {
    const node = ${element};
    if (!node || node.disabled || node.hidden) return '';
    node.scrollIntoView({ block: 'nearest' });
    const box = node.getBoundingClientRect();
    return box.width ? box.x + ',' + box.y : '';
  };
  const before = place();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return before !== '' && place() === before;
})()`;
const press = async (tab: Tab, element: string): Promise<void> => {
  await tab.wait(still(element), 10_000);
  await tab.clickAt(element);
};
/** What the failure next to the element says; empty without one. */
const beside = (element: string): string => `(${element}?.nextElementSibling?.matches('.failure-note') ? ${element}.nextElementSibling.textContent : '')`;
const notes = `document.querySelectorAll('.failure-note').length`;
const keyDown = (tab: Tab, key: string, more = ''): Promise<unknown> =>
  tab.run(`(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', bubbles: true, cancelable: true, ${more} }))`);

async function openTheChat(tab: Tab): Promise<void> {
  await press(tab, `document.querySelector('#app .app-header [data-key="chat_button|"]')`);
  await tab.wait(FIELD, 10_000);
}
/** Puts `text` in the message field as a person does: with a click, then the text. */
async function write(tab: Tab, text: string): Promise<void> {
  await press(tab, FIELD);
  await tab.wait(`document.activeElement === ${FIELD}`);
  await tab.run(`(() => { const field = ${FIELD}; field.value = ${JSON.stringify(text)}; field.setSelectionRange(field.value.length, field.value.length); field.dispatchEvent(new Event('input')); })()`);
}
async function say(tab: Tab, text: string): Promise<void> {
  await write(tab, text);
  await tab.press('Enter');
}
async function openCard(tab: Tab, id: string): Promise<void> {
  await press(tab, `document.querySelector('.board-host [data-card="${id}"]')`);
  await tab.wait(`${spec}?.querySelector('[data-key="spec_title|"]')`, 10_000);
}

const answer = (reply: string, more: Record<string, unknown> = {}) => ({ reply, lookups: [], proposals: [], screen: { title: '', components: [] }, openScreen: '', operations: [], ...more });
const creates = (title: string) => ({ op: 'createSpec', title });
const states = (dir: string): string[] => new Store(dir).chatMessages().flatMap((message) => (message.proposals ?? []).map((proposal) => proposal.state));
const asked = (dir: string) => new Store(dir).chatMessages().filter((message) => message.role === 'user');

test('a message is sent, its proposal applied, a failure shown, and an earlier conversation opened from History', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  // Only one answer is queued: the second call of the model fails.
  const server = await serve(dir, 0, new FakeLlm([answer('One spec proposed.', { operations: [creates('Export data')] })]));
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openTheChat(tab);
    await write(tab, 'Add an export spec.');
    await press(tab, control('chat_send|'));
    await tab.wait(`${has('One spec proposed.')} && ${FIELD}.value === ''`, 10_000);
    assert.equal(new Store(dir).specs().length, 0);

    await press(tab, offered('apply', 0));
    await until(() => new Store(dir).specs().some((one) => one.title === 'Export data'), { timeoutMs: 10_000 });
    await tab.wait(`${proposals} === 0`, 10_000);
    assert.deepEqual(states(dir), ['applied']);

    await say(tab, 'And another one.');
    await until(() => new Store(dir).chatMessages().at(-1)?.failed === true, { timeoutMs: 10_000 });
    const failed = new Store(dir).chatMessages().at(-1)!.text.split('.')[0]!;
    await tab.wait(`${has(failed)} && ${control('chat_retry|')}`, 10_000);

    const earlier = new Store(dir).currentChat!;
    await press(tab, control('chat_new|'));
    await tab.wait(`!${has('Add an export spec.')}`, 10_000);
    assert.notEqual(new Store(dir).currentChat, earlier);

    await press(tab, control('chat_history_button|'));
    await press(tab, control(`chat_reopen_${earlier}|`));
    await tab.wait(`${has('One spec proposed.')} && !${control(`chat_reopen_${earlier}|`)}`, 10_000);
    assert.equal(new Store(dir).currentChat, earlier);
    assert.deepEqual(tab.errors, []);
  });
});

test('Enter sends the message, and Shift+Enter adds a line', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const server = await serve(dir, 0, new FakeLlm([answer('Yes.')]));
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openTheChat(tab);
    await write(tab, 'first');
    await tab.press('Enter', { shift: true });
    await tab.wait(`${FIELD}.value === 'first\\n'`);
    assert.equal(asked(dir).length, 0);

    await tab.run(`(() => { const field = ${FIELD}; field.value += 'second'; field.dispatchEvent(new Event('input')); })()`);
    await tab.press('Enter');
    await tab.wait(`${has('Yes.')} && ${FIELD}.value === ''`, 10_000);
    assert.deepEqual(asked(dir).map((message) => message.text), ['first\nsecond']);
    assert.deepEqual(tab.errors, []);
  });
});

test('Dismiss stores the proposal as dismissed and creates nothing', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const server = await serve(dir, 0, new FakeLlm([answer('Two proposed.', { operations: [creates('Export data'), creates('Import data')] })]));
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openTheChat(tab);
    await say(tab, 'Two specs.');
    await tab.wait(`${proposals} === 2`, 10_000);
    await press(tab, offered('dismiss', 1));
    await tab.wait(`${proposals} === 1 && ${has('Dismissed')}`, 10_000);
    assert.deepEqual(states(dir), ['open', 'dismissed']);
    assert.equal(new Store(dir).specs().length, 0);
    assert.deepEqual(tab.errors, []);
  });
});

test('a refused Apply is explained beside the second proposal, in the window that asked only', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const gone = { op: 'updateSpec', id: 's999', title: 'Renamed' };
  const server = await serve(dir, 0, new FakeLlm([answer('Two changes.', { operations: [creates('Export data'), gone] })]));
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    await openTheChat(tab);
    await openTheChat(other);
    await say(tab, 'Change two things.');
    for (const window of [tab, other]) await window.wait(`${proposals} === 2`, 10_000);

    await press(tab, offered('apply', 1));
    await tab.wait(`${beside(offered('apply', 1))}.includes('spec')`, 10_000);
    assert.equal(await tab.run(beside(offered('apply', 0))), '');
    assert.equal(await tab.run(notes), 1);
    assert.equal(await other.run(notes), 0);
    assert.deepEqual(states(dir), ['open', 'open']);
    assert.equal(new Store(dir).specs().length, 0);
    assert.deepEqual([...tab.errors, ...other.errors], []);
  });
});

test('an answer with a screen shows its text or the standard wording, and no generated screen or Save as screen', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  const screen = { title: 'Specs', components: [{ id: 'root', component: 'Text', text: 'A generated screen' }] };
  const server = await serve(dir, 0, new FakeLlm([answer('Here is the table.', { screen }), answer('', { screen })]));
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const noScreen = async (): Promise<void> => {
      assert.equal(server.app.surfaces.ids().some((id) => id.startsWith(GENERATED_PREFIX)), false);
      assert.equal(await tab.run(`!!document.querySelector('[data-surface-type^="${GENERATED_PREFIX}"]')`), false);
      assert.equal(await tab.run(`document.body.textContent.includes('A generated screen')`), false);
      assert.equal(await tab.run(`[...document.querySelectorAll('button')].some((node) => /save (as )?screen|open screen/i.test(node.textContent))`), false);
    };
    await openTheChat(tab);
    await say(tab, 'Show the specs.');
    await tab.wait(has('Here is the table.'), 10_000);
    await noScreen();
    await say(tab, 'Only the screen.');
    await tab.wait(has(SCREEN_ONLY), 10_000);
    await noScreen();

    // The same of an earlier conversation.
    const earlier = new Store(dir).currentChat!;
    await press(tab, control('chat_new|'));
    await tab.wait(`!${has(SCREEN_ONLY)}`, 10_000);
    await press(tab, control('chat_history_button|'));
    await press(tab, control(`chat_reopen_${earlier}|`));
    await tab.wait(`${has(SCREEN_ONLY)} && ${has('Here is the table.')}`, 10_000);
    await noScreen();
    assert.deepEqual(tab.errors, []);
  });
});

test('a message that is not accepted stays in the field, and Send works again at once', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const server = await serve(dir, 0, new FakeLlm([answer('Yes.')]));
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openTheChat(tab);
    await write(tab, 'keep me');
    // The next chat message is answered with an error, and never reaches the app.
    await tab.run(`(() => { const real = window.fetch; window.fetch = (url, options) => { if (!String(options?.body).includes('"chat.send"')) return real(url, options); window.fetch = real; return Promise.resolve(new Response('{}', { status: 500 })); }; })()`);
    await press(tab, control('chat_send|'));
    await tab.wait(`${beside(control('chat_send|'))} !== ''`, 10_000);
    assert.equal(await tab.run(`${FIELD}.value`), 'keep me');
    assert.equal(asked(dir).length, 0);

    await press(tab, control('chat_send|'));
    await tab.wait(`${has('Yes.')} && ${FIELD}.value === ''`, 10_000);
    assert.deepEqual(asked(dir).map((message) => message.text), ['keep me']);
  });
});

test('two windows with two specs each show their own spec in About and send it', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const [one, two] = ['One', 'Two'].map((title) => store.createSpec({ title }).id) as [string, string];
  const llm = new FakeLlm([answer('First answer.'), answer('Second answer.')]);
  const server = await serve(dir, 0, llm);
  await withBrowser([server.stop], async (browser) => {
    // Narrow: the chat is a modal, and Ctrl+K puts it over the spec panel.
    const tab = await open(browser, server.url, 800);
    const other = await open(browser, server.url, 800);
    for (const [window, id] of [[tab, one], [other, two]] as const) {
      await openCard(window, id);
      await keyDown(window, 'k', 'ctrlKey: true');
      await window.wait(FIELD, 10_000);
    }
    await tab.wait(has(`About: ${one} One`), 10_000);
    await other.wait(has(`About: ${two} Two`), 10_000);
    await say(tab, 'About mine?');
    await tab.wait(has('First answer.'), 10_000);
    await say(other, 'And mine?');
    await other.wait(has('Second answer.'), 10_000);
    assert.deepEqual(asked(dir).map((message) => message.about?.spec?.id), [one, two]);
    assert.ok(llm.requests[0]!.prompt.includes(`"spec":{"id":"${one}"`));
    assert.ok(llm.requests[1]!.prompt.includes(`"spec":{"id":"${two}"`));
    assert.deepEqual([...tab.errors, ...other.errors], []);
  });
});

test('the Ask box sends the spec of its own window, also when another window opened a spec later', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const [one, two] = ['One', 'Two'].map((title) => store.createSpec({ title }).id) as [string, string];
  const server = await serve(dir, 0, new FakeLlm([answer('Asked.', { screenOnly: false })]));
  const { dashboard } = server.app.runtime.context;
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    await openCard(tab, one);
    await until(() => dashboard.editingSpec === one);
    await openCard(other, two);
    await until(() => dashboard.editingSpec === two);
    // By script: the spec panel covers the header.
    await tab.run(`(() => { const field = document.querySelector('#app .app-header [data-key="ask_prompt|"]'); field.value = 'What is this?'; field.dispatchEvent(new Event('input')); document.querySelector('#app .app-header [data-key="ask_button|"]').click(); })()`);
    await tab.wait(has('Asked.'), 10_000);
    assert.deepEqual(asked(dir).map((message) => message.about?.spec?.id), [one]);
    assert.deepEqual([...tab.errors, ...other.errors], []);
  });
});

test('the chat docks and opens as a window, keeps its width over a reload, and closes in both modes', { skip, timeout: 90_000 }, async () => {
  const server = await serve(tempProject());
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const handle = control('chat_resize|');
    const close = `${CHAT}?.querySelector('.panel-close')`;
    const docked = `${CHAT}?.parentElement.id === 'panels'`;
    const modal = `${CHAT}?.parentElement.classList.contains('modal-backdrop')`;
    const width = `[Number(${handle}.getAttribute('aria-valuenow')), Math.round(document.getElementById('panels').getBoundingClientRect().width)]`;
    await openTheChat(tab);
    await tab.wait(docked);
    assert.deepEqual(await tab.run(`[${control('chat_dock|')}.offsetParent === null, ${control('chat_window|')}.offsetParent !== null]`), [true, true]);

    await tab.wait(still(handle), 10_000);
    await tab.drag(handle, 700);
    await tab.wait(`${handle}.getAttribute('aria-valuenow') === '500'`);
    assert.deepEqual(await tab.run(width), [500, 500]);
    assert.equal(await tab.run(`document.activeElement === ${handle}`), true);
    for (const [key, expected] of [['ArrowLeft', 520], ['End', 800], ['Home', 300], ['ArrowRight', 300], ['ArrowLeft', 320]] as const) {
      await keyDown(tab, key);
      assert.deepEqual(await tab.run(width), [expected, expected], key);
    }

    await tab.run('window.marker = 1');
    await tab.navigate(server.url);
    await tab.wait(`window.marker === undefined && ${docked} && ${FIELD}`, 10_000);
    assert.deepEqual(await tab.run(width), [320, 320]);

    await press(tab, control('chat_window|'));
    await tab.wait(modal);
    assert.deepEqual(await tab.run(`[document.activeElement === ${control('chat_dock|')}, ${handle}.offsetParent === null]`), [true, true]);
    await press(tab, close);
    await tab.wait(`!${CHAT}`);

    await openTheChat(tab);
    await tab.wait(modal);
    await press(tab, control('chat_dock|'));
    await tab.wait(docked);
    await press(tab, close);
    await tab.wait(`!${CHAT}`);
    assert.deepEqual(tab.errors, []);
  });
});

test('the spec panel over the docked chat keeps Tab inside, takes Escape and returns the focus', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openTheChat(tab);
    await openCard(tab, id);
    for (let i = 0; i < 30; i++) {
      await keyDown(tab, 'Tab');
      assert.equal(await tab.run(`${spec}.contains(document.activeElement)`), true, `Tab ${i}`);
    }
    await keyDown(tab, 'Escape');
    assert.deepEqual(await tab.run(`[!!${spec}, !!${CHAT}, document.activeElement?.dataset.key]`), [false, true, `board_card|${id}`]);
    // The docked chat is no modal: Escape leaves it open.
    await write(tab, 'still here');
    await keyDown(tab, 'Escape');
    assert.deepEqual(await tab.run(`[!!${CHAT}, ${FIELD}.value]`), [true, 'still here']);
    assert.deepEqual(tab.errors, []);
  });
});
