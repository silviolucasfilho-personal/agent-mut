import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import { Builder } from '../src/a2ui/protocol.ts';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { INSIGHTS_EMPTY, insightsSections, insightsTab, insightsText } from '../src/agents/views/insights.ts';
import { costText, insights, median, reasonKey, stepsPerDayChart, utcDays } from '../src/core/insights.ts';
import { appendLedgerLine, ledgerPath } from '../src/core/ledger.ts';
import type { CallEntry, LedgerEntry, StepEntry } from '../src/core/ledger.ts';
import { Store } from '../src/core/store.ts';
import { settle, tempProject, workspace } from './helpers.ts';

const NOW = Date.UTC(2026, 0, 10, 12, 0);
const H = 3_600_000;
const D = 24 * H;
const iso = (ms: number): string => new Date(ms).toISOString();

/** A step that ended `endAgo` ms before NOW. */
const step = (endAgo: number, over: Partial<StepEntry> = {}, now = NOW): StepEntry => {
  const seconds = over.seconds ?? 60;
  return { kind: 'step', time: iso(now - endAgo - seconds * 1000), ended: iso(now - endAgo), seconds, spec: 's1', issue: 1, title: 'A', column: 'build', agent: 'builder', harness: 'claude', attempt: 1, outcome: 'done', modelCalls: 1, ...over };
};
const call = (startAgo: number, name: string): CallEntry => ({ kind: 'call', time: iso(NOW - startAgo), seconds: 2, name, harness: 'claude', outcome: 'done' });

/** Eight steps and three calls in the last 7 days, and one step and one call before. */
const fixture = (): LedgerEntry[] => [
  step(10 * D), // The first step of s1 ever, before the period.
  step(H, { modelCalls: 2, tokens: { input: 1000, output: 100 }, cost: 0.5 }),
  step(2 * H, { seconds: 120, outcome: 'merged', tokens: { input: 500, output: 50 }, cost: 0.25 }),
  step(2 * D, { agent: 'planner', spec: 's3', issue: 3, seconds: 90, outcome: 'failed', reason: `${'x'.repeat(80)}AAA  `, tokens: { input: 1000, output: 100 } }),
  step(2 * D + H, { agent: 'checker', spec: 's3', issue: 3, seconds: 20, outcome: 'failed', reason: `  ${'x'.repeat(80)}BBB` }),
  step(3 * D, { agent: 'planner', spec: 's4', issue: undefined, seconds: 10, outcome: 'human-needed', modelCalls: 0 }),
  step(D, { agent: 'reviewer', spec: 's2', issue: 2, seconds: 30, outcome: 'rejected', reason: 'Tests missing', tokens: { input: 1100, output: 0 } }),
  step(D + H, { agent: 'reviewer', spec: 's2', issue: 2, seconds: 50, outcome: 'approved' }),
  step(4 * D, { agent: 'reviewer', spec: 's2', issue: 2, seconds: 10, outcome: 'approved' }),
  call(5 * H, 'chat'),
  call(6 * H, 'chat'),
  call(30 * H, 'assistant'),
  call(20 * D, 'assistant'),
];
const week = () => insights(fixture(), { since: NOW - 7 * D, now: NOW });

// ---------------------------------------------------------------------------
// The helpers.

test('median: the middle value, and the mean of the two middle values of an even count', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
  assert.equal(median([]), undefined);
});

test('reasonKey: trimmed, cut at 80 characters, and "(no reason)" without one', () => {
  assert.equal(reasonKey(`  ${'y'.repeat(100)}`), 'y'.repeat(80));
  assert.equal(reasonKey(' Tests missing '), 'Tests missing');
  assert.equal(reasonKey(undefined), '(no reason)');
  assert.equal(reasonKey('   '), '(no reason)');
});

test('utcDays: one day, two days, and the last 30 days without a start', () => {
  assert.deepEqual(utcDays(Date.UTC(2026, 0, 10, 1), NOW), ['2026-01-10']);
  assert.deepEqual(utcDays(NOW - D, NOW), ['2026-01-09', '2026-01-10']);
  const all = utcDays(undefined, NOW);
  assert.equal(all.length, 30);
  assert.deepEqual([all[0], all.at(-1)], ['2025-12-12', '2026-01-10']);
});

test('cost: every step reports it, some do (the share is shown), none does ("not reported")', () => {
  assert.equal(costText({ sum: 1.2, reported: 3, steps: 3 }), '$1.20');
  assert.equal(costText({ sum: 1.2, reported: 12, steps: 40 }), '$1.20 (12 of 40 steps)');
  assert.equal(costText({ sum: 0, reported: 0, steps: 5 }), 'not reported');
  const of = (entries: StepEntry[]) => costText(insights(entries, { now: NOW }).totals.cost);
  assert.equal(of([step(H, { cost: 1 }), step(H, { cost: 0.2 })]), '$1.20');
  assert.equal(of([step(H, { cost: 1 }), step(H)]), '$1.00 (1 of 2 steps)');
  assert.equal(of([step(H), step(H)]), 'not reported');
});

