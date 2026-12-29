import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepCritics } from '../src/core/flow.ts';
import type { Column } from '../src/core/flow.ts';
import { FakeLlm, workspace } from './helpers.ts';

// The critics of a proposed flow.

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
