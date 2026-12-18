import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { readChatLookup } from '../src/agents/chat-lookups.ts';
import { EDITOR_SURFACE, LANGFUSE_SURFACE, READING_LANGFUSE, TRACE_TREE_SURFACE } from '../src/agents/dashboard.ts';
import { createTraceTools } from '../src/agents/trace-tools.ts';
import { Store } from '../src/core/store.ts';
import { guarded } from '../src/langfuse.ts';
import {
  TRACES_UNREADABLE,
  costNotReadLine,
  linkedTraceRows,
  panelReads,
  rateLimitMessage,
  readQuietly,
  showCommand,
  traceListText,
  traceReadError,
  traceRows,
  tracesCommand,
} from '../src/langfuse-commands.ts';
import { COST_CACHE_MS, RateLimited, createLangfuseReader, parseRetryAfter } from '../src/langfuse-read.ts';
import type { Observation, RootQuery } from '../src/langfuse-read.ts';
import { FakeLangfuseReader, RecordingLangfuse, tempProject, until, workspace } from './helpers.ts';

// No test here reaches Langfuse or sleeps: a fake `fetch`, a fake reader, a fake wait and mocked timers only.
const SECRET = 'sk-lf-secret';
const REPO = 'owner/project';
const CONFIG = { publicKey: 'pk-lf-public', secretKey: SECRET, baseUrl: 'https://langfuse.test' };
/** What every place that reads traces says for a `RateLimited` of 500 seconds: the number is capped at 120. */
const LIMITED = 'Langfuse is limiting reads (30 per minute for this key). Try again in 120 seconds.';

const json = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const limited = (retryAfter?: string): Response => new Response('Rate limit exceeded', { status: 429, headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter } });
const minute = (i: number): string => String(i).padStart(2, '0');

/** The error `promise` fails with; the test fails when it does not. */
async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail('expected a failure');
}

/**
 * A fake Langfuse API with 20 `builder` traces of issue #7, each with a generation that cost $0.50. It counts the
 * requests and the cost requests in flight at once; a trace in `open` has no end time, one in `failing` answers 429.
 */
function fakeApi() {
  const state = { requests: 0, inFlight: 0, most: 0, open: new Set<string>(), failing: new Set<string>() };
  const root = (i: number) => ({
    id: `r${i}`,
    traceId: `t${minute(i)}`,
    name: 'builder',
    type: 'AGENT',
    startTime: `2026-01-01T10:${minute(i)}:00Z`,
    ...(state.open.has(`t${minute(i)}`) ? {} : { endTime: `2026-01-01T10:${minute(i)}:02Z` }),
    parentObservationId: null,
    sessionId: `${REPO}#7`,
    metadata: { step: 'builder', issue: '7', outcome: 'done' },
  });
  const fetcher = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    state.requests++;
    if (url.pathname === '/api/public/projects') return json({ data: [{ id: 'p1' }] });
    const roots = Array.from({ length: 20 }, (_, i) => root(i));
    const traceId = url.searchParams.get('traceId');
    if (!traceId) return json({ data: roots, meta: {} });
    state.inFlight++;
    state.most = Math.max(state.most, state.inFlight);
    try {
      // One turn of the event loop, so that the other cost requests can start meanwhile.
      await new Promise((resolve) => setImmediate(resolve));
      if (state.failing.has(traceId)) return limited('60');
      const own = roots.find((r) => r.traceId === traceId)!;
      return json({ data: [own, { id: `g${traceId}`, traceId, name: 'call-model', type: 'GENERATION', startTime: own.startTime, parentObservationId: own.id, totalCost: 0.5 }], meta: {} });
    } finally {
      state.inFlight--;
    }
  }) as typeof fetch;
  const clock = { time: 0 };
  const reader = createLangfuseReader(CONFIG, fetcher, undefined, { now: () => clock.time, wait: async () => {} });
  /** The requests one call sends. */
  const sent = async (work: () => Promise<unknown>): Promise<number> => {
    const before = state.requests;
    await work();
    return state.requests - before;
  };
  return { state, clock, reader, sent };
}

