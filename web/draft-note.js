// The notes of a draft in the Flow and Agents tabs (see drafts.js), next to its save button.

import { CHANGED, DELETED, HIDDEN } from './drafts.js';

/**
 * The note of a draft whose `status` is `changed` or `deleted`, with *Keep mine* and *Use theirs*; undefined for every
 * other status.
 */
export function conflictNote(el, slot, status, { keep, theirs }) {
  if (status !== 'changed' && status !== 'deleted') return undefined;
  const button = (id, label, onclick) => el('button', { type: 'button', class: 'button button-default', dataset: { key: `${id}|${slot}` }, onclick }, label);
  return el(
    'div',
    { class: 'draft-note', role: 'status' },
    el('span', {}, status === 'changed' ? CHANGED : DELETED),
    button('draft_keep', 'Keep mine', keep),
    button('draft_theirs', 'Use theirs', theirs),
  );
}

/** The note under a text that redaction changed. */
export const hiddenNote = (el) => el('p', { class: 'text text-caption draft-hidden' }, HIDDEN);
