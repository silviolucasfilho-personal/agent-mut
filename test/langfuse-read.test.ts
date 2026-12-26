import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import { APP_SURFACE, EDITOR_SURFACE, READING_LANGFUSE, TRACE_TREE_SURFACE } from '../src/agents/dashboard.ts';
import { recordStep } from '../src/agents/step-trace.ts';
import { unexpectedFailure } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import {
  LANGFUSE_OFF,
  TRACES_SLOW,
  TRACES_UNREADABLE,
  cutText,
  issueTraceRows,
  observationDetail,
  observationsToTreeNodes,
  panelReads,
  readQuietly,
  showCommand,
  traceTreeText,
  tracesCommand,
  webCommand,
} from '../src/langfuse-commands.ts';
import type { TreeNode } from '../src/langfuse-commands.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { runUrl, sessionUrl, traceUrl, tracesUrl } from '../src/langfuse-links.ts';
import { createLangfuseReader } from '../src/langfuse-read.ts';
import type { Observation, RootQuery } from '../src/langfuse-read.ts';
import { createApp } from '../src/server.ts';
import { seedTraceId } from '../src/trace-step.ts';
import { FakeLangfuseReader, FakeLlm, RecordingLangfuse, anyProgram, settle, tempProject, workspace } from './helpers.ts';

const SECRET = 'sk-lf-secret';
const REPO = 'owner/project';
const project = { baseUrl: 'https://langfuse.test/', projectId: 'p1' };

/** An observation that ended `seconds` after it started. */
const obs = (fields: Partial<Observation> & Pick<Observation, 'id' | 'traceId' | 'name' | 'type' | 'startTime'>, seconds = 2): Observation => ({
  endTime: new Date(Date.parse(fields.startTime) + seconds * 1000).toISOString(),
  metadata: {},
  ...fields,
});

/** 25 `move-card` traces of issue #7 of `repo`, one a minute, each with a generation that cost $0.50. */
function issueTraces(reader: FakeLangfuseReader, repo = REPO): void {
  for (let i = 0; i < 25; i++) {
    const minute = String(i).padStart(2, '0');
    const traceId = `t${minute}`;
    const startTime = `2026-01-01T10:${minute}:00.000Z`;
    reader.rows.push(obs({ id: `r${minute}`, traceId, name: 'move-card', type: 'span', startTime, sessionId: `${repo}#7`, metadata: { step: 'move-card', issue: '7', outcome: 'done' } }));
    reader.rows.push(obs({ id: `g${minute}`, traceId, parentId: `r${minute}`, name: 'call-model', type: 'generation', startTime, cost: 0.5 }));
  }
  reader.rows.push(obs({ id: 'other', traceId: 'x1', name: 'move-card', type: 'span', startTime: '2026-01-01T11:00:00.000Z', sessionId: `${repo}#8`, metadata: { issue: '8' } }));
}

/** A reader whose lists never answer, as a Langfuse that hangs. */
class HangingReader extends FakeLangfuseReader {
  override roots(_query: RootQuery): Promise<Observation[]> {
    return new Promise(() => {});
  }

  override projectId(): Promise<string> {
    return new Promise(() => {});
  }
}

test('the links of a trace, a session, a run and the traces page; the session is URL-encoded', () => {
  assert.equal(tracesUrl(project), 'https://langfuse.test/project/p1/traces');
  assert.equal(traceUrl(project, 'ba7816bf8f01cfea414140de5dae2223'), 'https://langfuse.test/project/p1/traces/ba7816bf8f01cfea414140de5dae2223');
  assert.equal(sessionUrl(project, 'owner/project#12'), 'https://langfuse.test/project/p1/sessions/owner%2Fproject%2312');
  assert.equal(sessionUrl(project, 'project:s3'), 'https://langfuse.test/project/p1/sessions/project%3As3');
  assert.equal(runUrl(project, 'r1'), 'https://langfuse.test/project/p1/sessions/run%3Ar1');
});

