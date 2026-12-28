// The shell of the web app: it owns the tab bar and the place where a tab is drawn. Its element is made once and the
// A2UI renderer puts that same element into the app surface where the tabs are; the renderer never draws inside it.
// The Board is drawn here, by board.js. Every other tab is the renderer's, in a node right after the shell's element.

/** The component of the Board tab, which the shell draws instead of the renderer. */
export const BOARD_TAB = 'board_tab';

export function createShell({ el, view, board }) {
  const list = el('div', { class: 'tabs-list', role: 'tablist' });
  board.host.setAttribute('role', 'tabpanel');
  board.host.classList.add('tabs-panel');
  board.host.hidden = true;
  const slot = el('div', { class: 'shell-slot' }, list, board.host);

  return {
    slot,
    /** The position of the window's tab among `tabs`; the first one until one is picked. */
    active: (titles) => Math.max(0, titles.indexOf(view.tab())),
    /** Draws the tab bar and shows or hides the Board. `select(index)` is called for a pick. */
    draw(titles, active, onBoard, key, select) {
      list.replaceChildren(
        ...titles.map((title, index) =>
          el(
            'button',
            {
              type: 'button',
              role: 'tab',
              class: 'tab',
              'aria-selected': String(index === active),
              tabIndex: index === active ? 0 : -1,
              dataset: { key: `${key}|tab${index}` },
              onclick: () => select(index),
              onkeydown: (event) => {
                const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                if (step) select((index + step + titles.length) % titles.length);
              },
            },
            title,
          ),
        ),
      );
      board.host.hidden = !onBoard;
    },
  };
}
