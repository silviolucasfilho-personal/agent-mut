import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServerMessage } from '../src/a2ui/protocol.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { applyFlow } from '../src/agents/actions/flow.ts';
import { describeOperation } from '../src/agents/chat.ts';
import { Store } from '../src/core/store.ts';
import { tempProject, workspace } from './helpers.ts';

const uiColumns = (store: Store) =>
  store.flow.columns.map((c) => ({ id: c.id, title: c.title, agentSel: [c.agent ?? 'none'], wip: c.wipLimit ? String(c.wipLimit) : '', closes: c.closes === true, criticSel: c.critics ?? [] }));

const critic = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: 'Criticizes.', instructions: 'Say whether it is good enough.', role: 'critic', tools: ['read'], ...extra });

/** The last status line the workspace showed. */
function statusOf(surfaces: Surfaces): () => string {
  const messages: ServerMessage[] = [];
  surfaces.on('message', (m) => messages.push(m));
  return () => String(messages.flatMap((m) => ('updateDataModel' in m && m.updateDataModel.path === '/status' ? [m.updateDataModel.value] : [])).at(-1));
}

test('a critic is saved with its role and only reads', async () => {
  const { store, surfaces, act } = workspace();
  const status = statusOf(surfaces);
  await act('agent.save', critic('plan-critic'));
  assert.equal(store.getAgent('plan-critic')?.role, 'critic');
  assert.deepEqual(store.getAgent('plan-critic')?.tools, ['read']);

  for (const tool of ['edit', 'run', 'publish', 'review', 'merge']) {
    await act('agent.save', critic(`bad-${tool}`, { tools: [tool] }));
    assert.equal(store.getAgent(`bad-${tool}`), undefined, tool);
    assert.match(status(), /A critic only reads/, tool);
  }
});

test('an agent without a role is unchanged', async () => {
  const { store, act } = workspace();
  await act('agent.save', { name: 'plain', description: 'd', instructions: 'i', tools: ['edit'] });
  assert.equal(store.getAgent('plain')?.role, undefined);
  assert.ok(!('role' in store.getAgent('plain')!));
});

test('the role survives a reload of the agent files', async () => {
  const dir = tempProject();
  const { act } = workspace({ dir });
  await act('agent.save', critic('plan-critic'));
  const again = new Store(dir);
  assert.equal(again.getAgent('plan-critic')?.role, 'critic');
});

test('two critics connect to Plan and one also to Build', async () => {
  const { store, act } = workspace();
  await act('agent.save', critic('critic-a'));
  await act('agent.save', critic('critic-b'));
  await act('agent.save', { name: 'builder-x', description: 'd', instructions: 'i' });
  const columns = uiColumns(store);
  columns.find((c) => c.id === 'plan')!.criticSel = ['critic-a', 'critic-b'];
  const build = columns.find((c) => c.id === 'build')!;
  build.agentSel = ['builder-x'];
  build.criticSel = ['critic-a'];
  await act('flow.save', { columns });
  assert.deepEqual(store.flow.columns.find((c) => c.id === 'plan')?.critics, ['critic-a', 'critic-b']);
  assert.deepEqual(store.flow.columns.find((c) => c.id === 'build')?.critics, ['critic-a']);
});

test('the command line shape (`critics`) connects critics too, and a flow without critics is unchanged', async () => {
  const { store, act } = workspace();
  await act('agent.save', critic('critic-a'));
  const columns = uiColumns(store).map(({ criticSel: _sel, ...c }) => ({ ...c, ...(c.id === 'plan' ? { critics: ['critic-a'], criticRounds: 3 } : {}) }));
  await act('flow.save', { columns });
  const plan = store.flow.columns.find((c) => c.id === 'plan')!;
  assert.deepEqual([plan.critics, plan.criticRounds], [['critic-a'], 3]);
  assert.ok(!('critics' in store.flow.columns[0]!));
});

test('critics that cannot work are refused and the flow stays', async () => {
  const { store, surfaces, act } = workspace();
  const status = statusOf(surfaces);
  await act('agent.save', critic('critic-a'));
  const before = store.flow;
  const refuse = async (change: (columns: ReturnType<typeof uiColumns>) => void, message: RegExp) => {
    const columns = uiColumns(store);
    change(columns);
    await act('flow.save', { columns });
    assert.deepEqual(store.flow, before);
    assert.match(status(), message);
  };
  await refuse((c) => (c.find((x) => x.id === 'plan')!.criticSel = ['ghost']), /no critic named "ghost"/);
  await refuse((c) => (c.find((x) => x.id === 'plan')!.criticSel = ['spec-writer']), /not a critic/);
  await refuse((c) => (c.find((x) => x.id === 'backlog')!.criticSel = ['critic-a']), /no agent, so it cannot have critics/);
  for (const rounds of [1.5, -1]) {
    await act('flow.save', { columns: uiColumns(store).map((c) => (c.id === 'plan' ? { ...c, criticRounds: rounds } : c)) });
    assert.match(status(), /critic rounds/);
    assert.deepEqual(store.flow, before);
  }
});

test('a connected critic cannot be deleted and the message names its columns', async () => {
  const { store, surfaces, act } = workspace();
  const status = statusOf(surfaces);
  await act('agent.save', critic('critic-a'));
  const columns = uiColumns(store);
  columns.find((c) => c.id === 'plan')!.criticSel = ['critic-a'];
  columns.find((c) => c.id === 'spec')!.criticSel = ['critic-a'];
  await act('flow.save', { columns });

  await act('agent.delete', { name: 'critic-a' });
  assert.ok(store.getAgent('critic-a'));
  assert.match(status(), /critic of "Spec", "Plan"/);

  // It cannot stop being a critic while connected either.
  await act('agent.save', { ...critic('critic-a'), role: '' });
  assert.equal(store.getAgent('critic-a')?.role, 'critic');

  const free = uiColumns(store).map((c) => ({ ...c, criticSel: [] }));
  await act('flow.save', { columns: free });
  await act('agent.delete', { name: 'critic-a' });
  assert.equal(store.getAgent('critic-a'), undefined);
});

test('the chat proposal of a flow change carries critics through Apply', async () => {
  const { store, runtime, act } = workspace();
  await act('agent.save', critic('critic-a'));
  const columns = store.flow.columns.map((c) => ({ id: c.id, title: c.title, agent: c.agent, ...(c.id === 'plan' ? { critics: ['critic-a'] } : {}) }));
  assert.match(describeOperation({ op: 'setFlow', columns })!.body, /Plan \(agent: planner, critics: critic-a\)/);
  // Apply runs the operation through the same checks as the Flow tab.
  applyFlow(runtime.context, columns, 'test');
  assert.deepEqual(store.flow.columns.find((c) => c.id === 'plan')?.critics, ['critic-a']);
  assert.throws(() => applyFlow(runtime.context, columns.map((c) => (c.id === 'plan' ? { ...c, critics: ['ghost'] } : c)), 'test'), /no critic named "ghost"/);
});
