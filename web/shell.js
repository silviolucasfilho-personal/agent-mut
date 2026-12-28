// The shell of the web app: it owns the tab bar and the place where a tab is drawn. Its element is made once and the
// A2UI renderer puts that same element into the app surface where the tabs are; the renderer never draws inside it.
// The browser tabs are drawn here, each by its own module into its host. Every other tab is the renderer's, in a node
// right after the shell's element.

/** The components of the tabs that the shell draws instead of the renderer, and the name of each browser tab. */
export const BROWSER_TABS = {
  board_tab: 'board',
  dependencies_tab: 'dependencies',
  archived_tab: 'archived',
  flow_tab: 'flow',
  agents_tab: 'agents',
  activity_tab: 'activity',
  steps_tab: 'steps',
  insights_tab: 'insights',
  files_tab: 'files',
};

export function createShell({ el, view, hosts }) {
  const list = el('div', { class: 'tabs-list', role: 'tablist' });
  for (const host of hosts) {
    host.setAttribute('role', 'tabpanel');
    host.classList.add('tabs-panel');
    host.hidden = true;
  }
  const slot = el('div', { class: 'shell-slot' }, list, ...hosts);

  return {
    slot,
    /** The position of the window's tab among `tabs`; the first one until one is picked. */
    active: (titles) => Math.max(0, titles.indexOf(view.tab())),
    /** Draws the tab bar and shows `shown`, one of the hosts, or none. `select(index)` is called for a pick. */
    draw(titles, active, shown, key, select) {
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
      for (const host of hosts) host.hidden = host !== shown;
    },
  };
}
