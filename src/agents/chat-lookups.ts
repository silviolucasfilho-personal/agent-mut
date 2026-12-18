// chat-lookups: what the chat may read before it answers. Each kind is a read-only reader over the local store,
// kept in `READERS`, so that a later kind is one more entry. A lookup of an unknown kind, an id that names nothing
// or a read that throws gives "not found"; agent-mut does the reading, the model only names what it wants.

import { effectiveBudgets } from '../core/flow.ts';
import { waitingFor } from '../core/select.ts';
import type { Spec, Store } from '../core/store.ts';
import { effectiveGuardrails } from '../guardrails/check.ts';
import { DEFAULT_HARNESS } from './harness.ts';

export const MAX_LOOKUPS = 6;
export const SPEC_BODY_LIMIT = 20_000;
export const COMMENT_COUNT = 30;
export const COMMENT_LIMIT = 2_000;
export const ACTIVITY_LINES = 200;
export const INSTRUCTIONS_LIMIT = 4_000;
export const NOT_FOUND = 'not found';

/** What the model asks to read: a kind of `READERS` and an id whose meaning depends on the kind. */
export interface Lookup {
  kind: string;
  id: string;
}

/** A read lookup: `label` names it in the `read` line, `text` is its result as JSON text, or "not found". */
export type LookupResult = { found: true; label: string; text: string } | { found: false; label: string; text: typeof NOT_FOUND };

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
]);

/** The kinds the chat can read, for the system prompt. */
export const LOOKUP_KINDS = [...READERS.keys()];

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

/** The results read so far, in order, one JSON line each, inside `<lookups>`; a closing tag in a result cannot end the block. */
export function renderLookupsBlock(results: LookupResult[]): string {
  const lines = results.map((result) => `{"lookup":${JSON.stringify(result.label)},"result":${result.found ? result.text : JSON.stringify(result.text)}}`);
  return `<lookups>\n${lines.join('\n').replace(/<\/(lookups)>/gi, '<\\/$1>')}\n</lookups>`;
}
