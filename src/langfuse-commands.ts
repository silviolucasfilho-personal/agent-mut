// `agent-mut langfuse traces | show | web`: what Langfuse recorded, read back through a `LangfuseReader`. Each command
// formats what the reader gives and never touches the network itself. Langfuse off (no reader) or a failing reader
// ends a command with exit code 1 and one sentence. The Traces section of the Spec panel reads through the same
// functions (`issueTraceRows`, `traceTreeText`), wrapped by `panelReads` so that a failure is one fixed sentence, and
// so do the `list_traces` and `get_trace` tools of an agent (`agents/trace-tools.ts`).

import { PROMPT_TIMEOUT_MS } from './langfuse.ts';
import { readerFailure } from './langfuse-read.ts';
import type { LangfuseReader, Observation, RootQuery } from './langfuse-read.ts';
import { runUrl, sessionUrl, traceUrl, tracesUrl } from './langfuse-links.ts';
import { traceSession } from './trace-step.ts';

/** What a command prints, and its exit code: stdout when the code is 0, stderr otherwise. */
export interface CommandResult {
  code: number;
  text: string;
  /** The page `web` links to, for `--open`. */
  url?: string;
}

export const DEFAULT_TRACE_LIMIT = 20;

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

/** Runs `work` with the reader; no reader, or a reader that throws, is exit code 1 and one sentence. */
async function withReader(reader: LangfuseReader | undefined, work: (reader: LangfuseReader) => Promise<CommandResult>): Promise<CommandResult> {
  if (!reader) return { code: 1, text: LANGFUSE_OFF };
  try {
    return await work(reader);
  } catch (error) {
    return { code: 1, text: `Langfuse could not be reached (${readerFailure(reader, error)}).` };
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

/** The cost of a trace: the sum over its observations, undefined when none has one. */
function traceCost(observations: Observation[]): number | undefined {
  const costs = observations.map((o) => o.cost).filter((cost): cost is number => cost !== undefined);
  return costs.length === 0 ? undefined : costs.reduce((sum, cost) => sum + cost, 0);
}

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
  cost: string;
}

/** A row of an issue's traces in the Spec panel: a `TraceRow` with the trace's page in Langfuse. */
export interface IssueTraceRow extends TraceRow {
  url: string;
}

/** The traces that match, newest first, at most `filters.limit` (20 by default): what `langfuse traces` prints, as data. */
export async function traceRows(reader: LangfuseReader, repo: string, filters: TraceFilters): Promise<TraceRow[]> {
  const limit = filters.limit ?? DEFAULT_TRACE_LIMIT;
  const roots = (await reader.roots(rootQuery(repo, filters, limit))).sort(newestFirst).slice(0, limit);
  // A step's cost is on its generations, below the root.
  const costs = await Promise.all(roots.map(async (root) => traceCost(await reader.observations(root.traceId))));
  return roots.map((root, index) => ({
    traceId: root.traceId,
    time: timeOf(root.startTime),
    step: root.metadata.step ?? root.name,
    issue: root.metadata.issue ? `#${root.metadata.issue}` : (root.metadata.card ?? '-'),
    outcome: root.metadata.outcome ?? '-',
    duration: durationOf(root),
    cost: costText(costs[index]),
  }));
}

/** The traces of issue `issue`, as `langfuse traces --issue N` lists them (newest first, at most 20), each with its page in Langfuse. */
export async function issueTraceRows(reader: LangfuseReader, repo: string, issue: number): Promise<IssueTraceRow[]> {
  const [rows, projectId] = await Promise.all([traceRows(reader, repo, { issue }), reader.projectId()]);
  const project = { baseUrl: reader.baseUrl, projectId };
  return rows.map((row) => ({ ...row, url: traceUrl(project, row.traceId) }));
}

/** The rows as `langfuse traces` prints them: a table with a header, or one sentence when there are none. */
export function traceRowsText(rows: TraceRow[]): string {
  if (rows.length === 0) return 'No traces match.';
  const cells = rows.map((row) => [row.time, row.step, row.issue, row.outcome, row.duration, row.cost, row.traceId]);
  return table([['TIME (UTC)', 'STEP', 'ISSUE', 'OUTCOME', 'DURATION', 'COST', 'TRACE'], ...cells]);
}

/** `agent-mut langfuse traces`: the traces that match, newest first, at most `limit` (20 by default). */
export function tracesCommand(reader: LangfuseReader | undefined, repo: string, filters: TraceFilters): Promise<CommandResult> {
  return withReader(reader, async (r) => ({ code: 0, text: traceRowsText(await traceRows(r, repo, filters)) }));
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
  });
}

/** What `show` says of a trace id that Langfuse does not know. */
export const noSuchTrace = (traceId: string): string => `There is no trace ${traceId} in Langfuse.`;

/** The text `langfuse show` prints for one trace: its id, then the observation tree. Undefined when there is no such trace. */
export async function traceTreeText(reader: LangfuseReader, traceId: string): Promise<string | undefined> {
  const observations = await reader.observations(traceId);
  if (observations.length === 0) return undefined;
  return `trace ${traceId}\n${observationTree(observations)}`;
}

/** What the Spec panel says when the traces cannot be read, whatever the cause: fixed, so that no key, URL or header of an error reaches the screen. */
export const TRACES_UNREADABLE = 'The traces could not be read: Langfuse is off, cannot be reached, or refused the keys.';

/** A read for the screen: the value, or the one sentence to show instead. */
export type QuietRead<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * Runs `work` with the reader and waits at most `timeoutMs` (5 seconds, as the other Langfuse calls). No reader, a
 * reader that throws (unreachable, a rejected key) and the time limit all give `TRACES_UNREADABLE`, never the error.
 */
export async function readQuietly<T>(reader: LangfuseReader | undefined, work: (reader: LangfuseReader) => Promise<T>, timeoutMs = PROMPT_TIMEOUT_MS): Promise<QuietRead<T>> {
  if (!reader) return { ok: false, message: TRACES_UNREADABLE };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Langfuse did not answer in time')), timeoutMs);
  });
  try {
    return { ok: true, value: await Promise.race([work(reader), late]) };
  } catch {
    return { ok: false, message: TRACES_UNREADABLE };
  } finally {
    clearTimeout(timer);
  }
}

/** The two reads of the Spec panel's Traces section. Neither throws. */
export interface TraceReads {
  /** The rows of an issue, newest first, at most 20. */
  rows(issue: number): Promise<QuietRead<IssueTraceRow[]>>;
  /** The tree text of `langfuse show` for one trace; undefined when there is no such trace. */
  tree(traceId: string): Promise<QuietRead<string | undefined>>;
}

/** The Spec panel's reads over `reader` (undefined when Langfuse is off), from the same functions as the commands. */
export function panelReads(reader: LangfuseReader | undefined, repo: () => string, timeoutMs = PROMPT_TIMEOUT_MS): TraceReads {
  return {
    rows: (issue) => readQuietly(reader, (r) => issueTraceRows(r, repo(), issue), timeoutMs),
    tree: (traceId) => readQuietly(reader, (r) => traceTreeText(r, traceId), timeoutMs),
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
