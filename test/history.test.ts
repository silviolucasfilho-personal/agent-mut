import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import { ANSWER_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import type { StepEntry } from '../src/core/ledger.ts';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { HISTORY_EMPTY, HISTORY_LEDGER_EMPTY, historyMarkdown, outcomeTone, specHistory, totalsLine } from '../src/core/specHistory.ts';
import { settle, workspace } from './helpers.ts';

const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();

const step = (over: Partial<StepEntry> = {}): StepEntry => ({
  kind: 'step',
  time: at(0),
  ended: at(0),
  seconds: 5,
  spec: 's1',
  title: 'Login',
  column: 'build',
  agent: 'builder',
  harness: 'claude',
  attempt: 1,
  outcome: 'done',
  modelCalls: 1,
  ...over,
});

/** Three steps: 41 minutes, 1.2M tokens in, 80k out, $4.10; one `blocked` and one `failed`. */
const three = (spec = 's1'): StepEntry[] => [
  step({ spec, time: at(0), seconds: 600, tokens: { input: 1_000_000, output: 50_000 }, cost: 2, traceId: 'abc' }),
  step({ spec, time: at(1), seconds: 900, outcome: 'blocked', reason: 'budget | reached', tokens: { input: 200_000, output: 30_000 }, cost: 2.1 }),
  step({ spec, time: at(2), seconds: 960, outcome: 'failed', modelCalls: 0 }),
];

interface HistoryView {
  totals: string;
  since: string;
  empty: string;
  rows: Array<Record<string, string>>;
  last: Array<Record<string, string>>;
}
const history = (space: ReturnType<typeof workspace>, surface = EDITOR_SURFACE): HistoryView => (space.surfaces.data(surface) as unknown as { history: HistoryView }).history;

// ---------------------------------------------------------------------------
// The module.

test('outcomes get their tones, and an unknown outcome the default one', () => {
  assert.equal(outcomeTone('done'), 'ok');
  assert.equal(outcomeTone('approved'), 'ok');
  assert.equal(outcomeTone('merged'), 'ok');
  assert.equal(outcomeTone('blocked'), 'warn');
  assert.equal(outcomeTone('human-needed'), 'warn');
  assert.equal(outcomeTone('failed'), 'error');
  assert.equal(outcomeTone('something-new'), '');
});

test('three steps: the rows newest first, and the totals with blocked and failed as not successful', () => {
  const result = specHistory([...three(), step({ spec: 's2' }), { kind: 'call', time: at(3), seconds: 1, name: 'chat', harness: 'claude', outcome: 'failed' }], 's1');
  assert.deepEqual(result.rows.map((row) => row.outcome), ['failed', 'blocked', 'done']);
  assert.deepEqual(result.rows[2], {
    time: '2026-01-01 10:00:00',
    agent: 'builder',
    column: 'build',
    outcome: 'done',
    tone: 'ok',
    duration: '10 min',
    calls: '1',
    tokensIn: '1.0M',
    tokensOut: '50k',
    cost: '$2.00',
    reason: '–',
    traceId: 'abc',
  });
  assert.equal(totalsLine(result.totals!), '3 steps · 2 not successful · 41 min · 1.2M tokens in / 80k out · $4.10');
});

test('25 steps: 20 rows, and the totals count 25', () => {
  const many = Array.from({ length: 25 }, (_, i) => step({ time: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }));
  const result = specHistory(many, 's1');
  assert.equal(result.rows.length, 20);
  assert.equal(result.rows[0]!.time, '2026-01-01 00:00:24');
  assert.equal(result.totals!.steps, 25);
  assert.match(totalsLine(result.totals!), /^25 steps · 0 not successful · /);
});

test('without a reported cost the totals line has no $ part, and a sparse line shows – for what it lacks', () => {
  const sparse = { ...step(), column: undefined } as unknown as StepEntry;
  const result = specHistory([sparse], 's1');
  assert.doesNotMatch(totalsLine(result.totals!), /\$/);
  assert.equal(totalsLine(result.totals!), '1 step · 0 not successful · 5 s · 0 tokens in / 0 out');
  const row = result.rows[0]!;
  assert.deepEqual([row.column, row.tokensIn, row.tokensOut, row.cost, row.reason, row.traceId], ['–', '–', '–', '–', '–', '']);
});

test('a reason longer than 200 characters is cut to 200 with …', () => {
  const [row] = specHistory([step({ outcome: 'failed', reason: 'x'.repeat(250) })], 's1').rows;
  assert.equal(row!.reason, `${'x'.repeat(200)}…`);
  assert.equal(specHistory([step({ outcome: 'failed', reason: 'y'.repeat(200) })], 's1').rows[0]!.reason, 'y'.repeat(200));
});

test('the Markdown is the totals line, the "Recorded since" line and a table, or the empty-state sentence', () => {
  const lines = historyMarkdown(specHistory(three(), 's1')).split('\n');
  assert.equal(lines[0], '3 steps · 2 not successful · 41 min · 1.2M tokens in / 80k out · $4.10');
  assert.equal(lines[2], 'Recorded since 2026-01-01 10:00:00 UTC');
  assert.equal(lines[4], '| Time | Agent | Column | Outcome | Duration | Model calls | Tokens in | Tokens out | Cost | Reason | Trace |');
  assert.equal(lines.length, 9);
  assert.equal(lines[7], '| 2026-01-01 10:01:00 | builder | build | blocked | 15 min | 1 | 200k | 30k | $2.10 | budget \\| reached | – |');
  assert.equal(lines[8], '| 2026-01-01 10:00:00 | builder | build | done | 10 min | 1 | 1.0M | 50k | $2.00 | – | `abc` |');
  assert.equal(historyMarkdown(specHistory([], 's1')), HISTORY_LEDGER_EMPTY);
  assert.equal(historyMarkdown(specHistory(three('s2'), 's1')), `Recorded since 2026-01-01 10:00:00 UTC\n\n${HISTORY_EMPTY}`);
});

test('without steps of the spec, the sentence says whether the ledger is empty or holds other specs only', () => {
  assert.deepEqual(specHistory([], 's1'), { rows: [], since: '', empty: HISTORY_LEDGER_EMPTY });
  // The "Recorded since" line is of the whole ledger: here the oldest entry is of another spec.
  const others = specHistory([step({ spec: 's2', time: at(5) }), step({ spec: 's3', time: at(3) })], 's1');
  assert.deepEqual(others, { rows: [], since: 'Recorded since 2026-01-01 10:03:00 UTC', empty: HISTORY_EMPTY });
  const own = specHistory([step({ spec: 's2', time: at(3) }), step({ time: at(5) })], 's1');
  assert.deepEqual([own.since, own.empty, own.rows.length], ['Recorded since 2026-01-01 10:03:00 UTC', '', 1]);
  for (const sentence of [HISTORY_LEDGER_EMPTY, HISTORY_EMPTY]) assert.doesNotMatch(sentence, /No agent has worked/);
  assert.ok(HISTORY_LEDGER_EMPTY.startsWith('No step of this spec was recorded yet.'));
});

// ---------------------------------------------------------------------------
// The Spec panel and the answer form.

test('the History section shows the rows and the totals, and the empty state without steps', async () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Login' });
  const other = space.store.createSpec({ title: 'Logout' });
  for (const entry of three(spec.id)) space.store.appendStep(entry);
  await settle();
  space.dashboard.openEditor(spec.id);
  const shown = history(space);
  assert.equal(shown.rows.length, 3);
  assert.equal(shown.totals, '3 steps · 2 not successful · 41 min · 1.2M tokens in / 80k out · $4.10');
  assert.equal(shown.empty, '');
  // `failed` has no error tone on the Badge: it is `warn`.
  assert.deepEqual(shown.rows.map((row) => row.tone), ['warn', 'warn', 'ok']);
  const editor = surfacesOf(space.surfaces.snapshot()).find((view) => view.surfaceId === EDITOR_SURFACE)!;
  assert.ok(editor.components.some((c) => c.component === 'Badge' && JSON.stringify(c.tone) === '{"@path":"tone"}'));
  const markdown = renderMarkdown(editor).markdown;
  // Above the comments.
  assert.ok(markdown.indexOf('#### History') < markdown.indexOf('#### Discussion on GitHub'));

  space.dashboard.openEditor(other.id);
  const since = 'Recorded since 2026-01-01 10:00:00 UTC';
  assert.deepEqual({ ...history(space), rows: history(space).rows.length }, { totals: '', since, empty: HISTORY_EMPTY, rows: 0, last: [] });
  const otherMarkdown = renderMarkdown(surfacesOf(space.surfaces.snapshot()).find((view) => view.surfaceId === EDITOR_SURFACE)!).markdown;
  assert.ok(otherMarkdown.indexOf(since) >= 0 && otherMarkdown.indexOf(since) < otherMarkdown.indexOf(HISTORY_EMPTY));
  assert.doesNotMatch(otherMarkdown, /No agent has worked/);
  assert.deepEqual(validateComponents(surfacesOf(space.surfaces.snapshot()).find((view) => view.surfaceId === EDITOR_SURFACE)!.components, { requireRoot: true }), []);
});

