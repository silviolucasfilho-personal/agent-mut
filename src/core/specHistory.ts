// The history of a spec: the steps the step ledger holds for it, as the Spec panel's History section, the answer
// form and `agent-mut render --spec` show them. Pure: one view model, then its totals line and its Markdown, so that
// the panel and the command line show the same rows.

import { filterEntries } from './ledger.ts';
import type { LedgerEntry, StepEntry } from './ledger.ts';
import { formatCost, formatDuration, formatTokens } from './format.ts';

/** The newest steps the history shows; the totals count them all. */
export const HISTORY_LIMIT = 20;
/** A reason longer than this is cut, with `…`. */
export const HISTORY_REASON = 200;
/** What the history says when the ledger holds no entry at all: the spec may have been worked on before the ledger existed. */
export const HISTORY_LEDGER_EMPTY = 'No step of this spec was recorded yet. Steps are recorded from the first start of a workspace that has the step ledger.';
/** What the history says when the ledger has entries, none of them of this spec. */
export const HISTORY_EMPTY = 'No step of this spec was recorded.';
/** What a field a ledger line does not have shows. */
export const MISSING = '–';

/** How an outcome reads: `ok` ended well, `warn` and `error` did not, `''` is an outcome this version does not know. */
export type OutcomeTone = 'ok' | 'warn' | 'error' | '';

const TONES: Record<string, OutcomeTone> = {
  done: 'ok',
  approved: 'ok',
  merged: 'ok',
  blocked: 'warn',
  'human-needed': 'warn',
  rejected: 'warn',
  'budget-stopped': 'warn',
  failed: 'error',
};

export const outcomeTone = (outcome: string): OutcomeTone => (Object.hasOwn(TONES, outcome) ? TONES[outcome]! : '');

/** One step, every field already written as text; a field the line does not have is `–`. */
export interface HistoryRow {
  /** `2026-01-01 10:00:05`, in UTC, as the Traces section writes it. */
  time: string;
  agent: string;
  column: string;
  outcome: string;
  tone: OutcomeTone;
  duration: string;
  calls: string;
  tokensIn: string;
  tokensOut: string;
  cost: string;
  reason: string;
  /** Empty when the step has no trace id. */
  traceId: string;
}

/** The sums over every step of the spec; `cost` only when a step reported one. */
export interface HistoryTotals {
  steps: number;
  notSuccessful: number;
  seconds: number;
  tokensIn: number;
  tokensOut: number;
  cost?: number;
}

