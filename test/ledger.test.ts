import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runColumnAgentOutcome } from '../src/agents/builtin.ts';
import type { LlmMeta, LlmRequest, WorkRequest, WorkResult } from '../src/agents/llm.ts';
import { DEFAULT_LIMITS } from '../src/agents/run.ts';
import { unexpectedFailure } from '../src/core/failures.ts';
import { UsageSum, appendLedgerLine, filterEntries, formatEntries, ledgerPath, parseLedger, readLedgerFile, roundSeconds, cutReason } from '../src/core/ledger.ts';
import type { CallEntry, LedgerEntry, StepEntry } from '../src/core/ledger.ts';
import { Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { createApp } from '../src/server.ts';
import { FakeGitHub, FakeLlm, RecordingLangfuse, anyProgram, tempProject, workspace } from './helpers.ts';

const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();

const step = (over: Partial<StepEntry> = {}): StepEntry => ({
  kind: 'step',
  time: at(0),
  ended: at(0),
  seconds: 5,
  spec: 's1',
  issue: 12,
  title: 'Login',
  column: 'build',
  agent: 'builder',
  harness: 'claude',
  attempt: 1,
  outcome: 'done',
  modelCalls: 1,
  ...over,
});

const call = (over: Partial<CallEntry> = {}): CallEntry => ({ kind: 'call', time: at(0), seconds: 1.5, name: 'assistant', harness: 'claude', outcome: 'done', ...over });

/** A fake model that reports the same usage for every call, as a harness does. */
class ReportingLlm extends FakeLlm {
  readonly meta: LlmMeta;

  constructor(answers: unknown[], meta: LlmMeta) {
    super(answers);
    this.meta = meta;
  }

  override async json(request: LlmRequest): Promise<unknown> {
    const answer = await super.json(request);
    request.onMeta?.(this.meta);
    return answer;
  }

  override async work(request: WorkRequest): Promise<WorkResult> {
    const result = await super.work(request);
    request.onMeta?.(this.meta);
    return result;
  }
}

const META: LlmMeta = { model: 'claude-x', usage: { input: 100, output: 20, cache_read_input_tokens: 5 }, cost: 0.25 };

/** A workspace with one spec in the Plan column, whose agent answers from the queue. */
function planned(llm: FakeLlm, options: { dir?: string; body?: string } = {}) {
  const w = workspace({ llm, dir: options.dir });
  const spec = w.store.createSpec({ title: 'Loop', body: options.body, column: 'plan' });
  return { ...w, spec };
}

const steps = (entries: LedgerEntry[]): StepEntry[] => entries.filter((e): e is StepEntry => e.kind === 'step');
const ledgerNotes = (store: Store): string[] => store.activity().filter((e) => e.agent === 'ledger').map((e) => e.message);

// ---------------------------------------------------------------------------
// The module: parse, read, filters, table, sums.

test('a broken line is skipped and counted, and a missing file is an empty ledger', () => {
  const text = [JSON.stringify(step()), 'not json {', '', JSON.stringify({ kind: 'other' }), JSON.stringify(call())].join('\n');
  const { entries, skipped } = parseLedger(text);
  assert.deepEqual(entries, [step(), call()]);
  assert.equal(skipped, 2);
  assert.deepEqual(readLedgerFile(join(tempProject(), '.agent-mut', 'steps.jsonl')), { entries: [], skipped: 0 });
});

test('an appended line is read back, and the directory is made when it is missing', () => {
  const path = ledgerPath(tempProject());
  appendLedgerLine(path, step());
  appendLedgerLine(path, call());
  assert.deepEqual(readLedgerFile(path).entries, [step(), call()]);
  assert.equal(readFileSync(path, 'utf8').split('\n').length, 3);
});

test('filters combine, any filter leaves out call lines, and the newest come first', () => {
  const entries: LedgerEntry[] = [
    step({ time: at(0), agent: 'builder', run: 'r1' }),
    call({ time: at(1) }),
    step({ time: at(2), agent: 'reviewer', outcome: 'rejected', run: 'r1' }),
    step({ time: at(3), spec: 's2', issue: 13, agent: 'builder', outcome: 'failed' }),
  ];
  const times = (filter: Parameters<typeof filterEntries>[1]): string[] => filterEntries(entries, filter).map((e) => e.time);
  assert.deepEqual(times({}), [at(3), at(2), at(1), at(0)]);
  assert.deepEqual(times({ issue: 12 }), [at(2), at(0)]);
  assert.deepEqual(times({ card: 's2' }), [at(3)]);
  assert.deepEqual(times({ agent: 'builder' }), [at(3), at(0)]);
  assert.deepEqual(times({ issue: 12, agent: 'builder' }), [at(0)]);
  assert.deepEqual(times({ run: 'r1', outcome: 'rejected' }), [at(2)]);
  // The call line is `done` too, but a filter matches step lines only.
  assert.deepEqual(times({ outcome: 'done' }), [at(0)]);
  assert.deepEqual(times({ issue: 99 }), []);
  // Of two entries with the same time, the one appended later comes first.
  const same = filterEntries([step({ spec: 'a' }), step({ spec: 'b' })]);
  assert.deepEqual(same.map((e) => (e as StepEntry).spec), ['b', 'a']);
});

test('20 entries by default, -n otherwise', () => {
  const many = Array.from({ length: 25 }, (_, i) => step({ time: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }));
  assert.equal(filterEntries(many).length, 20);
  assert.equal(filterEntries(many)[0]!.time, many[24]!.time);
  assert.deepEqual(filterEntries(many, { limit: 3 }).map((e) => e.time), [many[24]!.time, many[23]!.time, many[22]!.time]);
});

test('the table shows time, agent, issue, outcome, duration, calls, tokens and cost', () => {
  const table = formatEntries([step({ tokens: { input: 100, output: 20 }, cost: 0.25 }), call({ name: 'chat' })]);
  const [head, first, second] = table.split('\n');
  assert.match(head!, /^time\s+agent\s+issue\s+outcome\s+duration\s+calls\s+tokens in\/out\s+cost$/);
  assert.match(first!, /^2026-01-01 10:00:00\s+builder\s+#12\s+done\s+5\.0s\s+1\s+100\/20\s+\$0\.2500$/);
  assert.match(second!, /^2026-01-01 10:00:00\s+chat\s+-\s+done\s+1\.5s\s+1\s+-\s+-$/);
  assert.equal(formatEntries([]), 'No steps recorded.');
});

test('the sums add every call and leave out what was never reported', () => {
  const sum = new UsageSum();
  assert.deepEqual(sum.result(), { modelCalls: 0 });
  sum.add(META);
  sum.add({ usage: { input: 1, output: 2, cache_creation_input_tokens: 3 } });
  // Pi reports nothing: still a call.
  sum.add({});
  assert.deepEqual(sum.result(), { modelCalls: 3, tokens: { input: 101, output: 22, cacheRead: 5, cacheWrite: 3 }, cost: 0.25 });
  assert.equal(roundSeconds(1234), 1.2);
  assert.equal(roundSeconds(1250), 1.3);
  assert.equal(cutReason('x'.repeat(600)).length, 500);
});

// ---------------------------------------------------------------------------
// The store.

test('the store reads the file at start, skips a broken line with one note, and appends', () => {
  const dir = tempProject();
  mkdirSync(join(dir, '.agent-mut'), { recursive: true });
  writeFileSync(join(dir, '.agent-mut', 'steps.jsonl'), `${JSON.stringify(step())}\n{"kind":"step",\n${JSON.stringify(call())}\n`);
  const store = new Store(dir);
  assert.deepEqual(store.steps(), [step(), call()]);
  assert.equal(ledgerNotes(store).length, 1);
  assert.match(ledgerNotes(store)[0]!, /skipped 1 line of steps\.jsonl/);

  const kinds: string[] = [];
  store.on('change', (kind: string) => kinds.push(kind));
  store.appendStep(step({ spec: 's2' }));
  assert.deepEqual(kinds, ['steps']);
  assert.equal(new Store(dir).steps().length, 3);
});

test('a failing append does not fail the step and leaves one activity note', async () => {
  const dir = tempProject();
  // A directory where the file should be: every append fails.
  mkdirSync(join(dir, '.agent-mut', 'steps.jsonl'), { recursive: true });
  const w = planned(new FakeLlm([{ body: 'One.', comment: 'c' }, { body: 'Two.', comment: 'c' }]), { dir });
  assert.equal((await runColumnAgentOutcome(w.runtime.context, w.spec.id)).ok, true);
  assert.equal((await runColumnAgentOutcome(w.runtime.context, w.spec.id)).ok, true);
  assert.equal(w.store.getSpec(w.spec.id)!.body, 'Two.');
  assert.equal(ledgerNotes(w.store).length, 1);
  assert.match(ledgerNotes(w.store)[0]!, /could not write steps\.jsonl/);
});

// ---------------------------------------------------------------------------
// The step lines.

test('a step with Langfuse off writes one line with the sums of its model calls', async () => {
  const llm = new ReportingLlm([{ body: 'New.', comment: 'c' }], META);
  const w = planned(llm);
  const before = Date.now();
  await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  const lines = w.store.steps();
  assert.equal(lines.length, 1);
  const line = lines[0] as StepEntry;
  assert.match(line.id ?? '', /^[0-9a-f-]{36}$/);
  assert.equal(line.outbox, true);
  const { used, clean, ...rest } = line;
  assert.deepEqual([used?.modelRuns, used?.attempts, clean], [1, 1, true]);
  assert.deepEqual(
    { ...rest, id: undefined, outbox: undefined, time: undefined, ended: undefined, seconds: undefined },
    { kind: 'step', id: undefined, outbox: undefined, time: undefined, ended: undefined, seconds: undefined, spec: w.spec.id, title: 'Loop', column: 'plan', agent: 'planner', harness: 'claude', attempt: 1, outcome: 'done', modelCalls: 1, tokens: { input: 100, output: 20, cacheRead: 5 }, cost: 0.25 },
  );
  assert.ok(Date.parse(line.time) >= before - 1 && Date.parse(line.ended) >= Date.parse(line.time));
  assert.equal(line.seconds, roundSeconds(Date.parse(line.ended) - Date.parse(line.time)));
  // The line is in the file too.
  assert.deepEqual(readLedgerFile(ledgerPath(w.store.projectDir)).entries, lines);
});

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('a build step writes one line, with its branch and the tokens of its calls', async () => {
  // A project with one commit on `main`, pushed to a bare repository that stands in for GitHub.
  const origin = tempProject();
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const dir = tempProject();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'dev@example.com');
  git(dir, 'config', 'user.name', 'Dev');
  writeFileSync(join(dir, 'app.txt'), 'version 1\n');
  writeFileSync(join(dir, '.gitignore'), '.agent-mut/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  const llm = new ReportingLlm([], META);
  llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\n');
    return { answer: { comment: 'Added it.' }, denied: [] };
  };
  const w = workspace({ dir, llm, github: new FakeGitHub() });
  w.store.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Implement the spec.', tools: ['read', 'edit', 'publish'], dirty: true });
  w.store.setFlow({ ...w.store.flow, columns: w.store.flow.columns.map((c) => (c.id === 'build' ? { ...c, agent: 'builder' } : c)) }, { dirty: true });
  const spec = w.store.createSpec({ title: 'Add a greeting', body: 'Say hello.', column: 'build' });
  const outcome = await runColumnAgentOutcome(w.runtime.context, spec.id);
  assert.equal(outcome.ok, true, outcome.reason);
  const lines = steps(w.store.steps());
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0]!.agent, lines[0]!.outcome, lines[0]!.modelCalls, lines[0]!.tokens, lines[0]!.cost], ['builder', 'done', 1, { input: 100, output: 20, cacheRead: 5 }, 0.25]);
  assert.equal(lines[0]!.branch, `agent-mut/${spec.id}-add-a-greeting`);
  // No call line: the calls of a step are counted in the step only.
  assert.equal(w.store.steps().length, 1);
});