/** A reader over a fixed list of answers, with a fake wait that records how long it was asked to wait. */
function scripted(answers: Array<() => Response>) {
  const waits: number[] = [];
  let calls = 0;
  const fetcher = (async () => {
    const next = answers[calls++];
    if (!next) throw new Error('no more answers');
    return next();
  }) as typeof fetch;
  const reader = createLangfuseReader(CONFIG, fetcher, undefined, { wait: async (ms) => void waits.push(ms) });
  return { reader, waits, calls: () => calls };
}

/** 20 `builder` traces of issue #7, each with a generation that cost $0.50. */
function addTraces(reader: FakeLangfuseReader): void {
  for (let i = 0; i < 20; i++) {
    const traceId = `t${minute(i)}`;
    const startTime = `2026-01-01T10:${minute(i)}:00.000Z`;
    const endTime = `2026-01-01T10:${minute(i)}:02.000Z`;
    reader.rows.push({ id: `r${i}`, traceId, name: 'builder', type: 'agent', startTime, endTime, sessionId: `${REPO}#7`, metadata: { step: 'builder', issue: '7', outcome: 'done' } });
    reader.rows.push({ id: `g${i}`, traceId, parentId: `r${i}`, name: 'call-model', type: 'generation', startTime, endTime, cost: 0.5, metadata: {} });
  }
}

/** A reader whose cost reads fail for the traces in `failingCosts`. */
class CostlessReader extends FakeLangfuseReader {
  readonly failingCosts = new Set<string>();

  override async traceCost(traceId: string, finished: boolean): Promise<number | undefined> {
    if (this.failingCosts.has(traceId)) throw new RateLimited(30);
    return super.traceCost(traceId, finished);
  }
}

/** A reader that Langfuse refuses for its rate limit, asking for 500 seconds. */
class LimitedReader extends FakeLangfuseReader {
  override async roots(): Promise<Observation[]> {
    throw new RateLimited(500);
  }

  override async observations(): Promise<Observation[]> {
    throw new RateLimited(500);
  }

  override async projectId(): Promise<string> {
    throw new RateLimited(500);
  }
}

/** A reader whose lists answer after `delayMs`, on the (mocked) timers. */
class SlowReader extends FakeLangfuseReader {
  delayMs = 6_000;

  override async roots(query: RootQuery): Promise<Observation[]> {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return super.roots(query);
  }
}

const markdownOf = (surfaces: Surfaces, surfaceId: string): string => renderMarkdown(surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === surfaceId)!).markdown;

/** A workspace with Langfuse on, the reads of both panels over `reader`, and a spec with issue #7. */
function space(reader: FakeLangfuseReader) {
  const ws = workspace({ langfuse: new RecordingLangfuse(), reader });
  ws.dashboard.setTraceReads(panelReads(reader, () => REPO));
  const created = ws.store.createSpec({ title: 'Login' });
  ws.store.saveSpec({ ...created, issue: 7 });
  type Traces = { state: string; rows: Array<Record<string, string>>; costs?: string };
  const langfuseTraces = (): Traces => (ws.surfaces.data(LANGFUSE_SURFACE) as { traces: Traces }).traces;
  const specTraces = (): Traces => (ws.surfaces.data(EDITOR_SURFACE) as { traces: Traces }).traces;
  /** Opens the Spec panel and waits for its Traces section. */
  const openSpec = async (): Promise<Traces> => {
    ws.dashboard.openSpec(created.id);
    await until(() => specTraces().state !== READING_LANGFUSE);
    return specTraces();
  };
  /** Opens the Langfuse panel and searches the traces of issue #7. */
  const search = async (): Promise<Traces> => {
    await ws.act('langfuse.open');
    await ws.act('langfuse.traces', { issue: '7' });
    return langfuseTraces();
  };
  return { ...ws, openSpec, search };
}

// The reader

