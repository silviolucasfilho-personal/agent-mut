// The Insights tab: the period picker, then the six sections (each a heading and rows of text) and the steps-per-day
// chart, or one sentence for an empty period. The sections are built once from an `Insights` object, so that the
// tab and `agent-mut insights` show the same rows.

import { Builder, bind, each, event } from '../../a2ui/protocol.ts';
import type { JsonObject } from '../../a2ui/protocol.ts';
import { costText, stepsPerDayChart } from '../../core/insights.ts';
import type { Insights } from '../../core/insights.ts';
import { formatDuration, formatTokens } from '../../core/format.ts';
import { viewList } from './data.ts';

/** The periods the picker offers, with their length in days ("All" has none). */
export const PERIODS = [
  { value: '24h', label: '24 hours', days: 1 },
  { value: '7d', label: '7 days', days: 7 },
  { value: '30d', label: '30 days', days: 30 },
  { value: 'all', label: 'All', days: undefined },
] as const;
export type Period = (typeof PERIODS)[number]['value'];
export const DEFAULT_PERIOD: Period = '7d';
export const INSIGHTS_EMPTY = 'No agent steps in this period.';

/** The start of a period ending at `now`, in ms; undefined for "All". */
export function periodSince(period: Period, now: number): number | undefined {
  const days = PERIODS.find((p) => p.value === period)?.days;
  return days === undefined ? undefined : now - days * 86_400_000;
}

/** One section: its heading, its rows, the specs it lets you open, and its chart. */
export interface InsightsSection {
  title: string;
  lines: string[];
  links: Array<{ text: string; id: string }>;
  charts: string[];
}

const share = (part: number, whole: number): string => (whole === 0 ? '–' : `${Math.round((part / whole) * 100)}%`);
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;
/** A time as `2026-01-05 10:00`, in UTC. */
const minute = (iso: string): string => iso.slice(0, 16).replace('T', ' ');

/** The six sections, in order, and a seventh, Critics, when a critic ran; `title` gives a spec's title by issue, and the spec shows as `#N` without one. */
export function insightsSections(result: Insights, title: (issue: number) => string | undefined): InsightsSection[] {
  const t = result.totals;
  const calls = Object.entries(t.calls).sort(([a], [b]) => a.localeCompare(b));
  const totals = [
    `Steps: ${t.steps}`,
    `Successful: ${share(t.successful, t.steps)} (${t.successful} of ${t.steps})`,
    `Asked for a person: ${t.humanNeeded}`,
    `Agent time: ${formatDuration(t.seconds)}`,
    `Model calls: ${t.modelCalls}`,
    `Tokens: ${formatTokens(t.tokensIn)} in / ${formatTokens(t.tokensOut)} out`,
    `Cost: ${costText(t.cost)}`,
    `Model calls outside steps: ${calls.length === 0 ? 'none' : calls.map(([name, count]) => `${name} ${count}`).join(', ')}`,
  ];
  const agents = result.perAgent.map(
    (a) =>
      `${a.agent}: ${plural(a.steps, 'step')} · ${share(a.successful, a.steps)} successful · median ${formatDuration(a.medianSeconds)} · longest ${formatDuration(a.longestSeconds)} · ${formatTokens(a.tokens)} tokens · ${costText(a.cost)}`,
  );
  const links = result.perSpec.map((s) => {
    const name = title(s.issue);
    return {
      text: `#${s.issue}${name ? ` ${name}` : ''}: ${plural(s.steps, 'step')} · ${formatDuration(s.seconds)} · ${formatTokens(s.tokens)} tokens · ${costText(s.cost)} · last: ${s.lastOutcome}`,
      id: s.spec,
    };
  });
  const wrong = result.wrong.map((w) => `${w.outcome} · ${w.reason}: ${w.count} · last ${minute(w.last)}`);
  const lead = result.leadTime;
  const leadLine =
    lead.specs === 0
      ? 'No spec was merged in this period.'
      : `${plural(lead.specs, 'spec')} merged · median ${formatDuration(lead.medianSeconds ?? 0)} · shortest ${formatDuration(lead.shortestSeconds ?? 0)} · longest ${formatDuration(lead.longestSeconds ?? 0)}`;
  const daySteps = result.perDay.reduce((sum, day) => sum + day.steps, 0);
  const none = (lines: string[]): string[] => (lines.length > 0 ? lines : ['None.']);
  return [
    { title: 'Totals', lines: totals, links: [], charts: [] },
    { title: 'Per agent', lines: none(agents), links: [], charts: [] },
    { title: 'Per spec', lines: links.length > 0 ? [] : ['None.'], links, charts: [] },
    { title: 'What went wrong', lines: none(wrong), links: [], charts: [] },
    { title: 'Lead time', lines: [leadLine], links: [], charts: [] },
    { title: 'Steps per day', lines: [`${plural(daySteps, 'step')} over ${plural(result.perDay.length, 'day')} (UTC)`], links: [], charts: [stepsPerDayChart(result.perDay)] },
    // Only when a critic ran, so that a flow without critics shows the six sections as before.
    ...(result.critics.length > 0 ? [{ title: 'Critics', lines: result.critics.map((c) => `${c.critic}: ${plural(c.ran, 'run')} · ${c.changes} asked for changes`), links: [], charts: [] }] : []),
  ];
}

