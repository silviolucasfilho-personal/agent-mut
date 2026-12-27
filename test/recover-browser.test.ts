import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { STALE_PAGE, createApp } from '../src/server.ts';
import { CONNECTION_LOST, UNEXPECTED } from '../web/failures.js';
import { openBrowser, skip, sleep } from './browser.ts';
import { NoModelLlm, anyProgram, tempProject, until } from './helpers.ts';

// A page that stays open while the app is restarted, or while another project takes over its port, and two projects
// in one browser.

type Browser = Awaited<ReturnType<typeof openBrowser>>;
type Tab = Awaited<ReturnType<Browser['tab']>>;

const listen = (server: Server, port: number): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

/**
 * A port of this file's own, below the ones that `listen(0)` hands out: a port that is free while its app is restarted
 * never goes to a server of another test file, which the pages here would then send their requests to.
 */
async function listenOnOwnPort(server: Server): Promise<void> {
  for (;;) {
    try {
      return await listen(server, 20_000 + Math.floor(Math.random() * 10_000));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
}

const stop = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

/** An app for the project `dir`, on `port` (0: a free one of this file's). */
async function serve(dir: string, port = 0) {
  const app = createApp({ store: new Store(dir), llm: new NoModelLlm(), github: undefined, lookup: anyProgram });
  await (port === 0 ? listenOnOwnPort(app.server) : listen(app.server, port));
  const taken = (app.server.address() as { port: number }).port;
  return { app, port: taken, url: `http://localhost:${taken}/`, stop: () => stop(app.server) };
}

const CHAT = `document.querySelector('[data-surface-type="chat"]')`;
const FIELD = `document.querySelector('[data-key^="chat_input|"]')`;
const SELECTED = `document.querySelector('#app [role=tablist] [aria-selected=true]')?.textContent`;
const tabNamed = (title: string): string => `[...document.querySelector('#app [role=tablist]').children].find((tab) => tab.textContent === ${JSON.stringify(title)})`;
const note = (text: string): string => `[...document.querySelectorAll('.failure-note span')].some((node) => node.textContent === ${JSON.stringify(text)})`;

async function open(browser: Browser, url: string, width = 1200): Promise<Tab> {
  const tab = await browser.tab();
  await tab.resize(width);
  await tab.navigate(url);
  await tab.wait(`document.querySelector('#app [role=tablist]')`);
  return tab;
}

async function select(tab: Tab, title: string): Promise<void> {
  await tab.run(`${tabNamed(title)}.click()`);
  await tab.wait(`${SELECTED} === ${JSON.stringify(title)}`);
}

async function openChat(tab: Tab, draft: string): Promise<void> {
  await tab.run(`document.querySelector('[data-key="chat_button|"]').click()`);
  await tab.wait(FIELD);
  await tab.run(`(() => { const field = ${FIELD}; field.value = ${JSON.stringify(draft)}; field.dispatchEvent(new Event('input')); })()`);
}

const closeChat = (tab: Tab): Promise<unknown> => tab.run(`${CHAT}.querySelector('.panel-close').click()`);

/** A browser whose pages wait 500 ms for an answer, closed with the servers that `running` names at the end. */
async function withBrowser(running: Array<() => Promise<void>>, body: (browser: Browser) => Promise<void>): Promise<void> {
  const browser = await openBrowser('window.agentMutLimits = { answerMs: 500, retryMs: 100 };');
  try {
    await body(browser);
  } finally {
    browser.close();
    for (const end of running) await end();
  }
}

// The narrow window, where the chat is a modal over the tabs, comes first.
for (const width of [800, 1200]) {
  test(`after a restart an open page works again without a reload (${width} px)`, { skip, timeout: 60_000 }, async () => {
    const dir = tempProject();
    let server = await serve(dir);
    await withBrowser([() => server.stop()], async (browser) => {
      const tab = await open(browser, server.url, width);
      await select(tab, 'Flow');
      await openChat(tab, 'half a thought');
      await tab.run('window.marker = 1');

      await server.stop();
      server = await serve(dir, server.port);
      // The stream is tried again after a second; the page then rebuilds and opens its chat on the new server. What the
      // new stream sends is applied after that, and must leave the page where it was.
      await until(() => server.app.surfaces.has('chat'), { timeoutMs: 10_000 });
      await tab.wait(FIELD);
      await sleep(2000);

      assert.equal(await tab.run(SELECTED), 'Flow');
      assert.equal(await tab.run(`${FIELD}.value`), 'half a thought');
      assert.equal(server.app.surfaces.has('chat'), true, 'the chat is open on the new server');
      await closeChat(tab);
      await tab.wait(`!${CHAT}`);
      await until(() => !server.app.surfaces.has('chat'));
      for (const title of ['Board', 'Agents', 'Flow']) await select(tab, title);
      assert.equal(await tab.run('window.marker'), 1, 'not reloaded');
      assert.deepEqual(tab.errors, []);
    });
  });
}

test('a click before the stream is back is refused, and the page recovers', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    await server.stop();
    server = await serve(dir, server.port);
    await tab.run(`document.querySelector('[data-key="chat_button|"]').click()`);
    await tab.wait(note(STALE_PAGE));
    assert.equal(server.app.surfaces.has('chat'), false, 'nothing was done');
    await sleep(1500);
    await openChat(tab, 'again');
    assert.equal(server.app.surfaces.has('chat'), true);
  });
});