test('parseRetryAfter takes whole seconds, rounds a fraction up, and counts a date or nothing as 60', () => {
  assert.equal(parseRetryAfter('1'), 1);
  assert.equal(parseRetryAfter(' 30 '), 30);
  assert.equal(parseRetryAfter('1.2'), 2);
  assert.equal(parseRetryAfter('0'), 0);
  for (const header of [null, undefined, '', 'Wed, 21 Oct 2026 07:28:00 GMT', '-1', 'soon']) assert.equal(parseRetryAfter(header), 60, String(header));
});

test('a 429 with Retry-After: 1 is waited out once, with the fake wait, and the request sent again', async () => {
  const { reader, waits, calls } = scripted([() => limited('1'), () => json({ data: [{ id: 'p1' }] })]);
  assert.equal(await reader.projectId(), 'p1');
  assert.equal(calls(), 2);
  assert.deepEqual(waits, [1000]);
});

test('a 429 with Retry-After: 60, one without the header and a second 429 throw RateLimited and are not retried again', async () => {
  const cases: Array<{ answers: Array<() => Response>; seconds: number; calls: number; waits: number[] }> = [
    { answers: [() => limited('60')], seconds: 60, calls: 1, waits: [] },
    { answers: [() => limited()], seconds: 60, calls: 1, waits: [] },
    { answers: [() => limited('1'), () => limited('2')], seconds: 2, calls: 2, waits: [1000] },
  ];
  for (const expected of cases) {
    const { reader, waits, calls } = scripted(expected.answers);
    const error = await failureOf(reader.projectId());
    assert.ok(error instanceof RateLimited);
    assert.equal(error.retryAfterSeconds, expected.seconds);
    // Only the number: no response, header, URL or key.
    assert.deepEqual(Object.keys(error), ['retryAfterSeconds']);
    assert.doesNotMatch(error.message, /langfuse\.test|sk-lf|pk-lf|429/);
    assert.equal(calls(), expected.calls);
    assert.deepEqual(waits, expected.waits);
  }
});

test('the cost of a finished trace is read once for 10 minutes; an open trace and a failed read are read again', async () => {
  const api = fakeApi();
  const read = () => traceRows(api.reader, REPO, { issue: 7 });
  assert.equal(await api.sent(read), 21);
  assert.equal(await api.sent(read), 1, 'the second read sends only the list');
  api.clock.time += COST_CACHE_MS - 1;
  assert.equal(await api.sent(read), 1);
  api.clock.time += 1;
  assert.equal(await api.sent(read), 21, 'after 10 minutes the costs are read again');

  const open = fakeApi();
  open.state.open.add('t05');
  for (const expected of [21, 2, 2]) assert.equal(await open.sent(() => traceRows(open.reader, REPO, { issue: 7 })), expected);

  const failed = fakeApi();
  failed.state.failing.add('t01');
  const first = await traceRows(failed.reader, REPO, { issue: 7 });
  assert.equal(first.costsMissing, 1);
  failed.state.failing.clear();
  const before = failed.state.requests;
  const second = await traceRows(failed.reader, REPO, { issue: 7 });
  assert.equal(failed.state.requests - before, 2);
  assert.equal(second.costsMissing, 0);
  assert.ok(second.rows.every((row) => row.cost === '$0.5000'));
});

test('traceRows and linkedTraceRows never have more than 3 cost requests in flight', async () => {
  const plain = fakeApi();
  const rows = await traceRows(plain.reader, REPO, { issue: 7 });
  assert.equal(rows.rows.length, 20);
  assert.equal(plain.state.most, 3);
  assert.equal(plain.state.requests, 21);

  const linked = fakeApi();
  const list = await linkedTraceRows(linked.reader, REPO, { issue: 7 });
  assert.equal(list.rows.length, 20);
  assert.equal(list.rows[0]!.url, 'https://langfuse.test/project/p1/traces/t19');
  assert.equal(linked.state.most, 3);
  assert.equal(linked.state.requests, 22);
});

