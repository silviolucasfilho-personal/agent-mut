// The modal dialogs of the web renderer, kept free of DOM globals so they can be tested.
// A spec surface opens as a centered modal over the board; every other panel goes into #panels, on the right.

/** The surfaces that open as modal dialogs instead of panels in #panels. */
export const MODAL_SURFACES = new Set(['spec_editor', 'spec_answers', 'archive_confirm']);

/**
 * Puts a surface's panel on the page and returns its host. A modal surface gets the class `modal-panel` and is
 * wrapped in a backdrop (`role="dialog"`, `aria-modal="true"`) appended to `doc.body`, so a modal opened later
 * stacks above an earlier one; a click on the backdrop itself, not inside the panel, calls `onClose`. Any other
 * surface goes first into `panelsHost` and is its own host.
 */
export function placeSurface(doc, panelsHost, surfaceId, panel, onClose) {
  if (!MODAL_SURFACES.has(surfaceId)) {
    panelsHost.prepend(panel);
    return panel;
  }
  panel.classList.add('modal-panel');
  // The archive confirmation is short, so the stylesheet gives it a narrower dialog.
  if (surfaceId === 'archive_confirm') panel.dataset.surfaceType = surfaceId;
  const host = doc.createElement('div');
  host.className = 'modal-backdrop';
  host.setAttribute('role', 'dialog');
  host.setAttribute('aria-modal', 'true');
  host.dataset.surfaceId = surfaceId;
  host.append(panel);
  host.addEventListener('click', (event) => {
    if (event.target === host) onClose(surfaceId);
  });
  doc.body.append(host);
  return host;
}

/** The surfaceId of the topmost open modal: the one whose backdrop was appended to `doc.body` last. */
export function topmostModal(doc) {
  const children = Array.from(doc.body.children);
  for (let index = children.length - 1; index >= 0; index--) {
    const child = children[index];
    if (child.classList.contains('modal-backdrop')) return child.dataset.surfaceId;
  }
  return undefined;
}

/**
 * On Escape, calls `onClose` with the topmost open modal and returns true; returns false, and does nothing, for
 * any other key or when no modal is open.
 */
export function closeTopmostOnEscape(doc, event, onClose) {
  if (event.key !== 'Escape' || event.isComposing) return false;
  const surfaceId = topmostModal(doc);
  if (surfaceId === undefined) return false;
  event.preventDefault();
  onClose(surfaceId);
  return true;
}
