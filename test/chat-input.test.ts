import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_WIDTH,
  MAX_WIDTH,
  MIN_WIDTH,
  clampWidth,
  fieldKey,
  isFocusShortcut,
  isTyping,
  loadLast,
  loadOpen,
  loadWidth,
  saveLast,
  saveOpen,
  saveWidth,
} from '../web/chat-input.js';

// What the field does with these keys, and that the draft survives a redraw, a reload and a restart, is in
// test/chat-browser.test.ts and test/restart-browser.test.ts.

/** A localStorage stand-in, shared by "reloads" of the page. */
function memory() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

test('Enter sends, Shift+Enter adds a line', () => {
  assert.equal(fieldKey({ key: 'Enter' }, 'hello', ''), 'send');
  assert.equal(fieldKey({ key: 'Enter', shiftKey: true }, 'hello', ''), undefined);
  assert.equal(fieldKey({ key: 'Enter', isComposing: true }, 'hello', ''), undefined);
});

test('Arrow up in an empty field restores the last message, and only then', () => {
  assert.equal(fieldKey({ key: 'ArrowUp' }, '', 'last one'), 'recall');
  assert.equal(fieldKey({ key: 'ArrowUp' }, 'typing', 'last one'), undefined);
  assert.equal(fieldKey({ key: 'ArrowUp' }, '', ''), undefined);
});

test('/ focuses the chat only when no field has focus, and Ctrl/Cmd+K always does', () => {
  assert.equal(isFocusShortcut({ key: '/' }, false), true);
  assert.equal(isFocusShortcut({ key: '/' }, true), false);
  assert.equal(isFocusShortcut({ key: 'k', ctrlKey: true }, true), true);
  assert.equal(isFocusShortcut({ key: 'K', metaKey: true }, false), true);
  assert.equal(isFocusShortcut({ key: 'k' }, false), false);
  assert.equal(isTyping({ tagName: 'TEXTAREA' }), true);
  assert.equal(isTyping({ tagName: 'BUTTON' }), false);
  assert.equal(isTyping(null), false);
});

test('open state, width and last message survive a reload', () => {
  const storage = memory();
  assert.equal(loadOpen(storage), false);
  assert.equal(loadWidth(storage), DEFAULT_WIDTH);
  saveOpen(storage, true);
  saveWidth(storage, 500);
  saveLast(storage, 'what is blocked?');
  assert.equal(loadOpen(storage), true);
  assert.equal(loadWidth(storage), 500);
  assert.equal(loadLast(storage), 'what is blocked?');
  saveOpen(storage, false);
  saveLast(storage, '');
  assert.equal(loadOpen(storage), false);
  assert.equal(loadLast(storage), '');
});

test('the width is kept within its limits', () => {
  assert.equal(clampWidth(10), MIN_WIDTH);
  assert.equal(clampWidth(5000), MAX_WIDTH);
  assert.equal(clampWidth('x'), DEFAULT_WIDTH);
});