test('two panel reads over the one reader share its costs: the second sends only the list', async () => {
  const api = fakeApi();
  const reads = panelReads(api.reader, () => REPO);
  assert.equal(await api.sent(() => reads.rows(7)), 22);
  const before = api.state.requests;
  const second = await reads.traces({ issue: 7 });
  assert.equal(api.state.requests - before, 1);
  assert.ok(second.ok && second.value.rows.length === 20 && second.value.costsMissing === 0);
});

// A cost that cannot be read

test('3 costs of 20 that cannot be read give 20 rows, three with -, and the line under the list; no line when all are read', async () => {
  const api = fakeApi();
  for (const id of ['t03', 't07', 't11']) api.state.failing.add(id);
  const list = await traceRows(api.reader, REPO, { issue: 7 });
  assert.equal(list.rows.length, 20);
  assert.deepEqual(list.rows.filter((row) => row.cost === '-').map((row) => row.traceId).sort(), ['t03', 't07', 't11']);
  assert.equal(list.costsMissing, 3);
  const printed = await tracesCommand(api.reader, REPO, { issue: 7 });
  assert.equal(printed.code, 0);
  assert.equal(printed.text.split('\n').at(-1), 'Cost not read for 3 of 20 traces.');
  assert.equal(printed.text.split('\n').length, 22);
  assert.equal(traceListText(list).split('\n').at(-1), 'Cost not read for 3 of 20 traces.');

  api.state.failing.clear();
  const all = await tracesCommand(api.reader, REPO, { issue: 7 });
  assert.equal(all.code, 0);
  assert.doesNotMatch(all.text, /Cost not read/);
  assert.equal(costNotReadLine(0, 20), undefined);
});

test('the panels, the chat and the tools show the line of the costs not read, and only then', async () => {
  const reader = new CostlessReader();
  addTraces(reader);
  for (const id of ['t02', 't04', 't06']) reader.failingCosts.add(id);
  const s = space(reader);
  const spec = await s.openSpec();
  assert.equal(spec.rows.length, 20);
  assert.equal(spec.costs, 'Cost not read for 3 of 20 traces.');
  assert.ok(markdownOf(s.surfaces, EDITOR_SURFACE).includes('Cost not read for 3 of 20 traces.'));
  const panel = await s.search();
  assert.equal(panel.rows.filter((row) => row.cost === '-').length, 3);
  assert.equal(panel.costs, 'Cost not read for 3 of 20 traces.');
  assert.ok(markdownOf(s.surfaces, LANGFUSE_SURFACE).includes('Cost not read for 3 of 20 traces.'));

  const lookup = await readChatLookup(s.store, { kind: 'traces', id: '7' }, { reader, repo: REPO });
  assert.equal((JSON.parse(lookup.text) as { note: string }).note, 'Cost not read for 3 of 20 traces.');
  const tool = await createTraceTools(reader, REPO).execute('list_traces', { issue: 7 });
  assert.equal(tool.text.split('\n').at(-1), 'Cost not read for 3 of 20 traces.');

  reader.failingCosts.clear();
  assert.equal((await s.search()).costs, undefined);
  assert.doesNotMatch(markdownOf(s.surfaces, LANGFUSE_SURFACE), /Cost not read/);
  assert.ok(Array.isArray(JSON.parse((await readChatLookup(s.store, { kind: 'traces', id: '7' }, { reader, repo: REPO })).text)));
});

// The rate-limit message

test('rateLimitMessage keeps N between 1 and 120, and traceReadError gives TRACES_UNREADABLE for anything but RateLimited', () => {
  assert.equal(rateLimitMessage(30), 'Langfuse is limiting reads (30 per minute for this key). Try again in 30 seconds.');
  assert.equal(rateLimitMessage(0), 'Langfuse is limiting reads (30 per minute for this key). Try again in 1 second.');
  assert.equal(rateLimitMessage(500), LIMITED);
  assert.equal(traceReadError(new RateLimited(45)), rateLimitMessage(45));
  assert.equal(traceReadError(new Error(`Langfuse answered 429 for pk-lf-public:${SECRET}`)), TRACES_UNREADABLE);
  assert.equal(traceReadError('boom'), TRACES_UNREADABLE);
});

