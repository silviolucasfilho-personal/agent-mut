// The step ledger: `.agent-mut/steps.jsonl`, one JSON object per line, appended on this machine.
// One `step` line per finished step of a column agent, one `call` line per model call outside a step, and `usage` lines
// for budget use outside a step.
// Only names, ids, numbers, outcomes and reasons go in, never the text of a spec, a prompt or an answer.
// A step line with `outbox` is also posted on the spec's issue (see `github/outbox.ts`); its line is never rewritten.
// The posted steps of every workspace are read back into a cache (see `github/step-cache.ts`) and merged with the ledger.

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LlmMeta } from '../agents/llm.ts';
import type { Outcome } from '../trace-step.ts';
import { cutText } from './local-paths.ts';

export const LEDGER_FILE = 'steps.jsonl';

/** The tokens of a step or a call, summed over its model calls; a part the harness never reported is left out. */
export interface LedgerTokens {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** One finished step of a column agent. `time` is its start and `ended` its end, ISO 8601 UTC. */
export interface StepEntry {
  kind: 'step';
  /** Unique id of the record; a line written before ids has none (see `recordIds`). */
  id?: string;
  /** The record is to be posted on GitHub. A line without it is old history, which is never posted on its own. */
  outbox?: true;
  time: string;
  ended: string;
  seconds: number;
  spec: string;
  issue?: number;
  title: string;
  column: string;
  agent: string;
  harness: string;
  model?: string;
  /** Set for a step of an external worker (a harness session): its peer on the bus and its machine. */
  peer?: string;
  host?: string;
  /** Set for a delegated task, which is no step of a column: its id. */
  delegated?: string;
  /** For a task without a spec: the issue its record is posted on. */
  postOn?: number;
  run?: string;
  attempt: number;
  outcome: Outcome;
  /** Why a step did not end `done`, `approved` or `merged`, cut at 500 characters. */
  reason?: string;
  modelCalls: number;
  tokens?: LedgerTokens;
  /** In the unit the harness reports (USD). */
  cost?: number;
  traceId?: string;
  branch?: string;
  pullRequest?: number;
  /** Set for the step of a critic: `column` is the column it criticized, `agent` the critic. */
  role?: 'critic';
  verdict?: 'pass' | 'changes';
  /** The number of findings of a critic's answer. */
  findings?: number;
  /** What the step counted against the spec budget; a line written before this has none. */
  used?: Used;
  /** The step was a clean one: the count of attempts starts again after it. */
  clean?: true;
  /** The limit that stopped the spec during this step. */
  stopped?: string;
}

/** What is counted against the spec budget. */
export interface Used {
  modelRuns: number;
  attempts: number;
  seconds: number;
}

/**
 * Budget use outside a step, such as the stop of a step that never started, or (`reset`) the point where a person resumed
 * a stopped spec and its count started again. It counts for the budgets only: it is no step, and no view lists it.
 */
export interface UsageEntry {
  kind: 'usage';
  id: string;
  outbox?: true;
  time: string;
  ended: string;
  seconds: number;
  spec: string;
  issue?: number;
  /** The run during which it was written: with no spec issue, the record is posted on that run's issue. */
  run?: string;
  agent: string;
  outcome: 'done';
  used: Used;
  stopped?: string;
  reset?: true;
}

/** One model call outside a step: the Ask box, the chat, an agent draft, an action on an agent's screen. */
export interface CallEntry {
  kind: 'call';
  time: string;
  seconds: number;
  name: string;
  harness: string;
  model?: string;
  outcome: 'done' | 'failed';
  tokens?: LedgerTokens;
  cost?: number;
}

export type LedgerEntry = StepEntry | CallEntry;

/** A line of the ledger: what the views list, and the usage records that only the budgets read. */
export type Recorded = LedgerEntry | UsageEntry;

/** The cache of the step comments read from GitHub: `.agent-mut/steps-remote.json`. It can be read again at any time. */
export const REMOTE_FILE = 'steps-remote.json';

export interface RemoteSteps {
  /** The repository the records were read from: another one starts a new cache. */
  repo?: string;
  /** Where the next read starts, and the ETag of that query. */
  since?: string;
  etag?: string;
  /** The record of each step comment, by the comment's id. */
  records: Record<string, StepEntry | UsageEntry>;
}

/** What `agent-mut steps` selects; every filter that is set must match. */
export interface LedgerFilter {
  issue?: number;
  card?: string;
  agent?: string;
  run?: string;
  outcome?: string;
  /** At most this many entries; 20 by default. */
  limit?: number;
}

export const DEFAULT_LIMIT = 20;
const MAX_REASON = 500;

export const ledgerPath = (projectDir: string): string => join(projectDir, '.agent-mut', LEDGER_FILE);

/** JSON with the keys of every object sorted, so that the same record reads the same however it was written. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
    .join(',')}}`;
}

/** An id derived from the content of an old record, step or run: a copy of it gets the same one. */
export const contentId = (value: unknown): string => `old-${createHash('sha256').update(canonical(value)).digest('hex').slice(0, 24)}`;

/**
 * The id of a record, the same for every reader and writer: the one written with it, or for an old record one derived
 * from its fields and `occurrence`, the number of identical records before it. Nothing of this machine goes into it.
 */
export function recordId(entry: Recorded, occurrence = 0): string {
  if (entry.kind !== 'call' && entry.id !== undefined) return entry.id;
  return `${contentId(entry)}-${occurrence}`;
}

/** `recordId` of every entry of a ledger, in its order: identical old records get different ids. */
export function recordIds(entries: Recorded[]): string[] {
  const seen = new Map<string, number>();
  return entries.map((entry) => {
    const first = recordId(entry);
    const occurrence = seen.get(first) ?? 0;
    seen.set(first, occurrence + 1);
    return recordId(entry, occurrence);
  });
}

/** A duration in milliseconds as seconds, rounded to one decimal. */
export const roundSeconds = (ms: number): number => Math.round(Math.max(0, ms) / 100) / 10;

/** A reason cut at 500 characters, or before a local path the cut falls inside: it is posted in the step's record. */
export const cutReason = (reason: string): string => cutText(reason, MAX_REASON);

/**
 * The ledger of this machine (`local`, with the `ids` of `recordIds`) and the records read from GitHub, each id once:
 * a local record wins over its comment. A remote record names the card of the machine that made it, so it gets the
 * card this workspace has for its issue (`#12` when it has none). A flagged local record of a spec that was shared
 * after the step gets the issue it is posted on, as the other workspaces see it.
 */
export function mergeSteps(
  local: Recorded[],
  ids: string[],
  remote: Array<StepEntry | UsageEntry>,
  cards: { issueOf: (card: string) => number | undefined; cardOf: (issue: number) => string | undefined },
): Recorded[] {
  const merged = local.map((entry) => {
    if (entry.kind === 'call' || !entry.outbox || entry.issue !== undefined) return entry;
    const issue = cards.issueOf(entry.spec);
    return issue === undefined ? entry : { ...entry, issue };
  });
  const seen = new Set(ids);
  for (const record of remote) {
    if (record.id === undefined || seen.has(record.id)) continue;
    seen.add(record.id);
    merged.push(record.issue === undefined ? record : { ...record, spec: cards.cardOf(record.issue) ?? `#${record.issue}` });
  }
  return merged;
}

/** Whether a parsed line has the shape of an entry: the fields the filters and the table read. */
export function isEntry(value: unknown): value is Recorded {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  if (typeof e.time !== 'string' || typeof e.seconds !== 'number' || typeof e.outcome !== 'string') return false;
  if (e.kind === 'step') return typeof e.spec === 'string' && typeof e.agent === 'string' && typeof e.modelCalls === 'number';
  if (e.kind === 'usage') return typeof e.spec === 'string' && typeof e.ended === 'string' && e.used !== null && typeof e.used === 'object';
  return e.kind === 'call' && typeof e.name === 'string';
}

/** The entries of the file's text; a line that is not a valid entry is skipped and counted. */
export function parseLedger(text: string): { entries: Recorded[]; skipped: number } {
  const entries: Recorded[] = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (isEntry(value)) entries.push(value);
    else skipped++;
  }
  return { entries, skipped };
}

