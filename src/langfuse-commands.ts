// `agent-mut langfuse traces | show | web`: what Langfuse recorded, read back through a `LangfuseReader`. Each command
// formats what the reader gives and never touches the network itself. Langfuse off (no reader) or a failing reader
// ends a command with exit code 1 and one sentence. The Traces section of the Spec panel reads through the same
// functions (`issueTraceRows`, and `traceTreeNodes` beside `traceTreeText` for its trace panel), wrapped by `panelReads` so that a failure is one fixed sentence, as does the Langfuse panel, and
// so do the `list_traces` and `get_trace` tools of an agent (`agents/trace-tools.ts`).

import { DEFAULT_TRACE_LIMIT } from './agents/trace-definitions.ts';
import { RateLimited, TRACE_READ_TIMEOUT_MS, costOf, readTraceCosts, readerFailure } from './langfuse-read.ts';
import type { LangfuseReader, Observation, RootQuery } from './langfuse-read.ts';
import { runUrl, sessionUrl, traceUrl, tracesUrl } from './langfuse-links.ts';
import { traceSession } from './trace-step.ts';
import { langfuseRateLimited, langfuseUnreadable, logDetail, unexpectedFailure, withChanged } from './core/failures.ts';
import type { Changed, Failure } from './core/failures.ts';
import { DEFAULT_CONTENT_MODE } from './trace-content.ts';
import type { ContentMode } from './trace-content.ts';

/** What a command prints, and its exit code: stdout when the code is 0, stderr otherwise. */
export interface CommandResult {
  code: number;
  text: string;
  /** The page `web` links to, for `--open`. */
  url?: string;
}

export { DEFAULT_TRACE_LIMIT };

export const LANGFUSE_OFF = 'Langfuse is off: set LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL, and leave AGENT_MUT_LANGFUSE unset.';

export interface TraceFilters {
  issue?: number;
  card?: string;
  step?: string;
  run?: string;
  outcome?: string;
  actor?: string;
  /** At most this many rows; 20 when left out. */
  limit?: number;
}

export interface ShowOptions {
  trace?: string;
  issue?: number;
  step?: string;
  /** With several matches, show the newest instead of listing them. */
  last?: boolean;
}

export interface WebOptions {
  issue?: number;
  trace?: string;
  run?: string;
}

/** A read ended because its time ran out. It carries no text: no URL, header or key. */
export class TimedOut extends Error {}

/** `work`, or `TimedOut` once `timeoutMs` has passed without its answer; `work` as it is without a time limit. */
async function within<T>(work: Promise<T>, timeoutMs: number | undefined): Promise<T> {
  if (timeoutMs === undefined) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut()), timeoutMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `work` with the reader, waiting at most `timeoutMs` when given; no reader, or a reader that throws, is exit
 * code 1 and one sentence: the rate-limit message when Langfuse is limiting reads, `TRACES_SLOW` when the time ran out.
 */
async function withReader(reader: LangfuseReader | undefined, work: (reader: LangfuseReader) => Promise<CommandResult>, timeoutMs?: number): Promise<CommandResult> {
  if (!reader) return { code: 1, text: LANGFUSE_OFF };
  try {
    return await within(work(reader), timeoutMs);
  } catch (error) {
    if (error instanceof RateLimited) return { code: 1, text: rateLimitMessage(error.retryAfterSeconds) };
    if (error instanceof TimedOut) return { code: 1, text: TRACES_SLOW };
    // The library's text goes to the log only. A read changes nothing.
    logDetail('langfuse', readerFailure(reader, error));
    return { code: 1, text: unexpectedFailure({ outcome: 'nothing' }).text };
  }
}

/** The session of issue `issue` of the repository `repo` (`<owner>/<repo>`). */
const issueSession = (repo: string, issue: number): string => traceSession(repo, { id: '', issue });

