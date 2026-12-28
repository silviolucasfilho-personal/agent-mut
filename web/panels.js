// The panel host: it owns the panels of a window that are browser components (see panel-views.js). Which are open, in
// which order and from which control is the window's own, kept in view-state.js, so it survives a reload and a restart,
// and closing one needs no server. Each is a modal as modal.js places it, on the same stack as the panels the renderer
// still draws: the one added last is on top, takes Escape and keeps Tab inside. The same panel opened again is replaced.
// The chat can also be docked beside the board, with a width (see dock.js): then it is no modal, is not on the stack,
// and neither takes Escape nor keeps Tab inside.

import { MAX_WIDTH, MIN_WIDTH, canDock, isDockedNow, keyWidth, pointerWidth, restoreDock, saveDock } from './dock.js';
import { PANEL_VIEWS } from './panel-views.js';
import { placeSurface, topmostModal } from './modal.js';
import { createTab } from './tab.js';

/** The surfaces of the server that the renderer does not draw: the host shows these panels. */
export const MOVED_PANELS = new Set(Object.keys(PANEL_VIEWS));

/** The panels that the `view` of an action's answer opens; the others open on the press, so that a late answer cannot bring a closed one back. */
const OPENED_BY_ANSWER = new Set(['settings', 'run_report', 'spec', 'chat']);

/** The panels that can be docked beside the board; every other one is always a modal. */
const DOCKABLE = new Set(['chat']);

const FOCUSABLE = 'button, a[href], input, textarea, select, [tabindex]';

/**
 * `deps` are those of the tabs (see tab.js), with `drafts`, `act(kind, component, name, context, applied, settled)`,
 * which sends an action as the host's, `tell(name, context)`, which tells the server which spec the window shows,
 * `gone(message)`, which says in the status line why a panel closed, and `storage`, the browser's storage of the project,
 * where the chat's open state and width were always kept.
 */
