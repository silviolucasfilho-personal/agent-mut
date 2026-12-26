import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { readChatLookup } from '../src/agents/chat-lookups.ts';
import { EDITOR_SURFACE, LANGFUSE_SURFACE, READING_LANGFUSE, TRACE_TREE_SURFACE } from '../src/agents/dashboard.ts';
import { createTraceTools } from '../src/agents/trace-tools.ts';
import { langfuseRateLimited } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import { guarded } from '../src/langfuse.ts';
import {
  COSTS_NOT_READ,
  TRACES_SLOW,
  TRACES_UNREADABLE,
  TimedOut,
  costNote,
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
import { BudgetSpent, COST_CACHE_MS, RateLimited, createLangfuseReader, parseRetryAfter } from '../src/langfuse-read.ts';
import type { Observation, RootQuery } from '../src/langfuse-read.ts';
import { FakeLangfuseReader, RecordingLangfuse, tempProject, until, workspace } from './helpers.ts';

// No test here reaches Langfuse or sleeps: a fake `fetch`, a fake reader, a fake wait and mocked timers only.
const SECRET = 'sk-lf-secret';
const REPO = 'owner/project';
const CONFIG = { publicKey: 'pk-lf-public', secretKey: SECRET, baseUrl: 'https://langfuse.test' };
/** What every place that reads traces says for a `RateLimited` of 500 seconds: the number is capped at 120. */
const LIMITED = 'Langfuse could not be read. Langfuse is limiting reads (30 per minute for this key). Nothing was changed. Try again in 120 seconds.';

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

/** What a fake API does: how many traces, how long the list and each cost request take (0: one turn of the event loop), two pages per cost, or cost requests that never answer. */
type ApiOptions = { count?: number; listMs?: number; costMs?: number; twoPages?: boolean; hangCosts?: boolean };

/** Waits `ms` on the (mocked) timers, or one turn of the event loop for 0; an abort ends the wait with an error. */
const delay = (ms: number, signal?: AbortSignal | null): Promise<void> =>
  ms === 0
    ? new Promise((resolve) => setImmediate(resolve))
    : new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => (clearTimeout(timer), reject(new Error('aborted'))));
      });

/**
 * A fake Langfuse API with 20 `builder` traces of issue #7 (or `count`), each with a generation that cost $0.50. It
 * counts the requests, the cost requests and those in flight at once; a trace in `open` has no end time, one in
 * `failing` answers 429.
 */
function fakeApi(options: ApiOptions = {}) {
  const { count = 20, listMs = 0, costMs = 0 } = options;
  const state = { requests: 0, costs: 0, inFlight: 0, most: 0, open: new Set<string>(), failing: new Set<string>() };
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
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    state.requests++;
    if (url.pathname === '/api/public/projects') return json({ data: [{ id: 'p1' }] });
    const roots = Array.from({ length: count }, (_, i) => root(i));
    const traceId = url.searchParams.get('traceId');
    if (!traceId) {
      if (listMs > 0) await delay(listMs);
      return json({ data: roots, meta: {} });
    }
    state.costs++;
    state.inFlight++;
    state.most = Math.max(state.most, state.inFlight);
    try {
      if (options.hangCosts) await new Promise(() => {});
      // At least one turn of the event loop, so that the other cost requests can start meanwhile.
      await delay(costMs, init?.signal);
      if (state.failing.has(traceId)) return limited('60');
      const own = roots.find((r) => r.traceId === traceId)!;
      const generation = { id: `g${traceId}`, traceId, name: 'call-model', type: 'GENERATION', startTime: own.startTime, parentObservationId: own.id, totalCost: 0.5 };
      if (options.twoPages && !url.searchParams.get('cursor')) return json({ data: [own], meta: { cursor: 'p2' } });
      return json({ data: options.twoPages ? [generation] : [own, generation], meta: {} });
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
  type Traces = { state: string; rows: Array<Record<string, string>>; costs?: string; showCosts?: unknown[] };
  const langfuseTraces = (): Traces => (ws.surfaces.data(LANGFUSE_SURFACE) as { traces: Traces }).traces;
  const specTraces = (): Traces => (ws.surfaces.data(EDITOR_SURFACE) as { traces: Traces }).traces;
  /** Opens the Spec panel and waits for its Traces section. */
  const openSpec = async (): Promise<Traces> => {
    ws.dashboard.openSpec(created.id);
    await until(() => specTraces().state !== READING_LANGFUSE);
    return specTraces();
  };
  /** Opens the Langfuse panel and searches the traces of issue #7, with "Show cost" when `showCost`. */
  const search = async (showCost = false): Promise<Traces> => {
    await ws.act('langfuse.open');
    await ws.act('langfuse.traces', { issue: '7', ...(showCost ? { showCost: true } : {}) });
    return langfuseTraces();
  };
  return { ...ws, specId: created.id, specTraces, openSpec, search };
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
  const read = () => traceRows(api.reader, REPO, { issue: 7 }, { cost: true });
  // A list is two requests (the observations without a parent, and the step tops whose parent is no observation).
  assert.equal(await api.sent(read), 22);
  assert.equal(await api.sent(read), 2, 'the second read sends only the list');
  api.clock.time += COST_CACHE_MS - 1;
  assert.equal(await api.sent(read), 2);
  api.clock.time += 1;
  assert.equal(await api.sent(read), 22, 'after 10 minutes the costs are read again');

  const open = fakeApi();
  open.state.open.add('t05');
  for (const expected of [22, 3, 3]) assert.equal(await open.sent(() => traceRows(open.reader, REPO, { issue: 7 }, { cost: true })), expected);

  const failed = fakeApi();
  failed.state.failing.add('t01');
  const first = await traceRows(failed.reader, REPO, { issue: 7 }, { cost: true });
  assert.deepEqual(first.costs, { read: 19, total: 20 });
  failed.state.failing.clear();
  const before = failed.state.requests;
  const second = await traceRows(failed.reader, REPO, { issue: 7 }, { cost: true });
  assert.equal(failed.state.requests - before, 3);
  assert.deepEqual(second.costs, { read: 20, total: 20 });
  assert.ok(second.rows.every((row) => row.cost === '$0.5000'));
});