test('langfuse traces --issue lists newest first, at most 20 rows by default, with step, issue, outcome, duration, and cost with --cost', async () => {
  const reader = new FakeLangfuseReader();
  issueTraces(reader);
  const result = await tracesCommand(reader, REPO, { issue: 7 });
  assert.equal(result.code, 0, result.text);
  assert.deepEqual(reader.queries, [{ sessionId: 'owner/project#7', limit: 20 }]);
  const lines = result.text.split('\n');
  assert.equal(lines.length, 21);
  assert.match(lines[0]!, /^TIME \(UTC\)\s+STEP\s+ISSUE\s+OUTCOME\s+DURATION\s+TRACE$/);
  assert.match(lines[1]!, /^2026-01-01 10:24:00 {2}move-card {2}#7 {5}done {5}2\.0s {6}t24$/);
  assert.match(lines[20]!, /t05$/);
  const costed = (await tracesCommand(reader, REPO, { issue: 7 }, { cost: true })).text.split('\n');
  assert.equal(costed.length, 21, 'every cost was read: no note');
  assert.match(costed[0]!, /^TIME \(UTC\)\s+STEP\s+ISSUE\s+OUTCOME\s+DURATION\s+COST\s+TRACE$/);
  assert.match(costed[1]!, /^2026-01-01 10:24:00 {2}move-card {2}#7 {5}done {5}2\.0s {6}\$0\.5000 {2}t24$/);

  const five = await tracesCommand(reader, REPO, { issue: 7, limit: 5 });
  assert.equal(five.text.split('\n').length, 6);
  assert.equal((await tracesCommand(reader, REPO, { issue: 99 })).text, 'No traces match.');
});

test('langfuse traces turns a card, a run, an outcome and an actor into metadata filters, and a step into the name', async () => {
  const reader = new FakeLangfuseReader();
  await tracesCommand(reader, REPO, { card: 's3', step: 'move-card', run: 'r1', outcome: 'blocked', actor: 'user', limit: 3 });
  assert.deepEqual(reader.queries, [{ name: 'move-card', metadata: { card: 's3', run: 'r1', outcome: 'blocked', actor: 'user' }, limit: 3 }]);
});

/** A build: the agent, a generation, the checkout and the checks with one failing command. */
function buildTrace(reader: FakeLangfuseReader, traceId: string, startTime: string): void {
  const at = (seconds: number): string => new Date(Date.parse(startTime) + seconds * 1000).toISOString();
  reader.rows.push(
    obs({ id: `${traceId}a`, traceId, name: 'builder', type: 'agent', startTime, sessionId: `${REPO}#7`, metadata: { step: 'builder', issue: '7', outcome: 'failed' } }, 12.5),
    obs({ id: `${traceId}b`, traceId, parentId: `${traceId}a`, name: 'call-model', type: 'generation', startTime: at(1), model: 'claude-x', inputTokens: 100, outputTokens: 20, cost: 0.012 }, 4),
    obs({ id: `${traceId}c`, traceId, parentId: `${traceId}a`, name: 'checkout-branch', type: 'tool', startTime: at(0.2) }, 0.5),
    obs({ id: `${traceId}d`, traceId, parentId: `${traceId}a`, name: 'run-checks', type: 'tool', startTime: at(6), level: 'ERROR', statusMessage: 'a command failed' }, 4),
    obs({ id: `${traceId}e`, traceId, parentId: `${traceId}d`, name: 'run-command', type: 'tool', startTime: at(6), level: 'ERROR', statusMessage: 'exit code 1' }, 3),
  );
}

const BUILD_TREE = [
  'builder · agent · 12.5s',
  '  checkout-branch · tool · 500ms',
  '  call-model · generation · 4.0s · model claude-x · tokens 100 in / 20 out · $0.0120',
  '  run-checks · tool · 4.0s · ERROR: a command failed',
  '    run-command · tool · 3.0s · ERROR: exit code 1',
].join('\n');

test('langfuse show prints the observation tree of a trace, by id or by issue and step', async () => {
  const reader = new FakeLangfuseReader();
  buildTrace(reader, 't1', '2026-01-01T10:00:00.000Z');
  assert.deepEqual(await showCommand(reader, REPO, { trace: 't1' }), { code: 0, text: `trace t1\n${BUILD_TREE}` });
  assert.deepEqual(await showCommand(reader, REPO, { issue: 7, step: 'builder' }), { code: 0, text: `trace t1\n${BUILD_TREE}` });
  assert.deepEqual(await showCommand(reader, REPO, { trace: 'nope' }), { code: 1, text: 'There is no trace nope in Langfuse.' });
  assert.equal((await showCommand(reader, REPO, { issue: 7, step: 'reviewer' })).code, 1);
  assert.equal((await showCommand(reader, REPO, { issue: 7 })).code, 2);
});

test('langfuse show lists the ids and exits 1 when several traces match, and --last shows the newest', async () => {
  const reader = new FakeLangfuseReader();
  buildTrace(reader, 't1', '2026-01-01T10:00:00.000Z');
  buildTrace(reader, 't2', '2026-01-01T11:00:00.000Z');
  const ambiguous = await showCommand(reader, REPO, { issue: 7, step: 'builder' });
  assert.equal(ambiguous.code, 1);
  const lines = ambiguous.text.split('\n');
  assert.match(lines[0]!, /^2 traces of the step builder match issue #7; pick one with --trace, or add --last/);
  assert.deepEqual(lines.slice(1), ['t2  2026-01-01 11:00:00  failed', 't1  2026-01-01 10:00:00  failed']);
  assert.deepEqual(await showCommand(reader, REPO, { issue: 7, step: 'builder', last: true }), { code: 0, text: `trace t2\n${BUILD_TREE}` });
});

test('langfuse web prints the page of a trace, an issue, a run, or every trace', async () => {
  const reader = new FakeLangfuseReader();
  assert.deepEqual(await webCommand(reader, REPO, { trace: 't1' }), { code: 0, text: 'https://langfuse.test/project/p1/traces/t1', url: 'https://langfuse.test/project/p1/traces/t1' });
  assert.equal((await webCommand(reader, REPO, { issue: 7 })).text, 'https://langfuse.test/project/p1/sessions/owner%2Fproject%237');
  assert.equal((await webCommand(reader, REPO, { run: 'r1' })).text, 'https://langfuse.test/project/p1/sessions/run%3Ar1');
  assert.equal((await webCommand(reader, REPO, {})).text, 'https://langfuse.test/project/p1/traces');
});

test('each command exits 1 with a public message when Langfuse is off or cannot be reached', async (t) => {
  const logged: string[] = [];
  t.mock.method(process.stderr, 'write', (text: string) => logged.push(text) > 0);
  const failing = new FakeLangfuseReader();
  failing.failing = `HTTP 503 for ${SECRET}`;
  const commands = [
    (reader: FakeLangfuseReader | undefined) => tracesCommand(reader, REPO, { issue: 7 }),
    (reader: FakeLangfuseReader | undefined) => showCommand(reader, REPO, { trace: 't1' }),
    (reader: FakeLangfuseReader | undefined) => webCommand(reader, REPO, { issue: 7 }),
  ];
  for (const command of commands) {
    assert.deepEqual(await command(undefined), { code: 1, text: LANGFUSE_OFF });
    const down = await command(failing);
    assert.equal(down.code, 1);
    assert.equal(down.text, unexpectedFailure({ outcome: 'nothing' }).text);
    // The library's text is in the log, without the key.
    assert.equal(logged.splice(0).join(''), 'agent-mut: langfuse: HTTP 503 for [hidden]\n');
  }
  assert.doesNotMatch(LANGFUSE_OFF, /\n|\.\s/);
});

test('the command line says Langfuse is off and exits 1', async () => {
  const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));
  const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile('node', [bin, 'langfuse', 'traces', '--issue', '7', '--no-github'], { cwd: tempProject(), env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, _stdout, stderr) =>
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stderr }),
    );
  });
  assert.equal(result.code, 1);
  // Node may add its own warnings; the command's sentence is one line of its own.
  assert.ok(result.stderr.split('\n').includes(LANGFUSE_OFF), result.stderr);
});

