import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { ISSUE_NOT_A_NUMBER, searchFilters } from '../src/agents/actions/langfuse.ts';
import { APP_SURFACE, LANGFUSE_SURFACE, READING_LANGFUSE, TRACE_TREE_SURFACE } from '../src/agents/dashboard.ts';
import { promptStatus } from '../src/agents/prompts.ts';
import { langfuseOf } from '../src/agents/runtime.ts';
import { appComponents } from '../src/agents/views/app.ts';
import { refusedRequest } from '../src/core/failures.ts';
import { LANGFUSE_SEARCH_FIRST, NO_TRACES, promptRows } from '../src/agents/views/data.ts';
import { langfuseComponents } from '../src/agents/views/panels.ts';
import { LANGFUSE_OFF, panelReads, webCommand } from '../src/langfuse-commands.ts';
import type { WebOptions } from '../src/langfuse-commands.ts';
import type { Observation, RootQuery } from '../src/langfuse-read.ts';
import { runAndReport } from '../src/server.ts';
import { FakeGitHub, FakeLangfuseReader, RecordingLangfuse, tempProject, until, workspace } from './helpers.ts';

const REPO = 'owner/project';
const SECRET = 'sk-lf-secret';
const PUBLIC = 'pk-lf-public-1234';

/** 25 `builder` traces of issue #7 in run r1, one a minute, and one blocked `move-card` of issue #8. */
function addTraces(reader: FakeLangfuseReader): void {
  for (let i = 0; i < 25; i++) {
    const minute = String(i).padStart(2, '0');
    reader.rows.push({
      id: `r${minute}`,
      traceId: `t${minute}`,
      name: 'builder',
      type: 'agent',
      startTime: `2026-01-01T10:${minute}:00.000Z`,
      endTime: `2026-01-01T10:${minute}:02.000Z`,
      sessionId: `${REPO}#7`,
      metadata: { step: 'builder', issue: '7', outcome: 'done', run: 'r1' },
    });
  }
  reader.rows.push({ id: 'x', traceId: 'x1', name: 'move-card', type: 'span', startTime: '2026-01-01T11:00:00.000Z', sessionId: `${REPO}#8`, metadata: { step: 'move-card', issue: '8', outcome: 'blocked' } });
}

/** A reader whose lists and project id never answer, as a Langfuse that hangs. */
class HangingReader extends FakeLangfuseReader {
  override roots(_query: RootQuery): Promise<Observation[]> {
    return new Promise(() => {});
  }

  override projectId(): Promise<string> {
    return new Promise(() => {});
  }
}

/** A reader whose lists wait for `gate`, when one is set as the list is asked for. */
class GatedReader extends FakeLangfuseReader {
  gate: Promise<void> | undefined;

  override async roots(query: RootQuery): Promise<Observation[]> {
    const gate = this.gate;
    if (gate) await gate;
    return super.roots(query);
  }
}

type Panel = {
  prompts: { state: string; rows: Array<{ agent: string; source: string }> };
  push: string;
  filters: { issue: string; step: string; outcome: string[]; run: string; showCost: boolean };
  traces: { state: string; rows: Array<Record<string, string>> };
  links: { state: string; text: string };
};

const markdownOf = (surfaces: Surfaces, surfaceId: string, actions = false): string =>
  renderMarkdown(surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === surfaceId)!, { actions }).markdown;
const statusOf = (surfaces: Surfaces): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
const refused = (reason: string): string => refusedRequest({ outcome: 'nothing' }, { reason }).text;
/** Who wrote each Activity line with exactly this text. */
const entriesOf = (store: ReturnType<typeof workspace>['store'], text: string): string[] => store.activity().filter((e) => e.message === text).map((e) => e.agent);
const UNREADABLE =
  'Langfuse could not be read. The traces could not be read: Langfuse is off, cannot be reached, or refused the keys. Nothing was changed. Check that Langfuse is set up and reachable, then try again.';
const SLOW = 'Langfuse could not be read. Langfuse is slow to answer (20 seconds). Nothing was changed. Try again.';
const UNREACHED = 'Langfuse could not be read. Langfuse could not be reached. Nothing was changed. Check that Langfuse is set up and reachable, then try again.';