test('closing works with the server stopped, and the panel stays closed', { skip, timeout: 60_000 }, async () => {
  for (const width of [800, 1200]) {
    const dir = tempProject();
    let server = await serve(dir);
    await withBrowser([() => server.stop()], async (browser) => {
      const tab = await open(browser, server.url, width);
      await openChat(tab, 'kept');
      await server.stop();
      await closeChat(tab);
      assert.equal(await tab.run(`!${CHAT}`), true, 'at once');
      await tab.wait(note(CONNECTION_LOST));

      server = await serve(dir, server.port);
      await sleep(2000);
      assert.equal(await tab.run(`!${CHAT}`), true);
      assert.equal(server.app.surfaces.has('chat'), false);
      await tab.navigate(server.url);
      await tab.wait(`document.querySelector('#app [role=tablist]')`);
      await sleep(500);
      assert.equal(await tab.run(`!${CHAT}`), true);
      await openChat(tab, 'kept');
    });
  }
});

test('a server that does not answer is said, the page is kept, and it recovers when the server answers', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  let server = await serve(dir);
  const hung = createServer(() => {});
  await withBrowser([() => (hung.listening ? stop(hung) : server.stop())], async (browser) => {
    const tab = await open(browser, server.url);
    await openChat(tab, 'waiting');
    await tab.run('window.marker = 1');
    await server.stop();
    await listen(hung, server.port);
    await select(tab, 'Flow');
    await tab.wait(note(CONNECTION_LOST));
    await sleep(1500);
    assert.equal(await tab.run(`${FIELD}.value`), 'waiting');
    assert.equal(await tab.run('window.marker'), 1, 'not reloaded');

    await stop(hung);
    server = await serve(dir, server.port);
    await until(() => server.app.surfaces.has('chat'), { timeoutMs: 10_000 });
    assert.equal(await tab.run(SELECTED), 'Flow');
    assert.equal(await tab.run('window.marker'), 1);
  });
});

test('an update of a surface the page does not have is said', { skip, timeout: 60_000 }, async () => {
  const server = await serve(tempProject());
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    server.app.surfaces.emit('message', { version: '1.0', updateDataModel: { surfaceId: 'ghost', path: '/', value: {} } });
    await tab.wait(note(UNEXPECTED));
  });
});

test('another project on the same port gets nothing of the first one', { skip, timeout: 60_000 }, async () => {
  let server = await serve(tempProject());
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    await select(tab, 'Flow');
    await openChat(tab, 'of the first project');
    await tab.run('window.marker = 1');
    await server.stop();
    server = await serve(tempProject(), server.port);

    await tab.wait(`window.marker === undefined && ${SELECTED} === 'Board'`, 10_000);
    await sleep(500);
    assert.equal(await tab.run(`!${CHAT}`), true);
    assert.equal(server.app.surfaces.has('chat'), false);
    await tab.run(`document.querySelector('[data-key="chat_button|"]').click()`);
    await tab.wait(FIELD);
    assert.equal(await tab.run(`${FIELD}.value`), '');
  });
});

test('two projects in one browser keep their chat, tabs and panels apart', { skip, timeout: 60_000 }, async () => {
  const one = await serve(tempProject());
  const two = await serve(tempProject());
  await withBrowser([one.stop, two.stop], async (browser) => {
    const first = await open(browser, one.url);
    await openChat(first, 'of one');
    await select(first, 'Flow');
    const second = await open(browser, two.url);
    await select(second, 'Agents');
    // A second tab of each, opened after the first is connected: it reads the chat of its own project.
    const firstAgain = await open(browser, one.url);
    const secondAgain = await open(browser, two.url);
    await firstAgain.wait(`${FIELD}?.value === 'of one'`);
    await sleep(500);
    for (const tab of [second, secondAgain]) assert.equal(await tab.run(`!${CHAT}`), true);
    assert.equal(await first.run(SELECTED), 'Flow');
    assert.equal(await second.run(SELECTED), 'Agents');

    await openChat(second, 'of two');
    await closeChat(second);
    await sleep(500);
    assert.equal(await first.run(`${FIELD}.value`), 'of one');
    for (const tab of [first, firstAgain, second, secondAgain]) assert.deepEqual(tab.errors, []);
  });
});