// ---------------------------------------------------------------------------
// insights().

test('totals: steps, share successful, asked for a person, time, model calls, tokens, cost and calls by name', () => {
  const result = week();
  assert.equal(result.empty, false);
  assert.deepEqual(result.period, { since: iso(NOW - 7 * D), now: iso(NOW) });
  assert.deepEqual(result.totals, {
    steps: 8,
    successful: 4,
    humanNeeded: 1,
    seconds: 390,
    modelCalls: 8,
    tokensIn: 3600,
    tokensOut: 250,
    cost: { sum: 0.75, reported: 2, steps: 8 },
    calls: { chat: 2, assistant: 1 },
  });
  assert.deepEqual(insightsSections(result, () => undefined)[0]!.lines, [
    'Steps: 8',
    'Successful: 50% (4 of 8)',
    'Asked for a person: 1',
    'Agent time: 7 min',
    'Model calls: 8',
    'Tokens: 3.6k in / 250 out',
    'Cost: $0.75 (2 of 8 steps)',
    'Model calls outside steps: assistant 1, chat 2',
  ]);
});

test('per agent: by step count, with the median of an odd and of an even count', () => {
  const agents = week().perAgent;
  assert.deepEqual(agents.map((a) => [a.agent, a.steps]), [['reviewer', 3], ['builder', 2], ['planner', 2], ['checker', 1]]);
  assert.deepEqual([agents[0]!.medianSeconds, agents[0]!.longestSeconds, agents[0]!.successful], [30, 50, 2]);
  assert.deepEqual([agents[1]!.medianSeconds, agents[1]!.longestSeconds], [90, 120]);
  assert.deepEqual([agents[2]!.medianSeconds, agents[2]!.longestSeconds, agents[2]!.successful], [50, 90, 0]);
  assert.deepEqual(agents[1]!.cost, { sum: 0.75, reported: 2, steps: 2 });
  assert.equal(insightsSections(week(), () => undefined)[1]!.lines[0], 'reviewer: 3 steps · 67% successful · median 30 s · longest 50 s · 1.1k tokens · not reported');
});

