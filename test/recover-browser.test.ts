import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { Json } from '../src/a2ui/protocol.ts';
import { Store } from '../src/core/store.ts';
import { STALE_PAGE } from '../src/server.ts';
import { CONNECTION_LOST, UNEXPECTED } from '../web/failures.js';
import { CHAT, FIELD, SELECTED, closeChat, drawnAgain, listen, markApp, open, openChat, select, sendChat, serve, skip, sleep, stop, withBrowser } from './browser.ts';
import type { Tab } from './browser.ts';
import { FakeLlm, tempProject, until } from './helpers.ts';

// What a page does when a request is refused, slow or unanswered, when another project takes over its port, and two
// projects in one browser. A restart under an open page is in test/restart-browser.test.ts.

const note = (text: string): string => `[...document.querySelectorAll('.failure-note span')].some((node) => node.textContent === ${JSON.stringify(text)})`;

/**
 * Puts `handle(real, url, options, action)` in the place of the page's `fetch`; `action` is the action that the request
 * posts, if any. The actions posted are kept in `window.posted`. A reload of the page takes it away.
 */
const wrapFetch = (tab: Tab, handle: string): Promise<unknown> =>
  tab.run(`(() => {
    const real = window.fetch.bind(window);
    window.posted = [];
    window.fetch = (url, options) => {
      const action = url === '/a2ui/message' ? JSON.parse(options.body).action : undefined;
      if (action) window.posted.push(action);
      return (${handle})(real, url, options, action);
    };
  })()`);

/** The close of a panel is refused (another start id) or fails, as `window.mode` says. */
const BREAK_CLOSE = `(real, url, options, action) => {
  if (action?.name !== 'surface.close') return real(url, options);
  if (window.mode === 'fail') return Promise.reject(new TypeError('offline'));
  return real(url, { ...options, body: options.body.replace(action.startId, 'another') });
}`;

/** A panel that the server draws: closing it is sent to the server. */
const GENERATED = `document.querySelector('[data-surface-type="gen_test"]')`;
const generate = async (server: Awaited<ReturnType<typeof serve>>, tab: Tab): Promise<void> => {
  server.app.surfaces.create('gen_test', [{ id: 'root', component: 'Text', text: 'A screen' }]);
  await tab.wait(GENERATED);
};
const closeGenerated = (tab: Tab): Promise<unknown> => tab.run(`${GENERATED}.querySelector('.panel-close').click()`);
const chatSaid = (dir: string, text: string): boolean => new Store(dir).chatMessages().some((message) => message.text === text);

test('a click that waits for a pending close keeps the start id it was made in', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    await generate(server, tab);
    // The closes are held back, so that the click waits for them while the page recovers.
    await tab.run('window.agentMutLimits.answerMs = 20000');
    await wrapFetch(
      tab,
      `(real, url, options, action) => {
        if (action?.name !== 'surface.close' || window.released) return real(url, options);
        return new Promise((resolve, reject) => (window.held ??= []).push(() => real(url, options).then(resolve, reject)));
      }`,
    );
    await closeGenerated(tab);
    await tab.run(`document.querySelector('[data-key="health_button|"]').click()`);
    await markApp(tab);
    await server.stop();
    server = await serve(dir, server.port);
    await drawnAgain(tab);
    await tab.run('window.released = true; window.held.forEach((release) => release())');
    await tab.wait(`window.posted.some((action) => action.name === 'doctor.run')`);
    await sleep(1000);

    assert.equal(await tab.run(`window.posted.find((action) => action.name === 'doctor.run').startId === window.posted[0].startId`), true);
    assert.equal(server.app.surfaces.has('health'), false, 'nothing was done');
  });
});