/** The root query of the filters: an issue is its session; a card, a run, an outcome and an actor are metadata. */
function rootQuery(repo: string, filters: TraceFilters, limit: number): RootQuery {
  const metadata: Record<string, string> = {};
  if (filters.card) metadata.card = filters.card;
  if (filters.run) metadata.run = filters.run;
  if (filters.outcome) metadata.outcome = filters.outcome;
  if (filters.actor) metadata.actor = filters.actor;
  return {
    ...(filters.issue !== undefined ? { sessionId: issueSession(repo, filters.issue) } : {}),
    ...(filters.step ? { name: filters.step } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    limit,
  };
}

const newestFirst = (a: Observation, b: Observation): number => b.startTime.localeCompare(a.startTime);

/** `2026-01-01 10:00:05`, in UTC. */
const timeOf = (iso: string): string => iso.replace('T', ' ').replace(/\.\d+/, '').replace(/Z$/, '');

function durationOf(observation: Observation): string {
  if (!observation.endTime) return '-';
  const ms = Date.parse(observation.endTime) - Date.parse(observation.startTime);
  if (!Number.isFinite(ms) || ms < 0) return '-';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

const costText = (cost: number | undefined): string => (cost === undefined ? '-' : `$${cost.toFixed(4)}`);

/** Rows as columns padded to the widest cell, two spaces apart. */
function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join('  ')).join('\n');
}

/** One trace as `langfuse traces` lists it, each cell already written as text. */
export interface TraceRow {
  traceId: string;
  /** `2026-01-01 10:00:05`, in UTC. */
  time: string;
  step: string;
  /** `#12`, else the card, else `-`. */
  issue: string;
  /** The outcome word as Langfuse has it (`done`, `blocked`, `failed`, ...), `-` when there is none. */
  outcome: string;
  duration: string;
  /** Only when the costs were asked for: `$0.0120`, or `-` when it was not read or none was reported. */
  cost?: string;
}

/** A row of an issue's traces in the Spec panel: a `TraceRow` with the trace's page in Langfuse. */
export interface IssueTraceRow extends TraceRow {
  url: string;
}

/** A list of traces; with `costs` when they were asked for: how many of the rows' costs were read (the others show `-`). */
export interface TraceList<R extends TraceRow = TraceRow> {
  rows: R[];
  costs?: { read: number; total: number };
}

/** How a list is read: with `cost`, the costs too; with `timeoutMs`, the list must arrive within it and the costs stop at it. */
export interface ListOptions {
  cost?: boolean;
  timeoutMs?: number;
}

/** What the chat's `traces` lookup and the `list_traces` tool say once, next to rows read without their costs. */
export const COSTS_NOT_READ = 'costs not read';

/** What the note under a list asks for, in the Langfuse panel, a spec's Traces section and the command line. */
const AGAIN = { panel: 'Press Search again', section: 'Press Show costs again', command: 'Run it again' } as const;

export type NotePlace = keyof typeof AGAIN;

/** The note under a list whose costs were not all read; undefined when all were. */
export const costNote = (read: number, total: number, where: NotePlace): string | undefined =>
  read >= total ? undefined : `Cost read for ${read} of ${total} traces. ${AGAIN[where]} for the rest.`;

/** The roots that match, newest first, at most `filters.limit` (20 by default): one request (more only past 100 rows). */
async function listRoots(reader: LangfuseReader, repo: string, filters: TraceFilters): Promise<Observation[]> {
  const limit = filters.limit ?? DEFAULT_TRACE_LIMIT;
  return (await reader.roots(rootQuery(repo, filters, limit))).sort(newestFirst).slice(0, limit);
}

const rowOf = (root: Observation): TraceRow => ({
  traceId: root.traceId,
  time: timeOf(root.startTime),
  step: root.metadata.step ?? root.name,
  issue: root.metadata.issue ? `#${root.metadata.issue}` : (root.metadata.card ?? '-'),
  outcome: root.metadata.outcome ?? '-',
  duration: durationOf(root),
});

