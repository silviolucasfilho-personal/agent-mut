// The rules of a panel of the panel host that can be docked beside the board (the chat), kept free of DOM globals so they
// can be tested. Open, docked and width are the window's own, kept in view-state.js; what the chat always kept per
// browser (open and width, see chat-input.js) is what a new window starts with, and follows the last change.

import { MAX_WIDTH, MIN_WIDTH, NARROW_LIMIT, clampWidth, loadOpen, loadWidth, saveOpen, saveWidth } from './chat-input.js';

export { MAX_WIDTH, MIN_WIDTH };

/** How far one press of Left or Right moves the edge. */
export const WIDTH_STEP = 20;

/**
 * `{ open, docked, width }` from what the window holds (`kept`), else from what `storage` (`projectStorage` of the
 * browser's localStorage) holds. A window that never chose is docked, as the chat was on a wide window.
 */
export function restoreDock(kept, storage) {
  return {
    open: typeof kept?.open === 'boolean' ? kept.open : loadOpen(storage),
    docked: typeof kept?.docked === 'boolean' ? kept.docked : true,
    width: kept?.width === undefined ? loadWidth(storage) : clampWidth(kept.width),
  };
}

/** Keeps `changes` for the window, and open and width for the browser. */
export function saveDock(view, storage, changes) {
  view.setPart('dock', changes);
  if (changes.open !== undefined) saveOpen(storage, changes.open);
  if (changes.width !== undefined) saveWidth(storage, changes.width);
}

/** A narrow window has no room beside the board: there the panel is a modal, whatever the window chose. */
export const canDock = (windowWidth) => windowWidth > NARROW_LIMIT;

export const isDockedNow = (state, windowWidth) => state.docked && canDock(windowWidth);

/**
 * The width after a key on the handle, which is on the panel's left edge: Left widens and Right narrows by a step,
 * Home is the minimum and End the maximum. undefined for any other key.
 */
export function keyWidth(width, key) {
  if (key === 'ArrowLeft') return clampWidth(width + WIDTH_STEP);
  if (key === 'ArrowRight') return clampWidth(width - WIDTH_STEP);
  if (key === 'Home') return MIN_WIDTH;
  if (key === 'End') return MAX_WIDTH;
  return undefined;
}

/** The width that puts the left edge of the panel under the pointer at `clientX`. */
export const pointerWidth = (windowWidth, clientX) => clampWidth(Math.max(1, windowWidth - clientX));
