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
/** What the history says when no agent has worked on the spec. */
export const HISTORY_EMPTY = 'No agent has worked on this spec yet.';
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
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const text = (value: unknown): string => (typeof value === 'string' && value.trim() ? value : MISSING);

/** A reason cut at 200 characters with `…`. */
export const cutHistoryReason = (reason: string): string => (reason.length > HISTORY_REASON ? `${reason.slice(0, HISTORY_REASON)}…` : reason);

/** One entry as a row; a call (outside a step) shows its name as the agent, one model call, and no column or reason. */
export function historyRow(entry: LedgerEntry): HistoryRow {
  const step: Partial<StepEntry> = entry.kind === 'step' ? entry : {};
  // Older lines may lack a field: each is checked, so that a row never shows `NaN` or `undefined`.
  const time = typeof entry.time === 'string' && entry.time ? entry.time.slice(0, 19).replace('T', ' ') : MISSING;
  const input = entry.tokens?.input;
  const output = entry.tokens?.output;
  return {
    time,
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

/** The history of spec `specId` from the ledger's entries: its step lines only, the newest first. */
export function specHistory(entries: LedgerEntry[], specId: string): SpecHistory {
  const steps = filterEntries(entries, { card: specId, limit: Number.POSITIVE_INFINITY }) as StepEntry[];
  if (steps.length === 0) return { rows: [] };
  return { rows: steps.slice(0, HISTORY_LIMIT).map(historyRow), totals: ledgerTotals(steps) };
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

/** The history as Markdown: the totals line, then one table row per step; or the empty-state sentence. */
export function historyMarkdown(history: SpecHistory): string {
  if (!history.totals) return HISTORY_EMPTY;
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
  return [totalsLine(history.totals), '', line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n');
}
