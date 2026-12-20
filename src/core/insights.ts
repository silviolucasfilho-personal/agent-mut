// How the agents are doing, from the step ledger: the figures of the Insights tab and of `agent-mut insights`. Pure:
// no store and no clock of its own; the caller passes every entry and the period (`since` to `now`, in ms).

import type { LedgerEntry, StepEntry } from './ledger.ts';
import { formatCost } from './format.ts';

/** The outcomes that ended well. */
export const SUCCESS = ['done', 'approved', 'merged'];
/** The outcomes "What went wrong" groups. */
export const WRONG = ['failed', 'blocked', 'budget-stopped', 'rejected', 'human-needed'];
/** At most this many rows in the per-spec list and in "What went wrong". */
export const TOP = 10;
/** A reason is grouped by this many characters. */
export const REASON_KEY = 80;
/** The days the chart shows when the period has no start ("All"). */
export const CHART_DAYS = 30;

const DAY = 86_400_000;

/** The sum of the costs steps reported, how many reported one, and how many steps there were. */
export interface CostSum {
  sum: number;
  reported: number;
  steps: number;
}

export interface Insights {
  /** ISO 8601 UTC; no `since` for "All". */
  period: { since?: string; now: string };
  /** No step and no call ended in the period. */
  empty: boolean;
  totals: {
    steps: number;
    successful: number;
    humanNeeded: number;
    seconds: number;
    modelCalls: number;
    tokensIn: number;
    tokensOut: number;
    cost: CostSum;
    /** The model calls outside steps, by name. */
    calls: Record<string, number>;
  };
  perAgent: Array<{ agent: string; steps: number; successful: number; medianSeconds: number; longestSeconds: number; tokens: number; cost: CostSum }>;
  perSpec: Array<{ issue: number; spec: string; steps: number; seconds: number; tokens: number; cost: CostSum; lastOutcome: string }>;
  wrong: Array<{ outcome: string; reason: string; count: number; last: string }>;
  /** Critic steps that answered, per critic: every run (each round) and the runs with a `changes` verdict. Empty when no critic ran. */
  critics: Array<{ critic: string; ran: number; changes: number }>;
  leadTime: { specs: number; medianSeconds?: number; shortestSeconds?: number; longestSeconds?: number };
  /** One item per UTC day, `YYYY-MM-DD`, oldest first. */
  perDay: Array<{ day: string; steps: number }>;
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** The median; of an even count, the mean of the two middle values. Undefined without values. */
export function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The key a reason is grouped by: its first 80 characters, trimmed; "(no reason)" when there is none. */
export function reasonKey(reason: string | undefined): string {
  const key = typeof reason === 'string' ? reason.trim().slice(0, REASON_KEY).trim() : '';
  return key || '(no reason)';
}

/** The UTC days (`YYYY-MM-DD`) the period touches, oldest first; without `since`, the last 30 days up to `now`. */
export function utcDays(since: number | undefined, now: number): string[] {
  const last = Math.floor(now / DAY);
  const first = since === undefined ? last - (CHART_DAYS - 1) : Math.floor(since / DAY);
  const days: string[] = [];
  for (let day = first; day <= last; day++) days.push(new Date(day * DAY).toISOString().slice(0, 10));
  return days;
}

/** A cost: the full sum, "$1.20 (12 of 40 steps)" when only some steps reported one, "not reported" when none did. */
export function costText(cost: CostSum): string {
  if (cost.reported === 0) return 'not reported';
  return cost.reported === cost.steps ? formatCost(cost.sum) : `${formatCost(cost.sum)} (${cost.reported} of ${cost.steps} steps)`;
}

/** The Mermaid source of the steps-per-day bar chart: one bar per day, labelled `MM-DD`. */
export function stepsPerDayChart(perDay: Insights['perDay']): string {
  const top = Math.max(1, ...perDay.map((day) => day.steps));
  return [
    'xychart-beta',
    '  title "Steps per day (UTC)"',
    `  x-axis [${perDay.map((day) => `"${day.day.slice(5)}"`).join(', ')}]`,
    `  y-axis "Steps" 0 --> ${top}`,
    `  bar [${perDay.map((day) => day.steps).join(', ')}]`,
  ].join('\n');
}

/** When an entry ended, in ms: a step's `ended`, a call's start plus its seconds. */
function endOf(entry: LedgerEntry): number {
  if (entry.kind === 'step' && typeof entry.ended === 'string') return Date.parse(entry.ended);
  return Date.parse(entry.time) + num(entry.seconds) * 1000;
}

const tokensOf = (step: StepEntry): number => num(step.tokens?.input) + num(step.tokens?.output);

function costOf(steps: StepEntry[]): CostSum {
  const reported = steps.filter((step) => typeof step.cost === 'number');
  return { sum: reported.reduce((sum, step) => sum + num(step.cost), 0), reported: reported.length, steps: steps.length };
}

function groupBy<T>(items: T[], key: (item: T) => string | undefined): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (k === undefined) continue;
    groups.set(k, [...(groups.get(k) ?? []), item]);
  }
  return groups;
}

/**
 * The figures of the last `days` days up to `now` as `agent-mut insights --json` prints them, and as the chat's
 * `insights` lookup reads them: the object of `insights()` with each spec's title added (`#N` when it is unknown).
 */
