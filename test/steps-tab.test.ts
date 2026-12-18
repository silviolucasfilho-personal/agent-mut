import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import { FOCUS_STATUS } from '../src/agents/actions/steps.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { appendLedgerLine, filterEntries, ledgerPath, parseSpecRef } from '../src/core/ledger.ts';
import type { CallEntry, LedgerEntry, LedgerFilter, StepEntry } from '../src/core/ledger.ts';
import { DEFAULT_STEPS_FILTER, SPEC_HINT, STEPS_EMPTY, STEPS_NO_MATCH, STEPS_PAGE, buildStepsView, stepsMarkdown, stepsOptions } from '../src/core/stepsView.ts';
import type { StepsFilter } from '../src/core/stepsView.ts';
import { HISTORY_EMPTY, HISTORY_LEDGER_EMPTY, historyMarkdown, historyRow, recordedSince, specHistory } from '../src/core/specHistory.ts';
import { tempProject, until, workspace } from './helpers.ts';

const at = (i: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
const step = (i: number, over: Partial<StepEntry> = {}): StepEntry => ({
  kind: 'step', time: at(i), ended: at(i), seconds: 60, spec: 's1', issue: 12, title: 'Login', column: 'build', agent: 'builder',
  harness: 'claude', run: 'r1', attempt: 1, outcome: 'done', modelCalls: 2, tokens: { input: 1000, output: 100 }, ...over,
});
const call = (i: number): CallEntry => ({ kind: 'call', time: at(i), seconds: 2, name: 'chat', harness: 'claude', outcome: 'done' });

/** Four steps, one of them of a spec without an issue, and a call outside a step. */
const fixture = (): LedgerEntry[] => [
  step(0),
  step(1, { agent: 'reviewer', outcome: 'rejected', reason: 'r'.repeat(300), cost: 0.5 }),
  call(2),
  step(3, { spec: 's2', issue: 13, title: 'Logout', outcome: 'failed', reason: 'it broke', run: 'r2' }),
  step(4, { spec: 's3', issue: undefined, title: 'Local', agent: 'planner', run: undefined }),
];
const view = (filter: Partial<StepsFilter>, count = STEPS_PAGE) => buildStepsView(fixture(), { ...DEFAULT_STEPS_FILTER, ...filter }, count);

// ---------------------------------------------------------------------------
// The view.

test('each filter alone and all together select what `agent-mut steps` selects, newest first', () => {
  const cases: Array<[Partial<StepsFilter>, LedgerFilter]> = [
    [{}, {}],
    [{ spec: '12' }, { issue: 12 }],
    [{ spec: '#13' }, { issue: 13 }],
    [{ spec: 's3' }, { card: 's3' }],
    [{ agent: 'reviewer' }, { agent: 'reviewer' }],
    [{ outcome: 'done' }, { outcome: 'done' }],
    [{ run: 'r1' }, { run: 'r1' }],
    [{ spec: '12', agent: 'builder', outcome: 'done', run: 'r1' }, { issue: 12, agent: 'builder', outcome: 'done', run: 'r1' }],
  ];
  for (const [filter, ledger] of cases) {
    const expected = filterEntries(fixture(), { ...ledger, limit: 1000 });
    assert.deepEqual(view(filter).rows.map((row) => row.time), expected.map((e) => e.time.slice(0, 19).replace('T', ' ')), JSON.stringify(filter));
    assert.equal(view(filter).total, expected.length);
  }
  assert.deepEqual(view({}).rows.map((row) => row.agent), ['planner', 'builder', 'chat', 'reviewer', 'builder']);
});

test('a Spec text that is neither an issue number nor a card id is not applied and sets the hint', () => {
  assert.deepEqual(['121', '#121', 's62', '', 'login', '0', '#', 's'].map((text) => parseSpecRef(text)), [{ issue: 121 }, { issue: 121 }, { card: 's62' }, {}, undefined, undefined, undefined, undefined]);
  const bad = view({ spec: 'login', agent: 'builder' });
  assert.equal(bad.hint, SPEC_HINT);
  assert.equal(bad.total, filterEntries(fixture(), { agent: 'builder', limit: 1000 }).length);
  assert.equal(view({ spec: '#12' }).hint, '');
});

test('the pickers offer every agent and outcome of the ledger and the 10 newest runs, plus an older selected one', () => {
  assert.deepEqual(stepsOptions(fixture(), ''), { agents: ['builder', 'planner', 'reviewer'], outcomes: ['done', 'failed', 'rejected'], runs: ['r2', 'r1'] });
  const runs = Array.from({ length: 12 }, (_, i) => step(i, { run: `run${i}` }));
  assert.deepEqual(stepsOptions(runs, '').runs, Array.from({ length: 10 }, (_, i) => `run${11 - i}`));
  assert.deepEqual(stepsOptions(runs, 'run0').runs.slice(-2), ['run2', 'run0']);
});

test('the summary counts every matching row; rows have a blank cost when none was reported and a reason only when not successful', () => {
  const some = view({}, 2);
  assert.equal(some.rows.length, 2);
  assert.equal(some.summary, '2 of 5 steps · 2 not successful · 4 min · 4.0k tokens in / 400 out · $0.50');
  const rows = view({}).rows;
  assert.deepEqual([rows[4]!.cost, rows[4]!.reason, rows[4]!.spec, rows[4]!.specId], ['', '', '#12 Login', 's1']);
  assert.deepEqual([rows[3]!.cost, rows[3]!.reason], ['$0.50', `${'r'.repeat(200)}…`]);
  assert.equal(rows[1]!.reason, 'it broke');
  assert.deepEqual([rows[2]!.spec, rows[2]!.specId, rows[2]!.calls], ['', '', '1']);
  assert.equal(rows[0]!.spec, 's3 Local');
});

test('an empty ledger and filters that match nothing have their own sentence', () => {
  const empty = buildStepsView([], DEFAULT_STEPS_FILTER, STEPS_PAGE);
  assert.deepEqual([empty.empty, empty.summary, empty.since, stepsMarkdown(empty)], [STEPS_EMPTY, '', '', STEPS_EMPTY]);
  assert.ok(STEPS_EMPTY.startsWith('No step has been recorded yet.'));
  assert.equal(view({ agent: 'nobody' }).empty, STEPS_NO_MATCH);
  assert.equal(view({}).empty, '');
  assert.match(stepsMarkdown(view({})), /^5 of 5 steps · .*\n\nRecorded since 2026-01-01 00:00:00 UTC\n\n\| Time \| Agent \| Spec \|/);
});

test('"Recorded since" is the oldest entry of the whole ledger, whatever the filters, written as a row writes its time', () => {
  assert.equal(recordedSince([]), undefined);
  const since = recordedSince(fixture())!;
  assert.equal(since, 'Recorded since 2026-01-01 00:00:00 UTC');
  // The time part is the row's own.
  assert.equal(since, `Recorded since ${historyRow(fixture()[0]!).time} UTC`);
  // A filter that leaves out the oldest entry, and one that matches none, still show it.
  assert.equal(view({ spec: '13' }).since, since);
  const none = view({ agent: 'nobody' });
  assert.deepEqual([none.since, stepsMarkdown(none)], [since, `${since}\n\n${STEPS_NO_MATCH}`]);
  // The oldest by time, not the first line: a step is appended when it ends, with its start as its time.
  assert.equal(recordedSince([step(5), step(3), call(4)]), 'Recorded since 2026-01-01 00:00:03 UTC');
});

test('no source file says "No agent has worked" anymore', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = readdirSync(src, { encoding: 'utf8', recursive: true }).filter((name) => name.endsWith('.ts'));
  assert.ok(files.length > 0);
  for (const name of files) assert.doesNotMatch(readFileSync(join(src, name), 'utf8'), /No agent has worked/, name);
});

