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

const flow = defaultFlow();
const cycleIds = (specs: Spec[]) => dependencyGraph(specs, flow).nodes.filter((n) => n.cycle).map((n) => n.id);

test('the graph has a node for every spec in every column, with its title and state', () => {
  const { nodes, edges } = dependencyGraph([spec('s1', 'plan'), spec('s2', 'done'), spec('s3', 'backlog')], flow);
  assert.deepEqual(nodes.map((n) => [n.id, n.title, n.state]), [
    ['s1', 'Spec s1', 'Plan'],
    ['s2', 'Spec s2', 'Done'],
    ['s3', 'Spec s3', 'Backlog'],
  ]);
  assert.deepEqual(edges, []);
});

test('an edge points from the dependent spec to the spec it depends on, across columns', () => {
  const { edges } = dependencyGraph([spec('s1', 'backlog', ['s2']), spec('s2', 'done')], flow);
  assert.deepEqual(edges, [{ from: 's1', to: 's2', cycle: false }]);
});

test('a dependency on an unknown id gives a missing node and does not throw', () => {
  const { nodes, edges } = dependencyGraph([spec('s1', 'plan', ['s9'])], flow);
  assert.deepEqual(nodes.find((n) => n.id === 's9'), { id: 's9', title: 's9', state: 'missing', missing: true, cycle: false, dependencyCount: 0, dependentCount: 1 });
  assert.deepEqual(edges, [{ from: 's1', to: 's9', cycle: false }]);
});

test('the graph is empty without specs', () => {
  assert.deepEqual(dependencyGraph([], flow), { nodes: [], edges: [] });
});

test('a 2-node cycle, a longer cycle and a self-loop are marked, and other specs are not', () => {
  assert.deepEqual(cycleIds([spec('s1', 'plan', ['s2']), spec('s2', 'plan', ['s1']), spec('s3', 'plan', ['s1'])]), ['s1', 's2']);
  assert.deepEqual(cycleIds([spec('s1', 'plan', ['s2']), spec('s2', 'plan', ['s3']), spec('s3', 'plan', ['s1']), spec('s4', 'plan')]), ['s1', 's2', 's3']);
  assert.deepEqual(cycleIds([spec('s1', 'plan', ['s1']), spec('s2', 'plan', ['s1'])]), ['s1']);
  assert.deepEqual(cycleIds([spec('s1', 'plan', ['s2', 's3']), spec('s2', 'plan', ['s1']), spec('s3', 'plan', ['s4']), spec('s4', 'plan', ['s3'])]), ['s1', 's2', 's3', 's4']);
});

test('only the edges inside a cycle are marked', () => {
  const { edges } = dependencyGraph([spec('s1', 'plan', ['s2']), spec('s2', 'plan', ['s1']), spec('s3', 'plan', ['s1']), spec('s4', 'plan', ['s4'])], flow);
  assert.deepEqual(edges.filter((e) => e.cycle).map((e) => `${e.from}>${e.to}`), ['s1>s2', 's2>s1', 's4>s4']);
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