test('a failed step, one that asks a person and one stopped by the budget each write one line', async () => {
  const failing = planned(new FakeLlm([]));
  await runColumnAgentOutcome(failing.runtime.context, failing.spec.id);
  const [failed] = steps(failing.store.steps());
  assert.equal(failed!.outcome, 'failed');
  assert.equal(failed!.reason, unexpectedFailure({ outcome: 'nothing' }).text);
  assert.equal(failed!.modelCalls, 1);

  const asking = planned(new FakeLlm([{ body: 'B.', comment: 'c', questions: [{ text: 'Which one?', kind: 'text' }] }]));
  await runColumnAgentOutcome(asking.runtime.context, asking.spec.id);
  assert.deepEqual(steps(asking.store.steps()).map((l) => [l.outcome, l.reason]), [['human-needed', undefined]]);

  // The run has used its model runs: the step is stopped at its first call.
  const stopped = planned(new FakeLlm([{ body: 'B.', comment: 'c' }]));
  const now = new Date().toISOString();
  stopped.store.saveRun({ id: 'r1', status: 'running', startedAt: now, limits: DEFAULT_LIMITS, specs: [], steps: [], use: { agentRuns: 0, seconds: 0, modelRuns: 200 } });
  await runColumnAgentOutcome(stopped.runtime.context, stopped.spec.id, { runId: 'r1' });
  const [budget] = steps(stopped.store.steps());
  assert.deepEqual([budget!.outcome, budget!.run, budget!.modelCalls], ['budget-stopped', 'r1', 0]);
  assert.match(budget!.reason ?? '', /run: model runs 200\/200/);
});

