// The Steps tab: the step ledger with its four filters, as the tab and `agent-mut render --tab steps` show it. Pure:
// the matching is `filterEntries`, the same as `agent-mut steps`, and the rows and totals are the History section's.

import { FIELDS, applyView } from './dataview.ts';
import type { DataView } from './dataview.ts';
import { filterEntries, parseSpecRef } from './ledger.ts';
import type { LedgerEntry, LedgerFilter } from './ledger.ts';
import { MISSING, cell, historyRow, ledgerTotals, recordedSince, totalsLine } from './specHistory.ts';
import type { HistoryRow } from './specHistory.ts';

/** The rows the tab shows at first, and after a filter change. */
export const STEPS_PAGE = 50;
/** The rows *Show more* adds. */
export const STEPS_MORE = 200;
/** The newest runs the Run picker offers. */
export const STEPS_RUNS = 10;
/** What the tab says when the ledger holds no entry: work before the ledger existed is elsewhere. The same with or without Langfuse. */
export const STEPS_EMPTY =
  'No step has been recorded yet. Steps are recorded from the first start of a workspace that has the step ledger; earlier work is in the Activity tab (the newest 200 lines) and, with Langfuse connected, in the Langfuse panel.';
export const STEPS_NO_MATCH = 'No step matches these filters.';
export const SPEC_HINT = 'Enter an issue number or a card id';

/** The four filters as the tab holds them; '' is "All" (or an empty Spec field). */
export interface StepsFilter {
  spec: string;
  agent: string;
  outcome: string;
  run: string;
}

export const DEFAULT_STEPS_FILTER: StepsFilter = { spec: '', agent: '', outcome: '', run: '' };

/** What the pickers offer: from the whole ledger, never from the matching rows. */
export interface StepsOptions {
  agents: string[];
  outcomes: string[];
  runs: string[];
}

/** One entry as the tab shows it: the History row, with a blank cost when none was reported and a reason only when it did not succeed. */
export interface StepsRow extends HistoryRow {
  /** `#12 Login`, or the card id and title of a spec without an issue; empty for a call outside a step. */
  spec: string;
  /** The card that pressing the row opens; empty for a call outside a step. */
  specId: string;
}

export interface StepsView {
  rows: StepsRow[];
  /** The rows that match the filters, shown or not. */
  total: number;
  /** "50 of 312 steps · 14 not successful · 2 h 10 min · 3.4M tokens in / 210k out", over every matching row; empty without one. */
  summary: string;
  /** "Recorded since …" of the whole ledger, whatever the filters; empty when the ledger holds no entry. */
  since: string;
  /** One of the two empty sentences, or empty. */
  empty: string;
  /** The hint under the Spec field when its text is neither an issue number nor a card id. */
  hint: string;
}

/** The agents, the outcomes (sorted) and the 10 newest runs of the ledger, in one pass; the selected `run` is always offered. */
export function stepsOptions(entries: LedgerEntry[], run: string): StepsOptions {
  const agents = new Set<string>();
  const outcomes = new Set<string>();
  const runs = new Map<string, string>();
  for (const entry of entries) {
    if (entry.outcome) outcomes.add(entry.outcome);
    if (entry.kind !== 'step') continue;
    if (entry.agent) agents.add(entry.agent);
    if (typeof entry.run === 'string' && entry.run && (runs.get(entry.run) ?? '') < entry.time) runs.set(entry.run, entry.time);
  }
  const sorted = (names: Set<string>): string[] => [...names].sort((a, b) => a.localeCompare(b));
  const newest = [...runs].sort((a, b) => b[1].localeCompare(a[1])).slice(0, STEPS_RUNS).map(([id]) => id);
  if (run && !newest.includes(run)) newest.push(run);
  return { agents: sorted(agents), outcomes: sorted(outcomes), runs: newest };
}

