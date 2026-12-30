// A headless Chrome driven over its DevTools protocol, for the tests of what only a browser does. They are skipped
// without Chrome (AGENT_MUT_CHROME names another one) and inside the sandbox of the checks.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { Store } from '../src/core/store.ts';
import type { Llm } from '../src/agents/llm.ts';
import { createApp } from '../src/server.ts';
import { NoModelLlm, anyProgram, tempProject } from './helpers.ts';

const CHROME = [
  process.env.AGENT_MUT_CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((path) => path !== undefined && existsSync(path));
export const skip = process.env.AGENT_MUT_SANDBOX ? 'inside the sandbox of the checks' : CHROME ? false : 'Chrome is not installed';

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A new headless Chrome. `init` runs in every page before its own scripts. */
export async function openBrowser(init?: string) {
  const process_: ChildProcess = spawn(
    CHROME!,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${tempProject()}`,
      '--no-first-run',
      '--no-default-browser-check',
      // A tab behind another one draws and keeps time as the one in front.
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const endpoint = await new Promise<string>((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(`Chrome did not start: ${log}`)), 20_000);
    process_.stderr!.on('data', (chunk) => {
      log += String(chunk);
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (!found) return;
      clearTimeout(timer);
      resolve(found[1]!);
    });
    process_.on('error', reject);
  });
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', reject);
  });
  const waiting = new Map<number, (answer: { result?: any; error?: { message: string } }) => void>();
  /** The script errors of each tab, by its session. */
  const errors = new Map<string, string[]>();
  socket.addEventListener('message', (event) => {
    const answer = JSON.parse(String(event.data));
    if (answer.method === 'Runtime.exceptionThrown') errors.get(answer.sessionId)?.push(JSON.stringify(answer.params.exceptionDetails));
    if (answer.method === 'Runtime.consoleAPICalled' && answer.params.type === 'error') errors.get(answer.sessionId)?.push(JSON.stringify(answer.params.args));
    waiting.get(answer.id)?.(answer);
    waiting.delete(answer.id);
  });
  let count = 0;
  const send = (method: string, params: object = {}, sessionId?: string): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = ++count;
      waiting.set(id, (answer) => (answer.error ? reject(new Error(`${method}: ${answer.error.message}`)) : resolve(answer.result)));
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });

  async function tab() {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', newWindow: true });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const own: string[] = [];
    errors.set(sessionId, own);
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    if (init) await send('Page.addScriptToEvaluateOnNewDocument', { source: init }, sessionId);
    const run = async (expression: string): Promise<any> => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
    return {
      errors: own,
      run,
      /** A key as a person presses it: on a focused button, Enter and Space press it. */
      async press(key: 'Enter' | ' ', { shift = false } = {}) {
        const event = { ...(key === 'Enter' ? { key, code: 'Enter', windowsVirtualKeyCode: 13 } : { key, code: 'Space', windowsVirtualKeyCode: 32 }), modifiers: shift ? 8 : 0 };
        await send('Input.dispatchKeyEvent', { type: 'keyDown', text: key === 'Enter' ? '\r' : key, ...event }, sessionId);
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event }, sessionId);
      },
      /** A real click of the mouse in the middle of the element that `expression` gives. */
      async clickAt(expression: string) {
        const { x, y } = await run(`(() => { const node = ${expression}; node.scrollIntoView({ block: 'nearest' }); const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
        for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId);
      },
      /** A drag of the mouse from near the top of the element that `expression` gives to the column `toX`. */
      async drag(expression: string, toX: number) {
        const { x, y } = await run(`(() => { const box = ${expression}.getBoundingClientRect(); return { x: box.x + box.width / 2, y: Math.max(box.y, 0) + 20 }; })()`);
        const mouse = (type: string, at: number, buttons: number) => send('Input.dispatchMouseEvent', { type, x: at, y, button: 'left', buttons, clickCount: 1 }, sessionId);
        await mouse('mousePressed', x, 1);
        await mouse('mouseMoved', toX, 1);
        await mouse('mouseReleased', toX, 0);
      },
      navigate: (url: string) => send('Page.navigate', { url }, sessionId),
      resize: (width: number) => send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId),
      /** Waits until `expression` is truthy in the page, and returns its value. */
      async wait(expression: string, ms = 5000): Promise<any> {
        const end = Date.now() + ms;
        for (;;) {
          // A page that is reloading has no context to run in for a moment.
          const value = await run(expression).catch(() => undefined);
          if (value) return value;
          if (Date.now() > end) throw new Error(`not met in the page: ${expression}`);
          await sleep(25);
        }
      },
    };
  }

  return {
    tab,
    pages: async (): Promise<number> => (await send('Target.getTargets')).targetInfos.filter((target: { type: string }) => target.type === 'page').length,
    close() {
      socket.close();
      process_.kill();
    },
  };
}

