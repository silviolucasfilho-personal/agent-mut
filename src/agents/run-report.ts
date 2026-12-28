// The report of an autonomous run, on one page: what it merged, what waits for a person and why, what is still in
// progress, what it never started, and what it used. Pure functions over the run record, the step ledger and the
// specs; the report is built on demand and never saved. Only titles, numbers, reasons and questions go in: never the
// text of a spec, a prompt or an answer.

import { effectiveBudgets } from '../core/flow.ts';
import type { Flow } from '../core/flow.ts';
import type { LedgerEntry, StepEntry } from '../core/ledger.ts';
import type { RunLimits, RunRecord, RunSkip, Spec } from '../core/store.ts';

/** Tokens summed over the steps that reported them. */
export interface ReportTokens {
  input: number;
  output: number;
}

/** A spec as the report names it: never its text. */
export interface ReportSpec {
  spec: string;
  issue?: number;
  title: string;
}

/** A merged spec with the sums of its ledger entries of this run; a figure is absent when no entry recorded it. */
export interface MergedSpec extends ReportSpec {
  pullRequest?: number;
  /** Build and review steps. */
  rounds?: number;
  seconds?: number;
  tokens?: ReportTokens;
  /** USD, as the harness reported it. */
  cost?: number;
}

export interface WaitingSpec extends ReportSpec {
  column: string;
  reason: string;
  questions: string[];
}

export interface InProgressSpec extends ReportSpec {
  column: string;
}

export interface NotStartedSpec extends ReportSpec {
  reason: RunSkip['reason'];
  /** What a `dependency` skip waits for: `#<issue>`, or a card id when the spec has no issue. */
  waitsFor?: string[];
}

export interface RunReportData {
  id: string;
  status: RunRecord['status'];
  startedAt: string;
  endedAt?: string;
  seconds: number;
  limits: RunLimits;
  reason?: string;
  merged: MergedSpec[];
  waiting: WaitingSpec[];
  inProgress: InProgressSpec[];
  notStarted: NotStartedSpec[];
  totals: {
    /** Ledger steps of the run; the agent runs of the record when the ledger has none. */
    steps: number;
    /** The share of steps that ended done, approved or merged, 0 to 1; absent without ledger entries. */
    successful?: number;
    modelCalls?: number;
    tokens?: ReportTokens;
    cost?: number;
    budget: { modelRuns: number; maxModelRuns: number; hours: number; maxHours: number };
  };
}

const SUCCESS = new Set(['done', 'approved', 'merged']);
const VERDICTS = new Set(['approved', 'rejected', 'merged']);

/** A build or a review step: in a column of that name, on a branch (a build), or with a reviewer's verdict. */
const isRound = (e: StepEntry): boolean => e.column === 'build' || e.column === 'review' || e.branch !== undefined || VERDICTS.has(e.outcome);

const tokensOf = (entries: StepEntry[]): ReportTokens | undefined => {
  const reported = entries.filter((e) => e.tokens);
  if (reported.length === 0) return undefined;
  return { input: reported.reduce((sum, e) => sum + (e.tokens!.input ?? 0), 0), output: reported.reduce((sum, e) => sum + (e.tokens!.output ?? 0), 0) };
};

const costOf = (entries: StepEntry[]): number | undefined => {
  const reported = entries.filter((e) => typeof e.cost === 'number');
  return reported.length === 0 ? undefined : Math.round(reported.reduce((sum, e) => sum + e.cost!, 0) * 1e6) / 1e6;
};

