import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  DEFAULT_WIDTH,
  MAX_WIDTH,
  MIN_WIDTH,
  clampWidth,
  fieldKey,
  isDocked,
  isFocusShortcut,
  isTyping,
  loadDraft,
  loadLast,
  loadOpen,
  loadWidth,
  saveDraft,
  saveLast,
  saveOpen,
  saveWidth,
} from '../web/chat-input.js';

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

test('the chat is docked only on a window wider than 900 px', () => {
  assert.equal(isDocked('chat', 901), true);
  assert.equal(isDocked('chat', 900), false);
  assert.equal(isDocked('spec_editor', 1600), false);
});

test('open state, width, draft and last message survive a reload', () => {
  const storage = memory();
  assert.equal(loadOpen(storage), false);
  assert.equal(loadWidth(storage), DEFAULT_WIDTH);
  saveOpen(storage, true);
  saveWidth(storage, 500);
  saveDraft(storage, 'half a thought');
  saveLast(storage, 'what is blocked?');
  assert.equal(loadOpen(storage), true);
  assert.equal(loadWidth(storage), 500);
  assert.equal(loadDraft(storage), 'half a thought');
  assert.equal(loadLast(storage), 'what is blocked?');
  saveOpen(storage, false);
  saveDraft(storage, '');
  assert.equal(loadOpen(storage), false);
  assert.equal(loadDraft(storage), '');
});

test('the width is kept within its limits', () => {
  assert.equal(clampWidth(10), MIN_WIDTH);
  assert.equal(clampWidth(5000), MAX_WIDTH);
  assert.equal(clampWidth('x'), DEFAULT_WIDTH);
});

test('the renderer docks the chat, keeps the draft and wires the keys', async () => {
  const renderer = await readFile(new URL('../web/renderer.js', import.meta.url), 'utf8');
  assert.ok(renderer.includes('isDocked(surfaceId, window.innerWidth)'));
  assert.ok(renderer.includes('fieldKey(event, input.value, lastSent)'));
  assert.ok(renderer.includes('isFocusShortcut(event, isTyping(document.activeElement))'));
  assert.ok(renderer.includes('saveDraft(store, input.value)'));
});
