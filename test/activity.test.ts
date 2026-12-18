import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { activityLines, agentNames, filterActivity, formatCount, matchesActivity, parseActivity } from '../src/core/activity.ts';
import { Store } from '../src/core/store.ts';
import type { LogEntry } from '../src/core/store.ts';
import { settle, tempProject, workspace } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

const entry = (agent: string, message: string, traceId?: string): LogEntry => ({ time: '2026-03-01T10:00:00.000Z', agent, message, ...(traceId ? { traceId } : {}) });

test('matching: text with case ignored in the agent, the message or the trace id; the agent exactly; both together', () => {
  const step = entry('builder', 'Build failed on "Login" · trace abc123DEF', 'abc123DEF');
  const plain = entry('planner', 'planned "Login"');
  assert.equal(matchesActivity(step, { text: 'FAILED' }), true);
  assert.equal(matchesActivity(step, { text: 'build' }), true);
  assert.equal(matchesActivity(step, { text: 'BUILDER' }), true);
  assert.equal(matchesActivity(step, { text: 'abc123def' }), true);
  assert.equal(matchesActivity(entry('run', 'went on', 'f00d'), { text: 'F00D' }), true);
  assert.equal(matchesActivity(plain, { text: 'failed' }), false);
  // A line without a trace id is matched on its agent and message only.
  assert.equal(matchesActivity(plain, { text: 'PLANNER' }), true);
  assert.equal(matchesActivity(plain, { text: 'undefined' }), false);
  assert.equal(matchesActivity(step, { agent: 'builder' }), true);
  assert.equal(matchesActivity(step, { agent: 'Builder' }), false);
  assert.equal(matchesActivity(plain, { agent: 'builder' }), false);
  assert.equal(matchesActivity(step, { agent: 'builder', text: 'failed' }), true);
  assert.equal(matchesActivity(step, { agent: 'builder', text: 'planned' }), false);
  assert.equal(matchesActivity(plain, { agent: 'builder', text: 'login' }), false);
});

test('matching: an empty text and no agent match every line; the text is plain, never a pattern', () => {
  for (const line of [entry('a', 'x'), entry('b', ''), entry('c', 'y', 't1')]) {
    assert.equal(matchesActivity(line, {}), true);
    assert.equal(matchesActivity(line, { text: '', agent: '' }), true);
    assert.equal(matchesActivity(line, { text: '   ' }), true);
  }
  const lines = [entry('a', 'matched .* here'), entry('a', 'opened [draft'), entry('a', 'nothing special'), entry('a', 'a.b and [x]')];
  assert.deepEqual(filterActivity(lines, { text: '.*' }).map((e) => e.message), ['matched .* here']);
  assert.deepEqual(filterActivity(lines, { text: '[' }).map((e) => e.message), ['a.b and [x]', 'opened [draft']);
  assert.deepEqual(filterActivity(lines, { text: '(' }), []);
});

test('filterActivity is newest first and leaves the log as it is; agentNames lists each agent once, sorted', () => {
  const log = [entry('planner', 'one'), entry('builder', 'two'), entry('planner', 'three')];
  assert.deepEqual(filterActivity(log, {}).map((e) => e.message), ['three', 'two', 'one']);
  assert.deepEqual(log.map((e) => e.message), ['one', 'two', 'three']);
  assert.deepEqual(agentNames(log), ['builder', 'planner']);
  assert.deepEqual(agentNames([]), []);
});

test('formatCount: the lines shown and the lines that match, with thousands separators', () => {
  assert.equal(formatCount(60, 1240), '60 of 1,240 lines');
  assert.equal(formatCount(1500, 1234567), '1,500 of 1,234,567 lines');
  assert.equal(formatCount(200, 200), '200 of 200 lines');
  assert.equal(formatCount(0, 0), '0 of 0 lines');
  assert.equal(formatCount(1, 1), '1 of 1 line');
});

