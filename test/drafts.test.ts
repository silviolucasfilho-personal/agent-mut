import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectStorage } from '../web/chat-input.js';
import { agentForm, createDrafts } from '../web/drafts.js';

// The drafts of the Flow and Agents tabs, without a browser.

function memory() {
  const held = new Map<string, string>();
  return {
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
    removeItem: (key: string) => void held.delete(key),
  };
}

const agent = (instructions: string) => {
  const form = agentForm({ description: '', instructions, tools: [], role: null, harness: null, model: '' });
  return { base: form, fields: form };
};
const column = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, agent: '', wipLimit: null, closes: false, critics: [] as string[], criticRounds: null, ...extra });
const columns = (...list: Array<ReturnType<typeof column>>) => ({
  base: list,
  fields: Object.fromEntries(list.map((one) => [one.id, { title: one.title, agent: one.agent || 'none', critics: one.critics, rounds: '', wip: String(one.wipLimit ?? ''), closes: one.closes }])),
});

test('a draft is kept, noted when what it was typed against changes, and noted again after Keep mine', () => {
  const drafts = createDrafts(memory());
  const before = agent('saved');
  assert.equal(drafts.status('agent:planner', before), 'none');
  drafts.edit('agent:planner', before.base, { ...before.fields, instructions: 'mine' });
  assert.equal(drafts.status('agent:planner', before), 'ok');
  assert.equal(drafts.status('agent:planner', agent('theirs')), 'changed');
  drafts.keepMine('agent:planner', agent('theirs'));
  assert.equal(drafts.status('agent:planner', agent('theirs')), 'ok');
  assert.equal(drafts.status('agent:planner', agent('theirs again')), 'changed');
  // What is saved now equals the draft: nothing is left to keep.
  assert.equal(drafts.read('agent:planner', agent('mine')), true);
  assert.equal(drafts.get('agent:planner'), undefined);
});

test('an item deleted outside keeps its draft, and Keep mine accepts that it is gone', () => {
  const drafts = createDrafts(memory());
  drafts.edit('agent:planner', agent('saved').base, { ...agent('mine').fields });
  assert.equal(drafts.status('agent:planner', null), 'deleted');
  drafts.keepMine('agent:planner', null);
  assert.equal(drafts.status('agent:planner', null), 'ok');
  assert.equal(drafts.get('agent:planner')!.base, null);
  assert.equal(drafts.status('agent:planner', agent('made again')), 'changed');
});

test('a new agent has no conflict', () => {
  const drafts = createDrafts(memory());
  drafts.edit('newAgent', undefined, { name: 'planner', instructions: 'x' });
  assert.equal(drafts.status('newAgent', null), 'ok');
});

test('a refused action keeps the draft, a successful one clears what it sent', () => {
  const drafts = createDrafts(memory());
  const saved = columns(column('a'), column('b'));
  drafts.edit('flow:columns', saved.base, { a: { wip: '2' } });
  drafts.send('flow:columns');
  // Not judged before the answer: the change that is read may be this action's own.
  assert.equal(drafts.status('flow:columns', columns(column('a', { wipLimit: 9 }), column('b'))), 'ok');
  drafts.answered('flow:columns', false);
  assert.deepEqual(drafts.get('flow:columns')!.value, { a: { wip: '2' } });

  drafts.send('flow:columns');
  drafts.edit('flow:columns', saved.base, { a: { wip: '2' }, b: { wip: '3' } });
  drafts.answered('flow:columns', true);
  const after = columns(column('a', { wipLimit: 2 }), column('b'));
  drafts.read('flow:columns', after);
  assert.deepEqual(drafts.get('flow:columns')!.value, { b: { wip: '3' } });
  assert.equal(drafts.status('flow:columns', after), 'ok');
});

test('a change from outside that is read with the own save is still noted', () => {
  const drafts = createDrafts(memory());
  const saved = columns(column('a'), column('b'), column('c'));
  drafts.edit('flow:columns', saved.base, { a: { wip: '2' } });
  drafts.send('flow:columns', { base: saved.base });
  // Typed while the save is on its way.
  drafts.edit('flow:columns', saved.base, { a: { wip: '2' }, c: { wip: '5' } });
  drafts.answered('flow:columns', true);
  // The first read after it holds the save, and a column that was removed outside since.
  const now = columns(column('a', { wipLimit: 2 }), column('b'));
  drafts.read('flow:columns', now);
  assert.equal(drafts.status('flow:columns', now), 'changed');
  assert.deepEqual(drafts.get('flow:columns')!.base, columns(column('a', { wipLimit: 2 }), column('b'), column('c')).base);
});

test('a move and an added column of this window raise no note for what was typed meanwhile', () => {
  const saved = columns(column('a'), column('b'));
  for (const [op, after] of [
    [{ move: { id: 'b', step: -1 } }, columns(column('b'), column('a'))],
    [{ add: 'c' }, columns(column('a'), column('b'), column('c'))],
    [{ remove: 'b' }, columns(column('a'))],
  ] as const) {
    const drafts = createDrafts(memory());
    drafts.send('flow:columns', { base: saved.base, op });
    drafts.edit('flow:columns', saved.base, { a: { wip: '3' } });
    drafts.answered('flow:columns', true);
    drafts.read('flow:columns', after);
    assert.equal(drafts.status('flow:columns', after), 'ok', Object.keys(op)[0]);
  }
});

