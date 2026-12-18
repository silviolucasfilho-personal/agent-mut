// The modal dialogs of the web renderer, kept free of DOM globals so they can be tested.
// Every surface but the app (spec, chat, settings, health, langfuse, trace tree, report, generated panels) opens as a
// centered modal over the board; #panels, on the right, stays empty, so the board keeps its full width.

/**
 * Puts a surface's panel on the page as a modal dialog and returns its host. The panel gets the class `modal-panel`
 * and `data-surface-type` set to `surfaceId`, so the stylesheet can size some dialogs, and is wrapped in a backdrop
 * (`role="dialog"`, `aria-modal="true"`) appended to `doc.body`, so a modal opened later stacks above an earlier
 * one; a click on the backdrop itself, not inside the panel, calls `onClose`. `panelsHost` is no longer written to.
 */
export function placeSurface(doc, panelsHost, surfaceId, panel, onClose) {
  panel.classList.add('modal-panel');
  panel.dataset.surfaceType = surfaceId;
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
