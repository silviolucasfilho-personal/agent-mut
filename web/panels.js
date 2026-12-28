// The panel host: it owns the panels of a window that are browser components (see panel-views.js). Which are open, in
// which order and from which control is the window's own, kept in view-state.js, so it survives a reload and a restart,
// and closing one needs no server. Each is a modal as modal.js places it, on the same stack as the panels the renderer
// still draws: the one added last is on top, takes Escape and keeps Tab inside. The same panel opened again is replaced.

import { PANEL_VIEWS } from './panel-views.js';
import { placeSurface, topmostModal } from './modal.js';
import { createTab } from './tab.js';

/** The surfaces of the server that the renderer does not draw: the host shows these panels. */
export const MOVED_PANELS = new Set(Object.keys(PANEL_VIEWS));

/** The panels that the `view` of an action's answer opens; the others open on the press, so that a late answer cannot bring a closed one back. */
const OPENED_BY_ANSWER = new Set(['settings', 'run_report', 'spec']);

const FOCUSABLE = 'button, a[href], input, textarea, select, [tabindex]';

/**
 * `deps` are those of the tabs (see tab.js), with `drafts`, `act(kind, component, name, context, applied, settled)`,
 * which sends an action as the host's, `tell(name, context)`, which tells the server which spec the window shows, and
 * `gone(message)`, which says in the status line why a panel closed.
 */