/** A workspace with Langfuse on (a recording client) and the Spec panel's reads over `reader`. */
function space(reader: FakeLangfuseReader = new FakeLangfuseReader(), options: { github?: FakeGitHub; timeoutMs?: number } = {}) {
  const fake = new RecordingLangfuse();
  const ws = workspace({ langfuse: fake, reader, github: options.github });
  ws.dashboard.setTraceReads(panelReads(reader, () => REPO, options.timeoutMs ?? 2000));
  const panel = (): Panel => ws.surfaces.data(LANGFUSE_SURFACE) as Panel;
  return { ...ws, fake, reader, panel, markdown: (actions = false) => markdownOf(ws.surfaces, LANGFUSE_SURFACE, actions) };
}

const urlOf = async (reader: FakeLangfuseReader, options: WebOptions): Promise<string> => (await webCommand(reader, REPO, options)).url!;

test('the header has a Langfuse button that opens the panel; with Langfuse off the panel holds only LANGFUSE_OFF', async () => {
  const { store, act, surfaces } = workspace();
  const header = appComponents({ store, admin: false, apiKeySet: false });
  assert.deepEqual(validateComponents(header, { requireRoot: true }), []);
  assert.deepEqual(header.find((c) => c.id === 'langfuse_button')!.action, { event: { name: 'langfuse.open', context: {} } });
  for (const on of [true, false]) assert.deepEqual(validateComponents(langfuseComponents(on), { requireRoot: true }), []);

  await act('langfuse.open');
  assert.ok(surfaces.has(LANGFUSE_SURFACE));
  // The sentence is plain text: the Markdown render escapes its underscores.
  // Then the Customize control that every panel has.
  assert.equal(markdownOf(surfaces, LANGFUSE_SURFACE), `${LANGFUSE_OFF.replace(/_/g, '\\_')}\n\n[Customize]`);
  await act('langfuse.traces', { issue: '7' });
  assert.equal(statusOf(surfaces), `⚠ ${refused(LANGFUSE_OFF)}`);
  assert.deepEqual(entriesOf(store, refused(LANGFUSE_OFF)), ['langfuse']);
});

test('with Langfuse on, opening the panel shows the rows of langfuse status and the traces page, and reads no trace', async () => {
  const s = space();
  s.fake.prompts.set('agent-mut/planner', { text: 'Plan.', version: 4, type: 'text' });
  await s.act('langfuse.open');
  assert.ok(s.surfaces.has(LANGFUSE_SURFACE));
  const status = await promptStatus(s.store, langfuseOf(s.runtime.context));
  assert.deepEqual(s.panel().prompts, { state: '', rows: promptRows(status) });
  assert.deepEqual(s.panel().prompts.rows, [
    { agent: 'planner', source: 'local instructions (the Langfuse prompt agent-mut/planner v4 differs)' },
    { agent: 'spec-writer', source: 'local instructions' },
  ]);
  assert.equal(s.reader.queries.length, 0, 'no trace is read before Search');
  assert.equal(s.panel().traces.state, LANGFUSE_SEARCH_FIRST);
  assert.deepEqual(s.panel().links, { state: '', text: `[Open Langfuse](${await urlOf(s.reader, {})})` });
  const markdown = s.markdown();
  for (const heading of ['Prompts', 'Traces', 'Links']) assert.match(markdown, new RegExp(`^#### ${heading}$`, 'm'));
  assert.ok(markdown.includes('[Create missing prompts]'), markdown);
  assert.ok(markdown.includes('Open Langfuse'), markdown);
});

test('Create missing prompts creates only the missing ones, leaves the others as they are and reloads the rows', async () => {
  const s = space();
  s.fake.prompts.set('agent-mut/planner', { text: 'Plan.', version: 4, type: 'text' });
  await s.act('langfuse.open');
  await s.act('langfuse.push');
  assert.deepEqual(
    s.fake.created.map((prompt) => prompt.name),
    ['agent-mut/spec-writer'],
  );
  assert.deepEqual(s.fake.prompts.get('agent-mut/planner'), { text: 'Plan.', version: 4, type: 'text' });
  assert.equal(s.panel().push, 'agent-mut/planner: exists (v4), left as it is\nagent-mut/spec-writer: created');
  assert.deepEqual(
    s.panel().prompts.rows.map((row) => row.source),
    ['local instructions (the Langfuse prompt agent-mut/planner v4 differs)', 'Langfuse agent-mut/spec-writer v1'],
  );
  assert.match(statusOf(s.surfaces), /^Created 1 missing prompt;/);
});