test('a step refused before it starts is a blocked line with no calls, no tokens and no time', async () => {
  const w = planned(new ReportingLlm([{ body: 'B.', comment: 'c' }], META));
  w.store.addUsage(w.spec.id, { attempts: 3 });
  await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  const lines = steps(w.store.steps());
  assert.equal(lines.length, 1);
  const line = lines[0]!;
  assert.deepEqual([line.outcome, line.modelCalls, line.tokens, line.cost, line.seconds, line.attempt], ['blocked', 0, undefined, undefined, 0, 3]);
  assert.equal(line.time, line.ended);
  assert.match(line.reason ?? '', /budget reached, spec: attempts 3\/3/);
  // The budget works as before.
  assert.equal(w.store.usage(w.spec.id).stoppedBy, 'spec: attempts 3/3');
});

test('no ledger line holds text of the spec, the prompt or the answer', async () => {
  const MARK = 'MARKER-7f3a';
  const llm = new ReportingLlm(
    [
      { body: `New ${MARK}.`, comment: `Comment ${MARK}` },
      { body: `Again ${MARK}.`, comment: `c ${MARK}`, questions: [{ text: `Ask ${MARK}?`, kind: 'text' }] },
      { reply: `ok ${MARK}`, operations: [] },
    ],
    META,
  );
  const w = planned(llm, { body: `Idea ${MARK}` });
  await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  await runColumnAgentOutcome(w.runtime.context, w.spec.id);
  await w.act('assistant.prompt', { prompt: `hello ${MARK}` });
  assert.match(llm.requests[0]!.prompt, new RegExp(MARK));
  assert.equal(w.store.steps().length, 3);
  assert.doesNotMatch(readFileSync(ledgerPath(w.store.projectDir), 'utf8'), new RegExp(MARK));
  assert.doesNotMatch(JSON.stringify(w.store.steps()), new RegExp(MARK));
});