// The app and its page, for the browser tests of restarts. Nothing here is newer than the page itself, so that
// test/restart-browser.test.ts also loads against an earlier app.

export type Browser = Awaited<ReturnType<typeof openBrowser>>;
export type Tab = Awaited<ReturnType<Browser['tab']>>;

export const listen = (server: Server, port: number): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

/**
 * A port below the ones that `listen(0)` hands out: a port that is free while its app is restarted never goes to a
 * server of another test file, which the pages here would then send their requests to.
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

export const stop = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

/** An app for the project `dir`, on `port` (0: a free one of `listenOnOwnPort`), with a model only when `llm` is one. */
export async function serve(dir: string, port = 0, llm: Llm = new NoModelLlm(), more: Partial<Parameters<typeof createApp>[0]> = {}) {
  const app = createApp({ store: new Store(dir), llm, github: undefined, lookup: anyProgram, ...more });
  await (port === 0 ? listenOnOwnPort(app.server) : listen(app.server, port));
  const taken = (app.server.address() as { port: number }).port;
  return { app, port: taken, url: `http://localhost:${taken}/`, stop: () => stop(app.server) };
}

export const CHAT = `document.querySelector('[data-surface-type="chat"]')`;
export const FIELD = `document.querySelector('[data-key^="chat_input|"]')`;
export const SELECTED = `document.querySelector('#app [role=tablist] [aria-selected=true]')?.textContent`;
const tabNamed = (title: string): string => `[...document.querySelector('#app [role=tablist]').children].find((tab) => tab.textContent === ${JSON.stringify(title)})`;

export async function open(browser: Browser, url: string, width = 1200): Promise<Tab> {
  const tab = await browser.tab();
  await tab.resize(width);
  await tab.navigate(url);
  await tab.wait(`document.querySelector('#app [role=tablist]')`);
  return tab;
}

export async function select(tab: Tab, title: string): Promise<void> {
  await tab.run(`${tabNamed(title)}.click()`);
  await tab.wait(`${SELECTED} === ${JSON.stringify(title)}`);
}

export async function openChat(tab: Tab, draft: string): Promise<void> {
  await tab.run(`document.querySelector('[data-key="chat_button|"]').click()`);
  await tab.wait(FIELD);
  await tab.run(`(() => { const field = ${FIELD}; field.value = ${JSON.stringify(draft)}; field.dispatchEvent(new Event('input')); })()`);
}

/** Presses Send in the chat, once it is there and enabled. */
export const sendChat = (tab: Tab): Promise<unknown> =>
  tab.wait(`(() => { const node = ${CHAT}?.querySelector('[data-key="chat_send|"]'); if (!node || node.disabled) return false; node.click(); return true; })()`, 10_000);

export const closeChat =(tab: Tab): Promise<unknown> => tab.run(`${CHAT}.querySelector('.panel-close').click()`);

/** Marks the app surface on screen, which a page that draws itself again replaces. */
export const markApp = (tab: Tab): Promise<unknown> => tab.run(`document.querySelector('#app .surface').dataset.old = '1'`);
export const drawnAgain = (tab: Tab): Promise<unknown> => tab.wait(`document.querySelector('#app .surface:not([data-old])')`, 10_000);

/**
 * A browser whose pages wait 500 ms for an answer, closed with the servers that `running` names at the end. `init` runs
 * in every page too.
 */
export async function withBrowser(running: Array<() => Promise<void>>, body: (browser: Browser) => Promise<void>, init = ''): Promise<void> {
  const browser = await openBrowser(`window.agentMutLimits = { answerMs: 500, retryMs: 100 };\n${init}`);
  try {
    await body(browser);
  } finally {
    browser.close();
    for (const end of running) await end();
  }
}
