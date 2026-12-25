// The id of this browser window, sent with its actions: the server uses it to know which window asked for what.

const KEY = 'agent-mut.window';

/**
 * The id of the page in `win`; a reload keeps it. A browser copies sessionStorage when a tab is duplicated, so the id
 * is stored only while no page is live: it is written when a page is left and taken out when the next one loads. A
 * duplicate of a live tab finds nothing and gets its own.
 */
export function windowIdOf(win) {
  const made = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  try {
    const storage = win.sessionStorage;
    const id = storage.getItem(KEY) ?? made;
    storage.removeItem(KEY);
    win.addEventListener('pagehide', () => storage.setItem(KEY, id));
    // A page that comes back from the back/forward cache is live again.
    win.addEventListener('pageshow', () => storage.removeItem(KEY));
    return id;
  } catch {
    return made;
  }
}
