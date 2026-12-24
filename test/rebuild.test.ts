import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveDependencies } from '../src/core/select.ts';
import type { HumanQuestions } from '../src/core/questions.ts';
import { Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject } from './helpers.ts';

const questions: HumanQuestions = {
  askedBy: 'planner',
  askedAt: '2026-01-01T00:00:00.000Z',
  questions: [
    { id: 'q1', text: 'Which provider? a --> b', kind: 'text', answer: 'Adyen' },
    { id: 'q2', text: 'Which way?', kind: 'one', options: ['a', 'b'] },
  ],
};

/**
 * What a rebuild must give again, by issue number: card ids are of one machine. The column of an archived spec is not
 * on the board, and a restore moves it to the first column, so it is left out.
 */
const snapshot = (store: Store) =>
  store
    .allSpecs()
    .map((spec) => ({
      issue: spec.issue!,
      title: spec.title,
      body: spec.body,
      column: spec.archived ? undefined : spec.column,
      archived: spec.archived === true,
      humanNeeded: spec.humanNeeded,
      questions: spec.humanQuestions,
      dependencies: [...(spec.dependencies ?? [])].sort(),
      effective: effectiveDependencies(spec, store.allSpecs()).map((found) => found.entry).sort(),
      completedAt: spec.completedAt,
    }))
    .sort((a, b) => a.issue - b.issue);

test('a workspace rebuilt from GitHub has the same specs, columns, marks, questions and dependencies', async () => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const finished = store.createSpec({ title: 'Finished', body: '```\n<!-- agent-mut:spec\n-->\n```\nx --> y' });
  const asked = store.createSpec({ title: 'Asked', body: 'text', column: 'plan' });
  const waiting = store.createSpec({ title: 'Waiting', column: 'build' });
  const gone = store.createSpec({ title: 'Archived' });
  // `Asked` is shared before `Waiting`, so its dependency starts as `sN` and becomes `#N`.
  store.saveSpec({ ...asked, dependencies: [waiting.id] });
  store.setHumanNeeded(asked.id, 'a person is asked', questions);
  store.saveSpec({ ...store.getSpec(finished.id)!, column: 'done' });
  await syncAll(store, github);

  const number = store.getSpec(finished.id)!.issue!;
  store.saveSpec({ ...store.getSpec(waiting.id)!, body: `Depends on #${number}`, dirty: true, updatedAt: 'later' });
  store.archiveSpec(gone.id);
  await syncAll(store, github);
  await syncAll(store, github);

  const copy = new Store(tempProject());
  await syncAll(copy, github);
  const rebuilt = snapshot(copy);
  assert.equal(rebuilt.length, 4);
  assert.deepEqual(rebuilt, snapshot(store));
});
