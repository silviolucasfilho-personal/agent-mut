// Steps posted as comments: the step marker, record ids, and the outbox.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runColumnAgentOutcome } from '../src/agents/builtin.ts';
import { encodeComment, encodeStepComment, markersOf, parseComment, parseStepComment, stepsOf } from '../src/bus/marker.ts';
import { appendLedgerLine, ledgerPath, readLedgerFile, recordIds } from '../src/core/ledger.ts';
import type { StepEntry } from '../src/core/ledger.ts';
import { Store } from '../src/core/store.ts';
import { LOCK_FILE, flushOutbox } from '../src/github/outbox.ts';
import { isAgentComment, syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, tempProject, workspace } from './helpers.ts';

const AT = '2026-01-01T10:00:00.000Z';
const step = (over: Partial<StepEntry> = {}): StepEntry => ({
  kind: 'step', time: AT, ended: AT, seconds: 5, spec: 's1', title: 'Login', column: 'plan', agent: 'planner', harness: 'claude', attempt: 1, outcome: 'done', modelCalls: 1, ...over,
});

const posts = (github: FakeGitHub) => github.remoteComments.filter((c) => parseStepComment(c.body));

/** A workspace with one spec in the Plan column, shared as an issue unless `shared` is false. */
async function planned(shared = true) {
  const github = new FakeGitHub();
  const w = workspace({ github, llm: new FakeLlm([{ body: 'One.', comment: 'c' }, { body: 'Two.', comment: 'c' }]) });
  const spec = w.store.createSpec({ title: 'Loop', body: 'v1', column: 'plan' });
  if (shared) await syncAll(w.store, github);
  const run = () => runColumnAgentOutcome(w.runtime.context, spec.id);
  return { ...w, github, spec, run, issue: w.store.getSpec(spec.id)!.issue! };
}

/** A workspace with one shared spec and one flagged record of it that is not posted. */
async function waiting() {
  const w = await planned();
  w.store.appendStep(step({ id: 'id-1', outbox: true, spec: w.spec.id, issue: w.issue }));
  return w;
}

test('a step comment round-trips, shows one line and hides its record', () => {
  const record = { v: 1 as const, id: 'r-1', agent: 'critic-a', column: 'plan', outcome: 'done', verdict: 'pass', seconds: 45, modelCalls: 2, tokens: { input: 1500, output: 950 }, cost: 0.12, reason: 'a --> b\nc' };
  const body = encodeStepComment(record);
  assert.deepEqual(parseStepComment(body), record);
  assert.deepEqual(parseStepComment(body.replace(/\n/g, '\r\n')), record);
  const [marker, line, ...rest] = body.split('\n');
  assert.match(marker!, /^<!-- agent-mut:step [^<>]* -->$/);
  assert.equal(line, '**critic-a** (agent-mut agent): plan step done · verdict pass · 45 s · 2 model calls · 1.5k tokens in / 950 out · $0.1200');
  assert.deepEqual(rest, []);
  assert.ok(isAgentComment({ bot: false, body }));
});

test('bus and step readers ignore each other, and a login without write access does not count', async () => {
  const stepBody = encodeStepComment({ v: 1, id: 'r-1', agent: 'planner' });
  const busBody = encodeComment('x', 'hello', { v: 1, type: 'message', id: 'm-1' });
  assert.equal(parseComment(stepBody), undefined);
  assert.equal(parseStepComment(busBody), undefined);
  assert.equal(parseStepComment(`**planner** (agent-mut agent): ran.\n${stepBody}`), undefined);
  const comment = (author: string, body: string) => ({ id: 1, author, bot: false, body, createdAt: AT, updatedAt: AT });
  const isWriter = async (login: string): Promise<boolean> => login === 'alice';
  assert.deepEqual(await stepsOf([comment('eve', stepBody), comment('alice', busBody)], isWriter), []);
  assert.equal((await stepsOf([comment('alice', stepBody)], isWriter)).length, 1);
  assert.deepEqual(await markersOf([comment('alice', stepBody)], isWriter), []);
});

test('old records keep reading, a copy of the ledger gives the same ids, and identical ones differ', () => {
  const dir = tempProject();
  const copy = tempProject();
  for (const entry of [step(), step(), step({ seconds: 6 }), step({ id: 'own' })]) {
    appendLedgerLine(ledgerPath(dir), entry);
    appendLedgerLine(ledgerPath(copy), entry);
  }
  const ids = recordIds(new Store(dir).steps());
  assert.equal(ids.length, 4);
  assert.equal(new Set(ids).size, 4);
  assert.equal(ids[3], 'own');
  assert.deepEqual(recordIds(readLedgerFile(ledgerPath(copy)).entries), ids);
});