// ---------------------------------------------------------------------------
// The call lines.

test('an Ask box request writes one call line with Langfuse off, and a failing one a failed line', async () => {
  const w = workspace({ llm: new ReportingLlm([{ reply: 'ok', operations: [] }], META) });
  await w.act('assistant.prompt', { prompt: 'hello' });
  const lines = w.store.steps();
  assert.equal(lines.length, 1);
  assert.deepEqual({ ...lines[0]!, time: undefined, seconds: undefined }, {
    kind: 'call',
    time: undefined,
    seconds: undefined,
    name: 'assistant',
    harness: 'claude',
    model: 'claude-x',
    outcome: 'done',
    tokens: { input: 100, output: 20, cacheRead: 5 },
    cost: 0.25,
  });

  // No answer queued: the call throws.
  await w.act('assistant.prompt', { prompt: 'again' });
  assert.deepEqual(w.store.steps().map((l) => [l.kind, l.outcome]), [['call', 'done'], ['call', 'failed']]);
  assert.equal(w.store.steps()[1]!.tokens, undefined);
});

test('with Langfuse on the call is still one call line', async () => {
  const w = workspace({ llm: new ReportingLlm([{ reply: 'ok', operations: [] }], META), langfuse: new RecordingLangfuse() });
  await w.act('assistant.prompt', { prompt: 'hello' });
  assert.deepEqual(w.store.steps().map((l) => [l.kind, l.outcome, l.tokens]), [['call', 'done', { input: 100, output: 20, cacheRead: 5 }]]);
});

