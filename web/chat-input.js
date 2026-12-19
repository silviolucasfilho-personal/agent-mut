// The keyboard and storage rules of the docked chat, kept free of DOM globals so they can be tested.
// The browser keeps only the open state, the width, the draft and the last sent message, per browser (localStorage).

export const NARROW_LIMIT = 900;
export const DEFAULT_WIDTH = 380;
export const MIN_WIDTH = 300;
export const MAX_WIDTH = 800;

const KEYS = { open: 'agent-mut.chat.open', width: 'agent-mut.chat.width', draft: 'agent-mut.chat.draft', last: 'agent-mut.chat.last' };

/** The chat is docked beside the board on a window wider than 900 px; narrower, it is the modal. */
export function isDocked(surfaceId, windowWidth) {
  return surfaceId === 'chat' && windowWidth > NARROW_LIMIT;
}

/** A width kept between the minimum and the maximum; anything that is not a number gives the default. */
export function clampWidth(value) {
  const width = Number(value);
  if (!Number.isFinite(width) || width <= 0) return DEFAULT_WIDTH;
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)));
}

function read(storage, key) {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function write(storage, key, value) {
  try {
    if (value === '' || value === undefined) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
    // A full or blocked storage only means that nothing is remembered.
  }
}

export const loadOpen = (storage) => read(storage, KEYS.open) === '1';
export const saveOpen = (storage, open) => write(storage, KEYS.open, open ? '1' : '0');
export const loadWidth = (storage) => clampWidth(read(storage, KEYS.width));
export const saveWidth = (storage, width) => write(storage, KEYS.width, String(clampWidth(width)));
export const loadDraft = (storage) => read(storage, KEYS.draft) ?? '';
export const saveDraft = (storage, text) => write(storage, KEYS.draft, text);
export const loadLast = (storage) => read(storage, KEYS.last) ?? '';
export const saveLast = (storage, text) => write(storage, KEYS.last, text);

/**
 * What a key press in the chat field does: `send` for Enter, `recall` for Arrow up in an empty field when there is a
 * last message, and nothing (undefined) for Shift+Enter, which inserts a line, and for everything else.
 */
export function fieldKey(event, value, last) {
  if (event.isComposing) return undefined;
  if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) return 'send';
  if (event.key === 'ArrowUp' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && value === '' && last !== '') return 'recall';
  return undefined;
}

/**
 * Whether a key press moves the focus to the chat field from anywhere: Ctrl/Cmd+K always, and `/` when no field
 * has focus (`typing`).
 */
export function isFocusShortcut(event, typing) {
  if (event.isComposing) return false;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') return true;
  return event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !typing;
}

/** Whether `element` is somewhere text is typed: an input, a textarea, a select or an editable node. */
export function isTyping(element) {
  if (!element) return false;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName) || element.isContentEditable === true;
}