/** `rows`, one per root, as they are; with `cost`, also their costs, read by `readTraceCosts` until `deadline` at the latest. */
async function withCosts<R extends TraceRow>(reader: LangfuseReader, roots: Observation[], rows: R[], options: ListOptions, deadline: number): Promise<TraceList<R>> {
  if (!options.cost) return { rows };
  // A step's cost is on its generations, below the root.
  const { costs, read, total } = await readTraceCosts(reader, roots.map((root) => ({ traceId: root.traceId, finished: root.endTime !== undefined })), { deadline });
  return { rows: rows.map((row, index) => ({ ...row, cost: costText(costs[index]) })), costs: { read, total } };
}

/**
 * The traces that match, newest first, at most `filters.limit` (20 by default): what `langfuse traces` prints, as data.
 * The list is one request and has no costs; with `cost` they are read within their budget, and a cost not read is `-`,
 * never a failure. With `timeoutMs`, a list that has not arrived by then throws `TimedOut`.
 */
export async function traceRows(reader: LangfuseReader, repo: string, filters: TraceFilters, options: ListOptions = {}): Promise<TraceList> {
  const deadline = Date.now() + (options.timeoutMs ?? TRACE_READ_TIMEOUT_MS);
  const roots = await within(listRoots(reader, repo, filters), options.timeoutMs);
  return withCosts(reader, roots, roots.map(rowOf), options, deadline);
}

/** The traces of issue `issue`, as `langfuse traces --issue N` lists them (newest first, at most 20), each with its page in Langfuse. */
export function issueTraceRows(reader: LangfuseReader, repo: string, issue: number, options: ListOptions = {}): Promise<TraceList<IssueTraceRow>> {
  return linkedTraceRows(reader, repo, { issue }, options);
}

/** The traces that match the filters, as `traceRows` reads them, each with its page in Langfuse (the project id is asked once). */
export async function linkedTraceRows(reader: LangfuseReader, repo: string, filters: TraceFilters, options: ListOptions = {}): Promise<TraceList<IssueTraceRow>> {
  const deadline = Date.now() + (options.timeoutMs ?? TRACE_READ_TIMEOUT_MS);
  const [roots, projectId] = await within(Promise.all([listRoots(reader, repo, filters), reader.projectId()]), options.timeoutMs);
  const project = { baseUrl: reader.baseUrl, projectId };
  return withCosts(reader, roots, roots.map((root) => ({ ...rowOf(root), url: traceUrl(project, root.traceId) })), options, deadline);
}

/** The rows as `langfuse traces` prints them: a table with a header (a COST column only when the costs were read), or one sentence when there are none. */
export function traceRowsText(rows: TraceRow[]): string {
  if (rows.length === 0) return 'No traces match.';
  const cost = rows.some((row) => row.cost !== undefined);
  const cells = rows.map((row) => [row.time, row.step, row.issue, row.outcome, row.duration, ...(cost ? [row.cost ?? '-'] : []), row.traceId]);
  return table([['TIME (UTC)', 'STEP', 'ISSUE', 'OUTCOME', 'DURATION', ...(cost ? ['COST'] : []), 'TRACE'], ...cells]);
}

/** The text of `langfuse traces`: `traceRowsText`, with the note under it when some costs were not read. */
export function traceListText(list: TraceList): string {
  const note = list.costs && costNote(list.costs.read, list.costs.total, 'command');
  return note ? `${traceRowsText(list.rows)}\n${note}` : traceRowsText(list.rows);
}

/** `agent-mut langfuse traces`: the traces that match, newest first, at most `limit` (20 by default); their costs with `cost`. */
export function tracesCommand(reader: LangfuseReader | undefined, repo: string, filters: TraceFilters, options: { cost?: boolean } = {}): Promise<CommandResult> {
  // The list keeps its own 20 seconds, so that the costs stop at them and the rows are still printed.
  return withReader(reader, async (r) => ({ code: 0, text: traceListText(await traceRows(r, repo, filters, { cost: options.cost, timeoutMs: TRACE_READ_TIMEOUT_MS })) }));
}