test('the real reader pages the v2 observations by cursor, keeps the roots, and asks for the project id once', async () => {
  const calls: URL[] = [];
  const headers: string[] = [];
  const json = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url);
    headers.push((init?.headers as Record<string, string>).authorization);
    if (url.pathname === '/api/public/projects') return json({ data: [{ id: 'p1', name: 'agent-mut' }] });
    if (!url.searchParams.get('cursor')) {
      return json({
        data: [
          { id: 'a', traceId: 't1', name: 'move-card', type: 'SPAN', startTime: '2026-01-01T10:00:00Z', parentObservationId: null, sessionId: 'owner/project#7', metadata: { outcome: 'done', n: 3 } },
          { id: 'b', traceId: 't1', name: 'call-model', type: 'GENERATION', startTime: '2026-01-01T10:00:01Z', parentObservationId: 'a' },
        ],
        meta: { cursor: 'c2' },
      });
    }
    return json({
      data: [
        {
          id: 'c',
          traceId: 't2',
          name: 'builder',
          type: 'AGENT',
          startTime: '2026-01-01T11:00:00Z',
          endTime: '2026-01-01T11:00:05Z',
          sessionId: 'owner/project#7',
          metadata: '{"outcome":"failed"}',
          providedModelName: 'm',
          usageDetails: { input: 5, output: 2 },
          totalCost: 0.3,
          level: 'ERROR',
          statusMessage: 'boom',
        },
      ],
      meta: {},
    });
  }) as typeof fetch;
  const reader = createLangfuseReader({ publicKey: 'pk', secretKey: SECRET, baseUrl: 'https://langfuse.test/' }, fetcher);
  const roots = await reader.roots({ sessionId: 'owner/project#7', limit: 20 });
  assert.deepEqual(roots, [
    {
      id: 'c',
      traceId: 't2',
      name: 'builder',
      type: 'agent',
      startTime: '2026-01-01T11:00:00Z',
      endTime: '2026-01-01T11:00:05Z',
      model: 'm',
      inputTokens: 5,
      outputTokens: 2,
      cost: 0.3,
      level: 'ERROR',
      statusMessage: 'boom',
      sessionId: 'owner/project#7',
      metadata: { outcome: 'failed' },
    },
    { id: 'a', traceId: 't1', name: 'move-card', type: 'span', startTime: '2026-01-01T10:00:00Z', sessionId: 'owner/project#7', metadata: { outcome: 'done' } },
  ]);
  // Two reads, the roots filter and the step-marker filter, each with its second page.
  const firstCondition = (url: URL): unknown => JSON.parse(url.searchParams.get('filter')!)[0];
  const rootsCalls = calls.filter((url) => (firstCondition(url) as { column: string }).column === 'parentObservationId');
  assert.deepEqual(rootsCalls.map((url) => [url.pathname, url.searchParams.get('limit'), url.searchParams.get('cursor')]), [
    ['/api/public/v2/observations', '20', null],
    ['/api/public/v2/observations', '19', 'c2'],
  ]);
  assert.equal(calls.length, 4);
  assert.deepEqual(JSON.parse(calls[0]!.searchParams.get('filter')!)[1], { type: 'string', column: 'sessionId', operator: '=', value: 'owner/project#7' });
  assert.equal(headers[0], `Basic ${Buffer.from(`pk:${SECRET}`).toString('base64')}`);

  assert.equal(await reader.projectId(), 'p1');
  assert.equal(await reader.projectId(), 'p1');
  assert.equal(calls.filter((url) => url.pathname === '/api/public/projects').length, 1);
  assert.equal(reader.baseUrl, 'https://langfuse.test');
});

