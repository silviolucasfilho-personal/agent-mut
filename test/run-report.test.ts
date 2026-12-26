import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { RUN_REPORT_SURFACE } from '../src/agents/dashboard.ts';
import { RunController } from '../src/agents/run.ts';
import { renderReport, reportText, runReportData } from '../src/agents/run-report.ts';
import { defaultFlow } from '../src/core/flow.ts';
import type { LedgerEntry, StepEntry } from '../src/core/ledger.ts';
import { Store } from '../src/core/store.ts';
import type { RunRecord, Spec } from '../src/core/store.ts';
import { tempProject, workspace } from './helpers.ts';

const flow = defaultFlow();

const spec = (id: string, column: string, extra: Partial<Spec> = {}): Spec => ({
  id,
  title: `Title ${id}`,
  body: `BODY TEXT OF ${id}`,
  column,
  dirty: false,
  updatedAt: '2026-01-01T00:00:00.000Z',
  pendingComments: [],
  ...extra,
});

const step = (id: string, column: string, outcome: StepEntry['outcome'], extra: Partial<StepEntry> = {}): StepEntry => ({
  kind: 'step',
  time: '2026-01-01T00:10:00.000Z',
  ended: '2026-01-01T00:11:00.000Z',
  seconds: 60,
  spec: id,
  title: 'from the ledger',
  column,
  agent: 'builder',
  harness: 'claude',
  run: 'r1',
  attempt: 1,
  outcome,
  modelCalls: 2,
  ...extra,
});

// One merged spec, one left marked with two questions, one left in Review, one skipped for a dependency.
const specs = [
  spec('s1', 'done', { issue: 1, title: 'Login' }),
  spec('s2', 'spec', {
    issue: 2,
    title: 'Payments',
    humanNeeded: 'a person is asked: which provider?',
    humanQuestions: {
      askedBy: 'spec-writer',
      askedAt: '2026-01-01T00:20:00.000Z',
      questions: [
        { id: 'q1', text: 'Use **x** or <b>y</b>?', kind: 'text' },
        { id: 'q2', text: 'Which provider?', kind: 'one', options: ['Stripe', 'Adyen'] },
      ],
    },
  }),
  spec('s3', 'review', { issue: 3, title: 'Logout' }),
  spec('s4', 'backlog', { issue: 4, title: 'Profile', body: 'Depends on: #3' }),
];

const run: RunRecord = {
  id: 'r1',
  status: 'finished',
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: '2026-01-01T01:00:00.000Z',
  limits: { maxSpecs: 10, maxRounds: 3, maxParallelBuilds: 1 },
  specs: ['s1', 's2', 's3'],
  steps: ['s1', 's2', 's3'].map((id) => ({ time: '2026-01-01T00:00:01.000Z', spec: id, message: 'picked' })),
  use: { agentRuns: 5, seconds: 3600, modelRuns: 12 },
  stopReason: 'no spec is left that a run may start',
  skipped: [{ spec: 's4', issue: 4, reason: 'dependency', waitsFor: ['s3'] }],
};

const entries: LedgerEntry[] = [
  step('s1', 'build', 'done', { tokens: { input: 100, output: 10 }, cost: 0.5, pullRequest: 7, branch: 'agent-mut/s1-login' }),
  step('s1', 'review', 'merged', { seconds: 30.5, tokens: { input: 50, output: 5 }, cost: 0.25 }),
  step('s2', 'spec', 'human-needed', { seconds: 10, tokens: { input: 20, output: 2 } }),
  step('s3', 'build', 'done', { seconds: 120, tokens: { input: 200, output: 20 }, cost: 1 }),
  step('s3', 'review', 'failed', { seconds: 5, modelCalls: 1 }),
  // Another run's step and a call outside a step are not part of this report.
  step('s1', 'build', 'done', { run: 'r0', tokens: { input: 9999, output: 9999 }, cost: 9 }),
  { kind: 'call', time: '2026-01-01T00:30:00.000Z', seconds: 1, name: 'chat', harness: 'claude', outcome: 'done', tokens: { input: 5, output: 5 } },
];

