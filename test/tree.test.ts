import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { treeComponents } from '../src/agents/views/panels.ts';
import { toggleExpanded, treeKey, visibleRows } from '../web/tree.js';

const nodes = [{ id: 'r', label: 'root', children: [{ id: 'a', label: 'A', children: [{ id: 'a1', label: 'A1' }] }, { id: 'b', label: 'B' }] }];

test('visibleRows shows the children of expanded nodes only, each with its depth and parent', () => {
  assert.deepEqual(visibleRows(nodes, ['r']), [
    { id: 'r', label: 'root', depth: 0, hasChildren: true, isExpanded: true, parentId: null },
    { id: 'a', label: 'A', depth: 1, hasChildren: true, isExpanded: false, parentId: 'r' },
    { id: 'b', label: 'B', depth: 1, hasChildren: false, isExpanded: false, parentId: 'r' },
  ]);
  assert.deepEqual(
    visibleRows(nodes, ['r', 'a']).map((row) => row.id),
    ['r', 'a', 'a1', 'b'],
  );
  // A node below a collapsed one stays hidden, even when it is expanded itself.
  assert.deepEqual(
    visibleRows(nodes, ['a']).map((row) => row.id),
    ['r'],
  );
  assert.deepEqual(visibleRows(undefined, undefined), []);
});

test('treeKey: Down and Up move, Right expands or moves to the first child, Left collapses or moves to the parent, Enter selects', () => {
  const expanded = ['r'];
  const rows = visibleRows(nodes, expanded);
  assert.deepEqual(treeKey(rows, 'r', expanded, 'ArrowDown'), { focusedId: 'a', expanded });
  assert.deepEqual(treeKey(rows, 'b', expanded, 'ArrowDown'), { focusedId: 'b', expanded });
  assert.deepEqual(treeKey(rows, 'a', expanded, 'ArrowUp'), { focusedId: 'r', expanded });
  assert.deepEqual(treeKey(rows, 'r', expanded, 'ArrowUp'), { focusedId: 'r', expanded });
  assert.deepEqual(treeKey(rows, 'a', expanded, 'ArrowRight'), { focusedId: 'a', expanded: ['r', 'a'] });
  assert.deepEqual(treeKey(rows, 'b', expanded, 'ArrowRight'), { focusedId: 'b', expanded });
  const open = visibleRows(nodes, ['r', 'a']);
  assert.deepEqual(treeKey(open, 'a', ['r', 'a'], 'ArrowRight'), { focusedId: 'a1', expanded: ['r', 'a'] });
  assert.deepEqual(treeKey(open, 'a', ['r', 'a'], 'ArrowLeft'), { focusedId: 'a', expanded: ['r'] });
  assert.deepEqual(treeKey(open, 'a1', ['r', 'a'], 'ArrowLeft'), { focusedId: 'a', expanded: ['r', 'a'] });
  assert.deepEqual(treeKey(rows, 'r', expanded, 'ArrowLeft'), { focusedId: 'r', expanded: [] });
  assert.deepEqual(treeKey(rows, 'b', expanded, 'Enter'), { focusedId: 'b', expanded, select: 'b' });
  assert.equal(treeKey(rows, 'b', expanded, 'x'), undefined);
  assert.equal(treeKey([], undefined, [], 'ArrowDown'), undefined);
});

test('toggleExpanded opens a closed node and closes an open one', () => {
  assert.deepEqual(toggleExpanded(['r'], 'a'), ['r', 'a']);
  assert.deepEqual(toggleExpanded(['r', 'a'], 'r'), ['a']);
});

test('Tree is in the catalog, and the trace tree panel draws it with the helpers, the tree roles and ARIA', async () => {
  assert.deepEqual(validateComponents([{ id: 'root', component: 'Tree', nodes: { '@path': '/nodes' }, selected: { '@path': '/selected' }, expanded: ['r'] }], { requireRoot: true }), []);
  assert.deepEqual(validateComponents([{ id: 'root', component: 'Tree' }]), ['"root": Tree requires `nodes`']);
  const panel = await readFile(new URL('../web/panel-views.js', import.meta.url), 'utf8');
  assert.match(panel, /import \{ toggleExpanded, treeKey, visibleRows \} from '\.\/tree\.js'/);
  for (const part of ["role: 'tree'", "role: 'treeitem'", "'aria-expanded'", "'aria-level'", "'aria-selected'"]) assert.ok(panel.includes(part), part);
  // The tree element has a key, so a redraw keeps its scroll position when a node is selected.
  assert.ok(panel.includes("class: 'tree', role: 'tree', 'aria-label': 'Tree', dataset: { key: 'trace_nodes' } }"), 'the tree element has dataset.key');
});

test('the trace tree panel has its heading, the trace id, and the tree and detail panes in a split row that the stylesheet widens and bounds', async () => {
  const components = treeComponents();
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  const byId = new Map(components.map((component) => [component.id, component]));
  for (const id of ['trace_tree_split', 'trace_nodes', 'trace_detail']) assert.ok(byId.has(id), id);
  const split = byId.get('trace_tree_split')!;
  assert.equal(split.component, 'Row');
  assert.equal(split.align, 'stretch');
  assert.deepEqual(split.children, ['trace_nodes', 'trace_detail']);
  // No weight: an inline flex would override the pane widths of the stylesheet.
  assert.equal('weight' in byId.get('trace_nodes')!, false);
  assert.equal('weight' in byId.get('trace_detail')!, false);
  const trace = components.find((component) => JSON.stringify(component.text) === JSON.stringify({ '@path': '/tree/trace' }));
  assert.ok(trace, 'a Text bound to /tree/trace');
  assert.equal(trace.variant, 'caption');
  assert.equal(trace.plain, true);
  // The heading only: the ✕ of the panel closes it, so there is no Close button to collide with it.
  const header = components.find((component) => component.component === 'Text' && component.text === 'Trace tree');
  assert.ok(header, 'a Trace tree heading');
  assert.equal(header.variant, 'h3');
  assert.equal(components.some((component) => component.component === 'Button'), false, 'no Close button');
  const root = byId.get('root')!;
  assert.deepEqual((root.children as string[]).slice(0, 2), [header.id, trace.id]);
  assert.equal((root.children as string[]).at(-1), 'trace_tree_split');

  const css = await readFile(new URL('../web/style.css', import.meta.url), 'utf8');
  for (const selector of ['#panels:has(.tree)', '.row:has(> .tree)', '.row:has(> .tree) > .tree', '.row:has(> .tree) > :last-child']) {
    assert.ok(css.includes(`${selector} {`), `web/style.css has a rule for ${selector}`);
  }
  assert.match(css, /@media \(min-width: 901px\) \{\s*#panels:has\(\.tree\) \{\s*--panel-width: min\(860px, 56vw\);/);
});