test('a fetch error that holds a key still gives TRACES_UNREADABLE, and a real 429 the message with its number only', async () => {
  const throwing = createLangfuseReader(CONFIG, (async () => {
    throw new Error(`connect failed for pk-lf-public:${SECRET}`);
  }) as typeof fetch);
  assert.deepEqual(await readQuietly(throwing, (r) => traceRows(r, REPO, { issue: 7 })), { ok: false, message: TRACES_UNREADABLE });
  const { reader } = scripted([() => limited('45')]);
  const read = await readQuietly(reader, (r) => traceRows(r, REPO, { issue: 7 }));
  assert.deepEqual(read, { ok: false, message: rateLimitMessage(45) });
  assert.doesNotMatch(JSON.stringify(read), /sk-lf|pk-lf|langfuse\.test/);
});

test('the Langfuse panel, the Traces section, the trace tree, the command line, the chat and the tools show the rate-limit message', async () => {
  const reader = new LimitedReader();
  const s = space(reader);
  assert.deepEqual(await s.openSpec(), { state: LIMITED, rows: [] });
  assert.ok(markdownOf(s.surfaces, EDITOR_SURFACE).includes(LIMITED));
  assert.deepEqual(await s.search(), { state: LIMITED, rows: [] });
  await s.act('spec.tree', { trace: 't01' });
  assert.equal((s.surfaces.data(TRACE_TREE_SURFACE) as { tree: { text: string } }).tree.text, LIMITED);

  assert.deepEqual(await tracesCommand(reader, REPO, { issue: 7 }), { code: 1, text: LIMITED });
  assert.deepEqual(await showCommand(reader, REPO, { trace: 't01' }), { code: 1, text: LIMITED });

  const store = new Store(tempProject());
  for (const lookup of [{ kind: 'traces', id: '7' }, { kind: 'trace', id: 't01' }]) {
    assert.deepEqual(await readChatLookup(store, lookup, { reader, repo: REPO }), { found: false, label: `${lookup.kind} ${lookup.id}`, text: LIMITED });
  }
  const { execute } = createTraceTools(reader, REPO);
  assert.deepEqual(await execute('list_traces', { issue: 7 }), { text: LIMITED, isError: true });
  assert.deepEqual(await execute('get_trace', { trace: 't01' }), { text: LIMITED, isError: true });
});

// The time limits

test('a trace read of 6 seconds succeeds in the panel reads, which give up after 20 seconds', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const slow = new SlowReader();
    addTraces(slow);
    const pending = panelReads(slow, () => REPO).rows(7);
    mock.timers.tick(6_000);
    const read = await pending;
    assert.ok(read.ok && read.value.rows.length === 20, JSON.stringify(read));

    const hanging = new SlowReader();
    hanging.delayMs = 60_000;
    let done = false;
    const late = panelReads(hanging, () => REPO)
      .rows(7)
      .finally(() => (done = true));
    mock.timers.tick(19_999);
    await Promise.resolve();
    assert.equal(done, false);
    mock.timers.tick(1);
    assert.deepEqual(await late, { ok: false, message: TRACES_UNREADABLE });
  } finally {
    mock.timers.reset();
  }
});

test('the prompt read before a step still gives up after 5 seconds', async () => {
  const fake = new RecordingLangfuse();
  fake.hanging = true;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const safe = guarded(fake, () => {});
    let done = false;
    const pending = safe.getPrompt('agent-mut/planner', 'local').finally(() => (done = true));
    mock.timers.tick(4_999);
    await Promise.resolve();
    assert.equal(done, false);
    mock.timers.tick(1);
    assert.equal((await pending).text, 'local');
  } finally {
    mock.timers.reset();
  }
});