test('per spec: the most tokens first, a tie to the lower issue, the last outcome, no entry without an issue', () => {
  const specs = week().perSpec;
  assert.deepEqual(specs.map((s) => [s.issue, s.spec, s.steps, s.tokens, s.lastOutcome]), [
    [1, 's1', 2, 1650, 'done'],
    [2, 's2', 3, 1100, 'rejected'],
    [3, 's3', 2, 1100, 'failed'],
  ]);
  const links = insightsSections(week(), (issue) => (issue === 1 ? 'Login' : undefined))[2]!.links;
  assert.match(links[0]!.text, /^#1 Login: 2 steps · 3 min · /);
  assert.match(links[1]!.text, /^#2: 3 steps · .* · last: rejected$/);
  assert.equal(links[1]!.id, 's2');
  const many = Array.from({ length: 12 }, (_, i) => step(H, { issue: i + 1, spec: `s${i + 1}`, tokens: { input: (i + 1) * 10 } }));
  const top = insights(many, { now: NOW }).perSpec;
  assert.equal(top.length, 10);
  assert.deepEqual([top[0]!.issue, top[9]!.issue], [12, 3]);
});

test('what went wrong: grouped by outcome and the first 80 characters of the reason, by count, a tie to the most recent', () => {
  assert.deepEqual(week().wrong, [
    { outcome: 'failed', reason: 'x'.repeat(80), count: 2, last: iso(NOW - 2 * D) },
    { outcome: 'rejected', reason: 'Tests missing', count: 1, last: iso(NOW - D) },
    { outcome: 'human-needed', reason: '(no reason)', count: 1, last: iso(NOW - 3 * D) },
  ]);
  assert.equal(insightsSections(week(), () => undefined)[3]!.lines[0], `failed · ${'x'.repeat(80)}: 2 · last 2026-01-08 12:00`);
});

test('lead time: from the first step ever, also before the period, to the end of the merging step in the period', () => {
  const lead = (10 * D + 60_000 - 2 * H) / 1000;
  assert.deepEqual(week().leadTime, { specs: 1, medianSeconds: lead, shortestSeconds: lead, longestSeconds: lead });
  // The merging step is not in the last hour.
  assert.deepEqual(insights(fixture(), { since: NOW - H, now: NOW }).leadTime, { specs: 0 });
});

test('steps per day: one bar per UTC day the period touches, days without steps at 0', () => {
  assert.deepEqual(week().perDay, [
    { day: '2026-01-03', steps: 0 },
    { day: '2026-01-04', steps: 0 },
    { day: '2026-01-05', steps: 0 },
    { day: '2026-01-06', steps: 1 },
    { day: '2026-01-07', steps: 1 },
    { day: '2026-01-08', steps: 2 },
    { day: '2026-01-09', steps: 2 },
    { day: '2026-01-10', steps: 2 },
  ]);
  assert.equal(insights(fixture(), { now: NOW }).perDay.length, 30);
});

test('the period includes its edges and nothing outside them', () => {
  const entries = [step(0), step(7 * D), step(7 * D + 1), step(-1)];
  assert.equal(insights(entries, { since: NOW - 7 * D, now: NOW }).totals.steps, 2);
});

test('an empty period, and a period with calls only', () => {
  const empty = insights(fixture(), { since: NOW - 7 * D, now: NOW - 6 * D });
  assert.equal(empty.empty, true);
  assert.equal(empty.totals.steps, 0);
  assert.deepEqual(empty.perDay.map((day) => day.steps), [0, 0]);
  assert.equal(insightsText(empty, () => undefined), INSIGHTS_EMPTY);
  const calls = insights(fixture(), { since: NOW - 5.5 * H, now: NOW - 4 * H });
  assert.deepEqual([calls.empty, calls.totals.steps, calls.totals.calls], [false, 0, { chat: 1 }]);
});

test('the chart source is valid for one day and for 30 days', () => {
  for (const perDay of [insights([step(H)], { since: NOW - 2 * H, now: NOW }).perDay, insights(fixture(), { now: NOW }).perDay]) {
    const source = stepsPerDayChart(perDay);
    const components = [
      { id: 'root', component: 'Card', child: 'chart' },
      { id: 'chart', component: 'Mermaid', title: 'Steps per day', source },
    ];
    assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
    assert.match(source, /^xychart-beta\n/);
    const labels = /x-axis \[(.*)\]/.exec(source)![1]!.split(', ');
    const bars = /bar \[(.*)\]/.exec(source)![1]!.split(', ');
    assert.equal(labels.length, perDay.length);
    assert.equal(bars.length, perDay.length);
    assert.ok(labels.every((label) => /^"\d\d-\d\d"$/.test(label)));
    assert.match(source, /y-axis "Steps" 0 --> [1-9]\d*/);
  }
  assert.match(stepsPerDayChart([{ day: '2026-01-10', steps: 0 }]), /0 --> 1\n {2}bar \[0\]$/);
});

// ---------------------------------------------------------------------------
// The tab.

interface InsightsView {
  period: string[];
  empty: Array<{ text: string }>;
  sections: Array<{ title: string; lines: Array<{ text: string }>; links: Array<{ text: string; id: string }>; charts: Array<{ source: string }> }>;
}
const view = (space: ReturnType<typeof workspace>): InsightsView => (space.surfaces.data(APP_SURFACE) as unknown as { insights: InsightsView }).insights;
const tabMarkdown = (space: ReturnType<typeof workspace>): string =>
  renderMarkdown(surfacesOf(space.surfaces.snapshot()).find((v) => v.surfaceId === APP_SURFACE)!, { tab: 'insights' }).markdown;
const stepsLine = (space: ReturnType<typeof workspace>): string => view(space).sections[0]!.lines[0]!.text;

test('the tab shows the six sections for a ledger with steps, and the empty sentence without', async () => {
  const space = workspace();
  space.dashboard.clock = () => NOW;
  assert.deepEqual(view(space).empty, [{ text: INSIGHTS_EMPTY }]);
  assert.match(tabMarkdown(space), /No agent steps in this period\./);
  assert.doesNotMatch(tabMarkdown(space), /#### Totals/);
  for (const entry of fixture()) space.store.appendStep(entry);
  await settle();
  assert.deepEqual(view(space).sections.map((s) => s.title), ['Totals', 'Per agent', 'Per spec', 'What went wrong', 'Lead time', 'Steps per day']);
  assert.deepEqual(view(space).empty, []);
  assert.equal(view(space).sections[5]!.charts.length, 1);
  const markdown = tabMarkdown(space);
  assert.match(markdown, /^## Insights$/m);
  for (const title of ['Totals', 'Per agent', 'Per spec', 'What went wrong', 'Lead time', 'Steps per day']) assert.match(markdown, new RegExp(`#### ${title}`));
  const components = surfacesOf(space.surfaces.snapshot()).find((v) => v.surfaceId === APP_SURFACE)!.components;
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  const ui = new Builder('t');
  insightsTab(ui);
  assert.deepEqual(validateComponents(ui.components), []);
});

test('the tab opens on "7 days", and another period changes the figures', async () => {
  const space = workspace();
  space.dashboard.clock = () => NOW;
  space.store.appendStep(step(H));
  space.store.appendStep(step(10 * D));
  await settle();
  assert.deepEqual(view(space).period, ['7d']);
  assert.match(tabMarkdown(space), /◉ 7 days/);
  assert.equal(stepsLine(space), 'Steps: 1');
  await space.act('insights.period', { period: ['30d'] });
  assert.deepEqual(view(space).period, ['30d']);
  assert.equal(stepsLine(space), 'Steps: 2');
  await space.act('insights.period', { period: 'all' });
  assert.equal(view(space).sections[5]!.lines[0]!.text, '2 steps over 30 days (UTC)');
  await space.act('insights.period', { period: ['24h'] });
  assert.equal(stepsLine(space), 'Steps: 1');
  await space.act('insights.period', { period: ['year'] });
  const refused = 'The request was refused. Pick a period: 24h, 7d, 30d, all. Nothing was changed. Check what you asked for and try again.';
  assert.equal((space.surfaces.data(APP_SURFACE) as unknown as { status: string }).status, `⚠ ${refused}`);
  assert.equal(space.store.activity().filter((entry) => entry.message === refused).length, 1);
  assert.deepEqual(view(space).period, ['24h']);
});

test('a step that ends while the tab is open updates the figures', async () => {
  const space = workspace();
  space.dashboard.clock = () => NOW;
  space.store.appendStep(step(H));
  await settle();
  assert.equal(stepsLine(space), 'Steps: 1');
  space.store.appendStep(step(2 * H, { outcome: 'failed', reason: 'it broke' }));
  await settle();
  assert.equal(stepsLine(space), 'Steps: 2');
  assert.equal(view(space).sections[3]!.lines[0]!.text, 'failed · it broke: 1 · last 2026-01-10 10:00');
});

test('pressing a spec in the per-spec section opens it, shown by its title', async () => {
  const space = workspace();
  space.dashboard.clock = () => NOW;
  const spec = space.store.createSpec({ title: 'Login', issue: 7 });
  space.store.appendStep(step(H, { spec: spec.id, issue: 7 }));
  space.store.appendStep(step(H, { spec: 's99', issue: 8 }));
  await settle();
  const links = view(space).sections[2]!.links;
  assert.match(links[0]!.text, /^#7 Login: /);
  assert.match(links[1]!.text, /^#8: /);
  await space.act('spec.open', { id: links[0]!.id });
  assert.equal(space.dashboard.editingSpec, spec.id);
  assert.ok(space.surfaces.has(EDITOR_SURFACE));
});

// ---------------------------------------------------------------------------
// The command line.

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

/** A project with a spec #12 "Login" and two steps: one 2 hours ago, one 3 days ago (#13, whose spec is not on disk). */
function project(): string {
  const dir = tempProject();
  new Store(dir).createSpec({ title: 'Login', issue: 12 });
  const now = Date.now();
  appendLedgerLine(ledgerPath(dir), step(2 * H, { issue: 12, spec: 's1', tokens: { input: 10 } }, now));
  appendLedgerLine(ledgerPath(dir), step(3 * D, { issue: 13, spec: 's2', outcome: 'failed', reason: 'it broke' }, now));
  return dir;
}

test('agent-mut render --tab insights prints the tab', async () => {
  const result = await cli(project(), ['render', '--tab', 'insights']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^## Insights$/m);
  assert.match(result.stdout, /#### Totals/);
  assert.match(result.stdout, /Steps: 2/);
});

test('agent-mut insights prints the figures as text and as JSON, and --days 1 keeps the last 24 hours', async () => {
  const dir = project();
  const text = await cli(dir, ['insights']);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /^Totals\n {2}Steps: 2\n/);
  const json = await cli(dir, ['insights', '--json']);
  assert.equal(json.code, 0, json.stderr);
  const figures = JSON.parse(json.stdout);
  assert.equal(figures.totals.steps, 2);
  assert.deepEqual(figures.perSpec.map((s: { issue: number; title: string }) => [s.issue, s.title]), [[12, 'Login'], [13, '#13']]);
  const day = JSON.parse((await cli(dir, ['insights', '--days', '1', '--json'])).stdout);
  assert.equal(day.totals.steps, 1);
  assert.equal(day.perDay.length <= 2, true);
});

test('agent-mut insights --days 0 and --days x print an error and exit with a non-zero code', async () => {
  for (const days of ['0', 'x']) {
    const result = await cli(tempProject(), ['insights', '--days', days]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /--days must be a whole number above 0/);
  }
});