test('a list without costs is its two requests, plus the project id once, and its rows have no cost, for 1 or 50 traces', async () => {
  for (const count of [1, 50]) {
    const api = fakeApi({ count });
    const reads = panelReads(api.reader, () => REPO);
    const first = await reads.traces({ issue: 7 });
    assert.equal(api.state.requests, 3);
    const second = await reads.traces({ issue: 7 });
    assert.equal(api.state.requests, 5, 'the project id is asked once');
    for (const read of [first, second]) {
      assert.ok(read.ok);
      assert.equal(read.value.rows.length, Math.min(count, 20));
      assert.equal(read.value.costs, undefined);
      assert.ok(read.value.rows.every((row) => !('cost' in row)));
    }
    assert.equal((await traceRows(api.reader, REPO, { issue: 7, limit: 50 })).rows.length, count);
    assert.equal(api.state.requests, 7);
    assert.equal(api.state.costs, 0);
  }
});

test('every request of a cost read counts toward its budget, a second page and the retry of a 429 too; a kept cost counts none', async () => {
  const root = { id: 'r1', traceId: 't1', name: 'builder', type: 'AGENT', startTime: '2026-01-01T10:00:00Z', endTime: '2026-01-01T10:00:02Z' };
  const generation = { id: 'g1', traceId: 't1', name: 'call-model', type: 'GENERATION', startTime: '2026-01-01T10:00:01Z', parentObservationId: 'r1', totalCost: 0.5 };
  const { reader, calls } = scripted([() => limited('1'), () => json({ data: [root], meta: { cursor: 'c2' } }), () => json({ data: [generation], meta: {} })]);
  let taken = 0;
  const budget = { take: () => (taken++, true) };
  assert.equal(await reader.traceCost('t1', true, budget), 0.5);
  assert.deepEqual([taken, calls()], [3, 3]);
  assert.equal(await reader.traceCost('t1', true, budget), 0.5);
  assert.deepEqual([taken, calls()], [3, 3], 'a kept cost sends and counts nothing');
  const spent = scripted([]);
  assert.ok((await failureOf(spent.reader.traceCost('t2', true, { take: () => false }))) instanceof BudgetSpent);
  assert.equal(spent.calls(), 0);
});

/** Ticks the mocked clock by `ms`, then waits until `started` cost requests were sent in all. */
async function tick(api: ReturnType<typeof fakeApi>, ms: number, started: number): Promise<void> {
  mock.timers.tick(ms);
  await until(() => api.state.costs === started);
}

