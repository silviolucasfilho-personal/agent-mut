import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_WIDTH, loadOpen, loadWidth, saveOpen, saveWidth } from '../web/chat-input.js';
import { MAX_WIDTH, MIN_WIDTH, WIDTH_STEP, canDock, isDockedNow, keyWidth, pointerWidth, restoreDock, saveDock } from '../web/dock.js';
import { createViewState } from '../web/view-state.js';

function memory() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

test('a new window starts closed, docked and with the default width, or with what the browser kept', () => {
  assert.deepEqual(restoreDock({}, memory()), { open: false, docked: true, width: DEFAULT_WIDTH });
  const browser = memory();
  saveOpen(browser, true);
  saveWidth(browser, 520);
  assert.deepEqual(restoreDock(undefined, browser), { open: true, docked: true, width: 520 });
});

test('each window keeps its own open, docked and width over a reload', () => {
  const browser = memory();
  const first = memory();
  const second = memory();
  saveDock(createViewState(first), browser, { open: true, docked: false, width: 500 });
  saveDock(createViewState(second), browser, { open: false, width: 640 });
  // A reload reads the window's storage again; the other window's later change does not move it.
  assert.deepEqual(restoreDock(createViewState(first).part('dock'), browser), { open: true, docked: false, width: 500 });
  assert.deepEqual(restoreDock(createViewState(second).part('dock'), browser), { open: false, docked: true, width: 640 });
  // What a new window starts with is the last change.
  assert.equal(loadOpen(browser), false);
  assert.equal(loadWidth(browser), 640);
});

test('a mode change keeps the width and what is open', () => {
  const browser = memory();
  const window = memory();
  saveDock(createViewState(window), browser, { open: true, width: 450 });
  saveDock(createViewState(window), browser, { docked: false });
  assert.deepEqual(restoreDock(createViewState(window).part('dock'), browser), { open: true, docked: false, width: 450 });
  saveDock(createViewState(window), browser, { docked: true });
  assert.deepEqual(restoreDock(createViewState(window).part('dock'), browser), { open: true, docked: true, width: 450 });
});

test('a narrow window shows the panel as a modal, and keeps what was chosen', () => {
  assert.equal(canDock(901), true);
  assert.equal(canDock(900), false);
  assert.equal(isDockedNow({ docked: true }, 1200), true);
  assert.equal(isDockedNow({ docked: true }, 800), false);
  assert.equal(isDockedNow({ docked: false }, 1200), false);
});

test('a kept width outside the limits is brought within them', () => {
  assert.equal(restoreDock({ width: 10 }, memory()).width, MIN_WIDTH);
  assert.equal(restoreDock({ width: 5000 }, memory()).width, MAX_WIDTH);
  assert.equal(restoreDock({ width: 'wide' }, memory()).width, DEFAULT_WIDTH);
});

test('Left widens, Right narrows, Home and End are the limits, and other keys do nothing', () => {
  assert.equal(keyWidth(400, 'ArrowLeft'), 400 + WIDTH_STEP);
  assert.equal(keyWidth(400, 'ArrowRight'), 400 - WIDTH_STEP);
  assert.equal(keyWidth(MAX_WIDTH, 'ArrowLeft'), MAX_WIDTH);
  assert.equal(keyWidth(MIN_WIDTH, 'ArrowRight'), MIN_WIDTH);
  assert.equal(keyWidth(400, 'Home'), MIN_WIDTH);
  assert.equal(keyWidth(400, 'End'), MAX_WIDTH);
  for (const key of ['ArrowUp', 'Enter', 'Escape', 'Tab']) assert.equal(keyWidth(400, key), undefined);
});

test('the pointer sets the width from the right edge of the window, within the limits', () => {
  assert.equal(pointerWidth(1200, 700), 500);
  assert.equal(pointerWidth(1200, 1190), MIN_WIDTH);
  assert.equal(pointerWidth(1200, 1300), MIN_WIDTH);
  assert.equal(pointerWidth(1200, 0), MAX_WIDTH);
});
