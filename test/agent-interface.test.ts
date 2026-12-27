import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentSurfaceId } from '../src/agents/dashboard.ts';
import { FakeLlm, workspace } from './helpers.ts';

const screen = (action: string) => [
  { id: 'root', component: 'Column', children: ['go'] },
  { id: 'label', component: 'Text', text: 'Go' },
  { id: 'go', component: 'Button', child: 'label', action: { event: { name: action, context: {} } } },
];

const build = (act: ReturnType<typeof workspace>['act'], name: string, components: unknown) =>
  act('agent.save', { name, description: 'Does things.', instructions: 'Do things.', interface: components });

test('an agent with a valid interface is built and its surface renders', async () => {
  const { store, surfaces, act } = workspace();
  await build(act, 'helper', screen('helper.go'));
  assert.ok(surfaces.has(agentSurfaceId('helper')));
  assert.equal(surfaces.ownerOf(agentSurfaceId('helper')), 'helper');
  assert.equal(store.getAgent('helper')?.interface?.length, 3);
});

test('an agent with an invalid interface is built without a screen and the failure is logged', async () => {
  const { store, surfaces, act } = workspace();
  await build(act, 'helper', [{ id: 'root', component: 'Html', html: '<script>' }]);
  assert.ok(store.getAgent('helper'));
  assert.equal(store.getAgent('helper')?.interface, undefined);
  assert.ok(!surfaces.ids().some((id) => id.startsWith('agent_')));
  assert.ok(store.activity().some((entry) => entry.agent === 'helper' && /was not shown: .*rejected/.test(entry.message)));
});

test('an action on an agent surface reaches only that agent, whatever the surface names', async () => {
  const llm = new FakeLlm([{ reply: 'alpha did it' }, { reply: 'beta did it' }]);
  const { store, surfaces, runtime, act } = workspace({ llm });
  await act('agent.save', { name: 'alpha', description: 'A.', instructions: 'You are alpha.', interface: screen('beta.go') });
  await act('agent.save', { name: 'beta', description: 'B.', instructions: 'You are beta.', interface: screen('beta.go') });
  const received: string[] = [];
  runtime.onAgentAction((agent, action) => received.push(`${agent}:${action.name}`));

  await runtime.dispatch({ name: 'beta.go', context: { x: 1 }, surfaceId: agentSurfaceId('alpha') });
  assert.deepEqual(received, ['alpha:beta.go']);
  assert.equal(llm.requests.length, 1);
  assert.equal(llm.requests[0]?.system, 'You are alpha.');
  assert.match(llm.requests[0]?.prompt ?? '', /beta\.go/);
  assert.ok(store.activity().some((e) => e.agent === 'alpha' && e.message === 'alpha did it'));
  await runtime.dispatch({ name: 'beta.go', context: {}, surfaceId: agentSurfaceId('beta') });
  assert.deepEqual(received, ['alpha:beta.go', 'beta:beta.go']);
  assert.equal(llm.requests.length, 2);
  assert.equal(llm.requests[1]?.system, 'You are beta.');
  assert.equal(surfaces.ownerOf('app'), undefined);
});

test('an action on an agent surface never runs a built-in action', async () => {
  const { store, runtime, act } = workspace();
  await build(act, 'alpha', screen('flow.save'));
  const spec = store.createSpec({ title: 'Keep me' });
  await runtime.dispatch({ name: 'spec.archiveConfirm', context: { id: spec.id }, surfaceId: agentSurfaceId('alpha') });
  assert.equal(store.getSpec(spec.id)?.archived, undefined);
});

test("surface.close closes an agent's panel and tells its owner, with the button's context", async () => {
  const llm = new FakeLlm([{ reply: 'closed, then' }]);
  const { store, surfaces, runtime, act } = workspace({ llm });
  await build(act, 'helper', screen('surface.close'));
  const surfaceId = agentSurfaceId('helper');

  await runtime.dispatch({ name: 'surface.close', context: { surfaceId, why: 'done' }, surfaceId });
  assert.equal(surfaces.has(surfaceId), false);
  assert.equal(llm.requests.length, 1);
  assert.match(llm.requests[0]?.prompt ?? '', /"why":"done"/);
  assert.ok(store.activity().some((entry) => entry.agent === 'helper' && entry.message === 'closed, then'));
});

test("an agent's screen cannot close another panel: only its owner is told", async () => {
  const llm = new FakeLlm([{ reply: 'noted' }, { reply: 'noted' }]);
  const { surfaces, runtime, act } = workspace({ llm });
  await build(act, 'helper', screen('surface.close'));
  await build(act, 'other', screen('other.go'));
  await act('chat.open');
  const received: string[] = [];
  runtime.onAgentAction((agent, action) => received.push(`${agent}:${action.name}:${action.context.surfaceId}`));

  const targets = ['chat', agentSurfaceId('other')];
  for (const surfaceId of targets) {
    await runtime.dispatch({ name: 'surface.close', context: { surfaceId }, surfaceId: agentSurfaceId('helper') });
    assert.equal(surfaces.has(surfaceId), true);
  }
  assert.deepEqual(received, targets.map((target) => `helper:surface.close:${target}`));
  assert.equal(surfaces.has(agentSurfaceId('helper')), true);
});

test("an agent's panel is closed also when its owner gives no answer", async () => {
  const { surfaces, runtime, act } = workspace({ llm: new FakeLlm([{}]) });
  await build(act, 'helper', screen('helper.go'));
  const surfaceId = agentSurfaceId('helper');

  const results: boolean[] = [];
  await runtime.dispatch({ name: 'surface.close', context: { surfaceId }, surfaceId }, (applied) => results.push(applied));
  assert.equal(surfaces.has(surfaceId), false);
  assert.deepEqual(results, [true]);
});

test('the assistant still opens a generated panel through the validator', async () => {
  const llm = new FakeLlm([{ reply: 'ok', operations: [{ op: 'showSurface', components: [{ id: 'root', component: 'Html', html: 'x' }] }] }]);
  const { surfaces, act } = workspace({ llm });
  await act('assistant.prompt', { prompt: 'show' });
  assert.ok(!surfaces.ids().some((id) => id.startsWith('gen_')));
});