export function insightsJson(entries: LedgerEntry[], days: number, now: number, title: (issue: number) => string | undefined) {
  const result = insights(entries, { since: now - days * DAY, now });
  return { ...result, perSpec: result.perSpec.map((row) => ({ ...row, title: title(row.issue) ?? `#${row.issue}` })) };
}

/** The figures of the period from every entry of the ledger (older ones too: lead time needs a spec's first step). */
export function insights(entries: LedgerEntry[], { since, now }: { since?: number; now: number }): Insights {
  const inPeriod = entries.filter((entry) => {
    const end = endOf(entry);
    return (since === undefined || end >= since) && end <= now;
  });
  const steps = inPeriod.filter((entry): entry is StepEntry => entry.kind === 'step');
  const calls: Record<string, number> = {};
  for (const entry of inPeriod) if (entry.kind === 'call') calls[entry.name] = (calls[entry.name] ?? 0) + 1;
  const ok = (step: StepEntry): boolean => SUCCESS.includes(step.outcome);
  const byEnd = (a: StepEntry, b: StepEntry): number => endOf(a) - endOf(b);

  const perAgent = [...groupBy(steps, (step) => step.agent)]
    .map(([agent, list]) => {
      const seconds = list.map((step) => num(step.seconds));
      return {
        agent,
        steps: list.length,
        successful: list.filter(ok).length,
        medianSeconds: median(seconds)!,
        longestSeconds: Math.max(...seconds),
        tokens: list.reduce((sum, step) => sum + tokensOf(step), 0),
        cost: costOf(list),
      };
    })
    .sort((a, b) => b.steps - a.steps || a.agent.localeCompare(b.agent));

  const perSpec = [...groupBy(steps, (step) => (typeof step.issue === 'number' ? String(step.issue) : undefined))]
    .map(([issue, list]) => {
      const last = [...list].sort(byEnd).at(-1)!;
      return {
        issue: Number(issue),
        spec: last.spec,
        steps: list.length,
        seconds: list.reduce((sum, step) => sum + num(step.seconds), 0),
        tokens: list.reduce((sum, step) => sum + tokensOf(step), 0),
        cost: costOf(list),
        lastOutcome: last.outcome,
      };
    })
    .sort((a, b) => b.tokens - a.tokens || a.issue - b.issue)
    .slice(0, TOP);

  const failing = steps.filter((step) => WRONG.includes(step.outcome));
  const wrong = [...groupBy(failing, (step) => `${step.outcome}\n${reasonKey(step.reason)}`)]
    .map(([key, list]) => {
      const cut = key.indexOf('\n');
      return { outcome: key.slice(0, cut), reason: key.slice(cut + 1), count: list.length, last: new Date(Math.max(...list.map(endOf))).toISOString() };
    })
    .sort((a, b) => b.count - a.count || b.last.localeCompare(a.last))
    .slice(0, TOP);

  const critics = [...groupBy(steps.filter((step) => step.role === 'critic' && step.verdict !== undefined), (step) => step.agent)]
    .map(([critic, list]) => ({ critic, ran: list.length, changes: list.filter((step) => step.verdict === 'changes').length }))
    .sort((a, b) => b.ran - a.ran || a.critic.localeCompare(b.critic));

  // Lead time: from the start of a spec's first step ever to the end of the step that merged it in the period.
  const allSteps = entries.filter((entry): entry is StepEntry => entry.kind === 'step');
  const merged = groupBy(
    steps.filter((step) => step.outcome === 'merged'),
    (step) => step.spec,
  );
  const leads = [...merged].map(([spec, list]) => {
    const end = Math.max(...list.map(endOf));
    const start = Math.min(...allSteps.filter((step) => step.spec === spec).map((step) => Date.parse(step.time)));
    return Math.max(0, (end - start) / 1000);
  });

  const counts = new Map(utcDays(since, now).map((day) => [day, 0]));
  for (const step of steps) {
    const day = new Date(endOf(step)).toISOString().slice(0, 10);
    if (counts.has(day)) counts.set(day, counts.get(day)! + 1);
  }

  return {
    period: { ...(since !== undefined ? { since: new Date(since).toISOString() } : {}), now: new Date(now).toISOString() },
    empty: inPeriod.length === 0,
    totals: {
      steps: steps.length,
      successful: steps.filter(ok).length,
      humanNeeded: steps.filter((step) => step.outcome === 'human-needed').length,
      seconds: steps.reduce((sum, step) => sum + num(step.seconds), 0),
      modelCalls: steps.reduce((sum, step) => sum + num(step.modelCalls), 0),
      tokensIn: steps.reduce((sum, step) => sum + num(step.tokens?.input), 0),
      tokensOut: steps.reduce((sum, step) => sum + num(step.tokens?.output), 0),
      cost: costOf(steps),
      calls,
    },
    perAgent,
    perSpec,
    wrong,
    critics,
    leadTime: {
      specs: leads.length,
      ...(leads.length > 0 ? { medianSeconds: median(leads), shortestSeconds: Math.min(...leads), longestSeconds: Math.max(...leads) } : {}),
    },
    perDay: [...counts].map(([day, count]) => ({ day, steps: count })),
  };
}