test('the report puts each spec of a run in its section with the figures of its ledger entries, and the totals add up', () => {
  const data = runReportData(run, entries, specs, flow);
  assert.deepEqual(data.merged, [{ spec: 's1', issue: 1, title: 'Login', pullRequest: 7, rounds: 2, seconds: 90.5, tokens: { input: 150, output: 15 }, cost: 0.75 }]);
  assert.deepEqual(data.waiting, [
    { spec: 's2', issue: 2, title: 'Payments', column: 'Spec', reason: 'a person is asked: which provider?', questions: ['Use **x** or <b>y</b>?', 'Which provider?'] },
  ]);
  assert.deepEqual(data.inProgress, [{ spec: 's3', issue: 3, title: 'Logout', column: 'Review' }]);
  assert.deepEqual(data.notStarted, [{ spec: 's4', issue: 4, title: 'Profile', reason: 'dependency', waitsFor: ['#3'] }]);
  // 150/15 of the merged spec, 20/2 of the marked one and 200/20 of the one in Review.
  assert.deepEqual(data.totals, {
    steps: 5,
    successful: 0.6,
    modelCalls: 9,
    tokens: { input: 150 + 20 + 200, output: 15 + 2 + 20 },
    cost: 0.75 + 1,
    budget: { modelRuns: 12, maxModelRuns: 200, hours: 1, maxHours: 8 },
  });

  const markdown = renderReport(runReportData(run, entries, specs, flow));
  const at = ['# Run r1', '## Merged', '## Waiting for a person', '## In progress', '## Not started', '## Totals'].map((heading) => markdown.indexOf(heading));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.ok(!at.includes(-1), markdown);
  assert.match(markdown, /- #1 Login · pull request #7 · 2 rounds · time 1 min 31s · tokens 150 in \/ 15 out · cost \$0\.7500/);
  assert.match(markdown, /- #2 Payments · in Spec · a person is asked: which provider\?\n {2}- Use \\\*\\\*x\\\*\\\* or \\<b\\>y\\<\/b\\>\?\n {2}- Which provider\?/);
  assert.match(markdown, /- #3 Logout · in Review/);
  assert.match(markdown, /- #4 Profile · dependency: waits for #3/);
  assert.match(markdown, /- Steps: 5\n- Successful: 60%\n- Model calls: 9\n- Tokens: 370 in \/ 37 out\n- Cost: \$1\.7500\n- Run budget: model runs 12\/200, time 1\/8 h/);
  assert.ok(!markdown.includes('<b>'), markdown);
  // Titles, numbers, reasons and questions only: no spec text, in either output.
  assert.ok(!markdown.includes('BODY TEXT'));
  assert.ok(!JSON.stringify(data).includes('BODY TEXT'));
  // The panel's lines are plain text: the question as it was written.
  assert.ok(reportText(data).includes('    – Use **x** or <b>y</b>?'));
});

test('a run without ledger entries still has a report, and an empty section shows "None."', () => {
  const old: RunRecord = { ...run, id: 'r-old', specs: ['s1'], steps: [{ time: run.startedAt, spec: 's1', message: 'picked' }], skipped: undefined, use: { agentRuns: 4, seconds: 120 } };
  const data = runReportData(old, [], specs, flow);
  assert.deepEqual(data.merged, [{ spec: 's1', issue: 1, title: 'Login' }]);
  const markdown = renderReport(data);
  assert.match(markdown, /- #1 Login · pull request not recorded · rounds not recorded · time not recorded · tokens not recorded · cost not reported/);
  for (const section of ['Waiting for a person', 'In progress', 'Not started']) assert.ok(markdown.includes(`## ${section}\n\nNone.`), section);
  assert.match(markdown, /- Steps: 4\n- Successful: not recorded\n- Model calls: not recorded\n- Tokens: not recorded\n- Cost: not reported/);
});

test('runs are listed by start time, the newest first, whatever their ids', () => {
  const dir = tempProject();
  const store = new Store(dir);
  for (const [id, startedAt] of [['ra', '2026-03-01T00:00:00.000Z'], ['rb', '2026-01-01T00:00:00.000Z'], ['rc', '2026-02-01T00:00:00.000Z']] as const) store.saveRun({ ...run, id, startedAt });
  assert.deepEqual(store.latestRuns().map((r) => r.id), ['ra', 'rc', 'rb']);
  assert.deepEqual(new Store(dir).latestRuns(2).map((r) => r.id), ['ra', 'rc']);
});

test('a run records a dependency skip, and its end writes the report command to the status line and the counts to the activity log', async () => {
  const { store, runtime } = workspace();
  // No agent in Build and Review: the first spec stops at Review for a person, so the second never starts.
  store.createSpec({ title: 'First', issue: 1 });
  store.createSpec({ title: 'Second', issue: 2, body: 'Depends on: #1' });
  const controller = new RunController(runtime.context, async () => ({ ok: true, denied: [], commands: [] }));
  const { id } = controller.start();
  await controller.idle();
  const saved = new Store(store.projectDir).getRun(id)!;
  assert.deepEqual(saved.skipped, [{ spec: 's2', issue: 2, reason: 'dependency', waitsFor: ['s1'] }]);
  const status = String((runtime.context.surfaces.data('app') as { status?: unknown }).status);
  assert.ok(status.endsWith(`Report: \`agent-mut run report ${id}\``), status);
  assert.ok(store.activity().some((e) => e.agent === 'run' && e.message === `run ${id} ended: 0 merged, 1 waiting for a person, 1 not started`));
});

test('the Report button opens the last run, the picker lists the 10 newest, and picking another changes the panel', async () => {
  const { store, surfaces, act, runtime } = workspace();
  const status = (): string => String((runtime.context.surfaces.data('app') as { status?: unknown }).status);
  await act('run.report');
  assert.equal(surfaces.has(RUN_REPORT_SURFACE), false);
  assert.equal(status(), '⚠ The request was refused. No run yet. Nothing was changed. Check what you asked for and try again.');

  const marked = store.createSpec({ title: 'Payments', body: 'BODY TEXT', column: 'spec' });
  store.setHumanNeeded(marked.id, 'asked', { askedBy: 'spec-writer', askedAt: run.startedAt, questions: [{ id: 'q1', text: 'Is <b>this</b> **bold**?', kind: 'text' }] });
  for (let n = 0; n < 12; n++) {
    store.saveRun({ ...run, id: `r${n}`, startedAt: `2026-01-${String(n + 1).padStart(2, '0')}T00:00:00.000Z`, specs: n === 5 ? [marked.id] : [], steps: [], skipped: undefined });
  }
  type Panel = { report: { id: string; runs: Array<{ value: string }>; lines: Array<{ text: string }> } };
  const panel = (): Panel['report'] => (surfaces.data(RUN_REPORT_SURFACE) as Panel).report;
  await act('run.report');
  assert.equal(panel().id, 'r11');
  assert.deepEqual(panel().runs.map((r) => r.value), ['r11', 'r10', 'r9', 'r8', 'r7', 'r6', 'r5', 'r4', 'r3', 'r2']);
  assert.ok(!panel().lines.some((line) => line.text.includes('Payments')));

  // The picker's value is a list with one id.
  await act('run.report', { id: ['r5'] });
  assert.equal(panel().id, 'r5');
  assert.ok(panel().lines.some((line) => line.text === '    – Is <b>this</b> **bold**?'));
  assert.ok(!panel().lines.some((line) => line.text.includes('BODY TEXT')));
  // Each line is a Text shown as plain text, never as Markdown or markup.
  const created = surfaces.snapshot().find((m) => 'createSurface' in m && m.createSurface.surfaceId === RUN_REPORT_SURFACE);
  const components = created && 'createSurface' in created ? (created.createSurface.components ?? []) : [];
  assert.equal(components.find((c) => c.id === 'report_line')?.plain, true);

  await act('run.report', { id: 'nope' });
  const refused = 'The request was refused. No run nope. Nothing was changed. Check what you asked for and try again.';
  assert.equal(status(), `⚠ ${refused}`);
  assert.deepEqual(store.activity().filter((e) => e.message.includes('No run nope')).map((e) => [e.agent, e.message]), [['run', refused]]);
  assert.equal(panel().id, 'r5');
});

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

test('agent-mut run report prints the last run or one by id, --json the same sections as data, and one sentence without a run', async () => {
  const dir = tempProject();
  const none = await cli(dir, ['run', 'report']);
  assert.equal(none.code, 1);
  assert.equal(none.stderr, 'The request was refused. No run yet. Nothing was changed. Check what you asked for and try again.\n');

  const store = new Store(dir);
  store.createSpec({ title: 'Login', column: 'done', issue: 1 });
  store.saveRun({ ...run, id: 'rold', startedAt: '2026-01-01T00:00:00.000Z', specs: ['s1'], steps: [], skipped: undefined });
  store.saveRun({ ...run, id: 'rnew', startedAt: '2026-02-01T00:00:00.000Z', specs: [], steps: [], skipped: undefined });
  store.appendStep(step('s1', 'build', 'done', { run: 'rold', tokens: { input: 10, output: 1 } }));

  const last = await cli(dir, ['run', 'report']);
  assert.equal(last.code, 0, last.stderr);
  assert.match(last.stdout, /^# Run rnew\n/);
  const byId = await cli(dir, ['run', 'report', 'rold']);
  assert.equal(byId.code, 0, byId.stderr);
  assert.match(byId.stdout, /^# Run rold\n/);
  assert.match(byId.stdout, /- #1 Login · .* · tokens 10 in \/ 1 out/);

  const json = await cli(dir, ['run', 'report', 'rold', '--json']);
  assert.equal(json.code, 0, json.stderr);
  const data = JSON.parse(json.stdout) as Record<string, unknown>;
  for (const section of ['merged', 'waiting', 'inProgress', 'notStarted', 'totals']) assert.ok(section in data, section);
  assert.deepEqual((data.merged as Array<{ title: string }>).map((s) => s.title), ['Login']);

  const unknown = await cli(dir, ['run', 'report', 'nope']);
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stderr, 'The request was refused. No run nope. Nothing was changed. Check what you asked for and try again.\n');
});
