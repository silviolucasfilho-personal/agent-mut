import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultFlow } from '../src/core/flow.ts';
import { dependencyGraph } from '../src/core/select.ts';
import { Store } from '../src/core/store.ts';
import type { Spec } from '../src/core/store.ts';
import { tempProject } from './helpers.ts';

const spec = (id: string, column: string, dependencies?: string[]): Spec => ({
  id,
  title: `Spec ${id}`,
  body: '',
  column,
  dirty: false,
  updatedAt: '2025-01-01T00:00:00.000Z',
  pendingComments: [],
  dependencies,
});

test('the graph has a node for every Plan spec, with its title and state, and none for other stages', () => {
  const { nodes, edges } = dependencyGraph([spec('s1', 'plan'), spec('s2', 'build'), spec('s3', 'backlog')], defaultFlow());
  assert.deepEqual(nodes, [{ id: 's1', title: 'Spec s1', state: 'Plan' }]);
  assert.deepEqual(edges, []);
});

test('an edge points from the dependent spec to the spec it depends on', () => {
  const { edges } = dependencyGraph([spec('s1', 'plan', ['s2']), spec('s2', 'plan')], defaultFlow());
  assert.deepEqual(edges, [{ from: 's1', to: 's2' }]);
});

test('a spec without dependencies still appears', () => {
  const { nodes } = dependencyGraph([spec('s1', 'plan'), spec('s2', 'plan', ['s1'])], defaultFlow());
  assert.deepEqual(nodes.map((n) => n.id), ['s1', 's2']);
});

test('a dependency on a spec outside Plan, or on an unknown id, gives no edge and no node', () => {
  const { nodes, edges } = dependencyGraph([spec('s1', 'plan', ['s2', 's9', 's1']), spec('s2', 'build')], defaultFlow());
  assert.deepEqual(nodes.map((n) => n.id), ['s1']);
  assert.deepEqual(edges, []);
});

test('the graph is empty when no spec is in Plan', () => {
  assert.deepEqual(dependencyGraph([spec('s1', 'spec')], defaultFlow()), { nodes: [], edges: [] });
  assert.deepEqual(dependencyGraph([], defaultFlow()), { nodes: [], edges: [] });
});

test('dependencies persist, and specs saved without them still load', () => {
  const dir = tempProject();
  const first = new Store(dir);
  const a = first.createSpec({ title: 'A' });
  const b = first.createSpec({ title: 'B' });
  assert.equal(new Store(dir).getSpec(a.id)!.dependencies, undefined);
  first.saveSpec({ ...b, dependencies: [a.id] });
  assert.deepEqual(new Store(dir).getSpec(b.id)!.dependencies, [a.id]);
});