export function createPanelHost(deps) {
  const { el, view, startId, storage } = deps;
  /** What the window keeps, oldest first: `{ kind, id, opener, over, pick, stale }`. */
  let entries = [];
  /** kind -> { entry, tab, panelView, aside, backdrop, tools } of what is on screen; a docked one has no backdrop. */
  const mounted = new Map();
  let restored = false;
  /** The column beside the board, where a docked panel is. */
  const column = document.getElementById('panels');
  const dock = () => restoreDock(view.part('dock'), storage);

  const save = () => {
    view.setPart('panels', { list: entries.map(({ asked: _asked, ...entry }) => entry) });
    // The chat names the spec that is open in the window: it reads again, and draws nothing when that is the same one.
    mounted.get('chat')?.tab.refresh();
  };

  /** The spec that is open in this window, in the editor: '' for none, and for an answer form. */
  function openSpec() {
    const entry = mounted.get('spec')?.entry;
    return entry && !entry.waiting ? entry.id : '';
  }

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
      openSpec,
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
    const one = { entry, tab, panelView, close: panel.close };
    if (DOCKABLE.has(entry.kind)) one.tools = dockTools(one);
    one.aside = el('aside', { class: 'panel' }, one.tools?.handle, closer, one.tools?.bar, tab.host);
    mounted.set(entry.kind, one);
    place(one);
    tab.refresh();
    return { closer, panelView };
  }

  const markColumn = () => document.body.classList.toggle('has-panels', column.childElementCount > 0);

  const showWidth = (handle, width) => {
    column.style.setProperty('--panel-width', `${width}px`);
    handle.setAttribute('aria-valuenow', String(width));
  };

  /** Puts a panel on the page: docked beside the board, or as a modal on top of the others. */
  function place(one) {
    const { aside, entry, tools } = one;
    const docked = tools !== undefined && isDockedNow(dock(), window.innerWidth);
    aside.classList.remove('modal-panel', 'docked-panel', 'hosted-dock');
    if (docked) {
      aside.classList.add('docked-panel', 'hosted-dock');
      aside.dataset.surfaceType = entry.kind;
      showWidth(tools.handle, dock().width);
      column.append(aside);
      markColumn();
    } else one.backdrop = placeSurface(document, null, entry.kind, aside, one.close);
    tools?.draw(docked);
  }

  /** Takes a panel off the page. */
  function lift(one) {
    if (one.backdrop) one.backdrop.remove();
    else {
      one.aside.remove();
      column.style.removeProperty('--panel-width');
      markColumn();
    }
    one.backdrop = undefined;
  }

  /** What scrolls inside `node`, to put it back once the node is on the page again. */
  function keptScrolls(node) {
    const scrolls = [...node.querySelectorAll('*')].filter((one) => one.scrollTop > 0).map((one) => [one, one.scrollTop]);
    return () => {
      for (const [one, top] of scrolls) one.scrollTop = top;
    };
  }

  /** The person docked a modal panel, or opened a docked one as a window. What it shows stays the same node. */
  function setDocked(one, docked) {
    saveDock(view, storage, { docked });
    const scrollBack = keptScrolls(one.aside);
    lift(one);
    // A panel that becomes a modal is on top.
    entries = [...entries.filter((entry) => entry !== one.entry), one.entry];
    one.entry.over = beneath();
    place(one);
    scrollBack();
    save();
    // The control that was pressed is gone: its counterpart takes the focus.
    (docked ? one.tools.asWindow : one.tools.asDocked).focus({ preventScroll: true });
  }

  /**
   * The window got too narrow for a docked panel, or wide enough again: the panel is placed anew. As a dialog it goes
   * under the ones that are open, which were over the docked panel.
   */
  function fit(one) {
    const held = one.aside.contains(document.activeElement) ? document.activeElement : null;
    const scrollBack = keptScrolls(one.aside);
    lift(one);
    entries = [one.entry, ...entries.filter((entry) => entry !== one.entry)];
    one.entry.over = [];
    place(one);
    const lowest = [...document.body.children].find((node) => node.classList.contains('modal-backdrop'));
    if (one.backdrop && lowest !== one.backdrop) lowest.before(one.backdrop);
    scrollBack();
    save();
    const closer = one.aside.querySelector('.panel-close');
    if (held) (held.hidden ? closer : held).focus({ preventScroll: true });
    // A dialog takes the focus, unless another is over it.
    else if (one.backdrop && topmostModal(document) === one.entry.kind) closer.focus({ preventScroll: true });
  }

  /** The controls of a dockable panel: the handle that sets its width, *Dock* and *Open as window*. */
  function dockTools(one) {
    const { kind } = one.entry;
    const control = (name, label, docked) => el('button', { type: 'button', class: 'button', dataset: { key: `${kind}_${name}|` }, onclick: () => setDocked(one, docked) }, label);
    const asDocked = control('dock', 'Dock', true);
    const asWindow = control('window', 'Open as window', false);
    const handle = el('div', {
      class: 'dock-handle',
      role: 'separator',
      tabindex: '0',
      'aria-orientation': 'vertical',
      'aria-label': 'Resize chat',
      'aria-valuemin': String(MIN_WIDTH),
      'aria-valuemax': String(MAX_WIDTH),
      dataset: { key: `${kind}_resize|` },
    });
    const keep = (width) => {
      showWidth(handle, width);
      saveDock(view, storage, { width });
    };
    handle.addEventListener('keydown', (event) => {
      const width = keyWidth(dock().width, event.key);
      if (width === undefined) return;
      event.preventDefault();
      keep(width);
    });
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      handle.focus({ preventScroll: true });
      /** Set once the pointer moves: a click alone changes nothing. */
      let width;
      const move = (moved) => {
        width = pointerWidth(window.innerWidth, moved.clientX);
        showWidth(handle, width);
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', up);
        if (width !== undefined) keep(width);
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
      document.addEventListener('pointercancel', up);
    });
    let shownDocked = false;
    /** Shows the controls of the mode; a narrow window has no *Dock*. */
    const draw = (docked = shownDocked) => {
      shownDocked = docked;
      asDocked.hidden = docked || !canDock(window.innerWidth);
      asWindow.hidden = !docked;
      handle.hidden = !docked;
    };
    return { handle, asDocked, asWindow, bar: el('div', { class: 'panel-tools' }, asDocked, asWindow), draw };
  }

  window.addEventListener('resize', () => {
    for (const one of mounted.values()) {
      if (!one.tools) continue;
      // Without a backdrop it is docked now.
      if (isDockedNow(dock(), window.innerWidth) === !one.backdrop) one.tools.draw();
      else fit(one);
    }
  });

  function unmount(kind) {
    const one = mounted.get(kind);
    if (one) lift(one);
    mounted.delete(kind);
    entries = entries.filter((entry) => entry.kind !== kind);
  }

  /**
   * Opens a panel on top. `opener` is the key of the control that asked for it; `send` also asks the app to read.
   * `full` shows the editor also for a spec that waits; `told` says that the server knows that the window shows it.
   * A dockable panel that is open stays as it is, on top when it is a modal. `focus: false` leaves the focus where it
   * is, but for a modal, which takes it.
   */
  function open(kind, { id, opener, send = true, full, told, focus = true } = {}) {
    const there = DOCKABLE.has(kind) ? mounted.get(kind) : undefined;
    if (there) {
      if (there.backdrop && topmostModal(document) !== kind) {
        document.body.append(there.backdrop);
        entries = [...entries.filter((entry) => entry !== there.entry), there.entry];
        there.entry.over = beneath();
        save();
      }
      if (focus || there.backdrop) there.aside.querySelector('.panel-close').focus({ preventScroll: true });
      return;
    }
    // Found before the panel of the same kind goes, which may hold the control.
    const from = describe(opener);
    unmount(kind);
    const entry = { kind, ...(id === undefined ? {} : { id }), opener: from, over: beneath(), ...(full ? { full } : {}), ...(told ? { told: startId() } : {}) };
    entries.push(entry);
    if (DOCKABLE.has(kind)) saveDock(view, storage, { ...dock(), open: true });
    const { closer, panelView } = mount(entry);
    save();
    if (focus || mounted.get(kind).backdrop) closer.focus({ preventScroll: true });
    if (send) panelView.send?.();
  }

  /** Closes the panel `kind`; with `id`, only when it shows that. */
  function close(kind, { id, discard = false } = {}) {
    const panel = mounted.get(kind);
    if (!panel || (id !== undefined && panel.entry.id !== id)) return;
    const active = document.activeElement;
    // Focus that is elsewhere stays where it is.
    const held = !active || active === document.body || panel.aside.contains(active);
    if (discard) panel.panelView.closed?.();
    unmount(kind);
    if (DOCKABLE.has(kind)) saveDock(view, storage, { open: false });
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
      // A docked chat that an answer opens takes no focus from what the person does.
      if (OPENED_BY_ANSWER.has(change.open)) open(change.open, { id: change.id, opener, send: false, full: change.full, told: change.open === 'spec', focus: change.open !== 'chat' });
    },
    /** Puts the focus in the field of the panel `kind`, which is open. */
    focus(kind) {
      mounted.get(kind)?.panelView.focus?.();
    },
    openSpec,
    /** Shows again what the window had open; called once, when the app is on the page. */
    restore() {
      if (restored) return;
      restored = true;
      const kept = view.part('panels').list;
      entries = Array.isArray(kept) ? kept.filter((entry) => MOVED_PANELS.has(entry?.kind)) : [];
      // A window that has not chosen yet takes what the browser kept: the chat opens if it was open.
      for (const kind of DOCKABLE) {
        if (!MOVED_PANELS.has(kind) || view.part('dock').open !== undefined) continue;
        const state = dock();
        view.setPart('dock', state);
        if (state.open && !entries.some((entry) => entry.kind === kind)) entries.push({ kind, over: beneath() });
      }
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
