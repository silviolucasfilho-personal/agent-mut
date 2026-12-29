import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Component } from '../src/a2ui/protocol.ts';
import { refusedRequest } from '../src/core/failures.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { FakeLlm, settle, workspace } from './helpers.ts';

// An agent has no screen of its own. The `interface` that a definition of an earlier version holds is kept and not shown.

const screen: Component[] = [
  { id: 'root', component: 'Column', children: ['go'] },
  { id: 'label', component: 'Text', text: 'Go' },
  { id: 'go', component: 'Button', child: 'label', action: { event: { name: 'helper.go', context: {} } } },
];
const fields = { name: 'helper', description: 'Helps.', instructions: 'Help.' };
const stored = { ...fields, tools: [], interface: screen, issue: undefined, dirty: false };

const statusOf = (w: ReturnType<typeof workspace>): string => (w.surfaces.data(APP_SURFACE) as { status: string }).status;

test('agent.save refuses `interface` as a field it does not have, and saves nothing', async () => {
  const w = workspace();
  await w.act('agent.save', { ...fields, interface: screen });
  assert.match(statusOf(w), /agent\.save was refused:\nfield interface: not a field of this action; expected one of the fields name, /);
  assert.doesNotMatch(statusOf(w), /model, role, critic, external, interface/);
  assert.equal(w.store.getAgent('helper'), undefined);
});

test('a definition with a screen is kept as it is when the agent is saved, and nothing is shown', async () => {
  const w = workspace();
  w.store.saveAgent(stored);
  const surfaces = w.surfaces.ids();
  await w.act('agent.save', { ...fields, instructions: 'Help more.' });
  assert.equal(w.store.getAgent('helper')!.instructions, 'Help more.');
  assert.deepEqual(w.store.getAgent('helper')!.interface, screen);
  assert.deepEqual(w.surfaces.ids(), surfaces);
});

test('an agent with a screen in its definition runs on a spec, answers in text and shows no screen', async () => {
  const llm = new FakeLlm([{ body: 'Planned.', comment: 'Done.' }]);
  const w = workspace({ llm });
  w.store.saveAgent(stored);
  w.store.setFlow({ ...w.store.flow, columns: w.store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, agent: 'helper' } : c)) }, { dirty: true });
  const spec = w.store.createSpec({ title: 'Login', column: 'plan' });
  const surfaces = w.surfaces.ids();
  await w.act('spec.run', { id: spec.id });
  await settle();
  assert.equal(w.store.getSpec(spec.id)!.body, 'Planned.');
  assert.equal(llm.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(llm.requests[0]), /A2UI|component/i);
  assert.deepEqual(w.surfaces.ids(), surfaces);
});

test("an action of an agent's former screen is unknown, and asks no model", async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const llm = new FakeLlm();
  const w = workspace({ llm });
  w.store.saveAgent(stored);
  await w.runtime.dispatch({ name: 'helper.go', context: {}, surfaceId: 'agent_helper' });
  assert.equal(statusOf(w), `⚠ ${refusedRequest({ outcome: 'nothing' }, { unknownAction: true }).text}`);
  assert.equal(llm.requests.length, 0);
});
