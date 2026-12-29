import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { activeColumns, defaultFlow, isActiveColumn, nextActiveColumn, normalizeFlow, previousActiveColumn } from '../src/core/flow.ts';
import type { Flow } from '../src/core/flow.ts';
import { encodeDoc, Store } from '../src/core/store.ts';
import { tempProject } from './helpers.ts';

/** A workspace written by hand, as one from before columns and agents could be switched off. */
function oldWorkspace(column: object = {}, agent: object = {}): string {
  const project = tempProject();
  const dir = join(project, '.agent-mut');
  for (const sub of ['specs', 'agents']) mkdirSync(join(dir, sub), { recursive: true });
  const flow = defaultFlow();
  Object.assign(flow.columns[1]!, column);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ flowDirty: false, closeIssues: [], nextSpec: 2 }));
  writeFileSync(join(dir, 'flow.json'), JSON.stringify(flow));
  writeFileSync(join(dir, 'agents', 'spec-writer.md'), encodeDoc({ description: 'Writes.', tools: [], dirty: false, ...agent }, 'Write it.'));
  writeFileSync(join(dir, 'specs', '1.md'), encodeDoc({ title: 'A card', column: 'spec', updatedAt: '2026-01-01T00:00:00.000Z' }, 'Text.'));
  return project;
}

/** Every file of the workspace with its content and the time it was last written. */
function files(project: string): string[] {
  const dir = join(project, '.agent-mut');
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => statSync(join(dir, file)).isFile())
    .sort()
    .map((file) => `${file} ${statSync(join(dir, file)).mtimeMs} ${readFileSync(join(dir, file), 'utf8')}`);
}

test('an old workspace loads with every column and agent active, and no file changes', () => {
  const project = oldWorkspace();
  const before = files(project);
  const store = new Store(project);
  store.readChanges();
  assert.deepEqual(store.flow.columns.map((column) => column.id), defaultFlow().columns.map((column) => column.id));
  assert.ok(store.flow.columns.every((column) => !('active' in column)));
  assert.deepEqual(store.agents().map((agent) => agent.name), ['spec-writer']);
  assert.ok(store.agents().every((agent) => !('active' in agent)));
  assert.deepEqual(files(project), before);
});

test('a column and an agent that are switched off load as inactive, with no file change, and are saved so', () => {
  const project = oldWorkspace({ active: false }, { active: false });
  const before = files(project);
  const store = new Store(project);
  store.readChanges();
  const column = store.flow.columns[1]!;
  const agent = store.getAgent('spec-writer')!;
  assert.deepEqual([column.active, column.agent], [false, 'spec-writer']);
  assert.deepEqual([agent.active, agent.instructions], [false, 'Write it.']);
  assert.deepEqual(files(project), before);

  store.setFlow(store.flow, { dirty: true });
  store.saveAgent(agent);
  const again = new Store(project);
  assert.equal(again.flow.columns[1]!.active, false);
  assert.equal(again.getAgent('spec-writer')!.active, false);
});

/** The default flow with the columns of `off` switched off. */
function flowWithOff(...off: string[]): Flow {
  const flow = defaultFlow();
  for (const column of flow.columns) if (off.includes(column.id)) column.active = false;
  return flow;
}

test('the active columns leave out the ones that are switched off', () => {
  const ids = (flow: Flow): string[] => activeColumns(flow).map((column) => column.id);
  assert.deepEqual(ids(defaultFlow()), ['backlog', 'spec', 'plan', 'build', 'review', 'done']);
  const flow = flowWithOff('spec', 'plan', 'review');
  assert.deepEqual(ids(flow), ['backlog', 'build', 'done']);
  assert.deepEqual(flow.columns.map((column) => isActiveColumn(flow, column)), [true, false, false, true, false, true]);
});

test('the next and the previous active column skip several inactive columns in a row', () => {
  const flow = flowWithOff('spec', 'plan', 'build');
  assert.equal(nextActiveColumn(flow, 'backlog')?.id, 'review');
  assert.equal(previousActiveColumn(flow, 'review')?.id, 'backlog');
  // From inside the inactive stretch, as for a card that arrived there through sync.
  assert.equal(nextActiveColumn(flow, 'plan')?.id, 'review');
  assert.equal(previousActiveColumn(flow, 'plan')?.id, 'backlog');
  assert.equal(nextActiveColumn(flow, 'done'), undefined);
  assert.equal(previousActiveColumn(flow, 'backlog'), undefined);
  assert.equal(nextActiveColumn(flow, 'gone'), undefined);
  assert.equal(previousActiveColumn(flow, 'gone'), undefined);
});

test('a first and a closing column that are stored as inactive are active, and the file stays as it is', () => {
  const project = oldWorkspace();
  writeFileSync(join(project, '.agent-mut', 'flow.json'), JSON.stringify(flowWithOff('backlog', 'review', 'done')));
  const before = files(project);
  const store = new Store(project);
  store.readChanges();
  const flow = store.flow;
  assert.deepEqual(activeColumns(flow).map((column) => column.id), ['backlog', 'spec', 'plan', 'build', 'done']);
  assert.equal(nextActiveColumn(flow, 'build')?.id, 'done');
  assert.equal(previousActiveColumn(flow, 'spec')?.id, 'backlog');
  // The stored value is kept: only a change by the owner repairs it.
  assert.deepEqual([flow.columns[0]!.active, flow.columns.at(-1)!.active], [false, false]);
  assert.deepEqual(files(project), before);
});

test('only an explicit false switches a column or an agent off', () => {
  for (const active of [true, null, 0, 'false', 'off']) {
    const columns = normalizeFlow({ columns: [{ id: 'backlog', title: 'Backlog', active }] }).columns;
    assert.ok(!('active' in columns[0]!), `column with ${JSON.stringify(active)}`);
    const store = new Store(oldWorkspace({}, { active }));
    assert.ok(!('active' in store.getAgent('spec-writer')!), `agent with ${JSON.stringify(active)}`);
  }
});