/** The rows (newest first, at most 20) and the totals; no totals without steps. */
export interface SpecHistory {
  rows: HistoryRow[];
  totals?: HistoryTotals;
  /** "Recorded since …" (`recordedSince`) of the whole ledger; empty when the ledger holds no entry. */
  since: string;
  /** One of the two empty sentences without steps; empty with steps. */
  empty: string;
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const text = (value: unknown): string => (typeof value === 'string' && value.trim() ? value : MISSING);

/** A reason cut at 200 characters with `…`. */
export const cutHistoryReason = (reason: string): string => (reason.length > HISTORY_REASON ? `${reason.slice(0, HISTORY_REASON)}…` : reason);

/** A ledger time as a row writes it: `2026-01-01 10:00:05`, in UTC; `–` when the line has none. */
export const rowTime = (time: unknown): string => (typeof time === 'string' && time ? time.slice(0, 19).replace('T', ' ') : MISSING);

/**
 * "Recorded since 2026-12-18 14:35:05 UTC": the time of the oldest entry of the whole ledger, written as a row writes
 * it; undefined for an empty ledger. The smallest time rather than the first line, because a step is appended when it
 * ends but carries its start as its time.
 */
export function recordedSince(entries: LedgerEntry[]): string | undefined {
  let oldest: string | undefined;
  for (const entry of entries) {
    if (typeof entry.time === 'string' && entry.time && (oldest === undefined || entry.time < oldest)) oldest = entry.time;
  }
  return oldest === undefined ? undefined : `Recorded since ${rowTime(oldest)} UTC`;
}

/** One entry as a row; a call (outside a step) shows its name as the agent, one model call, and no column or reason. */
export function historyRow(entry: LedgerEntry): HistoryRow {
  const step: Partial<StepEntry> = entry.kind === 'step' ? entry : {};
  // Older lines may lack a field: each is checked, so that a row never shows `NaN` or `undefined`.
  const input = entry.tokens?.input;
  const output = entry.tokens?.output;
  return {
    time: rowTime(entry.time),
    agent: text(entry.kind === 'step' ? entry.agent : entry.name),
    column: text(step.column),
    outcome: text(entry.outcome),
    tone: outcomeTone(entry.outcome),
    duration: isNumber(entry.seconds) ? formatDuration(entry.seconds) : MISSING,
    calls: entry.kind !== 'step' ? '1' : isNumber(step.modelCalls) ? String(step.modelCalls) : MISSING,
    tokensIn: isNumber(input) ? formatTokens(input) : MISSING,
    tokensOut: isNumber(output) ? formatTokens(output) : MISSING,
    cost: isNumber(entry.cost) ? formatCost(entry.cost) : MISSING,
    reason: typeof step.reason === 'string' && step.reason.trim() ? cutHistoryReason(step.reason) : MISSING,
    traceId: typeof step.traceId === 'string' ? step.traceId : '',
  };
}

/** The sums over the entries, in one pass: every outcome that is not `ok` counts as not successful. */
export function ledgerTotals(entries: LedgerEntry[]): HistoryTotals {
  const totals: HistoryTotals = { steps: entries.length, notSuccessful: 0, seconds: 0, tokensIn: 0, tokensOut: 0 };
  for (const entry of entries) {
    if (outcomeTone(entry.outcome) !== 'ok') totals.notSuccessful++;
    if (isNumber(entry.seconds)) totals.seconds += entry.seconds;
    const input = entry.tokens?.input;
    const output = entry.tokens?.output;
    if (isNumber(input)) totals.tokensIn += input;
    if (isNumber(output)) totals.tokensOut += output;
    if (isNumber(entry.cost)) totals.cost = (totals.cost ?? 0) + entry.cost;
  }
  return totals;
}

/**
 * The history of spec `specId` from the ledger's entries (all of them): its step lines only, the newest first, the
 * "Recorded since" line of the whole ledger, and without steps the sentence for an empty ledger or for one with other entries only.
 */
export function specHistory(entries: LedgerEntry[], specId: string): SpecHistory {
  const steps = filterEntries(entries, { card: specId, limit: Number.POSITIVE_INFINITY }) as StepEntry[];
  const since = recordedSince(entries) ?? '';
  if (steps.length === 0) return { rows: [], since, empty: entries.length === 0 ? HISTORY_LEDGER_EMPTY : HISTORY_EMPTY };
  return { rows: steps.slice(0, HISTORY_LIMIT).map(historyRow), totals: ledgerTotals(steps), since, empty: '' };
}

/** `12 steps · 3 not successful · 41 min · 1.2M tokens in / 80k out · $4.10`; the cost only when a step reported one. */
export function totalsLine(totals: HistoryTotals): string {
  const parts = [
    `${totals.steps} step${totals.steps === 1 ? '' : 's'}`,
    `${totals.notSuccessful} not successful`,
    formatDuration(totals.seconds),
    `${formatTokens(totals.tokensIn)} tokens in / ${formatTokens(totals.tokensOut)} out`,
  ];
  if (totals.cost !== undefined) parts.push(formatCost(totals.cost));
  return parts.join(' · ');
}

/** A table cell: one line, with every character that means something in Markdown (or ends a cell) escaped. */
export const cell = (value: string): string => value.replace(/\s*\n\s*/g, ' ').replace(/[\\`*_{}[\]<>#|~]/g, '\\$&');

/** The history as Markdown: the totals line, the "Recorded since" line, then one table row per step; or the "Recorded since" line (when the ledger has entries) and the empty sentence. */
export function historyMarkdown(history: SpecHistory): string {
  const since = history.since ? [history.since, ''] : [];
  if (!history.totals) return [...since, history.empty].join('\n');
  const head = ['Time', 'Agent', 'Column', 'Outcome', 'Duration', 'Model calls', 'Tokens in', 'Tokens out', 'Cost', 'Reason', 'Trace'];
  const rows = history.rows.map((row) => [
    row.time,
    cell(row.agent),
    cell(row.column),
    cell(row.outcome),
    row.duration,
    row.calls,
    row.tokensIn,
    row.tokensOut,
    row.cost,
    cell(row.reason),
    row.traceId ? `\`${row.traceId.replace(/[`|\n]/g, '')}\`` : MISSING,
  ]);
  const line = (cells: string[]): string => `| ${cells.join(' | ')} |`;
  return [totalsLine(history.totals), '', ...since, line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n');
}
