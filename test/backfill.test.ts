// `rebuild --push-history`: old run records become closed run issues, and old step records are posted once.

import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { rebuild } from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { parseStepComment } from '../src/bus/marker.ts';
import { insights } from '../src/core/insights.ts';
import type { StepEntry } from '../src/core/ledger.ts';
import { Store } from '../src/core/store.ts';
import type { RunRecord } from '../src/core/store.ts';
import { flushOutbox } from '../src/github/outbox.ts';
import { BODY_LIMIT, RUN_LABEL, parseRunBody, refreshRuns } from '../src/github/run-issue.ts';
import { syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { FakeGitHub, tempProject } from './helpers.ts';

const AT = '2025-01-01T10:00:00.000Z';
const oldRun = (over: Partial<RunRecord> = {}): RunRecord => ({
  id: 'done', status: 'finished', startedAt: AT, endedAt: AT, limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 1, seconds: 5 }, ...over,
});
const oldStep = (spec: string, over: Partial<StepEntry> = {}): StepEntry => ({
  kind: 'step', time: AT, ended: AT, seconds: 5, spec, title: 'Login', column: 'plan', agent: 'planner', harness: 'claude', attempt: 1, outcome: 'done', modelCalls: 2, ...over,
});

const runIssues = (github: FakeGitHub) => github.issues.filter((issue) => issue.labels.includes(RUN_LABEL));
const posted = (github: FakeGitHub) => github.remoteComments.flatMap((comment) => parseStepComment(comment.body) ?? []);

/** A shared spec, three old run records (one unfinished, one without an id and too large) and four old steps. */
async function history() {
  const github = new FakeGitHub();
  const first = new Store(tempProject());
  const spec = first.createSpec({ title: 'Login', body: 'text', column: 'plan' });
  await syncAll(first, github);
  const { id: _id, ...nameless } = oldRun({ startedAt: '2025-01-02T10:00:00.000Z', steps: Array.from({ length: 3000 }, () => ({ time: AT, spec: spec.id, message: 'moved' })) });
  const runs = { done: oldRun(), cut: oldRun({ id: 'cut', status: 'running', endedAt: undefined }), nameless };
  mkdirSync(join(first.dir, 'runs'), { recursive: true });
  for (const [name, run] of Object.entries(runs)) writeFileSync(join(first.dir, 'runs', `${name}.json`), JSON.stringify(run));
  // Two identical ones of the spec, one of a run alone, and one with neither.
  for (const step of [oldStep(spec.id), oldStep(spec.id), oldStep('s98', { run: 'done' }), oldStep('s99')]) first.appendStep(step);
  return { github, store: new Store(first.projectDir), issue: first.getSpec(spec.id)!.issue!, spec: spec.id };
}

test('old runs become closed run issues, once, also from a copied directory, and never show as active', async () => {
  const { store, github } = await history();
  const copy = tempProject();
  cpSync(store.dir, join(copy, '.agent-mut'), { recursive: true });

  const setState = github.setState.bind(github);
  github.setState = async () => {
    throw new Error('close failed');
  };
  assert.match((await flushOutbox(store, github, { history: true })).problem!, /close failed/);
  const other = new Store(tempProject());
  await refreshRuns(other, github);
  assert.deepEqual(other.remoteRuns(), []);
  github.setState = setState;

  await flushOutbox(store, github, { history: true });
  assert.equal((await flushOutbox(store, github, { history: true })).history!.runs, 0);
  assert.equal((await flushOutbox(new Store(copy), github, { history: true })).history!.runs, 0);

  const blocks = runIssues(github).map((issue) => parseRunBody(issue.body)!);
  assert.deepEqual(runIssues(github).map((issue) => issue.state), ['closed', 'closed', 'closed']);
  assert.deepEqual(blocks.map((block) => block.state).sort(), ['finished', 'finished', 'interrupted']);
  assert.equal(blocks.find((block) => block.id === 'cut')!.state, 'interrupted');
  const large = blocks.find((block) => block.id.startsWith('old-'))!;
  assert.equal(large.truncated, true);
  assert.ok(runIssues(github).every((issue) => issue.body.length <= BODY_LIMIT));
});

test('old steps are posted once, on the spec or run issue, and a plain rebuild posts no old history', async () => {
  const { store, github, issue } = await history();
  const written: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const run = async (dir: string, values: Record<string, unknown>): Promise<void> => {
    const ctx = { values, positionals: ['rebuild'], port: 1, store: new Store(dir), github, langfuse: noopLangfuse, safeLangfuse: () => noopLangfuse } as unknown as CommandContext;
    // Only the command's own lines are taken: the test runner reports through stdout too.
    process.stdout.write = ((...args: unknown[]) => {
      const [chunk] = args;
      return typeof chunk === 'string' && /^(History|Sync)/.test(chunk) ? written.push(chunk) > 0 : (Reflect.apply(write, process.stdout, args) as boolean);
    }) as typeof process.stdout.write;
    try {
      assert.equal(await rebuild(ctx), 0);
    } finally {
      process.stdout.write = write;
    }
  };

  await run(store.projectDir, {});
  assert.deepEqual([runIssues(github).length, posted(github).length], [0, 0]);

  await run(store.projectDir, { 'push-history': true });
  await run(store.projectDir, { 'push-history': true });
  assert.ok(written.join('').includes('History: posted 3 old run records and 3 old step records. Skipped 1 with no spec issue and no run issue.'));
  assert.ok(written.join('').includes('History: posted 0 old run records and 0 old step records.'));
  assert.equal(new Set(posted(github).map((record) => record.id)).size, 3);
  assert.deepEqual(posted(github).map((record) => record.issue), [issue, issue, undefined]);
});

test('the numbers here stay the same after a backfill, and a second workspace has those of the posted records', async () => {
  const { store, github, spec } = await history();
  // Of the two steps of the spec, the count of this machine started again after the first: it counts no more.
  writeFileSync(join(store.dir, 'usage.json'), JSON.stringify({ [spec]: { modelRuns: 2, attempts: 0, seconds: 5 } }));
  const here = new Store(store.projectDir);
  const numbers = (from: Store) => ({ steps: from.steps(), totals: insights(from.steps(), { now: Date.parse('2100-01-01') }).totals, usage: from.usage(spec) });
  const before = numbers(here);
  assert.equal(before.usage.modelRuns, 2);

  await syncAll(here, github);
  await flushOutbox(here, github, { history: true });
  await syncAll(here, github);
  assert.deepEqual(numbers(here), before);

  const second = new Store(tempProject());
  await syncAll(second, github);
  const card = second.allSpecs()[0]!.id;
  assert.equal(second.steps().length, 3);
  assert.equal(second.usage(card).modelRuns, 2);
});
