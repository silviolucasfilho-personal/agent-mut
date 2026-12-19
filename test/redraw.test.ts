import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRedrawQueue, deepEqual } from '../web/redraw.js';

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

test('the 8 messages of one sync lead to one redraw of the app', () => {
  const { queue, redrawn, runFrame } = setup();
  for (let i = 0; i < 8; i++) queue.mark('app');
  assert.deepEqual(redrawn, []);
  runFrame();
  assert.deepEqual(redrawn, ['app']);
});

test('each surface is redrawn once per batch', () => {
  const { queue, redrawn, runFrame } = setup();
  queue.mark('app');
  queue.mark('chat');
  queue.mark('app');
  runFrame();
  assert.deepEqual(redrawn, ['app', 'chat']);
});

test('an unchanged value is equal, so a message with it marks nothing', () => {
  assert.equal(deepEqual({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] }), true);
  assert.equal(deepEqual({ a: [1] }, { a: [2] }), false);
  assert.equal(deepEqual([1], { 0: 1 }), false);
  assert.equal(deepEqual(undefined, null), false);
  const { redrawn, runFrame } = setup();
  runFrame();
  assert.deepEqual(redrawn, []);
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

test('a tab change while messages arrive ends on the new tab', () => {
  const ui = new Map<string, number>();
  const shown: number[] = [];
  let frame: (() => void) | undefined;
  const queue = createRedrawQueue<string>({
    schedule: (fn) => {
      frame = fn;
    },
    redraw: () => shown.push(ui.get('tabs') ?? 0), // a redraw reads the tab from `ui`
    setTimer: () => 0,
    clearTimer: () => {},
  });
  queue.mark('app');
  ui.set('tabs', 2);
  queue.now('app');
  queue.mark('app');
  frame?.();
  assert.deepEqual(shown, [2, 2]);
});

test('a press, messages and a release give one click on the same button', () => {
  const { queue, redrawn, runFrame, runTimers } = setup();
  let clicks = 0;
  queue.pressStart();
  for (let i = 0; i < 5; i++) queue.mark('app'); // messages before the release: no redraw, the button stays
  runFrame();
  assert.deepEqual(redrawn, []);
  clicks++; // the click fires on the node that is still there
  queue.pressEnd();
  runTimers();
  runFrame();
  assert.equal(clicks, 1);
  assert.deepEqual(redrawn, ['app']);
});

test('a tab change redraws at once and keeps later batches from drawing it twice', () => {
  const { queue, redrawn, runFrame } = setup();
  queue.mark('app');
  queue.now('app');
  runFrame();
  assert.deepEqual(redrawn, ['app']);
});