/** One line of the tree: name, type, duration, model, tokens, cost, level and status message, what is known. */
function describeObservation(observation: Observation): string {
  const parts = [observation.name, observation.type, durationOf(observation)];
  if (observation.model) parts.push(`model ${observation.model}`);
  if (observation.inputTokens !== undefined || observation.outputTokens !== undefined) parts.push(`tokens ${observation.inputTokens ?? 0} in / ${observation.outputTokens ?? 0} out`);
  if (observation.cost !== undefined) parts.push(costText(observation.cost));
  if (observation.level) parts.push(observation.statusMessage ? `${observation.level}: ${observation.statusMessage}` : observation.level);
  else if (observation.statusMessage) parts.push(observation.statusMessage);
  return parts.join(' · ');
}

/** The observations of one trace as an indented tree, each level in the order the observations started. */
export function observationTree(observations: Observation[]): string {
  const ids = new Set(observations.map((o) => o.id));
  const children = new Map<string | undefined, Observation[]>();
  for (const observation of observations) {
    // An observation whose parent is not in the list is shown at the top.
    const parent = observation.parentId !== undefined && ids.has(observation.parentId) ? observation.parentId : undefined;
    children.set(parent, [...(children.get(parent) ?? []), observation]);
  }
  const lines: string[] = [];
  const walk = (parent: string | undefined, depth: number): void => {
    const level = [...(children.get(parent) ?? [])].sort((a, b) => a.startTime.localeCompare(b.startTime));
    for (const observation of level) {
      lines.push(`${'  '.repeat(depth)}${describeObservation(observation)}`);
      walk(observation.id, depth + 1);
    }
  };
  walk(undefined, 0);
  return lines.join('\n');
}

/** `agent-mut langfuse show`: the observation tree of one trace, by id, or by issue and step. */
export function showCommand(reader: LangfuseReader | undefined, repo: string, options: ShowOptions): Promise<CommandResult> {
  return withReader(reader, async (r) => {
    let traceId = options.trace;
    if (!traceId) {
      if (options.issue === undefined || !options.step) return { code: 2, text: 'Usage: agent-mut langfuse show --trace ID | --issue N --step NAME [--last]' };
      const matches = (await r.roots({ sessionId: issueSession(repo, options.issue), name: options.step, limit: 50 })).sort(newestFirst);
      if (matches.length === 0) return { code: 1, text: `No trace of the step ${options.step} was found for issue #${options.issue}.` };
      if (matches.length > 1 && !options.last) {
        const list = matches.map((match) => `${match.traceId}  ${timeOf(match.startTime)}  ${match.metadata.outcome ?? '-'}`).join('\n');
        return { code: 1, text: `${matches.length} traces of the step ${options.step} match issue #${options.issue}; pick one with --trace, or add --last for the newest:\n${list}` };
      }
      traceId = matches[0]!.traceId;
    }
    const text = await traceTreeText(r, traceId);
    if (text === undefined) return { code: 1, text: noSuchTrace(traceId) };
    return { code: 0, text };
  }, TRACE_READ_TIMEOUT_MS);
}

/** What `show` says of a trace id that Langfuse does not know. */
export const noSuchTrace = (traceId: string): string => `There is no trace ${traceId} in Langfuse.`;

/** The text `langfuse show` prints for one trace: its id, then the observation tree. Undefined when there is no such trace. */
export async function traceTreeText(reader: LangfuseReader, traceId: string): Promise<string | undefined> {
  const observations = await reader.observations(traceId);
  if (observations.length === 0) return undefined;
  return `trace ${traceId}\n${observationTree(observations)}`;
}

/** The most characters of an input or an output that the trace panel shows. */
export const MAX_CONTENT_CHARS = 4000;

/** `text` cut at `max` characters, with a visible last line that says how many were left out. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [cut, ${text.length - max} more characters]`;
}

/**
 * The detail of one observation in the trace panel, a line each: name, type, start, duration (only when it ended),
 * model, tokens, cost, level and status message, what is known; under the `full` content mode also its input and
 * output, each cut at 4,000 characters.
 */