test('parseActivity skips lines that do not parse; activityLines prints newest first, at most the limit, as text or as stored', () => {
  const stored = [
    JSON.stringify(entry('builder', 'Build failed · trace t1', 't1')),
    '{"time": "2026-03-01T10:00:00.000Z", "agent": "planner", "message": "planned"}',
    '{"time": "2026-03-01T10:00',
    '[1, 2]',
    JSON.stringify(entry('builder', 'checks failed')),
  ].join('\n');
  const entries = parseActivity(stored);
  assert.equal(entries.length, 3);
  assert.deepEqual(activityLines(entries, { limit: 60, json: false }), [
    '2026-03-01T10:00:00.000Z  builder  checks failed',
    '2026-03-01T10:00:00.000Z  planner  planned',
    '2026-03-01T10:00:00.000Z  builder  Build failed  trace t1',
  ]);
  assert.deepEqual(activityLines(entries, { agent: 'builder', text: 'FAILED', limit: 1, json: false }), ['2026-03-01T10:00:00.000Z  builder  checks failed']);
  // As stored: the planner's line keeps its own spacing.
  assert.deepEqual(activityLines(entries, { agent: 'planner', limit: 60, json: true }), ['{"time": "2026-03-01T10:00:00.000Z", "agent": "planner", "message": "planned"}']);
});

type LogView = { rows: Array<{ line: string }>; count: string; showMore: Array<{ label: string }> };
const logOf = (space: ReturnType<typeof workspace>): LogView => (space.surfaces.data(APP_SURFACE) as { log: LogView }).log;
const filterOf = (space: ReturnType<typeof workspace>) => (space.surfaces.data(APP_SURFACE) as { activityFilter: { text: string; agent: string[] } }).activityFilter;

