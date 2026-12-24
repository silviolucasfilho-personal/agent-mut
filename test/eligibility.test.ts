import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boardEligibility } from '../src/agents/eligibility.ts';
import { Bus } from '../src/bus/bus.ts';
import { defaultFlow, effectiveBudgets } from '../src/core/flow.ts';
import { eligibility } from '../src/core/select.ts';
import type { Block, Selection } from '../src/core/select.ts';
import type { Spec } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject, workspace } from './helpers.ts';

const flow = defaultFlow();
const mk = (id: string, column: string, extra: Partial<Spec> = {}): Spec => ({
  id,
  title: id,
  body: '',
  column,
  dirty: false,
  updatedAt: '2026-01-01T00:00:00.000Z',
  pendingComments: [],
  ...extra,
});

const why = (selection: Selection, id = 's1'): Block['why'] | 'free' => eligibility(selection).find((e) => e.spec.id === id)!.blocked?.why ?? 'free';

test('each rule of the board blocks a spec and says why', () => {
  const one = (spec: Spec, more: Partial<Selection> = {}, others: Spec[] = []) => why({ flow, specs: [spec, ...others], ...more });
  assert.equal(one(mk('s1', 'plan')), 'free');
  assert.equal(one(mk('s1', 'done')), 'done');
  assert.equal(one(mk('s1', 'plan', { humanNeeded: 'a question' })), 'marked');
  assert.equal(one(mk('s1', 'plan', { theirs: {} as Spec['theirs'] })), 'conflict');
  assert.equal(one(mk('s1', 'plan'), { skip: new Set(['s1']) }), 'skipped');
  assert.equal(one(mk('s1', 'plan', { assignees: ['bob'] }), { login: 'alice' }), 'claimed');
  assert.equal(one(mk('s1', 'plan', { body: 'Depends on #9' })), 'dependency');
  assert.equal(one(mk('s1', 'plan'), {}, [mk('s2', 'build'), mk('s3', 'build'), mk('s4', 'build')]), 'wip');
  assert.equal(one(mk('s1', 'plan'), { blocks: new Map([['s1', { why: 'leased' }]]) }), 'leased');
});

/** A workspace whose Plan column has an agent that changes files, with one shared spec. */
async function board(body = '') {
  const fake = new FakeGitHub();
  const space = workspace({ github: fake.as('alice') });
  const { store, runtime } = space;
  store.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Build.', tools: ['read', 'edit'], dirty: true });
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, agent: 'builder' } : c)) }, { dirty: true });
  const spec = store.createSpec({ title: 'One', body, column: 'plan' });
  await syncAll(store, runtime.context.github!);
  fake.permissions.set('bob', 'write');
  const bus = (login: string) => new Bus({ github: fake.as(login), dir: tempProject(), id: `p-${login}`, harness: 'codex', clock: () => fake.now() });
  const blocked = async () => (await boardEligibility({ ...runtime.context, bus: bus('alice') }, fake.now())).find((e) => e.spec.id === spec.id)!.blocked;
  return { fake, store, issue: store.getSpec(spec.id)!.issue!, id: spec.id, bus, blocked };
}

test('a spec that nothing holds is free', async () => {
  const s = await board();
  assert.equal(await s.blocked(), undefined);
});

test('a claim marker of another session blocks the spec', async () => {
  const s = await board();
  await s.bus('bob').claim(s.issue);
  const blocked = await s.blocked();
  assert.equal(blocked?.why, 'claimed');
  assert.match(blocked!.detail!, /is held by/);
});

test('a lease of another session on a file of the plan blocks the spec', async () => {
  const s = await board('## Files\n- `src/a.ts`');
  s.store.createSpec({ title: 'Two', body: '' });
  await syncAll(s.store, s.fake.as('alice'));
  const other = s.store.specs().find((spec) => spec.title === 'Two')!.issue!;
  const bob = s.bus('bob');
  await bob.claim(other);
  await bob.lease(other, ['src/a.ts']);
  assert.equal((await s.blocked())?.why, 'leased');
});

test('a spent budget of the spec blocks it', async () => {
  const s = await board();
  s.store.addUsage(s.id, { attempts: effectiveBudgets(s.store.flow).spec.attempts });
  assert.equal((await s.blocked())?.why, 'budget');
});
