import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changeSpec } from '../src/agents/builtin.ts';
import { checkMove, defaultFlow, normalizeFlow, readRules } from '../src/core/flow.ts';
import type { Flow } from '../src/core/flow.ts';
import { FakeGitHub, workspace } from './helpers.ts';

const criteria = (...marks: string[]): string => `## Acceptance criteria\n${marks.map((m, i) => `- [${m}] item ${i}`).join('\n')}\n\n## Tasks\n- [ ] not a criterion\n`;

const withRules = (): Flow => {
  const flow = defaultFlow();
  flow.rules = readRules(
    { allowedMoves: { review: ['build', 'done'] }, requiredConditions: { done: ['all_criteria_checked'] } },
    flow.columns,
  );
  return flow;
};

test('with no rules a card moves from any column to any other', () => {
  const flow = defaultFlow();
  for (const from of flow.columns) for (const to of flow.columns) assert.equal(checkMove(flow, { body: '' }, from.id, to.id).allowed, true);
});

test('a restricted Review moves only to Build or Done, and the refusal names the rule', () => {
  const flow = withRules();
  const body = criteria('x');
  assert.equal(checkMove(flow, { body }, 'review', 'build').allowed, true);
  assert.equal(checkMove(flow, { body }, 'review', 'done').allowed, true);
  const refusal = checkMove(flow, { body }, 'review', 'plan');
  assert.equal(refusal.allowed, false);
  if (!refusal.allowed) {
    assert.equal(refusal.rule, 'allowed_moves');
    assert.match(refusal.message, /Review can only move to Build or Done/);
  }
  // A source column with no entry stays unrestricted.
  assert.equal(checkMove(flow, { body }, 'build', 'backlog').allowed, true);
});

test('an empty list of targets allows no move', () => {
  const flow = defaultFlow();
  flow.rules = readRules({ allowedMoves: { review: [] } }, flow.columns);
  const refusal = checkMove(flow, { body: '' }, 'review', 'done');
  assert.equal(refusal.allowed, false);
});

test('unchecked acceptance criteria refuse a move to Done; checked ones accept it', () => {
  const flow = withRules();
  const refusal = checkMove(flow, { body: criteria('x', ' ', ' ', 'x', ' ') }, 'build', 'done');
  assert.equal(refusal.allowed, false);
  if (!refusal.allowed) {
    assert.equal(refusal.rule, 'all_criteria_checked');
    assert.equal(refusal.message, 'Done requires all acceptance criteria to be checked (2 of 5 checked).');
  }
  assert.equal(checkMove(flow, { body: criteria('x', 'X') }, 'build', 'done').allowed, true);
});

test('rules on one flow do not affect another, and unknown column ids are ignored', () => {
  const strict = withRules();
  const open = defaultFlow();
  assert.equal(checkMove(strict, { body: criteria(' ') }, 'review', 'plan').allowed, false);
  assert.equal(checkMove(open, { body: criteria(' ') }, 'review', 'plan').allowed, true);
  const stale: Flow = { ...open, rules: { allowedMoves: { gone: ['build'] }, requiredConditions: { missing: ['all_criteria_checked'] } } };
  assert.equal(checkMove(stale, { body: '' }, 'gone', 'plan').allowed, true);
  assert.equal(checkMove(stale, { body: '' }, 'build', 'missing').allowed, true);
});

test('readRules rejects ids that are not columns of the flow; a shared flow drops them', () => {
  const flow = defaultFlow();
  assert.throws(() => readRules({ allowedMoves: { review: ['nowhere'] } }, flow.columns), /not a column/);
  assert.throws(() => readRules({ requiredConditions: { done: ['non_empty'] } }, flow.columns), /supported condition/);
  const normalized = normalizeFlow({ ...flow, rules: { allowedMoves: { review: ['nowhere', 'done'] }, requiredConditions: {} } });
  assert.deepEqual(normalized.rules?.allowedMoves, { review: ['done'] });
});

test('a refused move changes nothing: the card stays in its column', () => {
  const w = workspace();
  w.store.setFlow(withRules(), { dirty: true });
  const spec = w.store.createSpec({ title: 'Card', body: criteria('x', ' '), column: 'review' });
  assert.throws(() => changeSpec(w.runtime.context, spec.id, { column: 'plan' }), /Review can only move to Build or Done/);
  assert.throws(() => changeSpec(w.runtime.context, spec.id, { column: 'done' }), /1 of 2 checked/);
  assert.equal(w.store.getSpec(spec.id)?.column, 'review');
  changeSpec(w.runtime.context, spec.id, { column: 'build' });
  assert.equal(w.store.getSpec(spec.id)?.column, 'build');
});

test('a card moves to Done once its criteria are checked', () => {
  const w = workspace();
  w.store.setFlow(withRules(), { dirty: true });
  const spec = w.store.createSpec({ title: 'Card', body: criteria('x', 'x'), column: 'review' });
  changeSpec(w.runtime.context, spec.id, { column: 'done' });
  assert.equal(w.store.getSpec(spec.id)?.column, 'done');
});

test('only an admin saves the rules, and a member leaves them unchanged', async () => {
  const github = new FakeGitHub();
  github.permissions.clear();
  github.permissions.set('alice', 'admin');
  github.permissions.set('dave', 'read');
  github.user = 'dave';
  const w = workspace({ github });
  await w.act('rules.save', { rules: { allowedMoves: { review: ['done'] }, requiredConditions: {} } });
  assert.equal(w.store.flow.rules, undefined);

  const admin = new FakeGitHub();
  admin.permissions.clear();
  admin.permissions.set('alice', 'admin');
  admin.user = 'alice';
  const a = workspace({ github: admin });
  await a.act('rules.save', { rules: { allowedMoves: { review: ['done'] }, requiredConditions: {} } });
  assert.deepEqual(a.store.flow.rules?.allowedMoves, { review: ['done'] });
  // A column id of another flow is refused and nothing changes.
  await a.act('rules.save', { rules: { allowedMoves: { review: ['elsewhere'] } } });
  assert.deepEqual(a.store.flow.rules?.allowedMoves, { review: ['done'] });
});

test('the editor rows are saved as rules', async () => {
  const w = workspace();
  await w.act('rules.save', {
    rows: [
      { id: 'review', restrict: true, targets: ['build', 'done'], criteria: false },
      { id: 'done', restrict: false, targets: [], criteria: true },
    ],
  });
  assert.deepEqual(w.store.flow.rules, { allowedMoves: { review: ['build', 'done'] }, requiredConditions: { done: ['all_criteria_checked'] } });
});