test('a member who presses Create missing prompts is refused and nothing is created', async () => {
  const github = new FakeGitHub();
  github.permissions.set('carol', 'write');
  github.user = 'carol';
  const s = space(new FakeLangfuseReader(), { github });
  await s.act('langfuse.open');
  await s.act('langfuse.push');
  assert.deepEqual(s.fake.created, []);
  assert.equal(s.panel().push, '');
  assert.match(statusOf(s.surfaces), /^⚠ The action was not allowed\./);
  // Reading stays open to a member.
  await s.act('langfuse.traces', { issue: '7' });
  assert.equal(s.reader.queries.length, 1);
});

test('Search with an issue and a run shows the newest 20 traces, newest first, and the links of webCommand', async () => {
  const s = space();
  addTraces(s.reader);
  await s.act('langfuse.open');
  await s.act('langfuse.traces', { issue: '7', step: '', outcome: ['All'], run: 'r1' });
  assert.deepEqual(s.reader.queries, [{ sessionId: `${REPO}#7`, metadata: { run: 'r1' }, limit: 20 }]);
  const { state, rows } = s.panel().traces;
  assert.equal(state, '20 traces, newest first (at most 20).');
  assert.deepEqual(
    rows.map((row) => row.traceId),
    Array.from({ length: 20 }, (_, i) => `t${String(24 - i).padStart(2, '0')}`),
  );
  // Without "Show cost" the rows have no cost and nothing but the list is read.
  assert.deepEqual(rows[0], { traceId: 't24', time: '2026-01-01 10:24:00', step: 'builder', issue: '#7', outcome: 'done', duration: '2.0s', open: '[Open](https://langfuse.test/project/p1/traces/t24)' });
  assert.equal(s.panel().filters.showCost, false);
  const links = [`[Open Langfuse](${await urlOf(s.reader, {})})`, `[Open the run](${await urlOf(s.reader, { run: 'r1' })})`, `[Open the session of issue #7](${await urlOf(s.reader, { issue: 7 })})`];
  assert.deepEqual(s.panel().links, { state: '', text: links.join(' · ') });
  // The answer of the action, which `agent-mut act langfuse.traces` prints.
  assert.equal(statusOf(s.surfaces), state);
  assert.equal((await runAndReport(s.runtime, { name: 'langfuse.traces', context: { issue: '121' } })).status, NO_TRACES);
  assert.deepEqual(s.panel().traces, { state: NO_TRACES, rows: [] });
  assert.deepEqual(s.panel().links.text, [links[0], `[Open the session of issue #121](${await urlOf(s.reader, { issue: 121 })})`].join(' · '));
});

test('a refused Search is answered as not applied, so the page keeps what was typed', async () => {
  const answered = async (runtime: ReturnType<typeof workspace>['runtime'], issue: string): Promise<boolean | undefined> => {
    let applied: boolean | undefined;
    await runtime.dispatch({ name: 'langfuse.traces', context: { issue } }, (result) => (applied = result));
    return applied;
  };
  // Langfuse off.
  assert.equal(await answered(workspace().runtime, '7'), false);

  const s = space();
  await s.act('langfuse.open');
  assert.equal(await answered(s.runtime, '7'), true);
  assert.equal(await answered(s.runtime, 'abc'), false);
  s.reader.failing = 'unreachable';
  assert.equal(await answered(s.runtime, '8'), false);
});

