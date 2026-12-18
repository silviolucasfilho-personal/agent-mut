import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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
  assert.deepEqual([empty.empty, empty.summary, stepsMarkdown(empty)], [STEPS_EMPTY, '', STEPS_EMPTY]);
  assert.equal(view({ agent: 'nobody' }).empty, STEPS_NO_MATCH);
  assert.equal(view({}).empty, '');
  assert.match(stepsMarkdown(view({})), /^5 of 5 steps · .*\n\n\| Time \| Agent \| Spec \|/);
});

// ---------------------------------------------------------------------------
// The tab.

type Space = ReturnType<typeof workspace>;
type StepsData = { summary: string; empty: string; hint: string; rows: Array<{ agent: string; open: Array<{ id: string; label: string }> }>; showMore: unknown[] };
const data = (space: Space) => space.surfaces.data(APP_SURFACE) as unknown as { steps: StepsData; stepsFilter: Record<string, unknown>; status: string; insights: { sections: Array<{ lines: Array<{ steps: Array<{ agent: string; outcome: string }> }> }> } };
const appView = (space: Space) => surfacesOf(space.surfaces.snapshot()).find((v) => v.surfaceId === APP_SURFACE)!;
const all = { spec: '', agent: [''], outcome: [''], run: [''] };

test('the tab shows 50 rows; Show more adds 200; a filter change shows 50; a new step keeps the count; Clear filters shows all', async () => {
  const space = workspace();
  assert.equal(data(space).steps.empty, STEPS_EMPTY);
  assert.match(renderMarkdown(appView(space), { tab: 'steps' }).markdown, /No agent has worked yet\./);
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

  await space.act('steps.clear');
  assert.equal(data(space).steps.summary.slice(0, 15), '50 of 303 steps');
  assert.deepEqual(data(space).stepsFilter, all);
  const components = appView(space).components;
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  const agentPicker = components.find((c: Component) => c.id === 'steps_agent')!;
  assert.deepEqual((agentPicker.options as unknown as Array<{ value: string }>).map((o) => o.value), ['', 'builder', 'planner', 'reviewer']);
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

test('agent-mut render --tab steps prints the first 50 rows as a table, with no filters', async () => {
  const dir = tempProject();
  for (let i = 0; i < 60; i++) appendLedgerLine(ledgerPath(dir), step(i));
  const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile('node', [bin, 'render', '--tab', 'steps', '--port', '1', '--no-github'], { cwd: dir, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^## Steps\n\n50 of 60 steps · /m);
  assert.equal(result.stdout.split('\n').filter((line) => line.startsWith('| ')).length, 52);
});