test('with costs, answers of 5 s stop at the 12 second budget with at most 3 in flight; the next read takes the kept costs and reads more', async () => {
  // At most 3 at a time, answers of 1 s would read all 20 costs in 7 s: answers of 5 s reach the budget.
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const api = fakeApi({ costMs: 5_000 });
    const first = traceRows(api.reader, REPO, { issue: 7 }, { cost: true });
    await until(() => api.state.costs === 3);
    await tick(api, 5_000, 6);
    await tick(api, 5_000, 9);
    mock.timers.tick(2_000);
    const list = await first;
    assert.equal(api.state.most, 3);
    assert.deepEqual(list.costs, { read: 6, total: 20 });
    assert.deepEqual([list.rows.length, list.rows.filter((row) => row.cost === '$0.5000').length, list.rows.filter((row) => row.cost === '-').length], [20, 6, 14]);
    assert.equal(traceListText(list).split('\n').at(-1), 'Cost read for 6 of 20 traces. Run it again for the rest.');
    await until(() => api.state.inFlight === 0);

    // The 6 kept costs send nothing; 6 more are read in the next 12 seconds.
    const second = traceRows(api.reader, REPO, { issue: 7 }, { cost: true });
    await until(() => api.state.costs === 12);
    await tick(api, 5_000, 15);
    await tick(api, 5_000, 18);
    mock.timers.tick(2_000);
    assert.deepEqual((await second).costs, { read: 12, total: 20 });
    assert.equal(api.state.most, 3);
  } finally {
    mock.timers.reset();
  }
});

test('with costs, traces of two pages each stop the cost reads after 25 requests; a trace read halfway is not read', async () => {
  const api = fakeApi({ twoPages: true });
  const list = await traceRows(api.reader, REPO, { issue: 7 }, { cost: true });
  assert.equal(api.state.costs, 25);
  assert.deepEqual(list.costs, { read: 12, total: 20 });
  assert.equal(list.rows.filter((row) => row.cost === '$0.5000').length, 12);
  assert.equal(traceListText(list).split('\n').at(-1), 'Cost read for 12 of 20 traces. Run it again for the rest.');
});

test('with costs that never answer, the 20 rows are shown after 12 seconds, all with -, and the note says 0 of 20', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const api = fakeApi({ hangCosts: true });
    const pending = panelReads(api.reader, () => REPO).traces({ issue: 7 }, true);
    await until(() => api.state.costs === 3);
    mock.timers.tick(12_000);
    const read = await pending;
    assert.ok(read.ok);
    assert.equal(read.value.rows.length, 20);
    assert.ok(read.value.rows.every((row) => row.cost === '-'));
    assert.deepEqual(read.value.costs, { read: 0, total: 20 });
    assert.equal(costNote(0, 20, 'panel'), 'Cost read for 0 of 20 traces. Press Search again for the rest.');
  } finally {
    mock.timers.reset();
  }
});

test('with costs, a list that takes 15 s leaves the costs what is left of the 20 seconds, and the rows are shown with the note', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const api = fakeApi({ listMs: 15_000, costMs: 2_000 });
    const pending = panelReads(api.reader, () => REPO).traces({ issue: 7 }, true);
    await until(() => api.state.requests === 3);
    mock.timers.tick(15_000);
    await until(() => api.state.costs === 3);
    await tick(api, 2_000, 6);
    await tick(api, 2_000, 9);
    mock.timers.tick(1_000);
    const read = await pending;
    assert.ok(read.ok, JSON.stringify(read));
    assert.equal(read.value.rows.length, 20);
    assert.deepEqual(read.value.costs, { read: 6, total: 20 });
  } finally {
    mock.timers.reset();
  }
});

test('a list that never answers is TRACES_SLOW after 20 seconds, in the panels and the command; a refused key is TRACES_UNREADABLE; neither holds a key', async () => {
  const refused = createLangfuseReader(CONFIG, (async () => new Response(`bad key ${SECRET}`, { status: 401 })) as typeof fetch);
  const unreadable = await panelReads(refused, () => REPO).traces({ issue: 7 });
  assert.deepEqual(unreadable, { ok: false, message: TRACES_UNREADABLE });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const hanging = createLangfuseReader(CONFIG, (() => new Promise(() => {})) as typeof fetch);
    const pending = panelReads(hanging, () => REPO).traces({ issue: 7 }, true);
    const command = tracesCommand(hanging, REPO, { issue: 7 }, { cost: true });
    mock.timers.tick(20_000);
    const slow = await pending;
    assert.deepEqual(slow, { ok: false, message: TRACES_SLOW });
    assert.deepEqual(await command, { code: 1, text: TRACES_SLOW });
    assert.doesNotMatch(JSON.stringify([unreadable, slow, TRACES_SLOW]), /sk-lf|pk-lf|langfuse\.test/);
  } finally {
    mock.timers.reset();
  }
});

