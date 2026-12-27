// The Langfuse tools of an agent that was granted `traces`: `list_traces` and `get_trace`, as agent-mut runs them
// for its API loop and, through `trace-bridge.ts`, for a harness CLI.
// One duty: reading traces back, through the same `LangfuseReader` and the same functions as `agent-mut langfuse
// traces | show`; there is no second client, parser or tree here. Read-only: nothing is written to Langfuse. Every
// failure (Langfuse off, unreachable, a rejected key, the 20 second limit, the rate limit) is a fixed sentence of
// `readQuietly`, so no key, URL or error text reaches the model. Each call is a `tool` observation of the step's trace.

import type { StepRecorder } from '../langfuse.ts';
import { COSTS_NOT_READ, TRACES_UNREADABLE, noSuchTrace, readQuietly, traceRows, traceRowsText, traceTreeText } from '../langfuse-commands.ts';
import type { TraceFilters } from '../langfuse-commands.ts';
import { TRACE_READ_TIMEOUT_MS } from '../langfuse-read.ts';
import type { LangfuseReader } from '../langfuse-read.ts';
import { outcomeLevel, tracedPart } from '../trace-step.ts';
import type { TracePart } from '../trace-step.ts';
import type { FileTool, ToolResult } from './api-tools.ts';
import { DEFAULT_TRACE_LIMIT, MAX_TRACE_ROWS, MAX_TREE_TEXT, TRACE_TOOLS, UNTRUSTED_NOTE } from './trace-definitions.ts';

export { MAX_TRACE_ROWS, MAX_TREE_TEXT, UNTRUSTED_NOTE };

/** Longest filter or trace id that is passed on. */
const MAX_INPUT = 200;

const TEXT_FILTERS = ['card', 'step', 'run', 'outcome', 'actor'] as const;
const LIST_KEYS = ['issue', ...TEXT_FILTERS, 'limit'];

const PARTS: Record<string, TracePart> = { list_traces: 'list-traces', get_trace: 'get-trace' };

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The tree text, cut to `max` characters with a visible `… cut` line. */
export function cutTree(text: string, max = MAX_TREE_TEXT): string {
  return text.length > max ? `${text.slice(0, max)}\n… cut: ${text.length - max} more characters were left out` : text;
}

/** The filters of a `list_traces` call (limit 20 by default, at most 50), or what is wrong with the input. */
function filtersOf(input: unknown): TraceFilters | string {
  if (!isPlain(input)) return 'the input must be an object';
  for (const key of Object.keys(input)) if (!LIST_KEYS.includes(key)) return `unknown property "${key.slice(0, 40)}"`;
  const filters: TraceFilters = {};
  if (input.issue !== undefined && input.issue !== null) {
    if (typeof input.issue !== 'number' || !Number.isInteger(input.issue) || input.issue < 1) return '"issue" must be a positive integer';
    filters.issue = input.issue;
  }
  for (const key of TEXT_FILTERS) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return `"${key}" must be a string`;
    const text = value.trim().slice(0, MAX_INPUT);
    if (text) filters[key] = text;
  }
  const limit = input.limit;
  if (limit !== undefined && limit !== null && (typeof limit !== 'number' || !Number.isInteger(limit))) return '"limit" must be an integer';
  filters.limit = typeof limit === 'number' ? Math.min(MAX_TRACE_ROWS, Math.max(1, limit)) : DEFAULT_TRACE_LIMIT;
  return filters;
}

/** The trace id of a `get_trace` call, or what is wrong with the input. */
function traceIdOf(input: unknown): { id: string } | string {
  if (!isPlain(input)) return 'the input must be an object';
  for (const key of Object.keys(input)) if (key !== 'trace') return `unknown property "${key.slice(0, 40)}"`;
  if (typeof input.trace !== 'string' || !input.trace.trim()) return '"trace" must be a trace id';
  return { id: input.trace.trim().slice(0, MAX_INPUT) };
}

export interface TraceTools {
  tools: FileTool[];
  /** Whether `name` is one of these tools. */
  has(name: string): boolean;
  /** Runs one call; it never throws and waits at most the time limit for Langfuse. */
  execute(name: string, input: unknown): Promise<ToolResult>;
}

/**
 * The two tools over `reader` (undefined when Langfuse is off: every call then answers the fixed sentence) for the
 * repository `repo` (`<owner>/<repo>`, which names the sessions). Each call is recorded below `recorder`, when there is one.
 */
export function createTraceTools(reader: LangfuseReader | undefined, repo: string, recorder?: Pick<StepRecorder, 'step'>, timeoutMs = TRACE_READ_TIMEOUT_MS): TraceTools {
  const unreadable: ToolResult = { text: TRACES_UNREADABLE, isError: true };

  const run = async (name: string, input: unknown): Promise<ToolResult> => {
    if (name === 'list_traces') {
      const filters = filtersOf(input);
      if (typeof filters === 'string') return { text: `invalid input: ${filters}`, isError: true };
      // The list only, one request: the costs are not read, and the result says so once.
      const read = await readQuietly(reader, (r) => traceRows(r, repo, filters), timeoutMs);
      if (!read.ok) return { text: read.message, isError: true };
      const text = traceRowsText(read.value.rows);
      return { text: read.value.rows.length === 0 ? text : `${text}\n${COSTS_NOT_READ}`, isError: false };
    }
    const trace = traceIdOf(input);
    if (typeof trace === 'string') return { text: `invalid input: ${trace}`, isError: true };
    const read = await readQuietly(reader, (r) => traceTreeText(r, trace.id), timeoutMs);
    if (!read.ok) return { text: read.message, isError: true };
    return read.value === undefined ? { text: noSuchTrace(trace.id), isError: true } : { text: cutTree(read.value), isError: false };
  };

  return {
    tools: TRACE_TOOLS,
    has: (name) => Object.hasOwn(PARTS, name),
    async execute(name, input) {
      if (!Object.hasOwn(PARTS, name)) return { text: `unknown tool ${name}`, isError: true };
      // The result is the output of the observation, so the content mode `metadata` leaves it out like any other content.
      return tracedPart(
        recorder,
        PARTS[name]!,
        { input },
        async () => {
          try {
            return await run(name, input);
          } catch {
            return unreadable;
          }
        },
        (result) => ({ output: result.text, metadata: { outcome: result.isError ? 'failed' : 'done' }, ...(result.isError ? outcomeLevel('failed', result.text.slice(0, 300)) : {}) }),
      );
    },
  };
}