test('the Activity tab shows 60 lines, Show more shows every matching line the log holds, and a filter change shows 60 again', async () => {
  const space = workspace();
  const { store, act } = space;
  // The log keeps the newest 200: lines 50 to 249.
  for (let i = 0; i < 250; i++) store.log(i % 2 ? 'builder' : 'planner', `line ${i}`);
  await settle();
  let log = logOf(space);
  assert.equal(log.rows.length, 60);
  assert.match(log.rows[0]!.line, /\*\*builder\*\* line 249$/);
  assert.match(log.rows[59]!.line, /line 190$/);
  assert.equal(log.count, '60 of 200 lines');
  assert.equal(log.showMore.length, 1);

  await act('activity.more');
  log = logOf(space);
  assert.equal(log.rows.length, 200);
  assert.equal(log.count, '200 of 200 lines');
  assert.deepEqual(log.showMore, []);

  // Only an agent: its lines, back to 60.
  await act('activity.filter', { text: '', agent: ['builder'] });
  log = logOf(space);
  assert.equal(log.count, '60 of 100 lines');
  assert.ok(log.rows.every((row) => row.line.includes('**builder**')));
  assert.deepEqual(filterOf(space), { text: '', agent: ['builder'] });
  await act('activity.more');
  assert.equal(logOf(space).count, '100 of 100 lines');

  // Only a text, with case ignored; "All" (an empty value) is every agent.
  await act('activity.filter', { text: 'LINE 24', agent: [''] });
  log = logOf(space);
  assert.equal(log.count, '10 of 10 lines');
  assert.deepEqual(log.showMore, []);
  assert.match(log.rows[0]!.line, /line 249$/);
  await act('activity.filter', { text: 'line 24', agent: 'All' });
  assert.equal(logOf(space).count, '10 of 10 lines');

  // Both: lines that match both.
  await act('activity.filter', { text: '9', agent: ['builder'] });
  const expected = Array.from({ length: 200 }, (_, i) => i + 50).filter((i) => i % 2 === 1 && String(i).includes('9')).length;
  log = logOf(space);
  assert.equal(log.count, `${Math.min(60, expected)} of ${expected} lines`);
  assert.ok(log.rows.every((row) => row.line.includes('**builder**') && /line \d*9\d*$/.test(row.line)));

  // The count, the field and the Show more button are drawn in the tab.
  await act('activity.filter', { text: '', agent: [''] });
  const markdown = renderMarkdown(surfacesOf(space.surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!, { tab: 'activity', actions: true }).markdown;
  assert.match(markdown, /_60 of 200 lines_/);
  assert.match(markdown, /\[Show more → `activity\.more \{\}`\]/);
  assert.match(markdown, /\*\*Agent:\*\* ◉ All ○ builder ○ planner/);
});

test('with a filter set, a new matching line appears at once and a non-matching one does not; a new agent joins the picker', async () => {
  const space = workspace();
  const { store, act } = space;
  store.log('planner', 'planned "Login"');
  await settle();
  await act('activity.filter', { text: 'deploy', agent: [''] });
  assert.deepEqual(logOf(space).rows, []);
  assert.equal(logOf(space).count, '0 of 0 lines');

  store.log('builder', 'deploy started');
  store.log('planner', 'planned "Logout"');
  await settle();
  const log = logOf(space);
  assert.equal(log.rows.length, 1);
  assert.match(log.rows[0]!.line, /\*\*builder\*\* deploy started$/);
  assert.equal(log.count, '1 of 1 line');

  const options = (): string[] => {
    const app = surfacesOf(space.surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!;
    const picker = app.components.find((component) => component.id === 'activity_agent')!;
    return (picker.options as Array<{ value: string }>).map((option) => option.value);
  };
  assert.deepEqual(options(), ['', 'builder', 'planner']);
  store.log('newcomer', 'hello');
  await settle();
  assert.deepEqual(options(), ['', 'builder', 'newcomer', 'planner']);
  // The filter stays: the newcomer's line does not hold "deploy".
  assert.equal(logOf(space).rows.length, 1);
});

function cli(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

/** A project whose activity log holds `count` lines, oldest first: builder lines say "failed" every third line. */
function projectWithLog(count: number): string {
  const dir = tempProject();
  mkdirSync(join(dir, '.agent-mut'), { recursive: true });
  const lines = Array.from({ length: count }, (_, i) => {
    const time = new Date(Date.UTC(2026, 2, 1, 10, 0, i)).toISOString();
    return JSON.stringify({ time, agent: i % 2 ? 'builder' : 'planner', message: i % 3 === 0 ? `step ${i} failed` : `step ${i} done` });
  });
  // A line being written when the command reads is skipped.
  writeFileSync(join(dir, '.agent-mut', 'activity.jsonl'), `${lines.join('\n')}\n{"time": "2026`);
  return dir;
}

test('agent-mut activity prints matching lines newest first, 60 by default, and each --json line is an object', async () => {
  const dir = projectWithLog(150);
  const some = await cli(dir, ['activity', '--agent', 'builder', '--grep', 'FAILED', '-n', '5']);
  assert.equal(some.code, 0, some.stderr);
  const lines = some.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 5);
  assert.ok(lines.every((line) => /^\S+ {2}builder {2}step \d+ failed$/.test(line)), some.stdout);
  const steps = lines.map((line) => Number(/step (\d+)/.exec(line)![1]));
  assert.deepEqual(steps, [147, 141, 135, 129, 123]);

  const all = await cli(dir, ['activity']);
  assert.equal(all.code, 0, all.stderr);
  const printed = all.stdout.trimEnd().split('\n');
  assert.equal(printed.length, 60);
  assert.match(printed[0]!, /step 149 done$/);

  const json = await cli(dir, ['activity', '--json', '-n', '200']);
  assert.equal(json.code, 0, json.stderr);
  const objects = json.stdout.trimEnd().split('\n').map((line) => JSON.parse(line) as LogEntry);
  assert.equal(objects.length, 150);
  assert.ok(objects.every((object) => typeof object === 'object' && object !== null && !Array.isArray(object)));
  assert.equal(objects[0]!.message, 'step 149 done');
});

test('the store skips a line of activity.jsonl that does not parse and keeps the others', () => {
  const store = new Store(projectWithLog(3));
  assert.deepEqual(store.activity().map((e) => e.message), ['step 0 failed', 'step 1 done', 'step 2 done']);
  assert.deepEqual(Object.keys(store.activity()[0]!), ['time', 'agent', 'message']);
});

test('agent-mut activity refuses -n 0 and -n abc, and prints nothing for a missing log', async () => {
  const dir = projectWithLog(3);
  for (const n of ['0', 'abc']) {
    const result = await cli(dir, ['activity', '-n', n]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /-n must be a whole number above 0/);
    assert.equal(result.stdout, '');
  }
  const empty = await cli(tempProject(), ['activity']);
  assert.equal(empty.code, 0, empty.stderr);
  assert.equal(empty.stdout, '');
});