export function observationDetail(observation: Observation, contentMode: ContentMode): string[] {
  const lines = [`Name: ${observation.name}`, `Type: ${observation.type}`, `Start: ${timeOf(observation.startTime)} UTC`];
  const duration = durationOf(observation);
  if (duration !== '-') lines.push(`Duration: ${duration}`);
  if (observation.model) lines.push(`Model: ${observation.model}`);
  if (observation.inputTokens !== undefined || observation.outputTokens !== undefined) lines.push(`Tokens: ${observation.inputTokens ?? 0} in / ${observation.outputTokens ?? 0} out`);
  if (observation.cost !== undefined) lines.push(`Cost: ${costText(observation.cost)}`);
  if (observation.level) lines.push(`Level: ${observation.level}`);
  if (observation.statusMessage) lines.push(`Status message: ${observation.statusMessage}`);
  if (contentMode === 'full') {
    if (observation.input !== undefined) lines.push(`Input:\n${cutText(observation.input, MAX_CONTENT_CHARS)}`);
    if (observation.output !== undefined) lines.push(`Output:\n${cutText(observation.output, MAX_CONTENT_CHARS)}`);
  }
  return lines;
}

// A type alias, not an interface, so that it is assignable to the Json the dashboard serves.
/** One node of the `Tree` component: `detail` is the text shown beside the tree when the node is selected. */
export type TreeNode = { id: string; label: string; detail: string; children: TreeNode[] };

/** The id of the root node of a trace's tree; observation ids never start with `trace:`. */
export const traceNodeId = (traceId: string): string => `trace:${traceId}`;

/**
 * The observations of one trace as the nodes of the `Tree` component: a root node for the trace, each observation
 * below its parent, or below the root when its parent is not in the list, and each level in the order the
 * observations started. `expanded` holds the root and the first level, the nodes that start open.
 */
export function observationsToTreeNodes(traceId: string, observations: Observation[], contentMode: ContentMode = DEFAULT_CONTENT_MODE): { nodes: TreeNode[]; expanded: string[] } {
  const rootId = traceNodeId(traceId);
  const ids = new Set(observations.map((o) => o.id));
  const below = new Map<string, Observation[]>();
  for (const observation of observations) {
    const parent = observation.parentId !== undefined && ids.has(observation.parentId) ? observation.parentId : rootId;
    below.set(parent, [...(below.get(parent) ?? []), observation]);
  }
  // Each observation is placed once, so that a parent loop in the data cannot recurse without end.
  const placed = new Set<string>();
  const nodesBelow = (parent: string): TreeNode[] =>
    [...(below.get(parent) ?? [])]
      .sort((a, b) => a.startTime.localeCompare(b.startTime))
      .filter((o) => {
        if (placed.has(o.id)) return false;
        placed.add(o.id);
        return true;
      })
      .map((o) => ({
        id: o.id,
        label: [o.name, o.type, durationOf(o)].filter((part) => part !== '-').join(' · '),
        detail: observationDetail(o, contentMode).join('\n'),
        children: nodesBelow(o.id),
      }));
  const children = nodesBelow(rootId);
  const cost = costOf(observations);
  const detail = [`Trace: ${traceId}`, `Observations: ${observations.length}`, ...(cost === undefined ? [] : [`Cost: ${costText(cost)}`])];
  const root: TreeNode = { id: rootId, label: `trace ${traceId}`, detail: detail.join('\n'), children };
  return { nodes: [root], expanded: [rootId, ...children.map((child) => child.id)] };
}

/** The tree of one trace for the trace panel, from the same reader as `traceTreeText`; undefined when there is no such trace. */
export async function traceTreeNodes(reader: LangfuseReader, traceId: string, contentMode: ContentMode): Promise<{ nodes: TreeNode[]; expanded: string[] } | undefined> {
  // The input and output are asked for only when they are shown.
  const observations = await reader.observations(traceId, { content: contentMode === 'full' });
  if (observations.length === 0) return undefined;
  return observationsToTreeNodes(traceId, observations, contentMode);
}

/**
 * What the Spec panel says when the traces cannot be read because Langfuse is off, cannot be reached or refused the
 * keys (the time limit and the rate limit have sentences of their own): fixed, so that no key, URL or header of an
 * error reaches the screen.
 */