test('a refused or failed close stays closed through recovery, a restart and a reload', { skip, timeout: 60_000 }, async () => {
  for (const mode of ['refuse', 'fail']) {
    const dir = tempProject();
    let server = await serve(dir);
    await withBrowser([() => server.stop()], async (browser) => {
      const tab = await open(browser, server.url);
      const reload = async (): Promise<void> => {
        await tab.run('window.marker = 1');
        await tab.navigate(server.url);
        await tab.wait(`window.marker === undefined && document.querySelector('#app [role=tablist]')`);
      };
      const closeThatIsNotTaken = async (): Promise<void> => {
        await generate(server, tab);
        await wrapFetch(tab, BREAK_CLOSE);
        await tab.run(`window.mode = ${JSON.stringify(mode)}`);
        await markApp(tab);
        await closeGenerated(tab);
        await drawnAgain(tab);
        await sleep(500);
        assert.equal(await tab.run(`!${GENERATED}`), true, `${mode}: closed after the recovery`);
        assert.equal(server.app.surfaces.has('gen_test'), true, `${mode}: the server has not closed it`);
      };

      // A reload while the server still has the panel: the close is sent again.
      await closeThatIsNotTaken();
      await reload();
      await until(() => !server.app.surfaces.has('gen_test'));
      assert.equal(await tab.run(`!${GENERATED}`), true);

      // A restart, then a reload.
      await closeThatIsNotTaken();
      await markApp(tab);
      await server.stop();
      server = await serve(dir, server.port);
      await drawnAgain(tab);
      await sleep(500);
      assert.equal(await tab.run(`!${GENERATED}`), true, `${mode}: closed after the restart`);
      await reload();
      await sleep(500);
      assert.equal(await tab.run(`!${GENERATED}`), true);
      assert.equal(server.app.surfaces.has('gen_test'), false);
      // It can be opened again.
      await generate(server, tab);
    });
  }
});

const press = (tab: Tab, id: string): Promise<unknown> => tab.run(`document.querySelector('[data-key="${id}|"]').click()`);
const ARCHIVE = `document.querySelector('[data-surface-type="archive"]')`;
const SPEC = `document.querySelector('[data-surface-type="spec"]')`;

test('a button that closes the app leaves it on the page', { skip, timeout: 60_000 }, async () => {
  let server = await serve(tempProject());
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    const close = (context: Record<string, string> = {}): Json => ({ event: { name: 'surface.close', context } });
    server.app.surfaces.create('gen_test', [
      { id: 'root', component: 'Column', children: ['away', 'other'] },
      { id: 'away_label', component: 'Text', text: 'Away' },
      { id: 'away', component: 'Button', child: 'away_label', action: close({ surfaceId: 'app' }) },
      // A panel that is not open: the server is still asked, with all of the button's context.
      { id: 'other_label', component: 'Text', text: 'Other' },
      { id: 'other', component: 'Button', child: 'other_label', action: close({ surfaceId: 'health', why: 'done' }) },
    ]);
    // A button of the app itself that names no surface, in place of the content of the Screens tab, which the server's
    // components still draw. The server draws the app again now and then (after a refusal, for one), which puts the real
    // content back: the test's button is put there again until its press was the close.
    const implied = (): void =>
      server.app.surfaces.updateComponents('app', [
        { id: 'implied_label', component: 'Text', text: 'Leave the app' },
        { id: 'screens_tab', component: 'Button', child: 'implied_label', action: close() },
      ]);
    const closes = `window.posted.filter((action) => action.name === 'surface.close')`;
    await tab.wait(`document.querySelector('[data-key="away|"]')`);
    await sleep(200);
    await wrapFetch(tab, '(real, url, options) => real(url, options)');
    const stored = `Object.keys(sessionStorage).filter((key) => key.startsWith('agent-mut.closing:')).length`;
    const appShown = `document.querySelector('#app [role=tablist]') !== null`;

    await press(tab, 'away');
    await tab.wait(`document.body.textContent.includes('This part of the app cannot be closed.')`);
    await select(tab, 'Screens');
    for (let i = 0; i < 10 && Number(await tab.run(`${closes}.length`)) < 2; i++) {
      implied();
      await tab.wait(`document.body.textContent.includes('Leave the app')`);
      await tab.run(`document.querySelector('[data-key="screens_tab|"]')?.click()`);
      await sleep(300);
    }
    await press(tab, 'other');
    await tab.wait(`${closes}.length === 3`);
    assert.equal(await tab.run(appShown), true);
    assert.equal(await tab.run(stored), 0);
    assert.deepEqual(await tab.run(`${closes}.map((action) => [action.surfaceId, action.sourceComponentId, action.context])`), [
      ['gen_test', 'away', { surfaceId: 'app' }],
      ['app', 'screens_tab', { surfaceId: 'app' }],
      ['gen_test', 'other', { surfaceId: 'health', why: 'done' }],
    ]);

    // Nor with a server that does not answer, nor by a record of an earlier page.
    await server.stop();
    await press(tab, 'away');
    await tab.wait(note(CONNECTION_LOST));
    assert.equal(await tab.run(appShown), true);
    assert.equal(await tab.run(stored), 0);
    server = await serve(tempProject());
    const again = await open(browser, server.url);
    await again.run(`fetch('/api/state').then((response) => response.json()).then((state) => sessionStorage.setItem('agent-mut.closing:' + state.repo, JSON.stringify({ app: state.startId })))`);
    await again.run('window.marker = 1');
    await again.navigate(server.url);
    await again.wait(`window.marker === undefined && ${appShown}`);
  });
});

