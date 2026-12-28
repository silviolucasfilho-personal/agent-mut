// Lays out and draws the graph of dependencies, for the Dependencies tab and for the DependencyGraph component of a
// screen. An arrow points from a spec to the spec it depends on.

/**
 * `nodes` are `{ id, title, state, missing, cycle }`, `edges` `{ from, to, cycle }`; `keyPrefix` starts the key of each
 * node, and `open(id)` is called for a press on a spec that exists.
 */
export function drawDependencyGraph(nodes, edges, { keyPrefix, open }) {
  const W = 200;
  const H = 56;
  const GAP_X = 70;
  const GAP_Y = 24;
  const PAD = 16;
  const textOf = (value) => (value === undefined || value === null ? '' : String(value));
  const links = (Array.isArray(edges) ? edges : []).filter((e) => nodes.some((n) => n.id === e.from) && nodes.some((n) => n.id === e.to));
  // Layer = longest chain of dependencies below a spec. Bounded passes, so a cycle cannot loop.
  const layer = new Map(nodes.map((n) => [n.id, 0]));
  for (let pass = 0; pass < nodes.length; pass++) {
    let changed = false;
    for (const link of links) {
      if (layer.get(link.from) <= layer.get(link.to) && layer.get(link.to) < nodes.length - 1) {
        layer.set(link.from, layer.get(link.to) + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const rows = new Map();
  const place = new Map();
  for (const node of nodes) {
    const l = layer.get(node.id);
    const row = rows.get(l) ?? 0;
    rows.set(l, row + 1);
    place.set(node.id, { x: PAD + l * (W + GAP_X), y: PAD + row * (H + GAP_Y) });
  }
  const width = PAD * 2 + (Math.max(...layer.values()) + 1) * W + Math.max(...layer.values()) * GAP_X;
  const height = PAD * 2 + Math.max(...rows.values()) * H + (Math.max(...rows.values()) - 1) * GAP_Y;

  const NS = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs = {}, text) => {
    const node = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const svg = svgEl('svg', { class: 'dep-graph', width, height, viewBox: `0 0 ${width} ${height}`, role: 'group', 'aria-label': 'Dependencies between specs' });
  const defs = svgEl('defs');
  const marker = svgEl('marker', { id: 'dep-arrow', viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '8', markerHeight: '8', orient: 'auto-start-reverse' });
  marker.append(svgEl('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: 'dep-arrowhead' }));
  defs.append(marker);
  svg.append(defs);

  // The point where the line from the center of `a` toward the center of `b` leaves a's box.
  const edgePoint = (a, b) => {
    const ax = a.x + W / 2;
    const ay = a.y + H / 2;
    const dx = b.x + W / 2 - ax;
    const dy = b.y + H / 2 - ay;
    if (dx === 0 && dy === 0) return { x: ax, y: ay };
    const scale = Math.min(dx === 0 ? Infinity : W / 2 / Math.abs(dx), dy === 0 ? Infinity : H / 2 / Math.abs(dy));
    return { x: ax + dx * scale, y: ay + dy * scale };
  };
  for (const link of links) {
    const from = place.get(link.from);
    const to = place.get(link.to);
    const start = edgePoint(from, to);
    const end = edgePoint(to, from);
    // The arrowhead is at the dependency: the line runs from the dependent spec to the spec it depends on.
    svg.append(svgEl('line', { class: link.cycle ? 'dep-edge dep-cycle' : 'dep-edge', x1: start.x, y1: start.y, x2: end.x, y2: end.y, 'marker-end': 'url(#dep-arrow)' }));
  }
  const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  for (const node of nodes) {
    const { x, y } = place.get(node.id);
    const classes = ['dep-node', node.missing ? 'dep-missing' : '', node.cycle ? 'dep-cycle' : ''].filter(Boolean).join(' ');
    const label = `${node.title} (${node.state}${node.cycle ? ', in a cycle' : ''})`;
    const group = svgEl('g', node.missing
      ? { class: classes, role: 'img', 'aria-label': label, transform: `translate(${x} ${y})` }
      : { class: classes, tabindex: '0', role: 'button', 'aria-label': label, transform: `translate(${x} ${y})` });
    group.dataset.key = `${keyPrefix}|${node.id}`;
    group.append(svgEl('rect', { width: W, height: H, rx: 8 }));
    group.append(svgEl('text', { x: 12, y: 24, class: 'dep-title' }, clip(textOf(node.title), 26)));
    const state = node.missing ? 'missing' : `${node.id} · ${textOf(node.state)}${node.cycle ? ' · cycle' : ''}`;
    group.append(svgEl('text', { x: 12, y: 43, class: 'dep-state' }, state));
    if (!node.missing) {
      group.addEventListener('click', () => open(node.id));
      group.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open(node.id);
        }
      });
    }
    svg.append(group);
  }
  const wrap = document.createElement('div');
  wrap.className = 'dep-graph-wrap';
  wrap.append(svg);
  return wrap;
}