// ---------------------------------------------------------------------------
// Sync and the command.

test('a sync creates or changes no issue because of the ledger', async () => {
  const github = new FakeGitHub();
  const w = workspace({ github });
  w.store.createSpec({ title: 'Login', body: 'Users sign in.' });
  await syncAll(w.store, github);
  const issues = JSON.stringify(github.issues);
  const comments = github.comments.length;
  const unshared = w.store.unshared();
  w.store.appendStep(step());
  w.store.appendStep(call());
  assert.equal(w.store.unshared(), unshared);
  const again = await syncAll(w.store, github);
  assert.deepEqual([again.pushed, again.pulled, github.comments.length], [0, 0, comments]);
  assert.equal(JSON.stringify(github.issues), issues);
});

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, port: number, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [bin, ...args, '--port', String(port), '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

test('agent-mut steps --issue N --json reads through the running workspace, and the file without one', async (t) => {
  const dir = tempProject();
  const store = new Store(dir);
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.server.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');

  store.appendStep(step({ time: at(1) }));
  store.appendStep(step({ time: at(2), issue: 13, spec: 's2' }));
  store.appendStep(call({ time: at(3) }));
  // Written behind the workspace's back: only a direct read of the file sees it.
  appendLedgerLine(ledgerPath(dir), step({ time: at(4), outcome: 'failed', reason: 'it broke' }));

  const live = await cli(dir, address.port, ['steps', '--issue', '12', '--json']);
  assert.equal(live.code, 0, live.stderr);
  assert.deepEqual(JSON.parse(live.stdout), [step({ time: at(1) })]);

  const files = await cli(dir, 1, ['steps', '--issue', '12', '--json']);
  assert.equal(files.code, 0, files.stderr);
  assert.deepEqual(JSON.parse(files.stdout), [step({ time: at(4), outcome: 'failed', reason: 'it broke' }), step({ time: at(1) })]);

  const limited = await cli(dir, 1, ['steps', '-n', '2', '--json']);
  assert.deepEqual(JSON.parse(limited.stdout).map((e: LedgerEntry) => e.time), [at(4), at(3)]);

  const table = await cli(dir, 1, ['steps', '--agent', 'builder', '--outcome', 'failed']);
  assert.equal(table.code, 0, table.stderr);
  // The "Recorded since" line of the whole ledger, a blank line, the head and the one row.
  assert.equal(table.stdout.trim().split('\n').length, 4);
  assert.equal(table.stdout.split('\n')[0], 'Recorded since 2026-01-01 10:01:00 UTC');
  assert.match(table.stdout, /builder\s+#12\s+failed/);

  const bad = await cli(dir, 1, ['steps', '--issue', 'x']);
  assert.equal(bad.code, 1);
});