test('with an empty ledger the History section says that steps are recorded from the first start with the ledger', () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Login' });
  space.dashboard.openEditor(spec.id);
  assert.deepEqual({ ...history(space), rows: history(space).rows.length }, { totals: '', since: '', empty: HISTORY_LEDGER_EMPTY, rows: 0, last: [] });
  const markdown = renderMarkdown(surfacesOf(space.surfaces.snapshot()).find((view) => view.surfaceId === EDITOR_SURFACE)!).markdown;
  assert.ok(markdown.includes(HISTORY_LEDGER_EMPTY));
  assert.doesNotMatch(markdown, /Recorded since|No agent has worked/);
});

test('a trace id shows as code, and the Open link only once the trace link is set', async () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Login' });
  space.store.appendStep(step({ spec: spec.id, traceId: 'abc123' }));
  await settle();
  space.dashboard.openEditor(spec.id);
  assert.equal(history(space).rows[0]!.trace, 'trace `abc123`');
  assert.equal(history(space).rows[0]!.open, '');
  space.dashboard.setTraceLink(() => undefined, (id) => `https://langfuse.example/project/p/traces/${id}`);
  assert.equal(history(space).rows[0]!.open, '[Open](https://langfuse.example/project/p/traces/abc123)');
});

test('a step that ends while the panel is open adds a row, and what is typed in the body stays', async () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Login', body: 'Saved.' });
  await settle();
  space.dashboard.openEditor(spec.id);
  space.surfaces.setData(EDITOR_SURFACE, '/spec/body', 'half typed');
  space.store.appendStep(step({ spec: spec.id }));
  await settle();
  assert.equal(history(space).rows.length, 1);
  assert.equal(history(space).totals, '1 step · 0 not successful · 5 s · 0 tokens in / 0 out');
  assert.equal((space.surfaces.data(EDITOR_SURFACE) as { spec: { body: string } }).spec.body, 'half typed');
});