test("a panel's own Close button closes it at once, also when the server does not take the close", { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login' });
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    // The archive confirmation over the spec panel. Both are the host's: only the spec panel tells the server.
    const openArchive = async (): Promise<void> => {
      await tab.wait(`document.querySelector('.board-host [data-card="${id}"]')`);
      if (await tab.run(`!${SPEC}`)) await tab.run(`document.querySelector('.board-host [data-card="${id}"]').click()`);
      await tab.wait(`document.querySelector('[data-key="spec_archive|"]')`);
      await press(tab, 'spec_archive');
      // The confirmation is on the page before its buttons are, which wait for the read of the spec; a press of a button
      // that is not there does nothing and says nothing.
      await tab.wait(`${ARCHIVE}?.querySelector('[data-key="archive_cancel|"]')`);
    };
    const closeBoth = async (): Promise<void> => {
      await press(tab, 'archive_cancel');
      assert.equal(await tab.run(`!${ARCHIVE}`), true, 'at once');
      await tab.run(`${SPEC}.querySelector('.panel-close').click()`);
      assert.equal(await tab.run(`!${SPEC}`), true, 'at once');
    };

    // The close fails: the panels stay closed, and after a reload the server is asked again.
    await openArchive();
    await wrapFetch(tab, BREAK_CLOSE);
    await tab.run(`window.mode = 'fail'`);
    await markApp(tab);
    await closeBoth();
    await drawnAgain(tab);
    await sleep(500);
    assert.equal(await tab.run(`!${ARCHIVE} && !${SPEC}`), true);
    assert.equal(server.app.surfaces.has('spec_editor'), true);
    await tab.run('window.marker = 1');
    await tab.navigate(server.url);
    await tab.wait(`window.marker === undefined && document.querySelector('#app [role=tablist]')`);
    await until(() => !server.app.surfaces.has('spec_editor'));
    assert.equal(await tab.run(`!${ARCHIVE} && !${SPEC}`), true);

    // The server is stopped.
    await openArchive();
    await server.stop();
    await closeBoth();
    await tab.wait(note(CONNECTION_LOST));
    server = await serve(dir, server.port);
    await sleep(2000);
    assert.equal(await tab.run(`!${ARCHIVE} && !${SPEC}`), true);
    await openArchive();
  });
});

test("a closed agent panel is closed on the server and stays closed after a reload", { skip, timeout: 60_000 }, async () => {
  const server = await serve(tempProject());
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const panel = `document.querySelector('[data-surface-type="agent_helper"]')`;
    server.app.surfaces.create('agent_helper', [{ id: 'root', component: 'Text', text: 'Helper' }], {}, 'helper');
    await tab.wait(panel);
    await tab.run(`${panel}.querySelector('.panel-close').click()`);
    await until(() => !server.app.surfaces.has('agent_helper'));
    await tab.run('window.marker = 1');
    await tab.navigate(server.url);
    await tab.wait(`window.marker === undefined && document.querySelector('#app [role=tablist]')`);
    await sleep(500);
    assert.equal(await tab.run(`!${panel}`), true);
  });
});

test('a chat message that is refused stays in the field, and can be sent again', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openChat(tab, 'not taken');
    await wrapFetch(
      tab,
      `(real, url, options, action) => real(url, action?.name === 'chat.send' && !window.takes ? { ...options, body: options.body.replace(action.startId, 'another') } : options)`,
    );
    await markApp(tab);
    await tab.clickAt(FIELD);
    await tab.wait(`document.activeElement === ${FIELD}`);
    await tab.press('Enter');
    await tab.wait(note(STALE_PAGE));
    await drawnAgain(tab);
    assert.equal(await tab.run(`${FIELD}.value`), 'not taken');
    assert.equal(chatSaid(dir, 'not taken'), false);

    await tab.run('window.takes = true');
    await sendChat(tab);
    await until(() => chatSaid(dir, 'not taken'), { timeoutMs: 10_000 });
    await tab.wait(`${FIELD}.value === ''`, 10_000);
  });
});

