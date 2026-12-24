import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultFlow } from '../src/core/flow.ts';
import { dependencyCycles, dependencyEntries, dependencyGraph, effectiveDependencies, nextSpec, waitingFor } from '../src/core/select.ts';
import { Store } from '../src/core/store.ts';
import type { Spec } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject, workspace } from './helpers.ts';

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

test('a dependency on a spec with an issue is stored as #N and listed once', () => {
  const specs = [{ ...spec('s1', 'plan'), issue: 12 }, spec('s2', 'plan')];
  assert.deepEqual(dependencyEntries(['s1', '#12', 's2', 's9', '#99'], specs), ['#12', 's2', 's9', '#99']);
});

test('the graph draws a #N dependency to its spec, and a #N that no spec has as missing', () => {
  const { nodes, edges } = dependencyGraph([spec('s1', 'plan', ['#12', '#99']), { ...spec('s2', 'plan'), issue: 12 }], flow);
  assert.deepEqual(edges.map((e) => `${e.from}>${e.to}`), ['s1>s2', 's1>#99']);
  assert.deepEqual(nodes.filter((n) => n.missing).map((n) => n.id), ['#99']);
});

test('loading a workspace replaces sN by #N once the target has an issue, without duplicates', () => {
  const dir = tempProject();
  const first = new Store(dir);
  const a = first.createSpec({ title: 'A', issue: 5 });
  const b = first.createSpec({ title: 'B' });
  first.saveSpec({ ...b, dependencies: [a.id, '#5'] });
  const loaded = new Store(dir).getSpec(b.id)!;
  assert.deepEqual(loaded.dependencies, ['#5']);
  assert.equal(loaded.updatedAt, b.updatedAt);
});

test('the push that shares a spec replaces sN by #N, and a failed push leaves sN', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const a = store.createSpec({ title: 'A' });
  const b = store.createSpec({ title: 'B' });
  store.saveSpec({ ...b, dependencies: [a.id] });
  const create = github.createIssue.bind(github);
  github.createIssue = async (input) => {
    if (input.title === 'A') throw new Error('gh failed');
    return create(input);
  };
  await syncAll(store, github);
  assert.deepEqual(store.getSpec(b.id)!.dependencies, [a.id]);
  github.createIssue = create;
  await syncAll(store, github);
  assert.deepEqual(store.getSpec(b.id)!.dependencies, [`#${store.getSpec(a.id)!.issue}`]);
});

test('a dependency added after the target is shared is stored as #N, and the panel removes it by either name', async () => {
  const space = workspace();
  const a = space.store.createSpec({ title: 'A', issue: 12 });
  const b = space.store.createSpec({ title: 'B' });
  await space.act('spec.save', { id: b.id, title: 'B', dependencies: [a.id] });
  assert.deepEqual(space.store.getSpec(b.id)!.dependencies, ['#12']);
  await space.act('spec.open', { id: b.id });
  assert.equal(space.dashboard.unsavedDeps(b.id), false);
  await space.act('spec.depRemove', { id: b.id, dep: a.id });
  assert.equal(space.dashboard.unsavedDeps(b.id), true);
  await space.act('spec.depAdd', { id: b.id, dep: a.id });
  assert.equal(space.dashboard.unsavedDeps(b.id), false);
});

test('the effective dependencies are the stored list and the text, each spec once, never itself', () => {
  const specs = [{ ...spec('s1', 'plan'), issue: 12 }, { ...spec('s2', 'plan'), issue: 13 }];
  const mine = { ...spec('s3', 'plan', ['s1', '#99', '#20']), issue: 20, body: 'Depends on #12, #13, #20' };
  assert.deepEqual(effectiveDependencies(mine, specs), [
    { entry: 's1', source: 'both' },
    { entry: '#99', source: 'list' },
    { entry: '#13', source: 'text' },
  ]);
});

test('a run waits for stored and text dependencies, also after a rebuild from GitHub', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const a = store.createSpec({ title: 'A' });
  const b = store.createSpec({ title: 'B' });
  store.saveSpec({ ...b, dependencies: [a.id] });
  await syncAll(store, github);
  await syncAll(store, github);
  const first = store.getSpec(a.id)!.issue!;
  const c = store.createSpec({ title: 'C', body: `Depends on #${first}` });
  await syncAll(store, github);
  const numbers = [b, c].map((one) => store.getSpec(one.id)!.issue!);

  const copy = new Store(tempProject());
  await syncAll(copy, github);
  for (const workspaceStore of [store, copy]) {
    const specs = workspaceStore.specs();
    const target = workspaceStore.specByIssue(first)!;
    for (const number of numbers) {
      const waiting = workspaceStore.specByIssue(number)!;
      assert.deepEqual(waitingFor(waiting, specs, flow), [target.id]);
      assert.deepEqual(waitingFor(waiting, [{ ...target, column: 'done' }, waiting], flow), []);
    }
    assert.equal(nextSpec({ flow, specs })!.id, target.id);
    assert.equal(nextSpec({ flow, specs, skip: new Set([target.id]) }), undefined);
  }
});

test('stored dependencies that wait for each other are a cycle, and a #N that no spec has holds a spec back', () => {
  const a = { ...spec('s1', 'plan', ['#13']), issue: 12 };
  const b = { ...spec('s2', 'plan', ['s1']), issue: 13 };
  assert.deepEqual(dependencyCycles([a, b]), [['s1', 's2']]);
  assert.deepEqual(waitingFor(spec('s3', 'plan', ['#99']), [], flow), ['#99']);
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