/** The report as data: what `--json` prints, and what `renderReport` and `reportText` render. */
export function runReportData(run: RunRecord, entries: LedgerEntry[], specs: Spec[], flow: Flow): RunReportData {
  const steps = entries.filter((e): e is StepEntry => e.kind === 'step' && e.run === run.id);
  const byId = new Map(specs.map((spec) => [spec.id, spec]));
  const named = (id: string, issue?: number): ReportSpec => {
    const found = byId.get(id);
    const number = found?.issue ?? issue;
    return { spec: id, ...(number !== undefined ? { issue: number } : {}), title: found?.title ?? id };
  };
  const columnOf = (spec: Spec | undefined): string => (spec ? (flow.columns.find((c) => c.id === spec.column)?.title ?? spec.column) : 'not on the board');
  const skipped = run.skipped ?? [];
  // Worked on: the run started it, a step of the record names it, or a ledger entry of the run does. A spec only left alone is not.
  const touched = [...run.specs, ...run.steps.map((s) => s.spec), ...steps.map((e) => e.spec)].filter((id): id is string => id !== undefined);
  const worked = [...new Set(touched)].filter(
    (id) => !skipped.some((s) => s.spec === id) || run.specs.includes(id) || steps.some((e) => e.spec === id),
  );
  const closing = new Set(flow.columns.filter((c) => c.closes).map((c) => c.id));
  const report: RunReportData = {
    id: run.id,
    status: run.status,
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    seconds: run.use.seconds,
    limits: run.limits,
    ...(run.stopReason ? { reason: run.stopReason } : {}),
    merged: [],
    waiting: [],
    inProgress: [],
    notStarted: [],
    totals: { steps: 0, budget: { modelRuns: 0, maxModelRuns: 0, hours: 0, maxHours: 0 } },
  };
  for (const id of worked) {
    const spec = byId.get(id);
    const own = steps.filter((e) => e.spec === id);
    if (spec && closing.has(spec.column)) {
      const pullRequest = [...own].reverse().find((e) => e.pullRequest !== undefined)?.pullRequest ?? [...(spec.pullRequests ?? [])].sort((a, b) => b.number - a.number)[0]?.number;
      const tokens = tokensOf(own);
      const cost = costOf(own);
      report.merged.push({
        ...named(id),
        ...(pullRequest !== undefined ? { pullRequest } : {}),
        ...(own.length > 0 ? { rounds: own.filter(isRound).length, seconds: Math.round(own.reduce((sum, e) => sum + e.seconds, 0) * 10) / 10 } : {}),
        ...(tokens ? { tokens } : {}),
        ...(cost !== undefined ? { cost } : {}),
      });
    } else if (spec && spec.humanNeeded !== undefined) {
      report.waiting.push({ ...named(id), column: columnOf(spec), reason: spec.humanNeeded, questions: (spec.humanQuestions?.questions ?? []).map((q) => q.text) });
    } else {
      report.inProgress.push({ ...named(id), column: columnOf(spec) });
    }
  }
  for (const skip of skipped) {
    if (worked.includes(skip.spec)) continue;
    const waitsFor = (skip.waitsFor ?? []).map((ref) => (byId.get(ref)?.issue !== undefined ? `#${byId.get(ref)!.issue}` : ref));
    report.notStarted.push({ ...named(skip.spec, skip.issue), reason: skip.reason, ...(waitsFor.length > 0 ? { waitsFor } : {}) });
  }
  const budget = effectiveBudgets(flow).run;
  const tokens = tokensOf(steps);
  const cost = costOf(steps);
  const modelCalls = steps.length > 0 ? steps.reduce((sum, e) => sum + e.modelCalls, 0) : run.use.modelRuns;
  report.totals = {
    steps: steps.length > 0 ? steps.length : run.use.agentRuns,
    ...(steps.length > 0 ? { successful: steps.filter((e) => SUCCESS.has(e.outcome)).length / steps.length } : {}),
    ...(modelCalls !== undefined ? { modelCalls } : {}),
    ...(tokens ? { tokens } : {}),
    ...(cost !== undefined ? { cost } : {}),
    budget: { modelRuns: run.use.modelRuns ?? 0, maxModelRuns: budget.modelRuns, hours: Math.round(run.use.seconds / 360) / 10, maxHours: budget.hours },
  };
  return report;
}

// Rendering

