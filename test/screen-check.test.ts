import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepCritics } from '../src/core/flow.ts';
import type { Column } from '../src/core/flow.ts';
import { SCREEN_SIZE, screenMessage, screenProblems } from '../src/core/screen-check.ts';
import { absolutePointer, getPointer } from '../web/redraw.js';
import { FakeLlm, workspace } from './helpers.ts';

// The check of a screen's components, and the critics of a proposed flow.

const text = (value: unknown) => [{ id: 'root', component: 'Text', text: value }];
/** A list of the items at `path`, each a row that shows `binding`. */
const list = (path: string, binding: string) => [
  { id: 'root', component: 'List', children: { path, componentId: 'row' } },
  { id: 'row', component: 'Text', text: { '@path': binding } },
];
const nested = (binding: string) => [
  { id: 'root', component: 'List', children: { path: '/groups', componentId: 'group' } },
  { id: 'group', component: 'List', children: { path: 'items', componentId: 'item' } },
  { id: 'item', component: 'Text', text: { '@path': binding } },
];
const sized = (size: number) => text('x'.repeat(size - JSON.stringify(text('')).length));
const faulty = [
  { id: 'root', component: 'Column', children: ['name', 'go'] },
  { id: 'name', component: 'Text', text: { '@path': '/nothing' } },
  { id: 'label', component: 'Text', text: 'Move' },
  { id: 'go', component: 'Button', child: 'label', action: { event: { name: 'spec.move', context: {} } } },
];
const BOTH = screenMessage(['"go" sends the action "spec.move", which a screen may not send', '"name" binds to "/nothing", which is not in the data of the screen']);

test('a screen of 60,000 characters passes and one of 60,001 is too large', () => {
  assert.equal(SCREEN_SIZE, 60_000);
  assert.deepEqual(screenProblems(sized(60_000)), []);
  assert.deepEqual(screenProblems(sized(60_001)), ['too large']);
});

test('every problem is named in one message', () => {
  assert.equal(screenMessage(screenProblems(faulty, {})), BOTH);
});

test('a path is found or missing as the renderer resolves it; an empty value is there', () => {
  const data = { a: '', b: null, c: [], d: { e: 'x' }, rows: [{ name: '', none: null }] };
  const cases: Array<[string, string]> = [
    ['/a', ''],
    ['/b', ''],
    ['/c', ''],
    ['/d/e', ''],
    ['/d/f', ''],
    ['/missing', ''],
    ['name', '/rows/0'],
    ['none', '/rows/0'],
    ['other', '/rows/0'],
    ['/d/e', '/rows/0'],
  ];
  for (const [path, scope] of cases) {
    const rendererFinds = getPointer(data, absolutePointer(path, scope)) !== undefined;
    const screen = scope ? list('/rows', path) : text({ '@path': path });
    assert.equal(screenProblems(screen, data).length === 0, rendererFinds, `${path} in "${scope}"`);
  }
});

test('a path of a row is there when one row has it, and is not checked without rows; nested lists count all inner rows', () => {
  const ok = (screen: unknown, data: unknown): boolean => screenProblems(screen, data).length === 0;
  assert.ok(ok(list('/rows', 'name'), { rows: [] }));
  assert.ok(ok(list('/rows', 'name'), { rows: [{}, { name: 'x' }] }));
  assert.ok(!ok(list('/rows', 'name'), { rows: [{}, {}] }));
  assert.ok(!ok(list('/nothing', 'name'), {}));
  assert.ok(ok(nested('name'), { groups: [{ items: [] }, { items: [{ name: 'x' }] }] }));
  assert.ok(ok(nested('name'), { groups: [{ items: [] }] }));
  // The inner list needs one outer row that has it.
  assert.ok(ok(nested('name'), { groups: [{}, { items: [] }] }));
  assert.ok(!ok(nested('name'), { groups: [{}] }));
  assert.ok(!ok(nested('name'), { groups: [{ items: [{}] }] }));
});

test('a screen may not set hiddenText itself', () => {
  const components = [{ id: 'root', component: 'Text', text: 'x', hiddenText: 'y' }];
  assert.deepEqual(screenProblems(components), ['"root" sets `hiddenText`, which only agent-mut sets']);
});