test('traceRows and linkedTraceRows never have more than 3 cost requests in flight', async () => {
  const plain = fakeApi();
  const rows = await traceRows(plain.reader, REPO, { issue: 7 }, { cost: true });
  assert.equal(rows.rows.length, 20);
  assert.equal(plain.state.most, 3);
  assert.equal(plain.state.requests, 22);

  const linked = fakeApi();
  const list = await linkedTraceRows(linked.reader, REPO, { issue: 7 }, { cost: true });
  assert.equal(list.rows.length, 20);
  assert.equal(list.rows[0]!.url, 'https://langfuse.test/project/p1/traces/t19');
  assert.equal(linked.state.most, 3);
  assert.equal(linked.state.requests, 23);
});

test('two panel reads over the one reader share its costs: the second sends only the list', async () => {
  const api = fakeApi();
  const reads = panelReads(api.reader, () => REPO);
  assert.equal(await api.sent(() => reads.rows(7, true)), 23);
  const before = api.state.requests;
  const second = await reads.traces({ issue: 7 }, true);
  assert.equal(api.state.requests - before, 2);
  assert.ok(second.ok && second.value.rows.length === 20);
  assert.deepEqual(second.value.costs, { read: 20, total: 20 });
});

// A cost that cannot be read

test('3 costs of 20 that cannot be read give 20 rows, three with -, and the note under the list; no note when all are read', async () => {
  const api = fakeApi();
  for (const id of ['t03', 't07', 't11']) api.state.failing.add(id);
  const list = await traceRows(api.reader, REPO, { issue: 7 }, { cost: true });
  assert.equal(list.rows.length, 20);
  assert.deepEqual(list.rows.filter((row) => row.cost === '-').map((row) => row.traceId).sort(), ['t03', 't07', 't11']);
  assert.deepEqual(list.costs, { read: 17, total: 20 });
  const printed = await tracesCommand(api.reader, REPO, { issue: 7 }, { cost: true });
  assert.equal(printed.code, 0);
  assert.equal(printed.text.split('\n').at(-1), 'Cost read for 17 of 20 traces. Run it again for the rest.');
  assert.equal(printed.text.split('\n').length, 22);
  assert.equal(traceListText(list).split('\n').at(-1), 'Cost read for 17 of 20 traces. Run it again for the rest.');
  // Without --cost: no COST column, no note, and no cost request.
  const before = api.state.costs;
  const plain = await tracesCommand(api.reader, REPO, { issue: 7 });
  assert.equal(plain.text.split('\n').length, 21);
  assert.doesNotMatch(plain.text, /COST|\$0|Cost read/);
  assert.equal(api.state.costs, before);

  api.state.failing.clear();
  const all = await tracesCommand(api.reader, REPO, { issue: 7 }, { cost: true });
  assert.equal(all.code, 0);
  assert.match(all.text.split('\n')[0]!, /COST/);
  assert.doesNotMatch(all.text, /Cost read/);
  assert.equal(costNote(20, 20, 'command'), undefined);
});

