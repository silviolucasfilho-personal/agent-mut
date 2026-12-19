// Reading traces back from Langfuse, for `agent-mut langfuse traces | show | web` and the link in the Spec panel.
// The commands see only the `LangfuseReader` interface, so that the tests use a fake and nothing is ever sent.
// The real reader is plain HTTP over the public API: `GET /api/public/v2/observations` (the v1 trace endpoints are
// being removed on Langfuse Cloud) and `GET /api/public/projects`, as `agent-mux` does. All parsing of the API's
// answers lives here, so that a change of its shape is fixed in one place. Langfuse allows 30 reads a minute: a short
// rate limit (429) is waited out once, and the cost of a finished trace is kept in memory for 10 minutes.

import { scrubSecrets } from './langfuse.ts';
import type { LangfuseConfig } from './langfuse.ts';

/** How long a read that lists or shows traces waits in total, retry waits included. */
export const TRACE_READ_TIMEOUT_MS = 20_000;
/** The longest `Retry-After` of a 429 that is waited out, once; a longer one fails the request. */
export const MAX_RETRY_WAIT_SECONDS = 10;
/** The `Retry-After` assumed when a 429 has none, or one that is not a number of seconds. */
export const DEFAULT_RETRY_AFTER_SECONDS = 60;
/** How long the cost of a finished trace is kept. */
export const COST_CACHE_MS = 10 * 60_000;
/** Most costs kept: the oldest goes first. */
const MAX_COSTS_KEPT = 1000;

/** The longest the costs of one list are read. */
export const COST_READ_MS = 12_000;
/** The most HTTP requests the costs of one list may send: second pages and a retry count, answers from the cache do not. */
export const COST_READ_REQUESTS = 25;
/** The most cost reads in flight at once for one list: Langfuse lets only a few of a burst through. */
export const COST_READS_AT_ONCE = 3;

/** A cost read stopped before a request because its budget was spent: nothing was sent. */
export class BudgetSpent extends Error {
  constructor() {
    super('The budget of the cost read is spent');
  }
}

/** What the cost reads of one list may still send: `take()` is asked before each HTTP request; `signal` ends those in flight. */
export interface RequestBudget {
  take(): boolean;
  signal?: AbortSignal;
}

/** Langfuse refused a read for its rate limit. It carries only the number of seconds to wait: no URL, header or key. */
export class RateLimited extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('Langfuse is limiting reads');
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The seconds of a `Retry-After` header: whole seconds, a fraction rounded up; anything else (missing, an HTTP date) is 60. */
export function parseRetryAfter(header: string | null | undefined): number {
  const value = (header ?? '').trim();
  return /^\d+(\.\d+)?$/.test(value) ? Math.ceil(Number(value)) : DEFAULT_RETRY_AFTER_SECONDS;
}

/** The cost of a trace: the sum over its observations, undefined when none has one. */
export function costOf(observations: Observation[]): number | undefined {
  const costs = observations.map((o) => o.cost).filter((cost): cost is number => cost !== undefined);
  return costs.length === 0 ? undefined : costs.reduce((sum, cost) => sum + cost, 0);
}

/** One observation as the commands use it. */
export interface Observation {
  id: string;
  traceId: string;
  /** The observation it is below; undefined for the root of a trace. */
  parentId?: string;
  name: string;
  /** Lower case: `agent`, `span`, `generation`, `tool`, `event`, ... */
  type: string;
  startTime: string;
  endTime?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** In US dollars. */
  cost?: number;
  level?: string;
  statusMessage?: string;
  sessionId?: string;
  /** The string values of the metadata only: agent-mut sends no others. */
  metadata: Record<string, string>;
  /** The input and the output as text (JSON for other values); read only when asked for with `content`. */
  input?: string;
  output?: string;
}

/** Which root observations to list. Every field narrows the list. */
export interface RootQuery {
  sessionId?: string;
  /** The name of the root observation: the trace name, such as `move-card`. */
  name?: string;
  /** Exact values of the root's metadata, such as `{ outcome: 'blocked' }`. */
  metadata?: Record<string, string>;
  /** At most this many. */
  limit: number;
}