test('the Spec panel links to the traces of its issue with the step count, only while Langfuse is connected', async () => {
  const setUp = async (connected: boolean) => {
    const store = new Store(tempProject());
    const created = store.createSpec({ title: 'Login' });
    store.saveSpec({ ...created, issue: 7, traceCount: 3 });
    const local = store.createSpec({ title: 'Draft' });
    const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram, reader: new FakeLangfuseReader(), ...(connected ? { langfuse: new RecordingLangfuse() } : {}) });
    await settle();
    const shown = (): string => renderMarkdown(surfacesOf(app.surfaces.snapshot()).find((v) => v.surfaceId === EDITOR_SURFACE)!).markdown;
    const panel = (id: string): string => {
      app.runtime.context.dashboard.openSpec(id);
      return shown();
    };
    return { store, created, local, panel, shown };
  };
  const on = await setUp(true);
  const url = sessionUrl({ baseUrl: 'https://langfuse.test', projectId: 'p1' }, `${basename(on.store.projectDir)}#7`);
  assert.ok(on.panel(on.created.id).includes(`[Traces of this issue](${url}) · 3 steps traced on this machine`));
  // A spec without an issue has no issue to link to.
  assert.doesNotMatch(on.panel(on.local.id), /Traces of this issue/);
  // Once it gains its issue, the open panel shows the link without being opened again.
  on.store.saveSpec({ ...on.store.getSpec(on.local.id)!, issue: 8 });
  await settle();
  const later = sessionUrl({ baseUrl: 'https://langfuse.test', projectId: 'p1' }, `${basename(on.store.projectDir)}#8`);
  assert.ok(on.shown().includes(`[Traces of this issue](${later}) · 0 steps traced on this machine`));

  const off = await setUp(false);
  assert.doesNotMatch(off.panel(off.created.id), /Traces of this issue/);
});

test('issueTraceRows and traceTreeText give what langfuse traces --issue and langfuse show print, with the link of each trace', async () => {
  const reader = new FakeLangfuseReader();
  issueTraces(reader);
  const { rows, costs } = await issueTraceRows(reader, REPO, 7);
  assert.equal(costs, undefined);
  assert.deepEqual(reader.queries, [{ sessionId: 'owner/project#7', limit: 20 }]);
  assert.equal(rows.length, 20);
  const first = { traceId: 't24', time: '2026-01-01 10:24:00', step: 'move-card', issue: '#7', outcome: 'done', duration: '2.0s', url: 'https://langfuse.test/project/p1/traces/t24' };
  assert.deepEqual(rows[0], first);
  const costed = await issueTraceRows(reader, REPO, 7, { cost: true });
  assert.deepEqual(costed.costs, { read: 20, total: 20 });
  assert.deepEqual(costed.rows[0], { ...first, cost: '$0.5000' });
  assert.deepEqual(
    rows.map((row) => row.traceId),
    Array.from({ length: 20 }, (_, i) => `t${String(24 - i).padStart(2, '0')}`),
  );
  // The same traces, in the same order, as the command prints.
  const printed = (await tracesCommand(reader, REPO, { issue: 7 })).text.split('\n').slice(1);
  assert.deepEqual(
    printed.map((line) => line.split(' ').at(-1)),
    rows.map((row) => row.traceId),
  );

  const tree = new FakeLangfuseReader();
  buildTrace(tree, 't1', '2026-01-01T10:00:00.000Z');
  assert.equal(await traceTreeText(tree, 't1'), (await showCommand(tree, REPO, { trace: 't1' })).text);
  assert.equal(await traceTreeText(tree, 't1'), `trace t1\n${BUILD_TREE}`);
  assert.equal(await traceTreeText(tree, 'nope'), undefined);
});

