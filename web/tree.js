// The pure part of the Tree component of the web renderer, kept free of DOM globals so it can be tested.
// A node is {id, label, detail?, children?}; `expanded` is the list of ids whose children are shown.

const childrenOf = (node) => (Array.isArray(node?.children) ? node.children : []);

/**
 * The rows a tree shows, top to bottom: every node whose ancestors are all expanded, with its depth and the id of
 * its parent (null at the top). A node id that comes again is left out, so that every row has its own id.
 */
export function visibleRows(nodes, expanded, maxDepth = 40) {
  const open = new Set((Array.isArray(expanded) ? expanded : []).map(String));
  const seen = new Set();
  const rows = [];
  const walk = (list, depth, parentId) => {
    if (!Array.isArray(list) || depth > maxDepth) return;
    for (const node of list) {
      if (node === null || typeof node !== 'object') continue;
      const id = String(node.id ?? '');
      if (seen.has(id)) continue;
      seen.add(id);
      const hasChildren = childrenOf(node).length > 0;
      const isExpanded = hasChildren && open.has(id);
      rows.push({ id, label: String(node.label ?? id), depth, hasChildren, isExpanded, parentId });
      if (isExpanded) walk(node.children, depth + 1, id);
    }
  };
  walk(nodes, 0, null);
  return rows;
}

/** The expanded list with `id` opened when it was closed, and closed when it was open. */
export const toggleExpanded = (expanded, id) => (expanded.includes(id) ? expanded.filter((item) => item !== id) : [...expanded, id]);

/**
 * What a key does on the focused row: ArrowDown and ArrowUp move the focus, ArrowRight opens a closed node or moves
 * to its first child, ArrowLeft closes an open node or moves to its parent, Enter selects the focused node (`select`).
 * Returns the focus and the expanded list after the key; undefined for any other key, or without rows.
 */
export function treeKey(rows, focusedId, expanded, key) {
  const list = (Array.isArray(expanded) ? expanded : []).map(String);
  const index = Math.max(0, rows.findIndex((row) => row.id === focusedId));
  const row = rows[index];
  if (!row) return undefined;
  const to = (id, next = list) => ({ focusedId: id, expanded: next });
  switch (key) {
    case 'ArrowDown':
      return to(rows[Math.min(index + 1, rows.length - 1)].id);
    case 'ArrowUp':
      return to(rows[Math.max(index - 1, 0)].id);
    case 'ArrowRight':
      if (!row.hasChildren) return to(row.id);
      if (!row.isExpanded) return to(row.id, [...list, row.id]);
      return to(rows[index + 1]?.id ?? row.id);
    case 'ArrowLeft':
      if (row.isExpanded) return to(row.id, list.filter((id) => id !== row.id));
      return to(row.parentId ?? row.id);
    case 'Enter':
      return { ...to(row.id), select: row.id };
    default:
      return undefined;
  }
}