export const TRACES_UNREADABLE = 'The traces could not be read: Langfuse is off, cannot be reached, or refused the keys.';

/** The failure of a read that Langfuse refused for its rate limit; the seconds to wait are kept between 1 and 120. */
const rateLimitFailure = (seconds: number): Failure =>
  langfuseRateLimited({ outcome: 'nothing' }, Number.isFinite(seconds) ? Math.min(120, Math.max(1, Math.ceil(seconds))) : 60);

/** What every place that reads traces says when Langfuse refuses for its rate limit. */
export function rateLimitMessage(seconds: number): string {
  return rateLimitFailure(seconds).text;
}

const TOO_SLOW = 'Langfuse is slow to answer (20 seconds).';

/** What every place that reads traces says when the time ran out before Langfuse answered: the keys are fine. */
export const TRACES_SLOW = `${TOO_SLOW} Try again.`;

/**
 * The sentence of a failed read: the rate-limit message for `RateLimited` (only its number is used), `TRACES_SLOW` for
 * `TimedOut`, `TRACES_UNREADABLE` for anything else.
 */
export const traceReadError = (error: unknown): string =>
  error instanceof RateLimited ? rateLimitMessage(error.retryAfterSeconds) : error instanceof TimedOut ? TRACES_SLOW : TRACES_UNREADABLE;

/**
 * A read for the screen: the value, or what to show instead. `failure` is set when `message` is a whole failure message
 * already; otherwise it is one sentence.
 */
export type QuietRead<T> = { ok: true; value: T } | { ok: false; message: string; failure?: Failure };

/**
 * The message (docs/errors.md) of a failed read for a panel row or action: the rate-limit message as it is, otherwise
 * the sentence of the read as its reason. The "Try again." of `TRACES_SLOW` is the message's next step.
 */
export function panelReadFailure(read: { message: string; failure?: Failure }, changed: Changed = { outcome: 'nothing' }): Failure {
  if (read.failure) return withChanged(read.failure, changed);
  return read.message === TRACES_SLOW ? langfuseUnreadable(changed, TOO_SLOW, 'Try again.') : langfuseUnreadable(changed, read.message);
}

/**
 * Runs `work` with the reader and waits at most `timeoutMs` (20 seconds, retry waits included). No reader and a reader
 * that throws (unreachable, a rejected key) give `TRACES_UNREADABLE`, the time limit `TRACES_SLOW`, and Langfuse's rate
 * limit the sentence of `rateLimitMessage`: never the error.
 */
export function readQuietly<T>(reader: LangfuseReader | undefined, work: (reader: LangfuseReader) => Promise<T>, timeoutMs = TRACE_READ_TIMEOUT_MS): Promise<QuietRead<T>> {
  return quietly(reader, (r) => within(work(r), timeoutMs));
}

/** As `readQuietly`, for a `work` that keeps its own time limit: a list whose costs stop at it while its rows are kept. */
async function quietly<T>(reader: LangfuseReader | undefined, work: (reader: LangfuseReader) => Promise<T>): Promise<QuietRead<T>> {
  if (!reader) return { ok: false, message: TRACES_UNREADABLE };
  try {
    return { ok: true, value: await work(reader) };
  } catch (error) {
    // The library's text goes to the server log only; a time or rate limit has no more to say.
    if (!(error instanceof RateLimited) && !(error instanceof TimedOut)) logDetail('langfuse', readerFailure(reader, error));
    return { ok: false, message: traceReadError(error), ...(error instanceof RateLimited ? { failure: rateLimitFailure(error.retryAfterSeconds) } : {}) };
  }
}