export interface LangfuseReader {
  /** The Langfuse URL, without a trailing slash: the links start with it. */
  readonly baseUrl: string;
  /** Strings that must never reach a message. */
  readonly secrets: readonly string[];
  /** Root observations (one per trace), newest first. */
  roots(query: RootQuery): Promise<Observation[]>;
  /** Every observation of one trace, in no particular order; empty when there is no such trace. With `content`, also the input and output. */
  observations(traceId: string, options?: { content?: boolean }): Promise<Observation[]>;
  /** The id of the project the keys belong to. */
  projectId(): Promise<string>;
  /**
   * The cost of one trace, summed over its observations; undefined when none has one. The real reader keeps the cost
   * of a `finished` trace (its root has an end time) for 10 minutes; an open trace and a failed read are read again.
   * With `budget`, each HTTP request asks it first and `BudgetSpent` is thrown when it says no; a kept cost asks nothing.
   */
  traceCost(traceId: string, finished: boolean, budget?: RequestBudget): Promise<number | undefined>;
}

const OBSERVATIONS = '/api/public/v2/observations';
const PROJECTS = '/api/public/projects';
/** The field groups the v2 endpoint returns; without them it answers with the core fields only. */
const FIELDS = 'core,basic,time,metadata,model,usage';
/** The same, with the input and output: only the trace panel asks for them, and only under the `full` content mode. */
const CONTENT_FIELDS = `${FIELDS},io`;
const PAGE_SIZE = 100;
/** Most pages read for one question, so that a wrong cursor never loops. */
const MAX_PAGES = 20;
/** Most observations read for one trace. */
const MAX_TRACE_OBSERVATIONS = 2000;

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const number = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const record = (value: unknown): Record<string, unknown> => {
  if (typeof value === 'string') {
    try {
      return record(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
};
/** An input or an output as text: a string as it is, any other value as JSON; undefined when there is none. */
const content = (value: unknown): string | undefined =>
  value === undefined || value === null || value === '' ? undefined : typeof value === 'string' ? value : JSON.stringify(value, null, 2);

/** One observation of the API's answer, or undefined when it lacks an id, a trace id or a start time. */
export function parseObservation(raw: unknown): Observation | undefined {
  const r = record(raw);
  const id = text(r.id);
  const traceId = text(r.traceId);
  const startTime = text(r.startTime);
  if (!id || !traceId || !startTime) return undefined;
  const usage = record(r.usageDetails ?? r.usage);
  const costs = record(r.costDetails);
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(record(r.metadata))) if (typeof value === 'string') metadata[key] = value;
  const observation: Observation = {
    id,
    traceId,
    parentId: text(r.parentObservationId),
    name: text(r.name) ?? '(no name)',
    type: (text(r.type) ?? 'span').toLowerCase(),
    startTime,
    endTime: text(r.endTime),
    model: text(r.providedModelName) ?? text(r.model),
    inputTokens: number(usage.input),
    outputTokens: number(usage.output),
    cost: number(r.totalCost) ?? number(r.calculatedTotalCost) ?? number(costs.total),
    level: text(r.level),
    statusMessage: text(r.statusMessage),
    sessionId: text(r.sessionId),
    metadata,
    input: content(r.input),
    output: content(r.output),
  };
  return Object.fromEntries(Object.entries(observation).filter(([, value]) => value !== undefined)) as unknown as Observation;
}

/** The types the top observation of a step with its own trace id can have (`step-trace.ts`): an agent's step or an admin step. */
export const STEP_TOP_TYPES = ['agent', 'span'];

/** The filter conditions of a root query, in the JSON form of the `filter` parameter. */
export function filterOf(query: RootQuery, marker = false): unknown[] {
  // A step's top observation has a parent that is no observation (the SDK's `parentSpanContext` with a made-up span id), so
  // `is null` never matches it. Every observation of a step carries the `step` metadata, so the marker alone is not
  // enough: the top of a step with its own trace id is an agent or a span, and its children are tools, generations and events.
  const conditions: unknown[] = marker
    ? [
        { type: 'stringObject', column: 'metadata', key: 'step', operator: 'contains', value: '' },
        { type: 'stringOptions', column: 'type', operator: 'any of', value: STEP_TOP_TYPES.map((type) => type.toUpperCase()) },
      ]
    : [{ type: 'null', column: 'parentObservationId', operator: 'is null', value: '' }];
  if (query.sessionId) conditions.push({ type: 'string', column: 'sessionId', operator: '=', value: query.sessionId });
  for (const [key, value] of Object.entries(query.metadata ?? {})) conditions.push({ type: 'stringObject', column: 'metadata', key, operator: '=', value });
  return conditions;
}

const newestFirst = (a: Observation, b: Observation): number => b.startTime.localeCompare(a.startTime);

/** What the tests replace: the wait before a retry and the clock of the cost cache. */
export interface ReaderClock {
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The reader over the public API, with the keys of `config`. Each request waits at most `timeoutMs`; the project id
 * is asked once. A 429 with a `Retry-After` of at most 10 seconds is sent once more after that wait; a longer one, one
 * without the header, or a second 429 throws `RateLimited`.
 */
export function createLangfuseReader(config: LangfuseConfig, fetcher: typeof fetch = fetch, timeoutMs = TRACE_READ_TIMEOUT_MS, clock: ReaderClock = {}): LangfuseReader {
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const secrets = [config.secretKey, config.publicKey];
  const authorization = `Basic ${Buffer.from(`${config.publicKey}:${config.secretKey}`).toString('base64')}`;
  const wait = clock.wait ?? sleep;
  const now = clock.now ?? Date.now;

  const get = async (path: string, params: Record<string, string> = {}, budget?: RequestBudget): Promise<Record<string, unknown>> => {
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    for (let attempt = 1; ; attempt++) {
      // Every request of a budget counts, the retry of a 429 too.
      if (budget && !budget.take()) throw new BudgetSpent();
      const signal = budget?.signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), budget.signal]) : AbortSignal.timeout(timeoutMs);
      const response = await fetcher(url, { headers: { authorization, accept: 'application/json' }, signal });
      if (response.status === 429) {
        // Only the number leaves the answer: the response itself is dropped.
        const seconds = parseRetryAfter(response.headers.get('retry-after'));
        void response.body?.cancel().catch(() => {});
        if (attempt > 1 || seconds > MAX_RETRY_WAIT_SECONDS) throw new RateLimited(seconds);
        await wait(seconds * 1000);
        continue;
      }
      if (!response.ok) throw new Error(`Langfuse answered ${response.status} to ${path}`);
      return record(await response.json());
    }
  };

  /** Reads pages until `limit` observations are kept or the cursor ends. */
  const pages = async (params: Record<string, string>, limit: number, keep: (o: Observation) => boolean = () => true, budget?: RequestBudget): Promise<Observation[]> => {
    const found: Observation[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES && found.length < limit; page++) {
      const body = await get(OBSERVATIONS, { fields: FIELDS, ...params, limit: String(Math.min(PAGE_SIZE, limit - found.length)), ...(cursor ? { cursor } : {}) }, budget);
      for (const raw of Array.isArray(body.data) ? body.data : []) {
        const observation = parseObservation(raw);
        if (observation && keep(observation)) found.push(observation);
      }
      cursor = text(record(body.meta).cursor);
      if (!cursor) break;
    }
    return found.slice(0, limit);
  };

  const observations = (traceId: string, options: { content?: boolean } = {}, budget?: RequestBudget): Promise<Observation[]> =>
    pages({ traceId, ...(options.content ? { fields: CONTENT_FIELDS } : {}) }, MAX_TRACE_OBSERVATIONS, (o) => o.traceId === traceId, budget);

  /** The costs of finished traces read so far, by trace id, in memory only: numbers and the time they were read. */
  const costs = new Map<string, { cost: number | undefined; at: number }>();

  let project: Promise<string> | undefined;
  return {
    baseUrl,
    secrets,
    async roots(query) {
      const extra: Record<string, string> = query.name ? { name: query.name } : {};
      // The filters are applied again here, in case the API ignores one of them.
      const matches = (o: Observation): boolean =>
        (!query.name || o.name === query.name) &&
        (!query.sessionId || o.sessionId === undefined || o.sessionId === query.sessionId) &&
        Object.entries(query.metadata ?? {}).every(([key, value]) => o.metadata[key] === value);
      // Two reads (the API ANDs its conditions): the observations without a parent, and the step tops marked by metadata.
      const [plain, marked] = await Promise.all([
        pages({ ...extra, filter: JSON.stringify(filterOf(query)) }, query.limit, (o) => o.parentId === undefined && matches(o)),
        // The top of a step is named after its step; a child (a span under an admin step, say) is not.
        pages({ ...extra, filter: JSON.stringify(filterOf(query, true)) }, query.limit, (o) => o.metadata.step === o.name && STEP_TOP_TYPES.includes(o.type) && matches(o)),
      ]);
      // One row per observation; a row whose parent is in the result is a child, not a step.
      const merged = new Map<string, Observation>();
      for (const o of [...plain, ...marked]) merged.set(o.id, o);
      return [...merged.values()]
        .filter((o) => o.parentId === undefined || !merged.has(o.parentId))
        .sort(newestFirst)
        .slice(0, query.limit);
    },
    observations,
    async traceCost(traceId, finished, budget) {
      const kept = costs.get(traceId);
      if (kept && now() - kept.at < COST_CACHE_MS) return kept.cost;
      costs.delete(traceId);
      // A failed read, or one stopped by its budget after a first page, throws before anything is kept, so it is read again next time.
      const cost = costOf(await observations(traceId, {}, budget));
      if (finished) {
        if (costs.size >= MAX_COSTS_KEPT) costs.delete(costs.keys().next().value!);
        costs.set(traceId, { cost, at: now() });
      }
      return cost;
    },
    projectId() {
      if (project) return project;
      const asked = get(PROJECTS).then((body) => {
        const id = text(record(Array.isArray(body.data) ? body.data[0] : undefined).id);
        if (!id) throw new Error('Langfuse named no project for these keys');
        return id;
      });
      project = asked;
      // A failure is not kept: the next question asks again.
      void asked.catch(() => {
        if (project === asked) project = undefined;
      });
      return asked;
    },
  };
}