test('a non-numeric Issue shows a message and reads nothing; empty fields and "All" are no filter', async () => {
  const s = space();
  await s.act('langfuse.open');
  for (const issue of ['abc', '12.5', '0', '-3']) {
    await s.act('langfuse.traces', { issue });
    assert.deepEqual(s.panel().traces, { state: refused(ISSUE_NOT_A_NUMBER), rows: [] }, issue);
    assert.equal(statusOf(s.surfaces), `⚠ ${refused(ISSUE_NOT_A_NUMBER)}`, issue);
  }
  assert.deepEqual(entriesOf(s.store, refused(ISSUE_NOT_A_NUMBER)), ['langfuse', 'langfuse', 'langfuse', 'langfuse']);
  assert.equal(s.reader.queries.length, 0);
  assert.deepEqual(searchFilters({ issue: '', step: ' ', outcome: ['All'], run: '' }), { fields: { issue: '', step: '', outcome: [''], run: '' }, filters: {} });
  assert.deepEqual(searchFilters({ issue: 12, step: 'builder', outcome: ['failed'], run: 'r2' }), {
    fields: { issue: '12', step: 'builder', outcome: ['failed'], run: 'r2' },
    filters: { issue: 12, step: 'builder', outcome: 'failed', run: 'r2' },
  });
  assert.deepEqual(searchFilters({ issue: '#12' }), { fields: { issue: '#12', step: '', outcome: [''], run: '' }, filters: { issue: 12 } });
});

test('loading and refreshing prompts that Langfuse does not give adds one standard Activity line, and the error goes to the server log only', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const s = space();
  s.fake.failing = 'HTTP 500 marker-7f3a';
  await s.act('langfuse.open');
  await s.act('langfuse.open');
  assert.equal(s.panel().prompts.state, UNREACHED);
  assert.deepEqual(entriesOf(s.store, UNREACHED), ['langfuse']);
  assert.ok(s.store.activity().every((e) => !e.message.includes('marker-7f3a')));
  assert.ok(serverLog.some((line) => line.includes('marker-7f3a')));
});

test('a push that creates one prompt and not another is one partial failure that names the prompt created', async () => {
  const s = space();
  await s.act('langfuse.open');
  const create = s.fake.createPrompt.bind(s.fake);
  s.fake.createPrompt = async (name, text) => {
    if (name === 'agent-mut/planner') throw new Error('HTTP 500 marker-7f3a');
    return create(name, text);
  };
  await s.act('langfuse.push');
  const failed =
    'Part of the request was not made. agent-mut/planner: not created, Langfuse did not take it. This change was made: created the prompt agent-mut/spec-writer. Ask again for the rest.';
  assert.equal(statusOf(s.surfaces), `⚠ ${failed}`);
  assert.deepEqual(entriesOf(s.store, failed), ['langfuse']);
  assert.ok(s.store.activity().every((e) => !e.message.includes('marker-7f3a')));
});

test('a reader that fails with a key in its error shows TRACES_UNREADABLE, and no key reaches the data or the render', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const failing = new FakeLangfuseReader();
  failing.failing = `Langfuse answered 401 for ${PUBLIC}:${SECRET}`;
  const s = space(failing);
  s.fake.failing = `HTTP 401 for ${PUBLIC}:${SECRET}`;
  await s.act('langfuse.open');
  const failed = UNREADABLE;
  // Loading and loading again add no line of the panel: only a failed action does.
  await s.act('langfuse.open');
  assert.deepEqual(entriesOf(s.store, failed), []);
  await s.act('langfuse.traces', { issue: '7', run: 'r1' });
  assert.deepEqual(s.panel().traces, { state: failed, rows: [] });
  assert.deepEqual(s.panel().links, { state: failed, text: '' });
  assert.equal(statusOf(s.surfaces), `⚠ ${failed}`);
  assert.deepEqual(entriesOf(s.store, failed), ['langfuse']);
  assert.ok(serverLog.some((line) => line.includes('Langfuse answered 401')), 'the raw error is in the server log');
  assert.ok(serverLog.every((line) => !line.includes(SECRET)), 'without the key');
  assert.ok(s.store.activity().every((e) => !e.message.includes('Langfuse answered 401')));
  await s.act('langfuse.push');
  for (const output of [JSON.stringify(s.surfaces.data(LANGFUSE_SURFACE)), s.markdown(), s.markdown(true), statusOf(s.surfaces)]) {
    for (const leak of [SECRET, PUBLIC, '401']) assert.ok(!output.includes(leak), `${leak} in ${output}`);
  }
});