test('each finished step is one comment on the issue, and the ledger lines are not rewritten', async () => {
  const w = await planned();
  await w.run();
  const first = readFileSync(ledgerPath(w.store.projectDir), 'utf8');
  await w.run();
  assert.ok(readFileSync(ledgerPath(w.store.projectDir), 'utf8').startsWith(first));
  const records = posts(w.github).map((c) => parseStepComment(c.body)!);
  assert.deepEqual(posts(w.github).map((c) => c.number), [w.issue, w.issue]);
  assert.deepEqual(records.map((r) => r.id), recordIds(w.store.steps()));
  const { outbox: _outbox, ...line } = w.store.steps()[0] as StepEntry;
  assert.deepEqual(records[0], { v: 1, ...line, issue: w.issue });
  // Not shown as discussion of the spec.
  await syncAll(w.store, w.github);
  assert.deepEqual(w.store.comments(w.spec.id), []);
  assert.equal(posts(w.github).length, 2);
});

test('the reason of a failed step is not posted: it can hold local paths', async () => {
  const w = await planned();
  w.store.appendStep(step({ id: 'id-9', outbox: true, spec: w.spec.id, issue: w.issue, outcome: 'failed', reason: 'ENOENT: /Users/someone/secret/project/file.ts' }));
  await flushOutbox(w.store, w.github);
  const [posted] = posts(w.github);
  assert.ok(!posted!.body.includes('/Users/someone'));
  assert.deepEqual([parseStepComment(posted!.body)!.outcome, 'reason' in parseStepComment(posted!.body)!], ['failed', false]);
  // The local record keeps it.
  assert.match(readFileSync(ledgerPath(w.store.projectDir), "utf8"), /\/Users\/someone/);
});

test('a step of a spec with no issue stays local', async () => {
  const w = await planned(false);
  await w.run();
  assert.equal(w.store.steps().length, 1);
  assert.equal(w.github.remoteComments.length, 0);
});

test('a step run before its spec was shared is posted once, on the new issue, when the spec is shared', async () => {
  const w = await planned(false);
  await w.run();
  await syncAll(w.store, w.github);
  await syncAll(w.store, w.github);
  const issue = w.store.getSpec(w.spec.id)!.issue!;
  const [record] = w.store.steps().filter((entry) => entry.kind === 'step');
  assert.deepEqual(posts(w.github).map((c) => [c.number, parseStepComment(c.body)!.id]), [[issue, record!.id]]);
});

for (const mode of ['failAfterWrites', 'loseReplyAt'] as const) {
  test(`a post that fails (${mode}) does not fail the step and appears exactly once after later syncs`, async () => {
    const w = await planned();
    w.github[mode] = w.github.counts.writes + (mode === 'loseReplyAt' ? 1 : 0);
    assert.equal((await w.run()).ok, true);
    assert.equal(posts(w.github).length, mode === 'loseReplyAt' ? 1 : 0);
    w.github.failAfterWrites = Infinity;
    w.github.loseReplyAt = 0;
    await syncAll(w.store, w.github);
    await syncAll(w.store, w.github);
    assert.equal(posts(w.github).length, 1);
  });
}

test('an unreachable GitHub does not fail the step, and old records are never posted', async () => {
  const w = await planned();
  w.store.appendStep(step({ spec: w.spec.id, issue: w.issue }));
  w.store.appendStep(step({ spec: w.spec.id, issue: w.issue, id: 'old-with-id' }));
  w.github.unreachable = true;
  assert.equal((await w.run()).ok, true);
  w.github.unreachable = false;
  await syncAll(w.store, w.github);
  assert.deepEqual(posts(w.github).map((c) => parseStepComment(c.body)!.id), [(w.store.steps()[2] as StepEntry).id]);
});

test('two flushes at once post one comment', async () => {
  const w = await waiting();
  await Promise.all([flushOutbox(w.store, w.github), flushOutbox(new Store(w.store.projectDir), w.github)]);
  assert.equal(posts(w.github).length, 1);
  assert.equal(existsSync(join(w.store.dir, LOCK_FILE)), false);
});

test('the lock of a dead process is taken over, and that of a live one is left', async () => {
  const w = await waiting();
  const path = join(w.store.dir, LOCK_FILE);
  writeFileSync(path, `${process.pid} other`);
  assert.match((await flushOutbox(w.store, w.github, { waitMs: 0 })).problem ?? '', /another process/);
  assert.equal(posts(w.github).length, 0);
  // A process that has ended.
  writeFileSync(path, `${spawnSync(process.execPath, ['-e', '']).pid} other`);
  assert.equal((await flushOutbox(w.store, w.github, { waitMs: 0 })).posted, 1);
  assert.equal(posts(w.github).length, 1);
});
