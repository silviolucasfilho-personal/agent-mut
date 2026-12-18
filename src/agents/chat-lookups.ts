// chat-lookups: what the chat may read before it answers. Each kind is a read-only reader over the local store,
// kept in `READERS`, so that a later kind is one more entry. A lookup of an unknown kind, an id that names nothing
// or a read that throws gives "not found"; agent-mut does the reading, the model only names what it wants.
// `traces` and `trace` read Langfuse instead, through the reader and the functions of `agent-mut langfuse traces |
// show` (`TRACE_READERS`), and only through `readQuietly`: whatever fails there is its fixed sentence, never an error.

import { effectiveBudgets } from '../core/flow.ts';
import { insightsJson } from '../core/insights.ts';
import { filterEntries } from '../core/ledger.ts';
import { waitingFor } from '../core/select.ts';
import type { Spec, Store } from '../core/store.ts';
import { effectiveGuardrails } from '../guardrails/check.ts';
import { TRACES_UNREADABLE, costNotReadLine, readQuietly, traceRows, traceTreeText } from '../langfuse-commands.ts';
import type { QuietRead } from '../langfuse-commands.ts';
import { TRACE_READ_TIMEOUT_MS } from '../langfuse-read.ts';
import type { LangfuseReader } from '../langfuse-read.ts';
import { DEFAULT_HARNESS } from './harness.ts';
import { renderReport, runReportData } from './run-report.ts';
import { cutTree } from './trace-tools.ts';

export const MAX_LOOKUPS = 6;
export const SPEC_BODY_LIMIT = 20_000;
export const COMMENT_COUNT = 30;
export const COMMENT_LIMIT = 2_000;
export const ACTIVITY_LINES = 200;
export const INSTRUCTIONS_LIMIT = 4_000;
export const NOT_FOUND = 'not found';
/** Most ledger entries a `steps` lookup gives. */
export const STEP_ROWS = 50;
/** The days of an `insights` lookup without an id. */
export const INSIGHT_DAYS = 7;
/** Most days an `insights` lookup covers. */
export const MAX_INSIGHT_DAYS = 365;
/** Longest trace id that is passed on. */
const MAX_TRACE_ID = 200;

/** What the model asks to read: a kind of `READERS` and an id whose meaning depends on the kind. */
export interface Lookup {
  kind: string;
  id: string;
}

/**
 * A read lookup: `label` names it in the `read` line, `text` is its result as JSON text, or the sentence that says why
 * there is none: "not found", or the fixed sentence of the Traces section when Langfuse cannot be read.
 */
export type LookupResult = { found: true; label: string; text: string } | { found: false; label: string; text: string };

/** A spec as the chat names it: `#12 "Login"`, or its id when it has no issue yet. */
export const nameOf = (spec: Spec): string => `${refOf(spec)} ${JSON.stringify(spec.title)}`;

/** `#12`, or the card id of a spec without an issue. */
const refOf = (spec: Spec): string => (spec.issue === undefined ? spec.id : `#${spec.issue}`);

/** The state of a spec as the chat shows it. */
export const specState = (store: Store, spec: Spec): string =>
  store.running.has(spec.id) ? 'agent working' : spec.humanNeeded !== undefined ? 'human needed' : spec.dirty ? 'not shared' : 'shared';

/** The text cut at `max` characters. */
const cut = (text: string, max: number): string => text.slice(0, max);

