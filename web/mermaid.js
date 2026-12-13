// Mermaid rendering state for the web renderer, kept free of DOM globals so it can be tested.
// `load` returns the mermaid library, `cleanup(id)` removes what mermaid leaves in the page,
// `onChange()` asks for a redraw once a diagram is ready or has failed.

/** The theme name for the host's colour scheme. */
export const mermaidTheme = (prefersDark) => (prefersDark ? 'dark' : 'light');

/** Removes elements that load a remote resource (img, iframe, ...) from SVG text, as a second guard. */
export function stripRemoteElements(svg) {
  const names = 'img|image|iframe|video|audio|source|object|embed|link|script';
  return String(svg)
    .replace(new RegExp(`<(${names})\\b[^>]*>([\\s\\S]*?<\\/\\1\\s*>)?`, 'gi'), '');
}

/**
 * Builds the node for a diagram state with `doc` (the page's document). The SVG is the only markup;
 * it comes from mermaid's strict mode. The source and the error are only ever set as text.
 */
export function buildMermaidNode(doc, result, { source, label }) {
  const make = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  if (result.state === 'loading') {
    const node = make('div', 'mermaid mermaid-loading', 'Rendering diagram…');
    node.setAttribute('role', 'status');
    node.setAttribute('aria-label', label);
    return node;
  }
  if (result.state === 'error') {
    const node = make('div', 'mermaid mermaid-error');
    const code = make('code', '', source);
    const pre = make('pre');
    pre.append(code);
    node.append(make('p', 'render-error', `Could not draw the diagram: ${result.error}`), pre);
    return node;
  }
  const node = make('div', 'mermaid');
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', label);
  node.innerHTML = result.svg;
  return node;
}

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
        // htmlLabels off: labels are SVG text, not HTML, so no <img> can come in through a label.
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: theme === 'dark' ? 'dark' : 'default',
          suppressErrorRendering: true,
          htmlLabels: false,
          flowchart: { htmlLabels: false },
        });
        const { svg } = await mermaid.render(id, source);
        remember(key, { state: 'ready', svg: stripRemoteElements(svg) });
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