/** The limits of one cost phase; each is left out for its default. */
export interface CostBudget {
  /** The time (of `now`) the phase must end by, whatever is left of its 12 seconds: the end of the list's own read. */
  deadline?: number;
  maxMs?: number;
  maxRequests?: number;
  concurrency?: number;
  /** The clock, in ms: `Date.now` unless given. */
  now?: () => number;
}

/** The costs of a list, in its order (undefined: not read, or no observation has one), and how many of `total` were read. */
export interface TraceCosts {
  costs: Array<number | undefined>;
  read: number;
  total: number;
}

/**
 * Reads the costs of `traces` within a budget: the costs already kept first (they send nothing), then the others at most
 * 3 at a time, until 12 seconds have passed, the deadline is reached or 25 HTTP requests were sent, whichever comes
 * first. Then the requests still in flight are aborted and what was read is returned; a cost that was not read is never
 * an error. The one function behind every list that shows costs: the panels and the command call it through `traceRows`.
 */
export function readTraceCosts(reader: LangfuseReader, traces: ReadonlyArray<{ traceId: string; finished: boolean }>, budget: CostBudget = {}): Promise<TraceCosts> {
  const now = budget.now ?? Date.now;
  const end = Math.min(now() + (budget.maxMs ?? COST_READ_MS), budget.deadline ?? Infinity);
  const maxRequests = budget.maxRequests ?? COST_READ_REQUESTS;
  const costs = new Array<number | undefined>(traces.length).fill(undefined);
  const read = new Array<boolean>(traces.length).fill(false);
  const controller = new AbortController();
  let sent = 0;
  let over = false;
  const kept: RequestBudget = { take: () => false };
  const live: RequestBudget = {
    take: () => {
      if (over || sent >= maxRequests || now() >= end) return false;
      sent++;
      return true;
    },
    signal: controller.signal,
  };
  const readOne = async (index: number, use: RequestBudget): Promise<void> => {
    const trace = traces[index]!;
    try {
      const cost = await reader.traceCost(trace.traceId, trace.finished, use);
      if (!over) [costs[index], read[index]] = [cost, true];
    } catch {
      // Not read (the budget, the rate limit, a failure): the row shows `-`.
    }
  };
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      controller.abort();
      resolve({ costs: [...costs], read: read.filter(Boolean).length, total: traces.length });
    };
    timer = setTimeout(finish, Math.max(0, end - now()));
    void (async () => {
      await Promise.all(traces.map((_, index) => readOne(index, kept)));
      let next = 0;
      const worker = async (): Promise<void> => {
        while (!over && next < traces.length) {
          const index = next++;
          if (!read[index]) await readOne(index, live);
        }
      };
      await Promise.all(Array.from({ length: Math.min(budget.concurrency ?? COST_READS_AT_ONCE, traces.length) }, worker));
      finish();
    })();
  });
}

/** The message of a reader's failure, without the keys. */
export const readerFailure = (reader: Pick<LangfuseReader, 'secrets'>, error: unknown): string =>
  scrubSecrets(error instanceof Error ? error.message : String(error), reader.secrets).slice(0, 300);