test('a reader slower than the time limit shows TRACES_SLOW, not TRACES_UNREADABLE', async () => {
  const s = space(new HangingReader(), { timeoutMs: 30 });
  await s.act('langfuse.open');
  assert.deepEqual(s.panel().links, { state: SLOW, text: '' });
  assert.deepEqual(entriesOf(s.store, SLOW), []);
  await s.act('langfuse.traces', { issue: '7', showCost: true });
  assert.deepEqual(s.panel().traces, { state: SLOW, rows: [] });
  assert.equal(statusOf(s.surfaces), `⚠ ${SLOW}`);
  assert.deepEqual(entriesOf(s.store, SLOW), ['langfuse']);
});

test('a push that Langfuse does not take is one failure, shown and logged once', async () => {
  const s = space();
  await s.act('langfuse.open');
  s.fake.failing = 'HTTP 500 marker-7f3a';
  await s.act('langfuse.push');
  const failed =
    'Langfuse could not be reached. agent-mut/planner: skipped, Langfuse could not be reached, so it is not known whether the prompt exists. agent-mut/spec-writer: skipped, Langfuse could not be reached, so it is not known whether the prompt exists. Nothing was changed. Check your network connection and try again.';
  assert.equal(statusOf(s.surfaces), `⚠ ${failed}`);
  assert.deepEqual(entriesOf(s.store, failed), ['langfuse']);
  assert.equal(s.panel().prompts.state, UNREACHED);
  // The read after the push uses the push's client: it adds no line of its own.
  assert.deepEqual(entriesOf(s.store, UNREACHED), []);
  assert.ok(s.store.activity().every((e) => !e.message.includes('marker-7f3a')));
});

test('an answer for a panel that was searched again, or closed, does not change it', async () => {
  const reader = new GatedReader();
  addTraces(reader);
  const s = space(reader);
  await s.act('langfuse.open');
  let release = (): void => {};
  const hold = (): Promise<void> => new Promise<void>((resolve) => (release = () => resolve()));

  reader.gate = hold();
  const first = s.act('langfuse.traces', { issue: '7' });
  await until(() => s.panel().traces.state === READING_LANGFUSE);
  reader.gate = undefined;
  await s.act('langfuse.traces', { issue: '8' });
  assert.deepEqual(s.panel().traces.rows.map((row) => row.traceId), ['x1']);
  release();
  await first;
  assert.deepEqual(s.panel().traces.rows.map((row) => row.traceId), ['x1']);

  reader.gate = hold();
  const late = s.act('langfuse.traces', { issue: '7' });
  await until(() => s.panel().traces.state === READING_LANGFUSE);
  await s.act('surface.close', { surfaceId: LANGFUSE_SURFACE });
  assert.equal(s.surfaces.has(LANGFUSE_SURFACE), false);
  reader.gate = undefined;
  await s.act('langfuse.open');
  release();
  await late;
  assert.deepEqual(s.panel().traces, { state: LANGFUSE_SEARCH_FIRST, rows: [] });
});

test('Show the tree on a trace row opens the existing trace tree panel', async () => {
  const s = space();
  addTraces(s.reader);
  await s.act('langfuse.open');
  await s.act('langfuse.traces', { issue: '7' });
  assert.ok(s.markdown(true).includes('spec.tree {"trace":"t24"}'));
  await s.act('spec.tree', { trace: s.panel().traces.rows[0]!.traceId! });
  assert.ok(s.surfaces.has(TRACE_TREE_SURFACE));
  assert.equal((s.surfaces.data(TRACE_TREE_SURFACE) as { tree: { text: string } }).tree.text, '');
});

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

test('agent-mut render --surface langfuse prints the panel and agent-mut act langfuse.traces answers, here with Langfuse off', async () => {
  const dir = tempProject();
  const render = await cli(dir, ['render', '--surface', 'langfuse']);
  assert.equal(render.code, 0, render.stderr);
  assert.ok(render.stdout.includes(LANGFUSE_OFF.replace(/_/g, '\\_')), render.stdout);
  const act = await cli(dir, ['act', 'langfuse.traces', '{"issue":"121"}']);
  assert.equal(act.code, 1, act.stderr);
  assert.ok(act.stderr.includes(refused(LANGFUSE_OFF)), act.stderr);
  assert.equal(act.stdout, '');
});