/** Reads the ledger file; a missing (or unreadable) file is an empty ledger. */
export function readLedgerFile(path: string): { entries: Recorded[]; skipped: number } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { entries: [], skipped: 0 };
  }
  return parseLedger(text);
}

/** Appends one line; the directory is made when it is missing. Throws when the file cannot be written. */
export function appendLedgerLine(path: string, entry: Recorded): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

/** An issue number or a limit as `agent-mut steps` takes it: a whole number above 0, with or without `#`. Throws otherwise. */
export function parseWhole(value: string, name: string): number {
  const parsed = Number(value.replace(/^#/, ''));
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a whole number above 0, not "${value}".`);
  return parsed;
}

/** A spec as `--issue` and `--card` take it: `121` or `#121` is an issue, `s62` a card. Empty is no spec; anything else is undefined. */
export function parseSpecRef(text: string): Pick<LedgerFilter, 'issue' | 'card'> | undefined {
  const value = text.trim();
  if (!value) return {};
  if (/^s\d+$/.test(value)) return { card: value };
  try {
    return { issue: parseWhole(value, 'issue') };
  } catch {
    return undefined;
  }
}

/** The entries that match every filter, newest first, at most `limit`. A filter leaves out the `call` lines: they have no issue, card, agent or run. */
export function filterEntries(entries: LedgerEntry[], filter: LedgerFilter = {}): LedgerEntry[] {
  const stepsOnly = filter.issue !== undefined || filter.card !== undefined || filter.agent !== undefined || filter.run !== undefined || filter.outcome !== undefined;
  const matched = entries.filter((e) => {
    if (e.kind !== 'step') return !stepsOnly;
    return (
      (filter.issue === undefined || e.issue === filter.issue) &&
      (filter.card === undefined || e.spec === filter.card) &&
      (filter.agent === undefined || e.agent === filter.agent) &&
      (filter.run === undefined || e.run === filter.run) &&
      (filter.outcome === undefined || e.outcome === filter.outcome)
    );
  });
  // Reversed first, so that of two entries with the same time the one appended later comes first (the sort is stable).
  return matched
    .reverse()
    .sort((a, b) => b.time.localeCompare(a.time))
    .slice(0, filter.limit ?? DEFAULT_LIMIT);
}

/** The entries as a table: time, agent (the call's name for a call), issue, outcome, duration, model calls, tokens in/out, cost. */
export function formatEntries(entries: LedgerEntry[]): string {
  if (entries.length === 0) return 'No steps recorded.';
  const number = (value: unknown): string => (typeof value === 'number' ? String(value) : '-');
  const rows = [
    ['time', 'agent', 'issue', 'outcome', 'duration', 'calls', 'tokens in/out', 'cost'],
    ...entries.map((e) => [
      e.time.slice(0, 19).replace('T', ' '),
      e.kind === 'step' ? e.agent : e.name,
      e.kind === 'step' ? (e.issue !== undefined ? `#${e.issue}` : e.spec) : '-',
      e.outcome,
      `${e.seconds.toFixed(1)}s`,
      e.kind === 'step' ? String(e.modelCalls) : '1',
      e.tokens ? `${number(e.tokens.input)}/${number(e.tokens.output)}` : '-',
      typeof e.cost === 'number' ? `$${e.cost.toFixed(4)}` : '-',
    ]),
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd()).join('\n');
}

/** Sums what the harness reported over the model calls of a step: each `add` is one call, with what it reported (maybe nothing). */
export class UsageSum {
  private calls = 0;
  private readonly tokens: LedgerTokens = {};
  private cost: number | undefined;

  add(meta: LlmMeta = {}): void {
    this.calls++;
    const parts: Array<[keyof LedgerTokens, number | undefined]> = [
      ['input', meta.usage?.input],
      ['output', meta.usage?.output],
      ['cacheRead', meta.usage?.cache_read_input_tokens],
      ['cacheWrite', meta.usage?.cache_creation_input_tokens],
    ];
    for (const [key, value] of parts) if (typeof value === 'number') this.tokens[key] = (this.tokens[key] ?? 0) + value;
    if (typeof meta.cost === 'number') this.cost = (this.cost ?? 0) + meta.cost;
  }

  /** The number of calls, and the tokens and cost when any call reported them. */
  result(): { modelCalls: number; tokens?: LedgerTokens; cost?: number } {
    return {
      modelCalls: this.calls,
      ...(Object.keys(this.tokens).length > 0 ? { tokens: { ...this.tokens } } : {}),
      ...(this.cost !== undefined ? { cost: this.cost } : {}),
    };
  }
}