test('cutText leaves a short text as it is and cuts a long one with a line that counts what is left out', () => {
  assert.equal(cutText('short', 4000), 'short');
  assert.equal(cutText('x'.repeat(4000), 4000), 'x'.repeat(4000));
  assert.equal(cutText(`${'a'.repeat(4000)}${'b'.repeat(250)}`, 4000), `${'a'.repeat(4000)}\n… [cut, 250 more characters]`);
});

test('observationDetail has no duration without an end, and the input and output only in full mode, cut', () => {
  const generation = obs(
    { id: 'g', traceId: 't', name: 'call-model', type: 'generation', startTime: '2026-01-01T10:00:00.000Z', model: 'claude-x', inputTokens: 100, outputTokens: 20, cost: 0.012, level: 'ERROR', statusMessage: 'boom', input: 'i'.repeat(4100), output: 'done' },
    4,
  );
  const known = ['Name: call-model', 'Type: generation', 'Start: 2026-01-01 10:00:00 UTC', 'Duration: 4.0s', 'Model: claude-x', 'Tokens: 100 in / 20 out', 'Cost: $0.0120', 'Level: ERROR', 'Status message: boom'];
  assert.deepEqual(observationDetail(generation, 'full'), [...known, `Input:\n${'i'.repeat(4000)}\n… [cut, 100 more characters]`, 'Output:\ndone']);
  assert.deepEqual(observationDetail(generation, 'metadata'), known);
  const running = observationDetail({ ...generation, endTime: undefined }, 'metadata');
  assert.deepEqual(running, known.filter((line) => !line.startsWith('Duration')));
});

test('observationsToTreeNodes nests the observations under the trace, puts an orphan under the root, orders by start and opens the root and first level', () => {
  const reader = new FakeLangfuseReader();
  buildTrace(reader, 't1', '2026-01-01T10:00:00.000Z');
  reader.rows.push(obs({ id: 'lost', traceId: 't1', parentId: 'gone', name: 'orphan', type: 'span', startTime: '2026-01-01T10:00:20.000Z', endTime: undefined }));
  const { nodes, expanded } = observationsToTreeNodes('t1', reader.rows, 'full');
  const shape = (list: TreeNode[]): unknown[] => list.map((node) => [node.id, shape(node.children)]);
  assert.deepEqual(shape(nodes), [['trace:t1', [['t1a', [['t1c', []], ['t1b', []], ['t1d', [['t1e', []]]]]], ['lost', []]]]]);
  assert.deepEqual(expanded, ['trace:t1', 't1a', 'lost']);
  const [root] = nodes;
  assert.equal(root!.label, 'trace t1');
  assert.equal(root!.detail, 'Trace: t1\nObservations: 6\nCost: $0.0120');
  assert.equal(root!.children[0]!.label, 'builder · agent · 12.5s');
  assert.equal(root!.children[0]!.detail, observationDetail(reader.rows[0]!, 'full').join('\n'));
  // An observation that has not ended shows no duration.
  assert.equal(root!.children[1]!.label, 'orphan · span');
  assert.doesNotMatch(root!.children[1]!.detail, /Duration/);
});

test('a read for the screen fails with one fixed sentence that never holds a key: off, unreachable, a rejected key, a throw; the time limit has its own', async () => {
  const failing = new FakeLangfuseReader();
  failing.failing = `Langfuse answered 401 to /api/public/projects with pk-lf-public:${SECRET}`;
  const results = [
    await readQuietly(undefined, async () => 'never'),
    await readQuietly(failing, (r) => r.projectId()),
    await readQuietly(new FakeLangfuseReader(), () => {
      throw new Error(`boom ${SECRET}`);
    }),
    await panelReads(undefined, () => REPO).rows(7),
    await panelReads(failing, () => REPO).rows(7),
    await panelReads(failing, () => REPO).tree('t1'),
  ];
  for (const result of results) assert.deepEqual(result, { ok: false, message: TRACES_UNREADABLE });
  assert.doesNotMatch(TRACES_UNREADABLE, /sk-lf|pk-lf|\n/);
  assert.deepEqual(await readQuietly(new HangingReader(), (r) => r.roots({ limit: 1 }), 20), { ok: false, message: TRACES_SLOW });
  assert.doesNotMatch(TRACES_SLOW, /sk-lf|pk-lf|\n/);
  assert.deepEqual(await readQuietly(new FakeLangfuseReader(), (r) => r.projectId()), { ok: true, value: 'p1' });
});

