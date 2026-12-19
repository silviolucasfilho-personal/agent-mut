import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_WIDTH,
  MAX_WIDTH,
  MIN_WIDTH,
  clampWidth,
  fieldKey,
  handleFieldKey,
  isDocked,
  isFocusShortcut,
  isTyping,
  keepField,
  loadDraft,
  loadLast,
  loadOpen,
  loadWidth,
  saveDraft,
  saveLast,
  saveOpen,
  saveWidth,
  shouldReopen,
  startingText,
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

/** What the chat field does with a key press, with a field and a storage stand-in instead of a page. */
function press(key: string, field: { value: string }, storage: ReturnType<typeof memory>, last: string, shiftKey = false) {
  const sent: string[] = [];
  const changes: string[] = [];
  let prevented = false;
  const action = handleFieldKey({ key, shiftKey, preventDefault: () => (prevented = true) }, field, {
    storage,
    last,
    send: (text) => sent.push(text),
    change: (value) => changes.push(value),
  });
  return { action, sent, changes, prevented };
}

test('Enter in the field sends the text, empties the field and the draft; Shift+Enter sends nothing', () => {
  const storage = memory();
  const field = { value: '  What is blocked?  ' };
  saveDraft(storage, field.value);
  const line = press('Enter', field, storage, '', true);
  assert.deepEqual([line.action, line.sent, line.prevented], [undefined, [], false]);
  assert.equal(field.value, '  What is blocked?  ');
  const sent = press('Enter', field, storage, '');
  assert.deepEqual([sent.action, sent.sent, sent.changes, sent.prevented], ['send', ['What is blocked?'], [''], true]);
  assert.equal(field.value, '');
  assert.equal(loadDraft(storage), '');
  // An empty field sends nothing.
  assert.deepEqual(press('Enter', field, storage, '').sent, []);
});

test('Arrow up in an empty field puts the last message back as the draft', () => {
  const storage = memory();
  const field = { value: '' };
  const recalled = press('ArrowUp', field, storage, 'what is blocked?');
  assert.equal(recalled.action, 'recall');
  assert.equal(field.value, 'what is blocked?');
  assert.deepEqual(recalled.changes, ['what is blocked?']);
  assert.equal(loadDraft(storage), 'what is blocked?');
  assert.equal(press('ArrowUp', field, storage, 'older').action, undefined);
});

test('the draft is back after a reload, and the agents text wins over it', () => {
  const storage = memory();
  saveDraft(storage, 'half a thought');
  assert.equal(startingText(storage, undefined), 'half a thought');
  assert.equal(startingText(storage, ''), 'half a thought');
  assert.equal(startingText(storage, 'text from the agents'), 'text from the agents');
});

test('a refresh of the data keeps the field that is on screen, with its text', () => {
  type Node = { value: string; replacedWith?: Node; replaceWith(node: Node): void };
  const node = (value: string): Node => ({ value, replaceWith(other) { this.replacedWith = other; } });
  const onScreen = node('typed so far');
  const fresh = node('typed so far');
  // The data model holds what was typed: the field on screen takes the place of the new one, and is the same object.
  assert.equal(keepField(onScreen, fresh, 'typed so far'), onScreen);
  assert.equal(fresh.replacedWith, onScreen);
  assert.equal(onScreen.value, 'typed so far');
  // Text the agents set (the field was emptied after a send) is taken over by the same field.
  const again = node('');
  assert.equal(keepField(onScreen, again, ''), onScreen);
  assert.equal(onScreen.value, '');
  // Nothing on screen yet: the new field is used as it is.
  assert.equal(keepField(null, again, ''), again);
});

test('a chat that was open is opened again after a reload, once, without a timer', () => {
  assert.equal(shouldReopen(true, false), true);
  assert.equal(shouldReopen(true, true), false);
  assert.equal(shouldReopen(false, false), false);
});
