// Mermaid rendering state for the web renderer, kept free of DOM globals so it can be tested.
// `load` returns the mermaid library, `cleanup(id)` removes what mermaid leaves in the page,
// `onChange()` asks for a redraw once a diagram is ready or has failed.

export function createMermaidEngine({ load, cleanup = () => {}, onChange = () => {}, maxEntries = 50 }) {
  const results = new Map(); // `${theme}|${source}` -> { state: 'ready', svg } | { state: 'error', error }
  const pending = new Set();
  let queue = Promise.resolve();
  let count = 0;

  const remember = (key, result) => {
    results.delete(key);
    results.set(key, result);
    // The oldest results go first, so a source that changes often cannot grow the cache without limit.
    while (results.size > maxEntries) results.delete(results.keys().next().value);
  };

  function start(key, theme, source) {
    pending.add(key);
    const id = `agent-mut-mermaid-${++count}`;
    // One render at a time: initialize and render for a theme must not interleave with another theme's.
    queue = queue
      .then(async () => {
        const mermaid = await load();
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: theme === 'dark' ? 'dark' : 'default', suppressErrorRendering: true });
        const { svg } = await mermaid.render(id, source);
        remember(key, { state: 'ready', svg });
      })
      .catch((error) => remember(key, { state: 'error', error: String(error?.message ?? error).split('\n')[0].slice(0, 200) }))
      .finally(() => {
        cleanup(id);
        pending.delete(key);
        onChange();
      });
  }

  return {
    /** The current state of a diagram. Starts rendering it when it is new. */
    get(source, theme) {
      const key = `${theme}|${source}`;
      const result = results.get(key);
      if (result) {
        remember(key, result);
        return result;
      }
      if (!pending.has(key)) start(key, theme, source);
      return { state: 'loading' };
    },
    size: () => results.size,
  };
}