/** The reads of the Spec panel's Traces section and of the Langfuse panel. None throws. */
export interface TraceReads {
  /** The rows of an issue, newest first, at most 20; with `cost`, their costs too. */
  rows(issue: number, cost?: boolean): Promise<QuietRead<TraceList<IssueTraceRow>>>;
  /** The tree text of `langfuse show` for one trace; undefined when there is no such trace. */
  tree(traceId: string): Promise<QuietRead<string | undefined>>;
  /** The nodes of the trace panel's `Tree` for one trace, and the ids that start open; undefined when there is no such trace. */
  nodes(traceId: string): Promise<QuietRead<{ nodes: TreeNode[]; expanded: string[] } | undefined>>;
  /** The rows of `langfuse traces` with these filters, newest first, at most 20, each with its page: the Langfuse panel's search; with `cost`, their costs too. */
  traces(filters: TraceFilters, cost?: boolean): Promise<QuietRead<TraceList<IssueTraceRow>>>;
  /** The pages of `langfuse web` for the Langfuse panel: the traces page, then the run's and the issue's session when given. */
  links(options: { issue?: number; run?: string }): Promise<QuietRead<PanelLink[]>>;
  /** Another Langfuse call of a panel (the prompt status, the push), under the same time limit and the same one sentence. */
  call<T>(work: () => Promise<T>): Promise<QuietRead<T>>;
}

/** A link of the Langfuse panel: a fixed label and the page `webCommand` gives. */
export type PanelLink = { label: string; url: string };

/** The pages of the Langfuse panel's Links section, from `webCommand`; throws a fixed error when one cannot be built. */
async function panelLinks(reader: LangfuseReader, repo: string, options: { issue?: number; run?: string }): Promise<PanelLink[]> {
  const pages: Array<{ label: string; web: WebOptions }> = [{ label: 'Open Langfuse', web: {} }];
  if (options.run !== undefined) pages.push({ label: 'Open the run', web: { run: options.run } });
  if (options.issue !== undefined) pages.push({ label: `Open the session of issue #${options.issue}`, web: { issue: options.issue } });
  return Promise.all(
    pages.map(async (page) => {
      const result = await webCommand(reader, repo, page.web);
      // The text of a failure may quote the error: only the fixed sentence of the panel is shown.
      if (result.code !== 0 || result.url === undefined) throw new Error('The page could not be built.');
      return { label: page.label, url: result.url };
    }),
  );
}

/**
 * The Spec panel's reads over `reader` (undefined when Langfuse is off), from the same functions as the commands.
 * `content` is the content mode the traces are sent with: the trace panel shows inputs and outputs only under `full`.
 * Each read waits at most `timeoutMs`, 20 seconds unless given. The server passes the one reader of the process, so
 * that the costs it keeps serve every read.
 */
export function panelReads(reader: LangfuseReader | undefined, repo: () => string, timeoutMs = TRACE_READ_TIMEOUT_MS, content: ContentMode = DEFAULT_CONTENT_MODE): TraceReads {
  return {
    // A list keeps the time limit itself, so that its costs stop at it and its rows are still shown.
    rows: (issue, cost = false) => quietly(reader, (r) => issueTraceRows(r, repo(), issue, { cost, timeoutMs })),
    tree: (traceId) => readQuietly(reader, (r) => traceTreeText(r, traceId), timeoutMs),
    nodes: (traceId) => readQuietly(reader, (r) => traceTreeNodes(r, traceId, content), timeoutMs),
    traces: (filters, cost = false) => quietly(reader, (r) => linkedTraceRows(r, repo(), { ...filters, limit: DEFAULT_TRACE_LIMIT }, { cost, timeoutMs })),
    links: (options) => readQuietly(reader, (r) => panelLinks(r, repo(), options), timeoutMs),
    call: <T>(work: () => Promise<T>) => readQuietly(reader, () => work(), timeoutMs),
  };
}

/** `agent-mut langfuse web`: the page of an issue's session, a trace, a run's session, or every trace. */
export function webCommand(reader: LangfuseReader | undefined, repo: string, options: WebOptions): Promise<CommandResult> {
  return withReader(reader, async (r) => {
    const project = { baseUrl: r.baseUrl, projectId: await r.projectId() };
    const url =
      options.trace !== undefined
        ? traceUrl(project, options.trace)
        : options.issue !== undefined
          ? sessionUrl(project, issueSession(repo, options.issue))
          : options.run !== undefined
            ? runUrl(project, options.run)
            : tracesUrl(project);
    return { code: 0, text: url, url };
  });
}