const columns: Column[] = [
  { id: 'plan', title: 'Plan', agent: 'planner', critics: ['a'], criticRounds: 3 },
  { id: 'done', title: 'Done' },
];

test('a proposed flow keeps the critics and rounds it leaves out, by id or title, in any order', () => {
  const kept = { critics: ['a'], criticRounds: 3 };
  const agent = 'planner';
  assert.deepEqual(keepCritics([{ id: 'done', title: 'Done' }, { title: 'QA' }, { id: 'plan', title: 'Planning', agent }], columns), [{ id: 'done', title: 'Done' }, { title: 'QA' }, { id: 'plan', title: 'Planning', agent, ...kept }]);
  assert.deepEqual(keepCritics([{ title: 'Plan', agent, critics: null, criticRounds: null }], columns), [{ title: 'Plan', agent, ...kept }]);
  assert.deepEqual(keepCritics([{ id: 'plan', title: 'Plan', agent, critics: [] }], columns), [{ id: 'plan', title: 'Plan', agent, critics: [], criticRounds: 3 }]);
  // Without an agent there can be no critics.
  assert.deepEqual(keepCritics([{ id: 'plan', title: 'Plan' }], columns), [{ id: 'plan', title: 'Plan', criticRounds: 3 }]);
  assert.deepEqual(keepCritics([{ id: 'plan', title: 'Plan', critics: ['b'], criticRounds: 0 }], columns), [{ id: 'plan', title: 'Plan', critics: ['b'], criticRounds: 0 }]);
  assert.deepEqual(keepCritics([{ title: 'New', critics: null }], columns), [{ title: 'New' }]);
});

test('Apply of a chat flow proposal keeps the critics of the other columns and sets those it gives', async () => {
  const answers: unknown[] = [];
  const { store, act } = workspace({ llm: new FakeLlm(answers) });
  await act('agent.save', { name: 'critic-a', description: 'Criticizes.', instructions: 'Judge.', role: 'critic', tools: ['read'] });
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, critics: ['critic-a'], criticRounds: 3 } : c)) }, { dirty: true });
  const proposed = store.flow.columns.map((c) => ({ id: c.id, title: c.title, agent: c.agent, closes: c.closes, ...(c.id === 'spec' ? { critics: ['critic-a'], criticRounds: 1 } : {}) }));
  answers.push({ reply: 'ok', lookups: [], proposals: [], operations: [{ op: 'setFlow', columns: [...proposed, { title: 'QA' }] }] });
  await act('chat.send', { text: 'Add a column QA' });
  await act('chat.accept', { message: 1, proposal: 0 });
  const of = (id: string) => store.flow.columns.find((c) => c.id === id)!;
  assert.deepEqual([of('plan').critics, of('plan').criticRounds], [['critic-a'], 3]);
  assert.deepEqual([of('spec').critics, of('spec').criticRounds], [['critic-a'], 1]);
  assert.ok(store.flow.columns.some((c) => c.title === 'QA'));
});

test('Apply of a flow proposal that removes an agent and omits critics drops the critics', async () => {
  const answers: unknown[] = [];
  const { store, act } = workspace({ llm: new FakeLlm(answers) });
  await act('agent.save', { name: 'critic-a', description: 'Criticizes.', instructions: 'Judge.', role: 'critic', tools: ['read'] });
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, critics: ['critic-a'] } : c)) }, { dirty: true });
  const proposed = store.flow.columns.map((c) => ({ id: c.id, title: c.title, closes: c.closes, ...(c.id === 'plan' ? {} : { agent: c.agent }) }));
  answers.push({ reply: 'ok', lookups: [], proposals: [], operations: [{ op: 'setFlow', columns: proposed }] });
  await act('chat.send', { text: 'Take the agent off Plan' });
  await act('chat.accept', { message: 1, proposal: 0 });
  const plan = store.flow.columns.find((c) => c.id === 'plan')!;
  assert.deepEqual([plan.agent, plan.critics], [undefined, undefined]);
});
