// A headless Chrome driven over its DevTools protocol, for the tests of what only a browser does. They are skipped
// without Chrome (AGENT_MUT_CHROME names another one) and inside the sandbox of the checks.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tempProject } from './helpers.ts';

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
