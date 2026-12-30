// What the browser tabs that mostly show data share (Archived, Activity, Steps, Insights, Dependencies and Files), as
// board.js does it for the Board: the read of an area, the standard message when it fails, the redraw that keeps focus,
// the caret and the scroll positions, and the controls. A tab reads only while it is on screen, and when it comes on
// screen; what the window holds of it is in view-state.js.

import { createBoardReads } from './board-reads.js';
import { deepEqual } from './redraw.js';

/**
 * The buttons, fields and chips of a tab. Their places start with `surface`: `app` for a tab; a panel (see panels.js)
 * has its own.
 */
function createControls({ el, text }, surface) {
  // The place names the item, so that the failure of a row's action stands next to that row.
  const place = (id, item = '') => ({ key: `${id}|${item}`, place: `${surface}|${id}|${item}` });

  const button = (id, label, onclick, { variant = 'default', item = '', plain = false, disabled = false, title } = {}) =>
    el('button', { type: 'button', class: `button button-${variant}`, dataset: place(id, item), disabled, title, onclick }, text(label, 'body', plain));

  /**
   * A field. `value` is what it holds, `input(text)` is told of typing; in a one-line field Enter presses the first
   * button of its row. `variant` is `longText`, `number` or `digits`, or left out for a line of text. `grow` is
   * its share of a row, 0 for none.
   */
  function field(id, { label, placeholder, value, input, variant, item = '', disabled = false, readOnly = false, grow = 1 }) {
    const common = { class: 'input', placeholder, dataset: place(id, item), disabled, readOnly, oninput: (event) => input(event.target.value) };
    let node;
    if (variant === 'longText') node = el('textarea', { ...common, rows: 16 });
    else {
      node = el('input', {
        ...common,
        type: variant === 'number' ? 'number' : 'text',
        min: variant === 'number' ? '1' : undefined,
        inputMode: variant === 'digits' ? 'numeric' : undefined,
        onkeydown: (event) => {
          if (event.key !== 'Enter') return;
          const press = event.target.closest('.row')?.querySelector('button.button');
          if (!press) return;
          event.preventDefault();
          press.click();
        },
      });
    }
    node.value = value;
    const narrow = variant === 'number' || variant === 'digits';
    const wrap = el('label', { class: `field${narrow ? ' field-narrow' : ''}` }, el('span', { class: 'field-label' }, label), node);
    if (grow && !narrow) {
      wrap.style.flex = `${grow} 1 0`;
      wrap.style.minWidth = '0';
    }
    return wrap;
  }

  const checkbox = (id, label, checked, change, { item = '', disabled = false } = {}) =>
    el(
      'label',
      { class: 'checkbox' },
      el('input', { type: 'checkbox', checked, disabled, dataset: place(id, item), onchange: (event) => change(event.target.checked) }),
      el('span', {}, label),
    );

  /**
   * A choice among `options` (`{ value, label, disabled }`), as chips. `selected` is one value, or the list of the
   * pressed ones; `pick(value)` is told of a press.
   */
  const chips = (id, label, options, selected, pick, { item = '', disabled = false } = {}) =>
    el(
      'div',
      { class: 'field' },
      el('span', { class: 'field-label' }, label),
      el(
        'div',
        { class: 'choices choices-chips', role: 'group', 'aria-label': label },
        ...options.map((option, index) =>
          el(
            'button',
            {
              type: 'button',
              class: 'chip',
              disabled: disabled || option.disabled === true,
              'aria-pressed': String(Array.isArray(selected) ? selected.includes(option.value) : option.value === selected),
              dataset: place(id, item ? `${item}:${index}` : index),
              onclick: () => pick(option.value),
            },
            option.label,
          ),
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
    checkbox,
    chips,
    row,
    /** The `dataset` of a control that the module builds itself. */
    place,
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
 * window holds; `draw(data, controls)` builds its content; `reset()` drops what was typed and not applied;
 * `arrived(data)` is told of each answer that is to be drawn, and says whether to draw it even when it is the same. `deps` are
 * those of the Board (see board.js); `request(url)` answers `{ status, body }`.
 *
 * With `panel`, it is the content of a panel: the panel scrolls, not the window, so what scrolls inside keeps its
 * position over a redraw and nothing is kept in view-state.js. `surface` names it in the places of its controls.
 */
export function createTab({ el, text, view, startId, request, stale, act, redraw, drawn, framed, scrolled }, { name, areas, url, draw, reset, arrived, missing, panel = false, surface = 'app' }) {
  const host = el('div', { class: `tab-host ${name}-host` });
  const controls = createControls({ el, text }, surface);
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
      if (arrived?.(body)) dirty = true;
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
    missing,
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

  /**
   * A hidden or detached element gives and takes no useful offsets. Nor is the window's position restored or saved
   * before `framed()`: what is above the tab may still grow, and the browser moves the window with it.
   */
  const onScreen = () => !panel && framed() && shown !== undefined && host.isConnected && !host.hidden;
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
    scrolled();
  }

  /** The person scrolled before the tab's first draw: where they are now is what is held, and the draw leaves them there. */
  function keepScroll() {
    if (!panel && shown === undefined && !host.hidden) view.setPart(name, { scroll: { x: view.part(name).scroll?.x ?? 0, y: window.scrollY } });
  }
  if (!panel) {
    host.addEventListener('scroll', capture, true);
    window.addEventListener('scroll', capture);
  }

  function render() {
    if (data === undefined || (!dirty && deepEqual(data, shown))) return;
    capture();
    const active = host.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = active?.dataset.key;
    // A checkbox or a number field has no caret: its selectionStart is null, and setting one on it throws.
    const caret = typeof active?.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    const scrolls = panel ? [...host.querySelectorAll('[data-key]')].filter((node) => node.scrollTop > 0).map((node) => [node.dataset.key, node.scrollTop]) : [];
    host.replaceChildren(draw(data, controls));
    shown = data;
    dirty = false;
    drawn();
    restore();
    for (const [key, top] of scrolls) {
      const node = host.querySelector(`[data-key="${CSS.escape(key)}"]`);
      if (node) node.scrollTop = top;
    }
    if (!focusKey) return;
    const node = host.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
    if (!node) return;
    node.focus({ preventScroll: true });
    if (caret) node.setSelectionRange?.(caret[0], caret[1]);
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
    /** Draws `body` in the place of what was read: of a panel whose item is gone and that stays open. */
    show(body) {
      data = body;
      redraw(drawing);
    },
    capture,
    restore,
    keepScroll,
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
    act: (...action) => act(...action),
  };
}
