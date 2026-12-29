import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { createRedrawQueue, deepEqual } from '../web/redraw.js';
import { open, select, serve, skip, withBrowser } from './browser.ts';
import { tempProject } from './helpers.ts';

/** A queue with a manual frame and manual timers. */
function setup() {
  const redrawn: string[] = [];
  let frame: (() => void) | undefined;
  const timers = new Map<number, () => void>();
  let next = 0;
  const queue = createRedrawQueue<string>({
    schedule: (fn) => {
      frame = fn;
    },
    redraw: (surface) => redrawn.push(surface),
    setTimer: (fn) => {
      timers.set(++next, fn);
      return next;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  });
  const runFrame = () => {
    const fn = frame;
    frame = undefined;
    fn?.();
  };
  const runTimers = () => {
    for (const [handle, fn] of [...timers]) {
      timers.delete(handle);
      fn();
    }
  };
  return { queue, redrawn, runFrame, runTimers };
}

test('each surface is redrawn once per batch', () => {
  const { queue, redrawn, runFrame } = setup();
  queue.mark('app');
  queue.mark('chat');
  queue.mark('app');
  runFrame();
  assert.deepEqual(redrawn, ['app', 'chat']);
});

test('a redraw waits for the end of a press, so the click is not lost', () => {
  const { queue, redrawn, runFrame, runTimers } = setup();
  queue.pressStart();
  queue.mark('app');
  queue.mark('app');
  runFrame();
  assert.deepEqual(redrawn, []);
  queue.pressEnd();
  runTimers(); // the grace after the release
  runFrame();
  assert.deepEqual(redrawn, ['app']);
});

test('a press with no release ends by the timeout', () => {
  const { queue, redrawn, runFrame, runTimers } = setup();
  queue.pressStart();
  queue.mark('app');
  runFrame();
  assert.equal(queue.isPressing(), true);
  runTimers();
  assert.equal(queue.isPressing(), false);
  runFrame();
  assert.deepEqual(redrawn, ['app']);
});

test('deepEqual compares JSON values', () => {
  assert.equal(deepEqual({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] }), true);
  assert.equal(deepEqual({ a: [1] }, { a: [2] }), false);
  assert.equal(deepEqual([1], { 0: 1 }), false);
  assert.equal(deepEqual(undefined, null), false);
});

// Counts the answers of the graph's area that the page has read and had two frames to draw.
const COUNT_READS = `(() => {
  const real = window.fetch;
  window.graphReads = 0;
  window.fetch = async (...args) => {
    const response = await real(...args);
    if (!String(args[0]).includes('/api/areas/dependencies')) return response;
    const json = response.json.bind(response);
    response.json = async () => {
      const body = await json();
      setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => window.graphReads++)), 0);
      return body;
    };
    return response;
  };
})()`;
const GRAPH = `document.querySelector('.dependencies-host .dep-graph')`;

test('on Dependencies the graph is drawn again for a change of the graph only', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const first = store.createSpec({ title: 'Alpha' });
  store.createSpec({ title: 'Beta' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await select(tab, 'Dependencies');
    await tab.wait(`${GRAPH}?.textContent.includes('Alpha')`, 10_000);
    await tab.run(COUNT_READS);
    await tab.run(`${GRAPH}.dataset.old = '1'`);
    // The spec's text is no part of the graph: the area is read again, and the same graph stays on screen.
    const outside = new Store(dir);
    outside.saveSpec({ ...outside.getSpec(first.id)!, body: 'Another text.' });
    await tab.wait('window.graphReads > 0', 10_000);
    assert.equal(await tab.run(`${GRAPH}.dataset.old`), '1');
    // A new title is a change of the graph.
    const again = new Store(dir);
    again.saveSpec({ ...again.getSpec(first.id)!, title: 'Alpha renamed' });
    await tab.wait(`${GRAPH}.textContent.includes('Alpha renamed')`, 10_000);
    assert.equal(await tab.run(`${GRAPH}.dataset.old ?? ''`), '');
    assert.deepEqual(tab.errors, []);
  });
});