interface Line {
  kind: 'title' | 'heading' | 'item' | 'sub' | 'text';
  text: string;
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Text shown as plain text in Markdown: every character with a meaning in Markdown is escaped. */
export const escapeMarkdown = (text: string): string => text.replace(/[\\`*_{}[\]<>#|~]/g, '\\$&');

const NOT_RECORDED = 'not recorded';
const when = (time: string): string => `${time.slice(0, 19).replace('T', ' ')} UTC`;
const duration = (seconds: number): string => {
  const whole = Math.round(seconds);
  if (whole < 60) return `${seconds}s`;
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min ${whole % 60}s`;
};
const tokenText = (tokens: ReportTokens | undefined): string => (tokens ? `${tokens.input} in / ${tokens.output} out` : NOT_RECORDED);
const costText = (cost: number | undefined): string => (cost !== undefined ? `$${cost.toFixed(4)}` : 'not reported');

/** The sections in their fixed order; `esc` is applied to every free text (titles, reasons, questions, columns). */
function reportLines(data: RunReportData, esc: (text: string) => string): Line[] {
  const free = (text: string): string => esc(oneLine(text));
  const ref = (s: ReportSpec): string => `${s.issue !== undefined ? `#${s.issue}` : s.spec} ${free(s.title)}`;
  const item = (text: string): Line => ({ kind: 'item', text });
  const section = (title: string, items: Line[]): Line[] => [{ kind: 'heading', text: title }, ...(items.length > 0 ? items : [{ kind: 'text' as const, text: 'None.' }])];
  const { limits, totals } = data;
  const { budget } = totals;
  return [
    { kind: 'title', text: `Run ${data.id}` },
    item(`Started ${when(data.startedAt)} · ended ${data.endedAt ? when(data.endedAt) : 'not yet'} · duration ${duration(data.seconds)}`),
    item(`Limits: ${limits.maxSpecs} specs, ${limits.maxRounds} rounds each, ${limits.maxParallelBuilds ?? 1} at a time`),
    item(`${data.status === 'running' ? 'Still running' : `Ended (${data.status})`}: ${data.reason ? free(data.reason) : 'no reason recorded'}`),
    ...section(
      'Merged',
      data.merged.map((s) =>
        item(
          [
            ref(s),
            s.pullRequest !== undefined ? `pull request #${s.pullRequest}` : `pull request ${NOT_RECORDED}`,
            s.rounds !== undefined ? `${s.rounds} round${s.rounds === 1 ? '' : 's'}` : `rounds ${NOT_RECORDED}`,
            `time ${s.seconds !== undefined ? duration(s.seconds) : NOT_RECORDED}`,
            `tokens ${tokenText(s.tokens)}`,
            `cost ${costText(s.cost)}`,
          ].join(' · '),
        ),
      ),
    ),
    ...section(
      'Waiting for a person',
      data.waiting.flatMap((s) => [item(`${ref(s)} · in ${free(s.column)} · ${free(s.reason)}`), ...s.questions.map((q): Line => ({ kind: 'sub', text: free(q) }))]),
    ),
    ...section('In progress', data.inProgress.map((s) => item(`${ref(s)} · in ${free(s.column)}`))),
    ...section('Not started', data.notStarted.map((s) => item(`${ref(s)} · ${s.reason}${s.waitsFor ? `: waits for ${s.waitsFor.join(', ')}` : ''}`))),
    ...section('Totals', [
      item(`Steps: ${totals.steps}`),
      item(`Successful: ${totals.successful !== undefined ? `${Math.round(totals.successful * 100)}%` : NOT_RECORDED}`),
      item(`Model calls: ${totals.modelCalls ?? NOT_RECORDED}`),
      item(`Tokens: ${tokenText(totals.tokens)}`),
      item(`Cost: ${costText(totals.cost)}`),
      item(`Run budget: model runs ${budget.modelRuns}/${budget.maxModelRuns}, time ${budget.hours}/${budget.maxHours} h`),
    ]),
  ];
}

/** The report data as Markdown, with every free text escaped. */
export function renderReport(data: RunReportData): string {
  const markdown = { title: (t: string) => `# ${t}\n`, heading: (t: string) => `\n## ${t}\n`, item: (t: string) => `- ${t}`, sub: (t: string) => `  - ${t}`, text: (t: string) => t };
  return reportLines(data, escapeMarkdown)
    .map((line) => markdown[line.kind](line.text))
    .join('\n');
}

/** A run as the picker of a report panel offers it: when it started and why it stopped, or where it is. */
export function runChoice(run: RunRecord): { label: string; value: string } {
  const why = run.stopReason ?? run.status;
  return { label: `${run.startedAt.slice(0, 16).replace('T', ' ')} · ${why.length > 80 ? `${why.slice(0, 79)}…` : why}`, value: run.id };
}

/** The report as lines of plain text, for a panel that shows each as text: nothing is escaped, nothing is markup. */
export function reportText(data: RunReportData): string[] {
  const plain = { title: (t: string) => t, heading: (t: string) => t, item: (t: string) => `• ${t}`, sub: (t: string) => `    – ${t}`, text: (t: string) => t };
  return reportLines(data, (text) => text).map((line) => plain[line.kind](line.text));
}
