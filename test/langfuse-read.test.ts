import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { recordStep } from '../src/agents/step-trace.ts';
import { Store } from '../src/core/store.ts';
import { LANGFUSE_OFF, showCommand, tracesCommand, webCommand } from '../src/langfuse-commands.ts';
import { runUrl, sessionUrl, traceUrl, tracesUrl } from '../src/langfuse-links.ts';
import { createLangfuseReader } from '../src/langfuse-read.ts';
import type { Observation } from '../src/langfuse-read.ts';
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

/** 25 `move-card` traces of issue #7, one a minute, each with a generation that cost $0.50. */
function issueTraces(reader: FakeLangfuseReader): void {
  for (let i = 0; i < 25; i++) {
    const minute = String(i).padStart(2, '0');
    const traceId = `t${minute}`;
    const startTime = `2026-01-01T10:${minute}:00.000Z`;
    reader.rows.push(obs({ id: `r${minute}`, traceId, name: 'move-card', type: 'span', startTime, sessionId: `${REPO}#7`, metadata: { step: 'move-card', issue: '7', outcome: 'done' } }));
    reader.rows.push(obs({ id: `g${minute}`, traceId, parentId: `r${minute}`, name: 'call-model', type: 'generation', startTime, cost: 0.5 }));
  }
  reader.rows.push(obs({ id: 'other', traceId: 'x1', name: 'move-card', type: 'span', startTime: '2026-01-01T11:00:00.000Z', sessionId: `${REPO}#8`, metadata: { issue: '8' } }));
}

test('the links of a trace, a session, a run and the traces page; the session is URL-encoded', () => {
  assert.equal(tracesUrl(project), 'https://langfuse.test/project/p1/traces');
  assert.equal(traceUrl(project, 'ba7816bf8f01cfea414140de5dae2223'), 'https://langfuse.test/project/p1/traces/ba7816bf8f01cfea414140de5dae2223');
  assert.equal(sessionUrl(project, 'owner/project#12'), 'https://langfuse.test/project/p1/sessions/owner%2Fproject%2312');
  assert.equal(sessionUrl(project, 'project:s3'), 'https://langfuse.test/project/p1/sessions/project%3As3');
  assert.equal(runUrl(project, 'r1'), 'https://langfuse.test/project/p1/sessions/run%3Ar1');
});

test('langfuse traces --issue lists newest first, at most 20 rows by default, with step, issue, outcome, duration and cost', async () => {
  const reader = new FakeLangfuseReader();
  issueTraces(reader);
  const result = await tracesCommand(reader, REPO, { issue: 7 });
  assert.equal(result.code, 0, result.text);
  assert.deepEqual(reader.queries, [{ sessionId: 'owner/project#7', limit: 20 }]);
  const lines = result.text.split('\n');
  assert.equal(lines.length, 21);
  assert.match(lines[0]!, /^TIME \(UTC\)\s+STEP\s+ISSUE\s+OUTCOME\s+DURATION\s+COST\s+TRACE$/);
  assert.match(lines[1]!, /^2026-01-01 10:24:00 {2}move-card {2}#7 {5}done {5}2\.0s {6}\$0\.5000 {2}t24$/);
  assert.match(lines[20]!, /t05$/);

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

test('each command exits 1 with one sentence when Langfuse is off or cannot be reached', async () => {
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
    assert.equal(down.text, 'Langfuse could not be reached (HTTP 503 for [hidden]).');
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
  assert.deepEqual(calls.map((url) => [url.pathname, url.searchParams.get('limit'), url.searchParams.get('cursor')]), [
    ['/api/public/v2/observations', '20', null],
    ['/api/public/v2/observations', '19', 'c2'],
  ]);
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

test('the activity log keeps the trace id of a step and the Activity tab shows it', async () => {
  const fake = new RecordingLangfuse();
  const { store, surfaces, runtime } = workspace({ langfuse: fake });
  const spec = store.createSpec({ title: 'Login' });
  const id = await recordStep(runtime.context, spec, 'create-spec', { outcome: 'done', log: { agent: 'spec', message: 'made "Login"' } });
  assert.equal(id, seedTraceId(`${basename(store.projectDir)}:${spec.id}:local:1`));
  assert.equal(store.activity().at(-1)!.traceId, id);
  await settle();
  const log = (surfaces.data(APP_SURFACE) as { log: Array<{ line: string }> }).log;
  assert.match(log[0]!.line, new RegExp(`\\*\\*spec\\*\\* made "Login" · trace \`${id}\`$`));
});
