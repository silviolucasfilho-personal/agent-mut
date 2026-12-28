// What one window shows, kept free of DOM globals so it can be tested: the open tab, the filter of the Done column,
// the scroll positions of the Board, and what each other browser tab holds (filters, the period, the opened file, scroll
// positions). It is kept in the sessionStorage of the window, under the project's name, so that it survives a redraw, a
// reload and the recovery after a restart, and two windows keep their own.

export const VIEW_KEY = 'agent-mut.view';

/** `storage` as `projectStorage` of chat-input.js gives it; a blocked one keeps the view as long as the page. */
export function createViewState(storage) {
  let held = {};
  try {
    held = JSON.parse(storage.getItem(VIEW_KEY)) ?? {};
  } catch {
    // Blocked or unreadable storage: the defaults.
  }
  const save = () => {
    try {
      storage.setItem(VIEW_KEY, JSON.stringify(held));
    } catch {
      // Then the view lasts as long as the page.
    }
  };
  return {
    /** The title of the open tab; '' until one is picked. */
    tab: () => (typeof held.tab === 'string' ? held.tab : ''),
    setTab(title) {
      held = { ...held, tab: title };
      save();
    },
    /** The mode of the Done filter; '' until one is picked, which is the server's default. */
    done: () => (typeof held.done === 'string' ? held.done : ''),
    setDone(mode) {
      held = { ...held, done: mode };
      save();
    },
    /** What the tab `name` holds; `{}` until something is set. */
    part: (name) => ({ ...held.parts?.[name] }),
    /** Sets some of what the tab `name` holds; the rest stays. */
    setPart(name, values) {
      held = { ...held, parts: { ...held.parts, [name]: { ...held.parts?.[name], ...values } } };
      save();
    },
    /** `{ x, columns: { id: top } }` of the Board. */
    scroll: () => ({ x: Number(held.scroll?.x) || 0, columns: { ...held.scroll?.columns } }),
    setScroll(scroll) {
      held = { ...held, scroll };
      save();
    },
  };
}
