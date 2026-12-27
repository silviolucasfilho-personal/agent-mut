import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { Component } from '../src/a2ui/protocol.ts';
import { GENERATED_PREFIX } from '../src/agents/dashboard.ts';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { DATA_TOO_LARGE, MAX_BYTES, frameRefusal } from '../web/html-frame.js';
import { NoModelLlm, anyProgram, tempProject, until } from './helpers.ts';

// What only a browser enforces for a free HTML page: the sandbox, the policy of its document and the header of the web
// app. A headless Chrome, driven over its DevTools protocol, opens the app as it is served; a local listener records
// every request. Skipped without Chrome (AGENT_MUT_CHROME names another one) and inside the sandbox of the checks.

const CHROME = [
  process.env.AGENT_MUT_CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((path) => path !== undefined && existsSync(path));
const skip = process.env.AGENT_MUT_SANDBOX ? 'inside the sandbox of the checks' : CHROME ? false : 'Chrome is not installed';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A tab of a new headless Chrome. `run` evaluates an expression in the page. */
async function openBrowser() {
  const process_: ChildProcess = spawn(
    CHROME!,
    ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${tempProject()}`, '--no-first-run', '--no-default-browser-check', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), 'about:blank'],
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
  socket.addEventListener('message', (event) => {
    const answer = JSON.parse(String(event.data));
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
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  // The messages that reach the app's page, which is how a frame reports to the test what it could do.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: "if (window === window.top) { window.messages = []; addEventListener('message', (event) => window.messages.push(event.data)); }" }, sessionId);
  const run = async (expression: string): Promise<any> => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  return {
    run,
    navigate: (url: string) => send('Page.navigate', { url }, sessionId),
    pages: async (): Promise<number> => (await send('Target.getTargets')).targetInfos.filter((target: { type: string }) => target.type === 'page').length,
    /** Waits until `expression` is truthy in the page, and returns its value. */
    async wait(expression: string, ms = 5000): Promise<any> {
      const end = Date.now() + ms;
      for (;;) {
        const value = await run(expression);
        if (value) return value;
        if (Date.now() > end) throw new Error(`not met in the page: ${expression}`);
        await sleep(25);
      }
    },
    close() {
      socket.close();
      process_.kill();
    },
  };
}

test('a free HTML page in a browser', { skip, timeout: 120_000 }, async (t) => {
  const hits: string[] = [];
  const listener = createServer((request, response) => {
    hits.push(request.url ?? '');
    response.end('ok');
  });
  listener.on('upgrade', (request, socket) => {
    hits.push(request.url ?? '');
    socket.destroy();
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const app = createApp({ store: new Store(tempProject()), llm: new NoModelLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const portOf = (server: typeof listener): number => (server.address() as { port: number }).port;
  const away = `http://127.0.0.1:${portOf(listener)}`;
  const url = `http://127.0.0.1:${portOf(app.server)}/`;
  const browser = await openBrowser();
  const { dashboard } = app.runtime.context;

  let shown = 0;
  /** Shows one frame, alone on the screen, and returns its surface. */
  const show = async (source: string, props: Record<string, unknown> = {}): Promise<string> => {
    for (const id of app.surfaces.ids().filter((one) => one.startsWith(GENERATED_PREFIX))) dashboard.closeSurface(id);
    await browser.run('window.messages.length = 0');
    const marker = `<!--frame ${++shown}-->`;
    const id = dashboard.showGenerated([{ id: 'root', component: 'HtmlFrame', source: `${source}${marker}`, ...props } as Component]);
    await browser.wait(`(() => { const all = document.querySelectorAll('.html-frame iframe'); return all.length === 1 && all[0].srcdoc.includes(${JSON.stringify(marker)}); })()`);
    return id;
  };
  const height = "document.querySelector('.html-frame iframe').style.height";
  const message = (key: string) => browser.wait(`window.messages.find((one) => one && ${JSON.stringify(key)} in one)`);

  try {
    await browser.navigate(url);
    await browser.wait("document.querySelector('#app .surface')");

    await t.test('the listener records a deliberate request of the page', async () => {
      await browser.run(`fetch('${away}/deliberate', { mode: 'no-cors' }).then(() => true)`);
      await until(() => hits.includes('/deliberate'));
      hits.length = 0;
    });

    await t.test('it runs, reaches nothing of agent-mut and sends no request', async () => {
      await browser.run("document.cookie = 'secret=1'; localStorage.setItem('secret', '1'); true");
      const before = { href: await browser.run('location.href'), pages: await browser.pages() };
      await show(`
        <meta http-equiv="Content-Security-Policy" content="default-src *; script-src * 'unsafe-inline'; style-src * 'unsafe-inline'; img-src *; connect-src *; font-src *; frame-src *">
        <style>@import url("${away}/import.css");</style>
        <style>@font-face { font-family: probe; src: url("${away}/font.woff2"); } #styled { color: rgb(1, 2, 3); }</style>
        <link rel="stylesheet" href="${away}/style.css">
        <p id="styled" style="font-family: probe">probe</p>
        <img src="${away}/image.png">
        <script src="${away}/script.js"></script>
        <iframe src="${away}/frame.html"></iframe>
        <a id="address" href="${away}/link">address</a>
        <a id="down" href="#end">down</a>
        <form id="form" action="${away}/form"><input name="q" value="1"></form>
        <div style="height: 2000px"></div>
        <p id="end">end</p>
        <script>
          (async () => {
            const result = {};
            const attempt = (name, what) => { try { result[name] = String(what()); } catch (error) { result[name] = 'threw ' + error.name; } };
            attempt('parent', () => parent.document.title);
            attempt('cookie', () => document.cookie);
            attempt('localStorage', () => localStorage.getItem('secret'));
            attempt('sessionStorage', () => sessionStorage.length);
            attempt('indexedDB', () => indexedDB.open('probe'));
            result.color = getComputedStyle(document.getElementById('styled')).color;
            await fetch('${away}/fetch').then(() => { result.fetch = 'sent'; }, () => { result.fetch = 'blocked'; });
            attempt('socket', () => new WebSocket('${away.replace('http', 'ws')}/socket'));
            await document.fonts.load('16px probe').catch(() => {});
            attempt('open', () => window.open('${away}/open'));
            document.getElementById('address').click();
            document.getElementById('form').submit();
            // The frame has no size until its first layout, and nothing scrolls before that.
            for (let i = 0; i < 100 && !innerHeight; i++) await new Promise((r) => setTimeout(r, 50));
            document.getElementById('down').click();
            result.scrolled = scrollY > 0;
            result.href = location.href;
            result.rtc = typeof RTCPeerConnection;
            setTimeout(() => parent.postMessage({ probe: result }, '*'), 500);
          })();
        </script>`);
      const { probe } = await message('probe');
      for (const name of ['parent', 'cookie', 'localStorage', 'sessionStorage', 'indexedDB']) assert.equal(probe[name], 'threw SecurityError', name);
      assert.equal(probe.color, 'rgb(1, 2, 3)');
      assert.equal(probe.fetch, 'blocked');
      assert.equal(probe.open, 'null');
      assert.equal(probe.scrolled, true);
      assert.equal(probe.href, 'about:srcdoc');
      assert.equal(probe.rtc, 'undefined');
      assert.deepEqual(hits, []);
      assert.deepEqual({ href: await browser.run('location.href'), pages: await browser.pages() }, before);
    });

    await t.test('navigating itself sends no request', async () => {
      for (const source of [`<script>parent.postMessage({ going: 1 }, '*'); location.href = '${away}/navigate';</script>`, `<meta http-equiv="refresh" content="0; url=${away}/refresh"><script>parent.postMessage({ going: 1 }, '*')</script>`]) {
        await show(source);
        await message('going');
        await sleep(1000);
      }
      assert.deepEqual(hits, []);
    });

    await t.test('the height follows the content within 100 to 800 px', async () => {
      const block = (px: string): string => `<body style="margin: 0"><div id="block" style="height: ${px}"></div>`;
      await show(`${block('300px')}<script>setTimeout(() => { document.getElementById('block').style.height = '30px'; }, 1000)</script>`);
      await browser.wait(`${height} === '300px'`);
      await browser.wait(`${height} === '100px'`);
      await show(block('2000px'));
      await browser.wait(`${height} === '800px'`);
      await show(block('100vh'));
      await sleep(1000);
      assert.ok(parseInt(await browser.run(height), 10) <= 800);
      await show(block('2000px'), { height: 250 });
      await sleep(500);
      assert.equal(await browser.run(height), '250px');
      await show(block('10px'), { height: 5000 });
      assert.equal(await browser.run(height), '800px');
    });

    await t.test('only a finite number from its own window changes the height, and no message does anything else', async () => {
      const specs = app.runtime.context.store.specs().length;
      await show(`<body style="margin: 0"><div style="height: 300px"></div><script>
        setTimeout(() => {
          for (const agentMutHeight of ['700', Infinity, NaN, null]) parent.postMessage({ agentMutHeight }, '*');
          parent.postMessage({ version: '1.0', action: { name: 'spec.create', context: { title: 'from a frame' } } }, '*');
          parent.postMessage({ junk: 1 }, '*');
        }, 500);
        addEventListener('load', () => setTimeout(() => {}, 0));
      </script>`);
      await message('junk');
      await browser.run("window.postMessage({ agentMutHeight: 500 }, '*'); true");
      await sleep(300);
      assert.equal(await browser.run(height), '300px');
      assert.equal(app.runtime.context.store.specs().length, specs);
      for (const [asked, given] of [[99_999, '800px'], [5, '100px']] as const) {
        await show(`<body style="margin: 0"><div style="height: 300px"></div><script>setTimeout(() => parent.postMessage({ agentMutHeight: ${asked} }, '*'), 500)</script>`);
        await browser.wait(`${height} === '${given}'`);
      }
    });

    await t.test('data reaches the script; only a change of it loads the frame again', async () => {
      const id = await show("<script>parent.postMessage({ loaded: JSON.parse(document.getElementById('agent-mut-data').textContent) }, '*')</script>", { data: { '@path': '/settings/model' } });
      const loads = "window.messages.filter((one) => one && 'loaded' in one).map((one) => one.loaded)";
      await message('loaded');
      app.surfaces.setData(id, '/saveScreen/note', 'an unrelated change');
      await browser.wait("document.body.textContent.includes('an unrelated change')");
      await sleep(300);
      assert.equal((await browser.run(loads)).length, 1);
      app.surfaces.setData(id, '/settings/model', 'two </script><b>');
      await browser.wait(`${loads}.includes('two </script><b>')`);
      assert.equal((await browser.run(loads)).length, 2);
      assert.equal(await browser.run("document.querySelector('.html-frame iframe').title"), 'Free HTML page');
      assert.equal(await browser.run("document.querySelector('.html-frame figcaption').textContent"), 'Free HTML page');
    });

    await t.test('bound data that grows past the limit shows the refusal in place of the frame', async () => {
      const id = await show('<p>hi</p>', { data: { '@path': '/settings/model' } });
      app.surfaces.setData(id, '/settings/model', 'x'.repeat(MAX_BYTES));
      const refusal = await browser.wait("document.querySelector('.html-frame-error')?.textContent");
      assert.equal(refusal, frameRefusal(DATA_TOO_LARGE));
      assert.equal(await browser.run("document.querySelectorAll('.html-frame iframe').length"), 0);
      app.surfaces.setData(id, '/settings/model', 'small again');
      await browser.wait("document.querySelector('.html-frame iframe') && !document.querySelector('.html-frame-error')");
    });
  } finally {
    browser.close();
    for (const server of [app.server, listener]) {
      server.closeAllConnections();
      server.close();
    }
  }
});