test('the answer form of a spec waiting for a person shows the last step under the reason', async () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Payments' });
  space.store.appendStep(step({ spec: spec.id, time: at(0) }));
  space.store.appendStep(step({ spec: spec.id, time: at(1), agent: 'spec-writer', outcome: 'human-needed', reason: 'Which provider?' }));
  space.store.setHumanNeeded(spec.id, 'Which provider?');
  await settle();
  space.dashboard.openSpec(spec.id);
  const last = history(space, ANSWER_SURFACE).last;
  assert.equal(last.length, 1);
  assert.deepEqual([last[0]!.agent, last[0]!.outcome, last[0]!.reason], ['spec-writer', 'human-needed', 'Which provider?']);
  const markdown = renderMarkdown(surfacesOf(space.surfaces.snapshot()).find((view) => view.surfaceId === ANSWER_SURFACE)!).markdown;
  assert.ok(markdown.indexOf('Why: Which provider?') < markdown.indexOf('`human-needed`'));
  // A later step replaces the row while the form is open.
  space.store.appendStep(step({ spec: spec.id, time: at(2), agent: 'planner', outcome: 'blocked', reason: 'budget' }));
  await settle();
  assert.equal(history(space, ANSWER_SURFACE).last[0]!.agent, 'planner');
});