/** The filter of `filterEntries` for the tab's filters, with no limit; a Spec text that does not parse is left out (`valid` false). */
export function ledgerFilterOf(filter: StepsFilter): { filter: LedgerFilter; valid: boolean } {
  const spec = parseSpecRef(filter.spec);
  const set = (value: string): string | undefined => value || undefined;
  return { filter: { ...(spec ?? {}), agent: set(filter.agent), outcome: set(filter.outcome), run: set(filter.run), limit: Number.POSITIVE_INFINITY }, valid: spec !== undefined };
}

function stepsRow(entry: LedgerEntry): StepsRow {
  const row = historyRow(entry);
  const step = entry.kind === 'step' ? entry : undefined;
  // A step of an external worker names its harness and machine; the tokens it did not report are blank.
  const external = step?.host !== undefined;
  const tokens = (value: string): string => (external && value === MISSING ? '' : value);
  return {
    ...row,
    agent: external ? `${row.agent} (${step.harness} on ${step.host})` : row.agent,
    tokensIn: tokens(row.tokensIn),
    tokensOut: tokens(row.tokensOut),
    cost: row.cost === MISSING ? '' : row.cost,
    reason: row.tone !== 'ok' && row.reason !== MISSING ? row.reason : '',
    spec: step ? [step.issue !== undefined ? `#${step.issue}` : step.spec, step.title].filter(Boolean).join(' ') : '',
    // A delegated task without a spec has no card to open.
    specId: step && !step.spec.startsWith('task:') ? step.spec : '',
  };
}

/** The fields of `FIELDS.step` of an entry; a figure the line does not have is absent. */
export function stepFields(entry: LedgerEntry): Record<string, unknown> {
  const step = entry.kind === 'step' ? entry : undefined;
  const row = stepsRow(entry);
  return {
    time: entry.time,
    agent: entry.kind === 'step' ? entry.agent : entry.name,
    spec: row.spec,
    column: step?.column ?? '',
    outcome: entry.outcome,
    seconds: entry.seconds,
    modelCalls: step ? step.modelCalls : 1,
    tokensIn: entry.tokens?.input,
    tokensOut: entry.tokens?.output,
    cost: entry.cost,
    reason: row.reason,
  };
}

/**
 * The tab for `filter`: the matching entries newest first, `count` of them as rows, the summary over all of them, the
 * empty sentence and the hint. A `view` (a `data` change on `steps_rows`) filters, sorts and limits the matching entries
 * first, so the rows, the total and the summary follow it.
 */
export function buildStepsView(entries: LedgerEntry[], filter: StepsFilter, count: number, view?: DataView): StepsView {
  const { filter: ledgerFilter, valid } = ledgerFilterOf(filter);
  const found = filterEntries(entries, ledgerFilter);
  const matching = view ? applyView(found.map((entry) => ({ ...stepFields(entry), entry })), view, FIELDS.step).items.map((item) => item.entry) : found;
  const rows = matching.slice(0, count).map(stepsRow);
  return {
    rows,
    total: matching.length,
    summary: matching.length > 0 ? `${rows.length} of ${totalsLine(ledgerTotals(matching))}` : '',
    since: recordedSince(entries) ?? '',
    empty: entries.length === 0 ? STEPS_EMPTY : matching.length === 0 ? STEPS_NO_MATCH : '',
    hint: valid ? '' : SPEC_HINT,
  };
}

/** The tab as Markdown, for `agent-mut render --tab steps`: the summary line, the "Recorded since" line and one table row per entry, or the "Recorded since" line (when there is one) and the empty sentence. */
export function stepsMarkdown(view: StepsView): string {
  const since = view.since ? [view.since, ''] : [];
  if (view.empty) return [...since, view.empty].join('\n');
  const head = ['Time', 'Agent', 'Spec', 'Column', 'Outcome', 'Duration', 'Model calls', 'Tokens in', 'Tokens out', 'Cost', 'Reason'];
  const rows = view.rows.map((r) => [r.time, cell(r.agent), cell(r.spec), cell(r.column), cell(r.outcome), r.duration, r.calls, r.tokensIn, r.tokensOut, r.cost, cell(r.reason)]);
  const line = (cells: string[]): string => `| ${cells.join(' | ')} |`;
  return [view.summary, '', ...since, line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n');
}