test('the new sentences are plain text, with no Markdown syntax', () => {
  const markdown = /[*_`#[|]/;
  for (const text of [STEPS_EMPTY, STEPS_NO_MATCH, HISTORY_EMPTY, HISTORY_LEDGER_EMPTY, recordedSince(fixture())!]) assert.doesNotMatch(text, markdown, text);
  // Nor as the renders print them.
  assert.doesNotMatch(stepsMarkdown(buildStepsView([], DEFAULT_STEPS_FILTER, STEPS_PAGE)), markdown);
  assert.doesNotMatch(stepsMarkdown(view({ agent: 'nobody' })), markdown);
  assert.doesNotMatch(historyMarkdown(specHistory([], 's1')), markdown);
  assert.doesNotMatch(historyMarkdown(specHistory(fixture(), 's9')), markdown);
});

// ---------------------------------------------------------------------------
// The tab.

type Space = ReturnType<typeof workspace>;
type StepsData = { summary: string; since: string; empty: string; hint: string; rows: Array<{ agent: string; open: Array<{ id: string; label: string }> }>; showMore: unknown[] };
const data = (space: Space) => space.surfaces.data(APP_SURFACE) as unknown as { steps: StepsData; stepsFilter: Record<string, unknown>; status: string; insights: { sections: Array<{ lines: Array<{ steps: Array<{ agent: string; outcome: string }> }> }> } };
const appView = (space: Space) => surfacesOf(space.surfaces.snapshot()).find((v) => v.surfaceId === APP_SURFACE)!;
const all = { spec: '', agent: [''], outcome: [''], run: [''] };

test('the tab shows 50 rows; Show more adds 200; a filter change shows 50; a new step keeps the count; Clear filters shows all', async () => {
  const space = workspace();
  assert.equal(data(space).steps.empty, STEPS_EMPTY);
  assert.ok(renderMarkdown(appView(space), { tab: 'steps' }).markdown.includes(STEPS_EMPTY));
  for (let i = 0; i < 300; i++) space.store.appendStep(step(i, { agent: i % 2 ? 'builder' : 'reviewer' }));
  await until(() => data(space).steps.summary.startsWith('50 of 300 steps'));
  assert.equal(data(space).steps.rows.length, 50);
  await space.act('steps.more');
  assert.equal(data(space).steps.rows.length, 250);
  space.store.appendStep(step(400, { agent: 'planner' }));
  await until(() => data(space).steps.summary.startsWith('250 of 301 steps'));
  assert.equal(data(space).steps.rows[0]!.agent, 'planner');

  await space.act('steps.filter', { ...all, agent: ['builder'] });
  assert.equal(data(space).steps.summary.slice(0, 15), '50 of 150 steps');
  assert.deepEqual(data(space).stepsFilter, { ...all, agent: ['builder'] });
  // A step that does not match stays hidden; one that matches appears at once.
  space.store.appendStep(step(401, { agent: 'reviewer' }));
  space.store.appendStep(step(402, { agent: 'builder', spec: 's9' }));
  await until(() => data(space).steps.summary.startsWith('50 of 151 steps'));

  await space.act('steps.filter', { ...all, spec: 'login', agent: ['builder'] });
  assert.equal(data(space).steps.hint, SPEC_HINT);
  assert.equal(data(space).stepsFilter.spec, 'login');
  assert.equal(data(space).steps.summary.slice(0, 15), '50 of 151 steps');
  await space.act('steps.filter', { ...all, agent: ['nobody'] });
  assert.equal(data(space).steps.empty, STEPS_NO_MATCH);
  assert.equal(data(space).steps.since, 'Recorded since 2026-01-01 00:00:00 UTC');

  await space.act('steps.clear');
  assert.equal(data(space).steps.summary.slice(0, 15), '50 of 303 steps');
  assert.deepEqual(data(space).stepsFilter, all);
  const components = appView(space).components;
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  const agentPicker = components.find((c: Component) => c.id === 'steps_agent')!;
  assert.deepEqual((agentPicker.options as unknown as Array<{ value: string }>).map((o) => o.value), ['', 'builder', 'planner', 'reviewer']);
});

test('no ledger file and an empty one say the same; with entries the tab says since when it records', async () => {
  const withEmptyFile = tempProject();
  mkdirSync(join(withEmptyFile, '.agent-mut'), { recursive: true });
  writeFileSync(ledgerPath(withEmptyFile), '');
  for (const space of [workspace(), workspace({ dir: withEmptyFile })]) {
    assert.deepEqual(space.store.steps(), []);
    assert.deepEqual([data(space).steps.empty, data(space).steps.since], [STEPS_EMPTY, '']);
    const markdown = renderMarkdown(appView(space), { tab: 'steps' }).markdown;
    assert.ok(markdown.includes(STEPS_EMPTY));
    assert.doesNotMatch(markdown, /Recorded since|No agent has worked/);
  }

  const space = workspace();
  space.store.appendStep(step(7));
  space.store.appendStep(step(9, { agent: 'reviewer' }));
  await until(() => data(space).steps.rows.length === 2);
  assert.deepEqual([data(space).steps.empty, data(space).steps.since], ['', 'Recorded since 2026-01-01 00:00:07 UTC']);
  await space.act('steps.filter', { ...all, agent: ['reviewer'] });
  assert.equal(data(space).steps.since, 'Recorded since 2026-01-01 00:00:07 UTC');
  const markdown = renderMarkdown(appView(space), { tab: 'steps' }).markdown;
  assert.ok(markdown.includes('Recorded since 2026-01-01 00:00:07 UTC'));
  assert.doesNotMatch(markdown, /No agent has worked/);
  assert.deepEqual(validateComponents(appView(space).components, { requireRoot: true }), []);
});

test("a row's title opens its spec; a call outside a step has no such action", async () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Login', issue: 7 });
  space.store.appendStep(step(0, { spec: spec.id, issue: 7 }));
  space.store.appendStep(call(1));
  await until(() => data(space).steps.rows.length === 2);
  const [first, second] = data(space).steps.rows;
  assert.deepEqual(first!.open, []);
  assert.deepEqual(second!.open, [{ id: spec.id, label: '#7 Login' }]);
  await space.act('spec.open', { id: second!.open[0]!.id });
  assert.equal(space.dashboard.editingSpec, spec.id);
});

test('Show steps on an Insights per-agent row and a "what went wrong" row sets that filter alone, with the status line', async () => {
  const space = workspace();
  space.dashboard.clock = () => Date.UTC(2026, 0, 2);
  for (const entry of fixture()) space.store.appendStep(entry);
  await until(() => data(space).insights.sections.length > 0);
  await space.act('steps.filter', { spec: '12', agent: ['reviewer'], outcome: ['done'], run: ['r1'] });
  const agent = data(space).insights.sections[1]!.lines[0]!.steps[0]!;
  assert.deepEqual(agent, { agent: 'builder', outcome: '' });
  await space.act('steps.focus', agent);
  assert.deepEqual(data(space).stepsFilter, { ...all, agent: ['builder'] });
  assert.equal(data(space).status, FOCUS_STATUS);
  const wrong = data(space).insights.sections[3]!.lines[0]!.steps[0]!;
  assert.equal(wrong.agent, '');
  await space.act('steps.focus', wrong);
  assert.deepEqual(data(space).stepsFilter, { ...all, outcome: [wrong.outcome] });
  assert.equal(data(space).insights.sections[0]!.lines[0]!.steps.length, 0);
});

// ---------------------------------------------------------------------------
// The command line.

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(dir: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd: dir, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

test('agent-mut render --tab steps prints the first 50 rows as a table, with no filters', async () => {
  const dir = tempProject();
  for (let i = 0; i < 60; i++) appendLedgerLine(ledgerPath(dir), step(i));
  const result = await cli(dir, ['render', '--tab', 'steps']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^## Steps\n\n50 of 60 steps · /m);
  assert.ok(result.stdout.includes(`\n\n${recordedSince([step(0)])}\n\n| Time |`));
  assert.equal(result.stdout.split('\n').filter((line) => line.startsWith('| ')).length, 52);
});

test('with an empty ledger, render --tab steps and agent-mut steps print the sentence of the tab and exit with 0', async () => {
  const withEmptyFile = tempProject();
  mkdirSync(join(withEmptyFile, '.agent-mut'), { recursive: true });
  writeFileSync(ledgerPath(withEmptyFile), '');
  for (const dir of [tempProject(), withEmptyFile]) {
    const render = await cli(dir, ['render', '--tab', 'steps']);
    assert.equal(render.code, 0, render.stderr);
    assert.ok(render.stdout.includes(`## Steps\n\n${STEPS_EMPTY}\n\n`), render.stdout);
    assert.doesNotMatch(render.stdout, /Recorded since|No agent has worked/);
    const steps = await cli(dir, ['steps']);
    assert.equal(steps.code, 0, steps.stderr);
    assert.equal(steps.stdout, `${STEPS_EMPTY}\n`);
  }
});

test('agent-mut steps prints since when the ledger records, above the table or the no-match sentence', async () => {
  const dir = tempProject();
  appendLedgerLine(ledgerPath(dir), step(5));
  appendLedgerLine(ledgerPath(dir), step(2, { agent: 'reviewer' }));
  const since = 'Recorded since 2026-01-01 00:00:02 UTC';
  const table = await cli(dir, ['steps', '--agent', 'builder']);
  assert.equal(table.code, 0, table.stderr);
  assert.match(table.stdout, new RegExp(`^${since}\\n\\ntime\\s+agent`));
  const none = await cli(dir, ['steps', '--agent', 'nobody']);
  assert.equal(none.code, 0, none.stderr);
  assert.equal(none.stdout, `${since}\n\n${STEPS_NO_MATCH}\n`);
  assert.doesNotMatch(table.stdout + none.stdout, /No agent has worked/);
});