test('columns changed outside: added, removed and renamed, and what stays after Keep mine', () => {
  const saved = columns(column('a'), column('b'));
  for (const [name, now] of [
    ['added', columns(column('a'), column('b'), column('c'))],
    ['removed', columns(column('b'))],
    ['renamed', columns(column('a', { title: 'New' }), column('b'))],
    ['reordered', columns(column('b'), column('a'))],
  ] as const) {
    const drafts = createDrafts(memory());
    drafts.edit('flow:columns', saved.base, { a: { wip: '2' }, b: { wip: '3' } });
    assert.equal(drafts.status('flow:columns', now), 'changed', name);
    drafts.keepMine('flow:columns', now);
    assert.equal(drafts.status('flow:columns', now), 'ok', name);
    assert.deepEqual(Object.keys(drafts.get('flow:columns')!.value), name === 'removed' ? ['b'] : ['a', 'b'], name);
  }
});

test("this window's deletion of an agent is applied to the draft and its base, so only an outside change is noted", () => {
  const saved = columns(column('a', { agent: 'x' }), column('b'));
  const after = columns(column('a'), column('b'));
  const drafts = createDrafts(memory());
  drafts.edit('flow:columns', saved.base, { a: { critics: ['c'] }, b: { wip: '3' } });
  drafts.edit('agent:x', agent('saved').base, agent('mine').fields);
  drafts.deletedAgent('x');
  assert.equal(drafts.get('agent:x'), undefined);
  assert.deepEqual(drafts.get('flow:columns')!.value, { b: { wip: '3' } });
  assert.equal(drafts.status('flow:columns', after), 'ok');
  assert.equal(drafts.status('flow:columns', columns(column('a'), column('b', { closes: true }))), 'changed');
});

test('a drafted critic or target that is gone leaves the draft, by this window or from outside', () => {
  const saved = columns(column('a', { agent: 'x', critics: ['d'] }), column('b', { agent: 'x' }));
  for (const gone of ['deletedAgent', 'unmarkedCritic'] as const) {
    const drafts = createDrafts(memory());
    drafts.edit('flow:columns', saved.base, { a: { critics: ['d', 'c'], wip: '2' }, b: { critics: ['c'] } });
    drafts[gone]('c');
    assert.deepEqual(drafts.get('flow:columns')!.value, { a: { wip: '2' } }, gone);
    assert.equal(drafts.status('flow:columns', saved), 'ok', gone);
  }

  const drafts = createDrafts(memory());
  const rule = (targets: string[]) => ({ restrict: true, targets, criteria: false });
  drafts.edit('flow:columns', saved.base, { b: { critics: ['d', 'c'] } });
  drafts.edit('flow:rules', { a: rule(['b']) }, { a: { targets: ['b', 'c'] }, b: { restrict: true, targets: ['c'] } });
  const existing = { agents: ['x', 'd'], critics: ['d'], columns: ['a', 'b'] };
  assert.equal(drafts.keepExisting(existing), true);
  assert.deepEqual(drafts.get('flow:columns')!.value, { b: { critics: ['d'] } });
  assert.deepEqual(drafts.get('flow:rules')!.value, { b: { restrict: true } });
  assert.equal(drafts.keepExisting(existing), false);
});

test('a drafted column agent that is gone leaves the draft, with the critics of a column that had no agent', () => {
  const saved = columns(column('a', { agent: 'x' }), column('b'));
  const drafts = createDrafts(memory());
  drafts.edit('flow:columns', saved.base, { a: { agent: 'gone', critics: ['d'] }, b: { agent: 'gone', critics: ['d'], rounds: '2', wip: '3' } });
  assert.equal(drafts.keepExisting({ agents: ['x', 'd'], critics: ['d'], columns: ['a', 'b'] }), true);
  assert.deepEqual(drafts.get('flow:columns')!.value, { a: { critics: ['d'] }, b: { wip: '3' } });
  assert.equal(drafts.status('flow:columns', saved), 'ok');
});

test('a save that takes the agent off a column writes no critics, so what is typed meanwhile raises no note', () => {
  const saved = columns(column('a', { agent: 'x', critics: ['c'] }), column('b'));
  const drafts = createDrafts(memory());
  drafts.edit('flow:columns', saved.base, { a: { agent: 'none' } });
  drafts.send('flow:columns', { base: saved.base });
  drafts.edit('flow:columns', saved.base, { a: { agent: 'none' }, b: { wip: '3' } });
  drafts.answered('flow:columns', true);
  const after = columns(column('a'), column('b'));
  drafts.read('flow:columns', after);
  assert.equal(drafts.status('flow:columns', after), 'ok');
});

test("this window's removal of a column is applied to the rules draft and its base", () => {
  const rule = (targets: string[]) => ({ restrict: true, targets, criteria: false });
  const fields = { a: rule(['b', 'c']), b: { restrict: false, targets: [], criteria: false } };
  const drafts = createDrafts(memory());
  drafts.edit('flow:rules', { a: rule(['b', 'c']), c: rule([]) }, { b: { criteria: true } });
  drafts.removedColumn('c');
  assert.equal(drafts.status('flow:rules', { base: { a: rule(['b']) }, fields }), 'ok');
  assert.equal(drafts.status('flow:rules', { base: { a: rule([]) }, fields }), 'changed');
});

test('drafts are kept per project and window, and survive a new start of the app', () => {
  const window = memory();
  const other = memory();
  createDrafts(projectStorage(window, 'one/repo'), { startId: () => 'first' }).edit('flow:newColumn', undefined, 'QA');
  assert.equal(createDrafts(projectStorage(window, 'one/repo'), { startId: () => 'second' }).get('flow:newColumn')!.value, 'QA');
  assert.equal(createDrafts(projectStorage(window, 'two/repo')).get('flow:newColumn'), undefined);
  assert.equal(createDrafts(projectStorage(other, 'one/repo')).get('flow:newColumn'), undefined);
});