test('Show costs and "Show cost" fill the column and show the note when some costs were not read; the chat and the tools say the costs were not read', async () => {
  const reader = new CostlessReader();
  addTraces(reader);
  for (const id of ['t02', 't04', 't06']) reader.failingCosts.add(id);
  const s = space(reader);
  const spec = await s.openSpec();
  assert.equal(spec.rows.length, 20);
  assert.ok(spec.rows.every((row) => !('cost' in row)));
  assert.equal(spec.costs, undefined);
  assert.deepEqual(spec.showCosts, [{ id: s.specId }]);
  await s.act('spec.traceCosts', { id: s.specId });
  const costed = s.specTraces();
  assert.deepEqual([costed.rows.filter((row) => row.cost === '-').length, costed.rows.filter((row) => row.cost === '$0.5000').length], [3, 17]);
  assert.equal(costed.costs, 'Cost read for 17 of 20 traces. Press Show costs again for the rest.');
  assert.ok(markdownOf(s.surfaces, EDITOR_SURFACE).includes(costed.costs!));
  const plain = await s.search();
  assert.ok(plain.rows.every((row) => !('cost' in row)));
  assert.equal(plain.costs, undefined);
  const panel = await s.search(true);
  assert.equal(panel.rows.filter((row) => row.cost === '-').length, 3);
  assert.equal(panel.costs, 'Cost read for 17 of 20 traces. Press Search again for the rest.');
  assert.ok(markdownOf(s.surfaces, LANGFUSE_SURFACE).includes(panel.costs!));
  // "Show cost" is off again when the panel opens.
  const filters = () => (s.surfaces.data(LANGFUSE_SURFACE) as { filters: { showCost: boolean } }).filters;
  assert.equal(filters().showCost, true);
  await s.act('langfuse.open');
  assert.equal(filters().showCost, false);

  const lookup = await readChatLookup(s.store, { kind: 'traces', id: '7' }, { reader, repo: REPO });
  const found = JSON.parse(lookup.text) as { rows: Array<Record<string, string>>; note: string };
  assert.equal(found.note, COSTS_NOT_READ);
  assert.ok(found.rows.length === 20 && found.rows.every((row) => !('cost' in row)));
  const tool = await createTraceTools(reader, REPO).execute('list_traces', { issue: 7 });
  assert.equal(tool.text.split('\n').at(-1), COSTS_NOT_READ);
  assert.equal(tool.text.split(COSTS_NOT_READ).length, 2, 'said once');

  reader.failingCosts.clear();
  assert.equal((await s.search(true)).costs, undefined);
  assert.doesNotMatch(markdownOf(s.surfaces, LANGFUSE_SURFACE), /Cost read/);
  // No row, no Show costs button.
  reader.rows.length = 0;
  await s.act('spec.traces', { id: s.specId });
  assert.deepEqual(s.specTraces().showCosts, []);
});

// The rate-limit message

test('rateLimitMessage keeps N between 1 and 120, and traceReadError gives TRACES_UNREADABLE for anything but RateLimited', () => {
  const limitedFor = (wait: string): string => `Langfuse could not be read. Langfuse is limiting reads (30 per minute for this key). Nothing was changed. Try again in ${wait}.`;
  assert.equal(rateLimitMessage(30), limitedFor('30 seconds'));
  assert.equal(rateLimitMessage(0), limitedFor('1 second'));
  assert.equal(rateLimitMessage(500), LIMITED);
  assert.equal(traceReadError(new RateLimited(45)), rateLimitMessage(45));
  assert.equal(traceReadError(new Error(`Langfuse answered 429 for pk-lf-public:${SECRET}`)), TRACES_UNREADABLE);
  assert.equal(traceReadError('boom'), TRACES_UNREADABLE);
  assert.equal(traceReadError(new TimedOut()), TRACES_SLOW);
});

test('a fetch error that holds a key still gives TRACES_UNREADABLE, and a real 429 the message with its number only', async () => {
  const throwing = createLangfuseReader(CONFIG, (async () => {
    throw new Error(`connect failed for pk-lf-public:${SECRET}`);
  }) as typeof fetch);
  assert.deepEqual(await readQuietly(throwing, (r) => traceRows(r, REPO, { issue: 7 })), { ok: false, message: TRACES_UNREADABLE });
  const { reader } = scripted([() => limited('45')]);
  const read = await readQuietly(reader, (r) => traceRows(r, REPO, { issue: 7 }));
  assert.deepEqual(read, { ok: false, message: rateLimitMessage(45), failure: langfuseRateLimited({ outcome: 'nothing' }, 45) });
  assert.doesNotMatch(JSON.stringify(read), /sk-lf|pk-lf|langfuse\.test/);
});

test('the Langfuse panel, the Traces section, the trace tree, the command line, the chat and the tools show the rate-limit message', async () => {
  const reader = new LimitedReader();
  const s = space(reader);
  assert.deepEqual(await s.openSpec(), { state: LIMITED, rows: [] });
  assert.ok(markdownOf(s.surfaces, EDITOR_SURFACE).includes(LIMITED));
  assert.deepEqual(await s.search(), { state: LIMITED, rows: [] });
  // The failed search is the one Activity entry, with the text of the row.
  assert.deepEqual(s.store.activity().filter((entry) => entry.message === LIMITED).map((entry) => entry.agent), ['langfuse']);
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
    assert.deepEqual(await late, { ok: false, message: TRACES_SLOW });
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