test('a slow answer that is in time starts no recovery', { skip, timeout: 60_000 }, async () => {
  const server = await serve(tempProject(), 0, new FakeLlm([{ reply: 'Yes.', lookups: [], proposals: [], screen: { title: '', components: [] }, openScreen: '', operations: [] }]));
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await tab.run('window.agentMutLimits.answerMs = 5000');
    await wrapFetch(
      tab,
      `(real, url, options, action) => real(url, options).then((response) => new Promise((resolve) => setTimeout(() => resolve(response), action ? 1000 : 0)))`,
    );
    await markApp(tab);
    await openChat(tab, 'slow');
    await sendChat(tab);
    await tab.wait(`${CHAT}.textContent.includes('Yes.') && ${FIELD}.value === ''`, 10_000);
    await sleep(1500);
    assert.equal(await tab.run(`document.querySelector('#app .surface').dataset.old`), '1', 'not drawn again');
    assert.equal(await tab.run(`document.querySelectorAll('.failure-note').length`), 0);
  });
});

// The first tab holds the stream; the second gets its messages from it.
test('a second tab notices a restart without a click', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const first = await open(browser, server.url);
    const second = await open(browser, server.url);
    await sleep(500);
    await markApp(second);
    await server.stop();
    server = await serve(dir, server.port);
    await drawnAgain(second);
    await sleep(500);
    await openChat(second, 'after');
    await sendChat(second);
    await until(() => chatSaid(dir, 'after'), { timeoutMs: 10_000 });
    assert.equal(await second.run(note(STALE_PAGE)), false, 'not refused');
    assert.deepEqual([...first.errors, ...second.errors], []);
  });
});

test('a tab that takes over the stream notices a restart', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const first = await open(browser, server.url);
    const second = await open(browser, server.url);
    await sleep(500);
    await markApp(second);
    await server.stop();
    // The tab with the stream goes while the app is down: the second takes the lock and opens its own.
    await first.navigate('about:blank');
    server = await serve(dir, server.port);
    await drawnAgain(second);
    await sleep(500);
    await openChat(second, 'after');
    await sendChat(second);
    await until(() => chatSaid(dir, 'after'), { timeoutMs: 10_000 });
    assert.equal(await second.run(note(STALE_PAGE)), false, 'not refused');
  });
});

test('a click before the stream is back is refused, and the page recovers', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    await server.stop();
    server = await serve(dir, server.port);
    await tab.run(`(() => { const field = document.querySelector('[data-key="ask_prompt|"]'); field.value = 'again'; field.dispatchEvent(new Event('input')); })()`);
    const ask = `document.querySelector('[data-key="ask_button|"]').click()`;
    await tab.run(ask);
    await tab.wait(note(STALE_PAGE));
    assert.equal(chatSaid(dir, 'again'), false, 'nothing was done');
    assert.equal(await tab.run(`!${CHAT}`), true);
    await sleep(1500);
    await tab.run(ask);
    await until(() => chatSaid(dir, 'again'), { timeoutMs: 10_000 });
    await tab.wait(CHAT, 10_000);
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

      server = await serve(dir, server.port);
      await sleep(2000);
      assert.equal(await tab.run(`!${CHAT}`), true);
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
    await markApp(tab);
    await server.stop();
    await listen(hung, server.port);
    await select(tab, 'Flow');
    await tab.wait(note(CONNECTION_LOST));
    await sleep(1500);
    assert.equal(await tab.run(`${FIELD}.value`), 'waiting');
    assert.equal(await tab.run('window.marker'), 1, 'not reloaded');

    await stop(hung);
    server = await serve(dir, server.port);
    await drawnAgain(tab);
    await sendChat(tab);
    await until(() => chatSaid(dir, 'waiting'), { timeoutMs: 10_000 });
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
    // A second tab of each, opened after the first is connected: the chat is open as its own project left it. The draft
    // is the window's own.
    const firstAgain = await open(browser, one.url);
    const secondAgain = await open(browser, two.url);
    await firstAgain.wait(FIELD);
    assert.equal(await firstAgain.run(`${FIELD}.value`), '');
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