/** The spec an id names: a card id `s12`, or an issue number with or without `#`. Archived specs count too. */
function specOf(store: Store, id: string): Spec | undefined {
  const text = id.replace(/^#/, '');
  return /^\d+$/.test(text) ? store.specByIssue(Number(text)) : store.getSpec(text);
}

/** The issue number an id names, `92` or `#92`; undefined for anything else. */
const issueOf = (id: string): number | undefined => {
  const issue = /^#?\d+$/.test(id) ? Number(id.replace(/^#/, '')) : 0;
  return issue > 0 ? issue : undefined;
};

type Reader = (store: Store, id: string) => { label: string; value: unknown } | undefined;

const READERS = new Map<string, Reader>([
  [
    'spec',
    (store, id) => {
      const spec = specOf(store, id);
      if (!spec) return undefined;
      const flow = store.flow;
      const byId = new Map(store.allSpecs().map((other) => [other.id, other]));
      return {
        label: `spec ${refOf(spec)}`,
        value: {
          id: spec.id,
          issue: spec.issue ?? null,
          title: spec.title,
          column: flow.columns.find((column) => column.id === spec.column)?.title ?? spec.column,
          state: spec.archived ? 'archived' : specState(store, spec),
          body: cut(spec.body, SPEC_BODY_LIMIT),
          ...(spec.body.length > SPEC_BODY_LIMIT ? { bodyCut: `The body is cut at ${SPEC_BODY_LIMIT} of ${spec.body.length} characters.` } : {}),
          waitsFor: waitingFor(spec, store.specs(), flow).map((other) => (byId.has(other) ? nameOf(byId.get(other)!) : other)),
          usage: store.usage(spec.id),
          pullRequests: spec.pullRequests ?? [],
        },
      };
    },
  ],
  [
    'comments',
    (store, id) => {
      const spec = specOf(store, id);
      if (!spec) return undefined;
      const all = store.comments(spec.id);
      const comments = all.slice(-COMMENT_COUNT).map((comment) => ({
        author: comment.author,
        time: comment.createdAt,
        agent: comment.agent,
        body: cut(comment.body, COMMENT_LIMIT),
        ...(comment.body.length > COMMENT_LIMIT ? { bodyCut: true } : {}),
      }));
      return { label: `comments of ${refOf(spec)}`, value: { total: all.length, shown: comments.length, comments } };
    },
  ],
  [
    'activity',
    (store, id) => {
      const lines = store.activity().map((line) => `${line.time} ${line.agent}: ${line.message}`);
      const wanted = id.toLowerCase();
      const matching = wanted ? lines.filter((line) => line.toLowerCase().includes(wanted)) : lines;
      return { label: id ? `activity ${JSON.stringify(id)}` : 'activity', value: matching.slice(-ACTIVITY_LINES) };
    },
  ],
  [
    'run',
    (store, id) => {
      const run = id === 'last' ? store.runs().at(-1) : store.getRun(id);
      return run ? { label: `run ${id}`, value: run } : undefined;
    },
  ],
  [
    'agent',
    (store, id) => {
      const agent = store.getAgent(id);
      if (!agent) return undefined;
      return {
        label: `agent ${agent.name}`,
        value: {
          name: agent.name,
          description: agent.description,
          tools: agent.tools,
          harness: agent.harness ?? DEFAULT_HARNESS,
          model: agent.model ?? null,
          instructions: cut(agent.instructions, INSTRUCTIONS_LIMIT),
          ...(agent.instructions.length > INSTRUCTIONS_LIMIT ? { instructionsCut: true } : {}),
        },
      };
    },
  ],
  [
    'flow',
    (store) => {
      const flow = store.flow;
      return {
        label: 'flow',
        value: { name: flow.name, columns: flow.columns, rules: flow.rules ?? null, budgets: effectiveBudgets(flow), checks: flow.checks ?? null, guardrails: effectiveGuardrails(flow.guardrails) },
      };
    },
  ],
  [
    'steps',
    (store, id) => {
      // An id may be a card id, an issue number, an agent's name or a run id: an entry matches when any of them is equal.
      const issue = issueOf(id);
      const entries = store.steps();
      const matching = id ? entries.filter((e) => e.kind === 'step' && (e.spec === id || (issue !== undefined && e.issue === issue) || e.agent === id || e.run === id)) : entries;
      if (matching.length === 0) return undefined;
      return { label: id ? `steps ${id}` : 'steps', value: filterEntries(matching, { limit: STEP_ROWS }) };
    },
  ],
  [
    'insights',
    (store, id) => {
      // A whole number of days above 0; anything else names nothing. Over a year is refused too: the figures hold
      // one row per day, and a huge number would make the result (or the loop over the days) without end.
      const days = id === '' ? INSIGHT_DAYS : /^\d{1,4}$/.test(id) ? Number(id) : 0;
      if (days < 1 || days > MAX_INSIGHT_DAYS) return undefined;
      return { label: `insights ${days} days`, value: insightsJson(store.steps(), days, Date.now(), (issue) => store.specByIssue(issue)?.title) };
    },
  ],
  [
    'run-report',
    (store, id) => {
      const run = id === 'last' ? store.runs().at(-1) : store.getRun(id);
      return run ? { label: `run-report ${id}`, value: renderReport(runReportData(run, store.steps(), store.allSpecs(), store.flow)) } : undefined;
    },
  ],
]);

/** Where `traces` and `trace` read: Langfuse's reader (undefined when Langfuse is off) and the repository that names the sessions. */
export interface TraceSource {
  reader: LangfuseReader | undefined;
  repo: string;
  /** How long Langfuse may take: 20 seconds, as the other reads of traces. */
  timeoutMs?: number;
}

/**
 * The Langfuse kinds: undefined for an id that does not fit the kind, otherwise the read of `readQuietly` (called at
 * once, so that its time limit starts with the lookup), whose value is undefined when nothing was found.
 */
type TraceReader = (source: TraceSource, id: string) => Promise<QuietRead<unknown>> | undefined;

const TRACE_READERS = new Map<string, TraceReader>([
  [
    'traces',
    ({ reader, repo, timeoutMs = TRACE_READ_TIMEOUT_MS }, id) => {
      const issue = issueOf(id);
      if (issue === undefined) return undefined;
      // The rows of `agent-mut langfuse traces --issue N`: newest first, at most 20; with the line of the costs not read, when there are any.
      return readQuietly(reader, async (r) => {
        const { rows, costsMissing } = await traceRows(r, repo, { issue });
        if (rows.length === 0) return undefined;
        const note = costNotReadLine(costsMissing, rows.length);
        return note ? { rows, note } : rows;
      }, timeoutMs);
    },
  ],
  [
    'trace',
    ({ reader, timeoutMs = TRACE_READ_TIMEOUT_MS }, id) => {
      if (!id) return undefined;
      // The tree of `agent-mut langfuse show --trace`, cut at 20,000 characters with a `… cut` line.
      return readQuietly(reader, async (r) => {
        const tree = await traceTreeText(r, id.slice(0, MAX_TRACE_ID));
        return tree === undefined ? undefined : cutTree(tree);
      }, timeoutMs);
    },
  ],
]);

/** The kinds the chat can read, for the system prompt. */
export const LOOKUP_KINDS = [...READERS.keys(), ...TRACE_READERS.keys()];

/** The lookups of an answer: the first `MAX_LOOKUPS`, the others dropped without notice. Anything that is not a lookup counts as an unknown one. */
export function lookupsOf(answer: unknown): Lookup[] {
  const asked = answer !== null && typeof answer === 'object' ? (answer as { lookups?: unknown }).lookups : undefined;
  if (!Array.isArray(asked)) return [];
  return asked.slice(0, MAX_LOOKUPS).map((item: unknown) => {
    const lookup = (item !== null && typeof item === 'object' ? item : {}) as { kind?: unknown; id?: unknown };
    const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');
    return { kind: text(lookup.kind), id: text(lookup.id) };
  });
}

/** Reads one lookup from the store. Never throws: what cannot be read is "not found". */
export function readLookup(store: Store, lookup: Lookup): LookupResult {
  const id = lookup.id.trim();
  try {
    const read = READERS.get(lookup.kind)?.(store, id);
    if (read) return { found: true, label: read.label, text: JSON.stringify(read.value) };
  } catch {
    // A failing read counts as "not found", so that one failure does not end the answer.
  }
  return { found: false, label: id ? `${lookup.kind} ${id}` : lookup.kind, text: NOT_FOUND };
}

/**
 * Reads one lookup of the chat: `traces` and `trace` from Langfuse through `traces`, waiting at most 20 seconds, the
 * other kinds from the store. Never throws. When Langfuse is off, cannot be reached, is too slow or refuses the keys,
 * the result is the fixed sentence of the Traces section, and when it limits reads the rate-limit message: no key and
 * no error text reaches the model.
 */
export async function readChatLookup(store: Store, lookup: Lookup, traces: TraceSource): Promise<LookupResult> {
  const read = TRACE_READERS.get(lookup.kind);
  if (!read) return readLookup(store, lookup);
  const id = lookup.id.trim();
  const label = id ? `${lookup.kind} ${id}` : lookup.kind;
  try {
    const pending = read(traces, id);
    if (pending) {
      const result = await pending;
      if (!result.ok) return { found: false, label, text: result.message };
      if (result.value !== undefined) return { found: true, label, text: JSON.stringify(result.value) };
    }
  } catch {
    return { found: false, label, text: TRACES_UNREADABLE };
  }
  return { found: false, label, text: NOT_FOUND };
}

/** The results read so far, in order, one JSON line each, inside `<lookups>`; a closing tag in a result cannot end the block. */
export function renderLookupsBlock(results: LookupResult[]): string {
  const lines = results.map((result) => `{"lookup":${JSON.stringify(result.label)},"result":${result.found ? result.text : JSON.stringify(result.text)}}`);
  return `<lookups>\n${lines.join('\n').replace(/<\/(lookups)>/gi, '<\\/$1>')}\n</lookups>`;
}