/** A workspace with Langfuse connected (or not) and a spec with issue #7, its panel closed. */
async function tracesPanel(reader: FakeLangfuseReader, connected = true) {
  const store = new Store(tempProject());
  const created = store.createSpec({ title: 'Login' });
  store.saveSpec({ ...created, issue: 7 });
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram, reader, ...(connected ? { langfuse: new RecordingLangfuse() } : {}) });
  await settle();
  const traces = () => (app.surfaces.data(EDITOR_SURFACE) as { traces: { state: string; rows: Array<Record<string, string>> } }).traces;
  const shown = (surfaceId = EDITOR_SURFACE): string => renderMarkdown(surfacesOf(app.surfaces.snapshot()).find((v) => v.surfaceId === surfaceId)!).markdown;
  const act = (name: string, context: Record<string, unknown>) => app.runtime.dispatch({ name, context: context as never });
  return { store, app, spec: store.getSpec(created.id)!, traces, shown, act, repo: basename(store.projectDir) };
}

test('the Traces section lists the steps of the issue newest first, at most 20, and reads only on open and on Refresh', async () => {
  const reader = new FakeLangfuseReader();
  const { store, app, spec, traces, shown, act, repo } = await tracesPanel(reader);
  issueTraces(reader, repo);
  // A step refused before it started: its outcome word is shown as Langfuse has it.
  reader.rows.push(obs({ id: 'rb', traceId: 'tb', name: 'move-card', type: 'span', startTime: '2026-01-01T10:30:00.000Z', sessionId: `${repo}#7`, level: 'WARNING', metadata: { step: 'move-card', issue: '7', outcome: 'blocked' } }));
  assert.equal(reader.queries.length, 0, 'nothing is read before the panel opens');

  app.runtime.context.dashboard.openSpec(spec.id);
  // The panel is there at once; the section waits for Langfuse.
  assert.equal(traces().state, READING_LANGFUSE);
  assert.match(shown(), /\*\*Title:\*\* Login/);
  await settle();
  assert.equal(reader.queries.length, 1);
  const { rows, state } = traces();
  assert.equal(rows.length, 20);
  assert.match(state, /^20 steps, newest first/);
  assert.deepEqual(rows[0], { traceId: 'tb', time: '2026-01-01 10:30:00', step: 'move-card', outcome: 'blocked', duration: '2.0s', open: '[Open](https://langfuse.test/project/p1/traces/tb)' });
  assert.deepEqual(rows[1], { traceId: 't24', time: '2026-01-01 10:24:00', step: 'move-card', outcome: 'done', duration: '2.0s', open: '[Open](https://langfuse.test/project/p1/traces/t24)' });
  assert.equal(rows[19]!.traceId, 't06');
  const markdown = shown();
  assert.match(markdown, /^#### Traces$/m);
  assert.ok(markdown.includes('blocked'), markdown);
  assert.ok(markdown.includes('[Open](https://langfuse.test/project/p1/traces/t24)'), markdown);

  // Nothing reads on its own: not with time, and not when the spec changes and the panel is drawn again.
  await new Promise((resolve) => setTimeout(resolve, 60));
  store.saveSpec({ ...store.getSpec(spec.id)!, body: 'changed', updatedAt: new Date().toISOString() });
  await settle();
  assert.equal(reader.queries.length, 1);
  assert.equal(traces().rows.length, 20);

  // Each Refresh reads once.
  await act('spec.traces', { id: spec.id });
  assert.equal(reader.queries.length, 2);
  await act('spec.traces', { id: spec.id });
  assert.equal(reader.queries.length, 3);
  await settle();
  assert.equal(reader.queries.length, 3);

  // Show costs reads the rows again with their costs: a step without a generation has none.
  assert.ok(shown().includes('Show costs'));
  await act('spec.traceCosts', { id: spec.id });
  assert.deepEqual([traces().rows[0]!.cost, traces().rows[1]!.cost], ['-', '$0.5000']);
  assert.equal('costs' in traces(), false, 'every cost was read: no note');
  assert.ok(shown().includes('0.5000'));
});

test('"Show the tree" opens the trace panel: the tree with the root and first level open, an orphan under the root, and the detail of the selected node', async () => {
  const reader = new FakeLangfuseReader();
  const { spec, app, act, shown } = await tracesPanel(reader);
  buildTrace(reader, 'b1', '2026-01-01T10:00:00.000Z');
  reader.rows.push(obs({ id: 'lost', traceId: 'b1', parentId: 'gone', name: 'orphan', type: 'span', startTime: '2026-01-01T10:00:20.000Z', endTime: undefined, input: 'x'.repeat(5000) }));
  app.runtime.context.dashboard.openSpec(spec.id);
  await settle();
  await act('spec.tree', { trace: 'b1' });
  type Panel = { tree: { text: string }; trace: { nodes: TreeNode[]; expanded: string[]; selected: string; detail: string } };
  const panel = (): Panel => app.surfaces.data(TRACE_TREE_SURFACE) as Panel;
  assert.equal(panel().tree.text, '');
  assert.deepEqual(panel().trace.expanded, ['trace:b1', 'b1a', 'lost']);
  assert.deepEqual(
    panel().trace.nodes[0]!.children.map((node) => node.id),
    ['b1a', 'lost'],
  );
  // The root is selected at first, and its detail is beside the tree.
  assert.equal(panel().trace.selected, 'trace:b1');
  assert.equal(panel().trace.detail, 'Trace: b1\nObservations: 6\nCost: $0.0120');
  const markdown = shown(TRACE_TREE_SURFACE);
  assert.match(markdown, /^- ▾ \*\*trace b1\*\* \(selected\)$/m);
  assert.match(markdown, /^ {2}- ▾ builder · agent · 12\.5s$/m);
  assert.match(markdown, /^ {4}- ▸ run-checks · tool · 4\.0s$/m);
  assert.doesNotMatch(markdown, /run-command/);
  assert.match(markdown, /^ {2}- orphan · span$/m);

  // Selecting a node shows its detail: no duration while it has not ended, and the input cut at 4,000 characters.
  await act('spec.treeSelect', { id: 'lost' });
  assert.equal(panel().trace.selected, 'lost');
  assert.doesNotMatch(panel().trace.detail, /Duration/);
  assert.ok(panel().trace.detail.includes(`Input:\n${'x'.repeat(4000)}\n… [cut, 1000 more characters]`));
  const selected = shown(TRACE_TREE_SURFACE);
  assert.match(selected, /^ {2}- \*\*orphan · span\*\* \(selected\)$/m);
  assert.match(selected, /cut, 1000 more characters/);
  await act('spec.tree', { trace: 'nope' });
  assert.equal(
    (app.surfaces.data(TRACE_TREE_SURFACE) as { tree: { text: string } }).tree.text,
    'The request was refused. There is no trace nope in Langfuse. Nothing was changed. Check what you asked for and try again.',
  );
  await act('surface.close', { surfaceId: TRACE_TREE_SURFACE });
  assert.equal(app.surfaces.has(TRACE_TREE_SURFACE), false);
});

test('a Langfuse that fails shows one sentence in the Traces section, without the key, and the rest of the panel works', async () => {
  const reader = new FakeLangfuseReader();
  reader.failing = `Langfuse answered 401 for ${SECRET}`;
  const { store, spec, app, traces, shown, act } = await tracesPanel(reader);
  app.runtime.context.dashboard.openSpec(spec.id);
  await settle();
  const unreadable =
    'Langfuse could not be read. The traces could not be read: Langfuse is off, cannot be reached, or refused the keys. Nothing was changed. Check that Langfuse is set up and reachable, then try again.';
  assert.deepEqual(traces(), { state: unreadable, rows: [] });
  // A row that only fails to load adds no Activity entry.
  await act('spec.traces', { id: spec.id });
  assert.equal(store.activity().filter((entry) => entry.message.includes('could not be read')).length, 0);
  const markdown = shown();
  assert.ok(markdown.includes(unreadable), markdown);
  assert.doesNotMatch(markdown, new RegExp(SECRET));
  assert.match(markdown, /\*\*Title:\*\* Login/);
  assert.match(markdown, /Discussion on GitHub/);
  await act('spec.tree', { trace: 't1' });
  assert.equal((app.surfaces.data(TRACE_TREE_SURFACE) as { tree: { text: string } }).tree.text, unreadable);
  // The panel still saves.
  await act('spec.save', { id: spec.id, title: 'Login page', body: 'text', column: [spec.column] });
  assert.equal(store.getSpec(spec.id)!.title, 'Login page');
});

test('a Langfuse that never answers leaves the panel usable and shows the sentence after the time limit', async () => {
  const { store, dashboard, surfaces } = workspace();
  const created = store.createSpec({ title: 'Login' });
  store.saveSpec({ ...created, issue: 7 });
  dashboard.setTraceReads(panelReads(new HangingReader(), () => REPO, 30));
  dashboard.openSpec(created.id);
  const traces = () => (surfaces.data(EDITOR_SURFACE) as { traces: { state: string } }).traces;
  assert.ok(surfaces.has(EDITOR_SURFACE));
  assert.equal(traces().state, READING_LANGFUSE);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(traces().state, 'Langfuse could not be read. Langfuse is slow to answer (20 seconds). Nothing was changed. Try again.');
});

test('no Traces section and no read for a spec without an issue, or while Langfuse is off', async () => {
  const reader = new FakeLangfuseReader();
  const on = await tracesPanel(reader);
  const local = on.store.createSpec({ title: 'Draft' });
  on.app.runtime.context.dashboard.openSpec(local.id);
  await settle();
  assert.doesNotMatch(on.shown(), /^#### Traces$/m);
  assert.equal(reader.queries.length, 0);

  const offReader = new FakeLangfuseReader();
  const off = await tracesPanel(offReader, false);
  off.app.runtime.context.dashboard.openSpec(off.spec.id);
  await settle();
  assert.doesNotMatch(off.shown(), /^#### Traces$/m);
  assert.equal(offReader.queries.length, 0);
  await off.act('spec.traces', { id: off.spec.id });
  assert.equal(offReader.queries.length, 0);
});

test('the activity log keeps the trace id of a step and the Activity tab shows it', async () => {
  const fake = new RecordingLangfuse();
  const { store, surfaces, runtime } = workspace({ langfuse: fake });
  const spec = store.createSpec({ title: 'Login' });
  const id = await recordStep(runtime.context, spec, 'create-spec', { outcome: 'done', log: { agent: 'spec', message: 'made "Login"' } });
  assert.equal(id, seedTraceId(`${basename(store.projectDir)}:${spec.id}:local:1`));
  assert.equal(store.activity().at(-1)!.traceId, id);
  await settle();
  const log = (surfaces.data(APP_SURFACE) as { log: { rows: Array<{ line: string }> } }).log.rows;
  assert.match(log[0]!.line, new RegExp(`\\*\\*spec\\*\\* made "Login" · trace \`${id}\`$`));
});

test('a view on the trace tree is applied when the tree opens: the kept observations and their parents, with the full tree kept for the selection', async () => {
  const reader = new FakeLangfuseReader();
  const { store, spec, app, act } = await tracesPanel(reader);
  buildTrace(reader, 'b1', '2026-01-01T10:00:00.000Z');
  new ViewStore(viewsDir(join(store.projectDir, '.agent-mut'))).saveCustomization('trace-tree', [
    { op: 'data', target: 'trace_nodes', prop: 'nodes', view: { filter: { field: 'label', op: 'contains', value: 'run-command' } } },
  ]);
  app.runtime.context.dashboard.openSpec(spec.id);
  await settle();
  await act('spec.tree', { trace: 'b1' });
  type Panel = { trace: { nodes: TreeNode[]; view: { nodes: TreeNode[] } } };
  const panel = app.surfaces.data(TRACE_TREE_SURFACE) as Panel;
  const ids = (nodes: TreeNode[]): unknown[] => nodes.map((node) => (node.children.length === 0 ? node.id : [node.id, ids(node.children)]));
  // The match is three levels down: its parents stay, its siblings and the other branches go.
  assert.deepEqual(ids(panel.trace.view.nodes), [['trace:b1', [['b1a', [['b1d', ['b1e']]]]]]]);
  // The full nodes are still there for selecting a node.
  assert.equal(panel.trace.nodes[0]!.children[0]!.children.length, 3);
});

test('a view that hides the whole trace tree says so, and Show all brings it back', async () => {
  const reader = new FakeLangfuseReader();
  const { store, spec, app, act } = await tracesPanel(reader);
  buildTrace(reader, 'b1', '2026-01-01T10:00:00.000Z');
  new ViewStore(viewsDir(join(store.projectDir, '.agent-mut'))).saveCustomization('trace-tree', [
    { op: 'data', target: 'trace_nodes', prop: 'nodes', view: { filter: { field: 'label', op: 'eq', value: 'no such observation' } } },
  ]);
  app.runtime.context.dashboard.openSpec(spec.id);
  await settle();
  await act('spec.tree', { trace: 'b1' });
  type Panel = { trace: { view: { nodes: TreeNode[] } }; viewLines: Record<string, string> };
  const panel = (): Panel => app.surfaces.data(TRACE_TREE_SURFACE) as Panel;
  assert.match(panel().viewLines.trace_nodes!, /^Showing 0 of \d+: /);
  assert.match(panel().viewLines.trace_nodes_empty!, /hides all \d+ items/);
  assert.ok(JSON.stringify(app.surfaces.snapshot()).includes('sys_trace_nodes_view_button'));

  await act('screens.showAll', { target: 'trace_nodes' });
  assert.match(panel().viewLines.trace_nodes!, /^Showing all \d+ /);
  assert.equal(panel().viewLines.trace_nodes_empty, undefined);
  assert.ok(panel().trace.view.nodes.length > 0);
});