/** The data of the tab at `/insights`: the period as the picker binds it, and the sections or the empty sentence. */
export function insightsData(result: Insights, title: (issue: number) => string | undefined, period: Period, changes: Array<{ op: string }> = []): JsonObject {
  if (result.empty) return { period: [period], empty: [{ text: INSIGHTS_EMPTY }], sections: [] };
  // A per-agent row and a "what went wrong" row carry the filter their *Show steps* button sets in the Steps tab.
  const focus = (section: number, index: number): JsonObject[] => {
    const agent = section === 1 ? result.perAgent[index]?.agent : undefined;
    const outcome = section === 3 ? result.wrong[index]?.outcome : undefined;
    return agent || outcome ? [{ agent: agent ?? '', outcome: outcome ?? '' }] : [];
  };
  const rows = insightsSections(result, title).map((s, section) => ({
    section: s,
    row: {
      title: s.title,
      lines: s.lines.map((text, index) => ({ text, steps: focus(section, index) })),
      links: s.links,
      charts: s.charts.map((source) => ({ source })),
    },
  }));
  // A `data` change on `insights_sections` keeps some of the sections, in its order; the rows were built with their own positions first.
  const sections = viewList(rows, changes, 'insights_sections', 'insightsSection', ({ section: s }) => insightsSectionFields(s)).map((one) => one.row);
  return { period: [period], empty: [], sections };
}

/** The fields of a section of the Insights tab (`FIELDS.insightsSection`). */
export const insightsSectionFields = (s: InsightsSection): Record<string, unknown> => ({
  title: s.title,
  text: [...s.lines, ...s.links.map((link) => link.text)].join('\n'),
  lineCount: s.lines.length,
  linkCount: s.links.length,
});

/** The fields of every section of the tab, before any view; none for an empty period. */
export const insightsRows = (result: Insights, title: (issue: number) => string | undefined): Array<Record<string, unknown>> =>
  result.empty ? [] : insightsSections(result, title).map(insightsSectionFields);

/** The same figures as text, for `agent-mut insights`:each heading, then its rows indented. */
export function insightsText(result: Insights, title: (issue: number) => string | undefined): string {
  if (result.empty) return INSIGHTS_EMPTY;
  return insightsSections(result, title)
    .map((s) => [s.title, ...[...s.lines, ...s.links.map((link) => link.text)].map((line) => `  ${line}`)].join('\n'))
    .join('\n\n');
}

/** The components of the tab; everything below the picker comes from `/insights`. */
export function insightsTab(ui: Builder): string {
  const line = ui.add('Text', { text: bind('text'), plain: true });
  const focus = ui.add('Button', { child: ui.text('Show steps'), action: event('steps.focus', { agent: bind('agent'), outcome: bind('outcome') }), variant: 'borderless' }, 'insights_steps');
  const row = ui.row([ui.add('Text', { text: bind('text'), plain: true }), ui.row(each('steps', focus))], { align: 'center' });
  const link = ui.add('Button', { child: ui.add('Text', { text: bind('text'), plain: true }), action: event('spec.open', { id: bind('id') }), variant: 'borderless' }, 'insights_link');
  const chart = ui.add('Mermaid', { source: bind('source'), title: 'Steps per day' });
  const section = ui.column([ui.text(bind('title'), 'h4'), ui.column(each('lines', row)), ui.column(each('links', link)), ui.column(each('charts', chart))]);
  return ui.column(
    [
      ui.add(
        'ChoicePicker',
        {
          label: 'Period',
          options: PERIODS.map((p) => ({ label: p.label, value: p.value })),
          value: bind('/insights/period'),
          variant: 'mutuallyExclusive',
          displayStyle: 'chips',
          action: event('insights.period', { period: bind('/insights/period') }),
        },
        'insights_period',
      ),
      ui.column(each('/insights/empty', line), {}, 'insights_empty'),
      ui.column(each('/insights/sections', section), {}, 'insights_sections'),
    ],
    {},
    'insights_tab',
  );
}
