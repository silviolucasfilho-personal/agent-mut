// The Board as an ordinary browser component: it reads `GET /api/areas/board` and changes it only through the actions.
// It is drawn into its host, which the shell owns (shell.js). What the window holds of it (the Done filter and the
// scroll positions) is in view-state.js; which answer is drawn is in board-reads.js.

import { createBoardReads } from './board-reads.js';
import { deepEqual } from './redraw.js';

const DRAG_TYPE = 'application/x-agent-mut-card';

/**
 * `deps`: `el` and `text(value, variant, plain)` of dom.js; `view` (view-state.js); `startId()`; `request(url)`,
 * which answers `{ status, body }`; `stale()`, for a 409; `act(componentId, item, name, context, applied)`, which sends
 * an action and calls `applied` once it was applied; `redraw()`, which asks for `render()` to be called when no press
 * is in progress; `drawn()`, called after each drawing; `released()`, called when a drag ends.
 */
export function createBoard({ el, text, view, startId, request, stale, act, redraw, drawn, released }) {
  const host = el('div', { class: 'board-host' });
  /** What is to be drawn, and what is on screen. */
  let data;
  let shown;
  /** What is typed in the fields; it stays through a redraw. */
  const inputs = { title: '', iteration: '', outcome: '' };
  let dragging = false;

  const reads = createBoardReads({
    current: () => ({ done: view.done(), startId: startId() }),
    request: ({ done, startId: id }) => request(`/api/areas/board?startId=${encodeURIComponent(id)}${done ? `&done=${encodeURIComponent(done)}` : ''}`),
    draw: (body) => {
      data = body;
      redraw();
    },
    held: () => dragging,
    stale,
    // In the Board's place; the first answer that is drawn replaces it.
    failed: (message) => host.replaceChildren(el('p', { class: 'render-error', role: 'alert' }, message)),
  });

  let asking = false;
  /** Reads the board again; the calls of one turn make one read. */
  function refresh() {
    if (asking) return;
    asking = true;
    setTimeout(() => {
      asking = false;
      reads.read();
    }, 0);
  }

  // --- Scroll positions ---------------------------------------------------------

  /** A hidden or detached element gives and takes no useful offsets. */
  const onScreen = () => shown !== undefined && host.isConnected && !host.hidden;
  const row = () => host.querySelector('.board-row');
  const columns = () => [...host.querySelectorAll('.kanban-cards')];

  function capture() {
    if (!onScreen()) return;
    view.setScroll({ x: row()?.scrollLeft ?? 0, columns: Object.fromEntries(columns().map((node) => [node.dataset.column, node.scrollTop])) });
  }

  function restore() {
    if (!onScreen()) return;
    const held = view.scroll();
    for (const node of columns()) node.scrollTop = held.columns[node.dataset.column] ?? 0;
    const board = row();
    if (board) board.scrollLeft = held.x;
  }
  host.addEventListener('scroll', capture, true);

  // --- Actions ------------------------------------------------------------------

  /** Sends what was typed in the field `name`; once it was applied, the field is emptied unless it changed since. */
  function submit(component, action, key, name) {
    const sent = inputs[name];
    act(component, '', action, { [key]: sent }, () => {
      if (inputs[name] !== sent) return;
      inputs[name] = '';
      const field = host.querySelector(`[data-input="${name}"]`);
      if (field) field.value = '';
    });
  }

  const button = (id, label, onclick, variant = 'default') =>
    el('button', { type: 'button', class: `button button-${variant}`, dataset: { key: `${id}|`, place: `app|${id}|` }, onclick }, text(label));

  function field(id, name, label, placeholder) {
    const input = el('input', {
      type: 'text',
      class: 'input',
      placeholder,
      dataset: { key: `${id}|`, input: name },
      oninput: (event) => {
        inputs[name] = event.target.value;
      },
      // Enter presses the button of the row.
      onkeydown: (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        event.target.closest('.row')?.querySelector('button.button')?.click();
      },
    });
    input.value = inputs[name];
    const node = el('label', { class: 'field' }, el('span', { class: 'field-label' }, label), input);
    node.style.flex = '1 1 0';
    node.style.minWidth = '0';
    return node;
  }

  const weighted = (node) => {
    node.style.flex = '1 1 0';
    node.style.minWidth = '0';
    return node;
  };

  const aligned = (className, align, ...children) => {
    const node = el('div', { class: className }, ...children);
    node.style.alignItems = align;
    return node;
  };

  // --- Cards and columns --------------------------------------------------------

  function card(item) {
    const open = () => act('board_card', item.id, 'spec.open', { id: item.id });
    const badge = (value, tone) => el('span', { class: `badge${tone ? ` badge-${tone}` : ''}` }, value);
    const node = el(
      'div',
      {
        class: 'kanban-card',
        draggable: true,
        tabIndex: 0,
        role: 'button',
        dataset: { key: `board_card|${item.id}`, place: `app|board_card|${item.id}`, card: item.id },
        // A click on a link inside the card (the pull request) follows the link and does not open the spec.
        onclick: (event) => {
          if (!event.target.closest?.('a')) open();
        },
        onkeydown: (event) => {
          if (event.target.closest?.('a')) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            open();
          }
        },
      },
      el(
        'div',
        { class: 'column' },
        text(item.title),
        el('div', { class: 'row' }, badge(item.ref), badge(item.state, item.tone)),
        // What the agent is doing now: plain text, since a path may hold Markdown characters.
        text(item.progress, 'caption', true),
        text(item.pr),
        text(item.claim),
      ),
    );
    node.addEventListener('dragstart', (event) => {
      dragging = true;
      event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(item.id));
      event.dataTransfer.effectAllowed = 'move';
      node.classList.add('kanban-dragging');
    });
    node.addEventListener('dragend', () => {
      node.classList.remove('kanban-dragging');
      dragging = false;
      reads.flush();
      released();
    });
    return node;
  }

  /** `item.off` marks a switched-off column that still holds cards: it is marked, and nothing is dropped on it. */
  function column(item) {
    const title = item.agent ? `${item.title} · ${item.agent}` : item.title;
    const body = el('div', { class: 'kanban-cards', dataset: { key: `board_column_${item.id}|`, column: item.id } });
    body.append(...item.cards.map(card));
    if (item.cards.length === 0 && !item.off) body.append(el('p', { class: 'empty' }, 'Drop a spec here'));
    const node = weighted(
      el(
        'section',
        { class: `kanban-column${item.off ? ' kanban-off' : ''}`, 'aria-label': item.off ? `${title} · switched off` : title, dataset: { place: `app|board_column_${item.id}|` } },
        el('header', { class: 'kanban-header' }, el('h3', {}, title), ...(item.off ? [el('span', { class: 'badge kanban-off-mark' }, 'switched off')] : []), el('span', { class: 'badge' }, item.count)),
        body,
      ),
    );
    const accepts = (event) => !item.off && event.dataTransfer?.types.includes(DRAG_TYPE);
    node.addEventListener('dragover', (event) => {
      if (!accepts(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      node.classList.add('kanban-over');
    });
    node.addEventListener('dragleave', (event) => {
      if (!node.contains(event.relatedTarget)) node.classList.remove('kanban-over');
    });
    node.addEventListener('drop', (event) => {
      if (!accepts(event)) return;
      event.preventDefault();
      node.classList.remove('kanban-over');
      let moved;
      try {
        moved = JSON.parse(event.dataTransfer.getData(DRAG_TYPE));
      } catch {
        return;
      }
      act(`board_column_${item.id}`, '', 'spec.move', { column: item.id, card: moved });
    });
    return node;
  }

  // --- The whole Board ------------------------------------------------------------

  function doneFilter() {
    const chips = el('div', { class: 'choices choices-chips', role: 'group', 'aria-label': 'Done column' });
    for (const mode of data.doneModes) {
      chips.append(
        el(
          'button',
          {
            type: 'button',
            class: 'chip',
            'aria-pressed': String(mode.value === (view.done() || data.done)),
            dataset: { key: `board_done_filter|${mode.value}` },
            onclick: () => {
              view.setDone(mode.value);
              for (const chip of chips.children) chip.setAttribute('aria-pressed', String(chip.dataset.key === `board_done_filter|${mode.value}`));
              reads.read();
            },
          },
          mode.label,
        ),
      );
    }
    return el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Done column'), chips);
  }

  function draw() {
    const runRow = aligned(
      'row',
      'center',
      weighted(text(data.run)),
      button('run_start_button', 'Start run', () => act('run_start_button', '', 'run.start', {}), 'primary'),
      button('run_stop_button', 'Stop run', () => act('run_stop_button', '', 'run.stop', {})),
      button('run_report_button', 'Report', () => act('run_report_button', '', 'run.report', {})),
    );
    const iteration = aligned(
      'row',
      'flex-end',
      weighted(text(data.iteration.status, 'body', true)),
      ...(data.iteration.open
        ? [
            field('iteration_outcome', 'outcome', 'Outcome', 'What did it achieve? One paragraph.'),
            button('iteration_end_button', 'End iteration', () => submit('iteration_end_button', 'iteration.end', 'outcome', 'outcome')),
          ]
        : [
            field('iteration_title', 'iteration', 'Iteration', 'What are you working on outside the board?'),
            button('iteration_start_button', 'Start iteration', () => submit('iteration_start_button', 'iteration.start', 'title', 'iteration')),
          ]),
    );
    const newSpec = aligned(
      'row',
      'flex-end',
      field('board_new_title', 'title', 'New spec', 'What should be built?'),
      button('board_add_spec', 'Add spec', () => submit('board_add_spec', 'spec.create', 'title', 'title')),
    );
    // A switched-off column is left out once it is empty, as in the Markdown view.
    const board = aligned('row board-row', 'stretch', ...data.columns.filter((one) => !one.off || one.total > 0).map(column));
    return el('div', { class: 'column' }, runRow, iteration, newSpec, ...(data.columns.some((one) => one.closes) ? [doneFilter()] : []), board);
  }

  /** Draws what was last read, keeping focus, the caret and the scroll positions. Not while a card is dragged. */
  function render() {
    if (data === undefined || dragging || deepEqual(data, shown)) return;
    capture();
    const active = host.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = active?.dataset.key;
    const caret = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
    host.replaceChildren(draw());
    shown = data;
    drawn();
    restore();
    if (!focusKey) return;
    const node = host.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
    if (!node) return;
    node.focus({ preventScroll: true });
    if (caret && node.setSelectionRange) node.setSelectionRange(caret[0], caret[1]);
  }

  return {
    host,
    render,
    refresh,
    capture,
    restore,
    dragging: () => dragging,
    /** An action was answered: what was read before it is not drawn, and the board is read again. */
    answered() {
      reads.outdate();
      refresh();
    },
    /** Leaving the tab discards what was typed in it. */
    clearInputs() {
      for (const name of Object.keys(inputs)) inputs[name] = '';
      for (const input of host.querySelectorAll('[data-input]')) input.value = '';
    },
  };
}
