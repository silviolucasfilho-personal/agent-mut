// Reading traces back from Langfuse, for `agent-mut langfuse traces | show | web` and the link in the Spec panel.
// The commands see only the `LangfuseReader` interface, so that the tests use a fake and nothing is ever sent.
// The real reader is plain HTTP over the public API: `GET /api/public/v2/observations` (the v1 trace endpoints are
// being removed on Langfuse Cloud) and `GET /api/public/projects`, as `agent-mux` does. All parsing of the API's
// answers lives here, so that a change of its shape is fixed in one place.

import { PROMPT_TIMEOUT_MS, scrubSecrets } from './langfuse.ts';
import type { LangfuseConfig } from './langfuse.ts';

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

/** The filter conditions of a root query, in the JSON form of the `filter` parameter. */
function filterOf(query: RootQuery): unknown[] {
  const conditions: unknown[] = [{ type: 'null', column: 'parentObservationId', operator: 'is null', value: '' }];
  if (query.sessionId) conditions.push({ type: 'string', column: 'sessionId', operator: '=', value: query.sessionId });
  for (const [key, value] of Object.entries(query.metadata ?? {})) conditions.push({ type: 'stringObject', column: 'metadata', key, operator: '=', value });
  return conditions;
}

const newestFirst = (a: Observation, b: Observation): number => b.startTime.localeCompare(a.startTime);

/** The reader over the public API, with the keys of `config`. Each request waits at most `timeoutMs`; the project id is asked once. */
export function createLangfuseReader(config: LangfuseConfig, fetcher: typeof fetch = fetch, timeoutMs = PROMPT_TIMEOUT_MS): LangfuseReader {
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const secrets = [config.secretKey, config.publicKey];
  const authorization = `Basic ${Buffer.from(`${config.publicKey}:${config.secretKey}`).toString('base64')}`;

  const get = async (path: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> => {
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await fetcher(url, { headers: { authorization, accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`Langfuse answered ${response.status} to ${path}`);
    return record(await response.json());
  };

  /** Reads pages until `limit` observations are kept or the cursor ends. */
  const pages = async (params: Record<string, string>, limit: number, keep: (o: Observation) => boolean = () => true): Promise<Observation[]> => {
    const found: Observation[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES && found.length < limit; page++) {
      const body = await get(OBSERVATIONS, { fields: FIELDS, ...params, limit: String(Math.min(PAGE_SIZE, limit - found.length)), ...(cursor ? { cursor } : {}) });
      for (const raw of Array.isArray(body.data) ? body.data : []) {
        const observation = parseObservation(raw);
        if (observation && keep(observation)) found.push(observation);
      }
      cursor = text(record(body.meta).cursor);
      if (!cursor) break;
    }
    return found.slice(0, limit);
  };

  let project: Promise<string> | undefined;
  return {
    baseUrl,
    secrets,
    async roots(query) {
      const params: Record<string, string> = { filter: JSON.stringify(filterOf(query)) };
      if (query.name) params.name = query.name;
      // The filters are applied again here, in case the API ignores one of them.
      const matches = (o: Observation): boolean =>
        o.parentId === undefined &&
        (!query.name || o.name === query.name) &&
        (!query.sessionId || o.sessionId === undefined || o.sessionId === query.sessionId) &&
        Object.entries(query.metadata ?? {}).every(([key, value]) => o.metadata[key] === value);
      return (await pages(params, query.limit, matches)).sort(newestFirst);
    },
    async observations(traceId, options = {}) {
      return pages({ traceId, ...(options.content ? { fields: CONTENT_FIELDS } : {}) }, MAX_TRACE_OBSERVATIONS, (o) => o.traceId === traceId);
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

/** The message of a reader's failure, without the keys. */
export const readerFailure = (reader: Pick<LangfuseReader, 'secrets'>, error: unknown): string =>
  scrubSecrets(error instanceof Error ? error.message : String(error), reader.secrets).slice(0, 300);
