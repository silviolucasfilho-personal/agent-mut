// Shared steps: the step comments read into the cache, and the one reader of local and remote records.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runColumnAgentOutcome } from '../src/agents/builtin.ts';
import { encodeStepComment } from '../src/bus/marker.ts';
import { insights } from '../src/core/insights.ts';
import { recordIds } from '../src/core/ledger.ts';
import type { StepEntry } from '../src/core/ledger.ts';
import { specHistory } from '../src/core/specHistory.ts';
import { Store } from '../src/core/store.ts';
import type { CommentQuery } from '../src/github/gh.ts';
import { refreshSteps } from '../src/github/step-cache.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, tempProject, workspace } from './helpers.ts';

const AT = '2026-01-01T10:00:00.000Z';
const step = (over: Partial<StepEntry> = {}): StepEntry => ({
  kind: 'step', time: AT, ended: AT, seconds: 5, spec: 's1', title: 'Login', column: 'plan', agent: 'planner', harness: 'claude', attempt: 1, outcome: 'done', modelCalls: 1, ...over,
});

/** A workspace with one shared spec in the Plan column, whose agent has run one step. */
async function worked() {
  const github = new FakeGitHub();
  const w = workspace({ github, llm: new FakeLlm([{ body: 'One.', comment: 'c' }]) });
  const spec = w.store.createSpec({ title: 'Loop', body: 'v1', column: 'plan' });
  await syncAll(w.store, github);
  await runColumnAgentOutcome(w.runtime.context, spec.id);
  return { ...w, github, spec, issue: w.store.getSpec(spec.id)!.issue! };
}

const figures = (store: Store) => {
  const { totals, perAgent } = insights(store.steps(), { now: Date.parse('2100-01-01') });
  return { totals, perAgent };
};

test('a second workspace shows the step once, with the same numbers, on its own card', async () => {
  const w = await worked();
  const other = new Store(tempProject());
  // Takes a card id first, so that the same spec has another one here.
  other.createSpec({ title: 'Other' });
  await syncAll(other, w.github);
  await syncAll(other, w.github);
  await syncAll(w.store, w.github);
  assert.equal(w.store.steps().length, 1);
  assert.equal(other.steps().length, 1);
  assert.deepEqual(figures(other), figures(w.store));
  const card = other.specByIssue(w.issue)!.id;
  assert.notEqual(card, w.spec.id);
  assert.deepEqual(specHistory(other.steps(), card).rows, specHistory(w.store.steps(), w.spec.id).rows);
  // The cache is kept, and another repository does not use it.
  assert.equal(new Store(other.projectDir).steps().length, 1);
  assert.deepEqual(other.localSteps(), []);
});

test('a posted record that is not in the cache yet is counted', async () => {
  const w = await worked();
  assert.deepEqual(w.store.remoteSteps().records, {});
  assert.equal(w.store.steps().length, 1);
});

test('an old record and a comment with its derived id count once', async () => {
  const w = await worked();
  const old = step({ spec: w.spec.id, issue: w.issue, seconds: 9 });
  w.store.appendStep(old);
  await w.github.createComment(w.issue, encodeStepComment({ ...old, v: 1, id: recordIds([old])[0]! }));
  await refreshSteps(w.store, w.github);
  assert.equal(Object.keys(w.store.remoteSteps().records).length, 2);
  assert.equal(w.store.steps().length, 2);
});

test('comments are read incrementally, and only those of writers count', async () => {
  const w = await worked();
  const store = new Store(tempProject());
  const queries: CommentQuery[] = [];
  const read = w.github.readComments.bind(w.github);
  w.github.readComments = (query) => (queries.push(query), read(query));
  for (let i = 0; i < 3; i++) assert.deepEqual(await refreshSteps(store, w.github), {});
  assert.deepEqual(queries.map((q) => [q.issue, q.since !== undefined, q.etag !== undefined]), [[undefined, false, false], [undefined, true, false], [undefined, true, true]]);
  assert.equal(store.steps().length, 1);

  const forged = encodeStepComment({ ...step({ issue: w.issue }), v: 1, id: 'forged' });
  await w.github.as('mallory').createComment(w.issue, forged);
  await refreshSteps(store, w.github);
  assert.equal(store.steps().length, 1);
  const mine = await w.github.createComment(w.issue, forged.replace('forged', 'second'));
  await refreshSteps(store, w.github);
  assert.equal(store.steps().length, 2);
  // A spec that this workspace does not have is named by its issue.
  assert.ok(store.steps().every((entry) => entry.kind === 'step' && entry.spec === `#${w.issue}`));
  await w.github.editComment(mine.id, 'withdrawn');
  await refreshSteps(store, w.github);
  assert.equal(store.steps().length, 1);
});

test('an unreachable GitHub leaves the cached records', async () => {
  const w = await worked();
  const store = new Store(tempProject());
  await refreshSteps(store, w.github);
  w.github.unreachable = true;
  assert.match((await refreshSteps(store, w.github)).problem ?? '', /could not be reached/);
  assert.equal(store.steps().length, 1);
});

test('the steps and insights commands, with no workspace running, list and count the steps read from GitHub', () => {
  const dir = tempProject();
  const store = new Store(dir);
  store.saveRemoteSteps({ repo: 'owner/project', records: { 5: step({ id: 'r-far', issue: 7, agent: 'far-agent', time: new Date().toISOString(), ended: new Date().toISOString() }) } });
  const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));
  const run = (...args: string[]): string => execFileSync('node', [bin, ...args, '--port', '1', '--no-github'], { cwd: dir, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' }, encoding: 'utf8' });
  const listed = JSON.parse(run('steps', '--json')) as StepEntry[];
  assert.deepEqual(listed.map((entry) => [entry.agent, entry.issue]), [['far-agent', 7]]);
  const counted = JSON.parse(run('insights', '--json')) as { totals: { steps: number } };
  assert.equal(counted.totals.steps, 1);
});