export function createPanelHost(deps) {
  const { el, view, startId } = deps;
  /** What the window keeps, oldest first: `{ kind, id, opener, over, pick, stale }`. */
  let entries = [];
  /** kind -> { entry, tab, panelView, backdrop } of what is on screen. */
  const mounted = new Map();
  let restored = false;

  const save = () => view.setPart('panels', { list: entries.map(({ asked: _asked, ...entry }) => entry) });

  const nameOf = (node) => node.getAttribute('aria-label') || node.textContent;
  const shown = (node) => !node.closest('[hidden]');
  const byKey = (key) => [...document.querySelectorAll(`[data-key="${CSS.escape(key)}"]`)].find(shown);

  /** The control with the key `key`, so that it is found again after a redraw or a restart. */
  const describe = (key) => (key ? { key, name: byKey(key) ? nameOf(byKey(key)) : '' } : undefined);

  function focusOpener(opener) {
    if (!opener) return;
    const node = byKey(opener.key) ?? [...document.querySelectorAll('button, [role=button]')].find((one) => shown(one) && opener.name && nameOf(one) === opener.name);
    node?.focus({ preventScroll: true });
  }

  /** The panels that are open under a new one and that the renderer draws. */
  const beneath = () => [...document.body.children].filter((node) => node.classList.contains('modal-backdrop') && !MOVED_PANELS.has(node.dataset.surfaceId)).map((node) => node.dataset.surfaceId);

  function mount(entry) {
    let tab;
    const panel = {
      entry,
      startId,
      save,
      tab: () => tab,
      tell: deps.tell,
      act: (component, name, context, applied, settled) => deps.act(entry.kind, component, name, context, applied, settled),
      // Closed by the person: what was typed goes, as with every panel.
      close: () => close(entry.kind, { discard: true }),
      open,
      /** Whether the archive confirmation of `id` is open and its *Archive* was pressed. */
      archiving: (id) => mounted.get('archive')?.entry.id === id && mounted.get('archive').panelView.confirmed(),
      // Later: the panel is being drawn. Without a `message` it closes and says nothing.
      gone: (message) =>
        setTimeout(() => {
          if (mounted.get(entry.kind)?.entry !== entry) return;
          close(entry.kind);
          if (message) deps.gone(message);
        }, 0),
    };
    const panelView = PANEL_VIEWS[entry.kind](deps, panel);
    tab = createTab(
      { ...deps, act: panel.act },
      { name: `panel-${entry.kind}`, surface: `panel-${entry.kind}`, panel: true, areas: panelView.areas, url: panelView.url, draw: panelView.draw, arrived: panelView.arrived, missing: panelView.missing },
    );
    const closer = el('button', { type: 'button', class: 'panel-close', 'aria-label': 'Close panel', title: 'Close panel', onclick: panel.close }, '✕');
    const backdrop = placeSurface(document, null, entry.kind, el('aside', { class: 'panel' }, closer, tab.host), panel.close);
    mounted.set(entry.kind, { entry, tab, panelView, backdrop });
    tab.refresh();
    return { closer, panelView };
  }

  function unmount(kind) {
    mounted.get(kind)?.backdrop.remove();
    mounted.delete(kind);
    entries = entries.filter((entry) => entry.kind !== kind);
  }

  /**
   * Opens a panel on top. `opener` is the key of the control that asked for it; `send` also asks the app to read.
   * `full` shows the editor also for a spec that waits; `told` says that the server knows that the window shows it.
   */
  function open(kind, { id, opener, send = true, full, told } = {}) {
    // Found before the panel of the same kind goes, which may hold the control.
    const from = describe(opener);
    unmount(kind);
    const entry = { kind, ...(id === undefined ? {} : { id }), opener: from, over: beneath(), ...(full ? { full } : {}), ...(told ? { told: startId() } : {}) };
    entries.push(entry);
    const { closer, panelView } = mount(entry);
    save();
    closer.focus({ preventScroll: true });
    if (send) panelView.send?.();
  }

  /** Closes the panel `kind`; with `id`, only when it shows that. */
  function close(kind, { id, discard = false } = {}) {
    const panel = mounted.get(kind);
    if (!panel || (id !== undefined && panel.entry.id !== id)) return;
    const active = document.activeElement;
    // Focus that is elsewhere stays where it is.
    const held = !active || active === document.body || panel.backdrop.contains(active);
    if (discard) panel.panelView.closed?.();
    unmount(kind);
    save();
    // A failure of one of its controls moves to the status line.
    queueMicrotask(deps.drawn);
    if (held) focusOpener(panel.entry.opener);
  }

  // Tab stays inside the topmost modal when it is one of the host's.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const top = mounted.get(topmostModal(document));
    if (!top) return;
    event.preventDefault();
    const nodes = [...top.backdrop.querySelectorAll(FOCUSABLE)].filter((node) => !node.disabled && node.tabIndex >= 0 && shown(node));
    if (nodes.length === 0) return;
    const at = nodes.indexOf(document.activeElement);
    const next = event.shiftKey ? (at <= 0 ? nodes.length - 1 : at - 1) : (at + 1) % nodes.length;
    nodes[next].focus();
  });

  return {
    open,
    close: (kind) => close(kind, { discard: true }),
    /** The `view` of the answer to an action of this window; `opener` is the key of the control that sent it. */
    apply(change, opener) {
      if (MOVED_PANELS.has(change.close)) close(change.close, { id: change.id });
      // The server opened its copy of a spec panel itself.
      if (OPENED_BY_ANSWER.has(change.open)) open(change.open, { id: change.id, opener, send: false, full: change.full, told: change.open === 'spec' });
    },
    /** The spec that is open in this window, in the editor: '' for none, and for an answer form. */
    openSpec() {
      const entry = mounted.get('spec')?.entry;
      return entry && !entry.waiting ? entry.id : '';
    },
    /** Shows again what the window had open; called once, when the app is on the page. */
    restore() {
      if (restored) return;
      restored = true;
      const kept = view.part('panels').list;
      entries = Array.isArray(kept) ? kept.filter((entry) => MOVED_PANELS.has(entry?.kind)) : [];
      for (const entry of entries) mount(entry);
    },
    /** The renderer put the panel `surfaceId` on the page: the ones that were opened over it go back on top. */
    raise(surfaceId) {
      const other = [...document.body.children].find((node) => node.classList.contains('modal-backdrop') && node.dataset.surfaceId === surfaceId);
      if (!other) return;
      const active = document.activeElement;
      let moved;
      for (const { kind, over } of entries) {
        const backdrop = mounted.get(kind)?.backdrop;
        if (!backdrop || !over?.includes(surfaceId) || !(backdrop.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        document.body.append(backdrop);
        if (backdrop.contains(active)) moved = active;
      }
      moved?.focus({ preventScroll: true });
    },
    refresh() {
      for (const { tab } of mounted.values()) tab.refresh();
    },
    /** An event of the state stream named `areas`. */
    stateChanged(areas) {
      for (const { tab } of mounted.values()) if (areas.some((area) => tab.areas.includes(area))) tab.refresh();
    },
    /** An action of the panel `kind` was answered. */
    answered(kind) {
      mounted.get(kind)?.tab.answered();
    },
  };
}
