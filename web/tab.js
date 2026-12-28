// What the browser tabs that mostly show data share (Archived, Activity, Steps, Insights, Dependencies and Files), as
// board.js does it for the Board: the read of an area, the standard message when it fails, the redraw that keeps focus,
// the caret and the scroll positions, and the controls. A tab reads only while it is on screen, and when it comes on
// screen; what the window holds of it is in view-state.js.

import { createBoardReads } from './board-reads.js';
import { deepEqual } from './redraw.js';

/** The buttons, fields and chips of a tab. Their keys and places are those of the components of the app surface. */
function createControls({ el, text }) {
  // The place names the item, so that the failure of a row's action stands next to that row.
  const place = (id, item = '') => ({ key: `${id}|${item}`, place: `app|${id}|${item}` });

  const button = (id, label, onclick, { variant = 'default', item = '', plain = false, disabled = false, title } = {}) =>
    el('button', { type: 'button', class: `button button-${variant}`, dataset: place(id, item), disabled, title, onclick }, text(label, 'body', plain));

  /** A one-line field. `value` is what it holds, `input(text)` is told of typing; Enter presses the button of its row. */
  function field(id, { label, placeholder, value, input }) {
    const node = el('input', {
      type: 'text',
      class: 'input',
      placeholder,
      dataset: place(id),
      oninput: (event) => input(event.target.value),
      onkeydown: (event) => {
        if (event.key !== 'Enter') return;
        const press = event.target.closest('.row')?.querySelector('button.button');
        if (!press) return;
        event.preventDefault();
        press.click();
      },
    });
    node.value = value;
    const wrap = el('label', { class: 'field' }, el('span', { class: 'field-label' }, label), node);
    wrap.style.flex = '1 1 0';
    wrap.style.minWidth = '0';
    return wrap;
  }

  /** A choice of one of `options` (`{ value, label }`), as chips. */
  const chips = (id, label, options, selected, pick) =>
    el(
      'div',
      { class: 'field' },
      el('span', { class: 'field-label' }, label),
      el(
        'div',
        { class: 'choices choices-chips', role: 'group', 'aria-label': label },
        ...options.map((option, index) =>
          el('button', { type: 'button', class: 'chip', 'aria-pressed': String(option.value === selected), dataset: place(id, index), onclick: () => pick(option.value) }, option.label),
        ),
      ),
    );

  const row = (align, ...children) => {
    const node = el('div', { class: 'row' }, ...children);
    if (align) node.style.alignItems = align;
    return node;
  };

  return {
    button,
    field,
    chips,
    row,
    column: (...children) => el('div', { class: 'column' }, ...children),
    card: (child) => el('div', { class: 'card' }, child),
    badge: (value, tone) => el('span', { class: `badge${tone ? ` badge-${tone}` : ''}` }, value),
    /** `value` as inline Markdown; `plain` for text of a model or a path. */
    text,
    plain: (value, variant = 'body') => text(value, variant, true),
  };
}

/**
 * The tab `name`. `areas` are those of `/api/stream` it reads again for. `url()` is what it reads now, from what the
 * window holds; `draw(data, controls)` builds its content; `reset()` drops what was typed and not applied. `deps` are
 * those of the Board (see board.js); `request(url)` answers `{ status, body }`.
 */
export function createTab({ el, text, view, startId, request, stale, act, redraw, drawn }, { name, areas, url, draw, reset }) {
  const host = el('div', { class: `tab-host ${name}-host` });
  const controls = createControls({ el, text });
  /** What is to be drawn, and what is on screen. */
  let data;
  let shown;
  /** Set when what the window holds changed, so that the same data is drawn again. */
  let dirty = false;
  const drawing = { draw: () => render() };

  const reads = createBoardReads({
    current: () => ({ url: url(), startId: startId() }),
    request: ({ url: asked, startId: id }) => request(`${asked}${asked.includes('?') ? '&' : '?'}startId=${encodeURIComponent(id)}`),
    draw: (body) => {
      // An answer with nothing to draw: the tab asked for something else meanwhile.
      if (body === null) return;
      data = body;
      redraw(drawing);
    },
    held: () => false,
    stale,
    failed: (message) => {
      data = undefined;
      shown = undefined;
      host.replaceChildren(el('p', { class: 'render-error', role: 'alert' }, message));
    },
    replaces: true,
  });

  let asking = false;
  /** Reads the area again while the tab is on screen; the calls of one turn make one read. */
  function refresh() {
    if (asking || host.hidden) return;
    asking = true;
    setTimeout(() => {
      asking = false;
      reads.read();
    }, 0);
  }

  /** A hidden or detached element gives and takes no useful offsets. */
  const onScreen = () => shown !== undefined && host.isConnected && !host.hidden;
  /** What scrolls sideways inside a tab: the dependency graph. */
  const wide = () => host.querySelector('.dep-graph-wrap');

  function capture() {
    if (onScreen()) view.setPart(name, { scroll: { x: wide()?.scrollLeft ?? 0, y: window.scrollY } });
  }

  function restore() {
    if (!onScreen()) return;
    const held = view.part(name).scroll;
    const node = wide();
    if (node) node.scrollLeft = Number(held?.x) || 0;
    window.scrollTo(window.scrollX, Number(held?.y) || 0);
  }
  host.addEventListener('scroll', capture, true);
  window.addEventListener('scroll', capture);

  function render() {
    if (data === undefined || (!dirty && deepEqual(data, shown))) return;
    capture();
    const active = host.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = active?.dataset.key;
    const caret = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
    host.replaceChildren(draw(data, controls));
    shown = data;
    dirty = false;
    drawn();
    restore();
    if (!focusKey) return;
    const node = host.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
    if (!node) return;
    node.focus({ preventScroll: true });
    if (caret && node.setSelectionRange) node.setSelectionRange(caret[0], caret[1]);
  }

  /** Draws the same data again, for a change of what the window holds or of how it is drawn. */
  function repaint() {
    dirty = true;
    redraw(drawing);
  }

  return {
    host,
    areas,
    refresh,
    repaint,
    capture,
    restore,
    /** What the window holds of the tab changed: drawn with it at once, and the area is read for it. */
    changed(values) {
      view.setPart(name, values);
      repaint();
      refresh();
    },
    /** An action was answered: what was read before it is not drawn, and the area is read again. */
    answered() {
      reads.outdate();
      refresh();
    },
    /** Leaving the tab discards what was typed in it. */
    clearInputs() {
      if (!reset) return;
      reset();
      repaint();
    },
    act: (component, item, action, context) => act(component, item, action, context),
  };
}
