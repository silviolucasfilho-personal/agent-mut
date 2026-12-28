// The state of the views that the JSON API (`src/api/areas.ts`) and the Markdown writer (`src/markdown/`) both show, so
// that the browser and the Markdown view cannot drift. Plain functions of what they read, field by field. Nothing here
// is redacted: the areas wrap the free text themselves.

import { ACTIVITY_PAGE, agentNames, filterActivity, formatCount, originSuffix } from '../../core/activity.ts';
import { DONE_MODES } from '../../core/doneFilter.ts';
import type { DoneMode } from '../../core/doneFilter.ts';
import { listMarkdownFiles } from '../../core/files.ts';
import { insights } from '../../core/insights.ts';
import { iterationStatus } from '../../core/iteration.ts';
import type { Store } from '../../core/store.ts';
import { describeRun } from '../run.ts';
import { archivedData, boardData, countData } from './data.ts';
import { INSIGHTS_EMPTY, PERIODS, insightsSections, periodSince } from './insights.ts';
import type { Period } from './insights.ts';

/** What the Files tab says when the project has no Markdown file. */
export const NO_FILES = 'This project has no Markdown files.';

export type CardState = { id: string; title: string; ref: string; pr: string; claim: string; state: string; tone: string; progress: string };
export type ArchivedState = { id: string; title: string; ref: string; state: string; tone: string };

export function archivedState(store: Store): ArchivedState[] {
  return (archivedData(store) as ArchivedState[]).map((spec) => ({ id: spec.id, title: spec.title, ref: spec.ref, state: spec.state, tone: spec.tone }));
}

/** The Board, with the closing column(s) filtered by `mode` as of `now`. */
export function boardState(store: Store, mode: DoneMode, now: number) {
  const cards = boardData(store, mode, now) as Record<string, CardState[]>;
  const counts = countData(store, mode, now) as Record<string, string>;
  const specs = store.specs();
  return {
    done: mode,
    // The choices of the filter of the closing column, which is offered when a column closes.
    doneModes: DONE_MODES.map((m) => ({ value: m.value, label: m.label })),
    columns: store.flow.columns.map((column) => ({
      id: column.id,
      title: column.title,
      agent: column.agent ?? '',
      wipLimit: column.wipLimit ?? null,
      closes: column.closes === true,
      count: counts[column.id] ?? '',
      total: specs.filter((spec) => spec.column === column.id).length,
      cards: cards[column.id]!.map((card) => ({
        id: card.id,
        title: card.title,
        ref: card.ref,
        pr: card.pr,
        claim: card.claim,
        state: card.state,
        tone: card.tone,
        progress: card.progress,
      })),
    })),
    archived: archivedState(store),
    iteration: { open: store.iteration !== undefined, status: iterationStatus(store) },
    run: describeRun(store.runs().at(-1), store),
  };
}

export type BoardState = ReturnType<typeof boardState>;

/** The Activity tab: the lines that hold `text` (and are of `agent`), newest first, the first `shown` of them. */
export function activityState(store: Store, { text, agent, shown = ACTIVITY_PAGE }: { text: string; agent?: string | undefined; shown?: number }) {
  const found = filterActivity(store.activity(), { text, agent });
  const entries = found.slice(0, shown);
  return {
    entries: entries.map((entry) => ({ time: entry.time, agent: entry.agent, message: entry.message, traceId: entry.traceId ?? null, origin: originSuffix(entry) })),
    total: found.length,
    // The line under the list: "60 of 187 lines".
    count: formatCount(entries.length, found.length),
    agents: agentNames(store.activity()),
    // What "Copy into <agent>" saves.
    differs: store.agents().flatMap((one) =>
      one.langfusePrompt
        ? [{ name: one.name, version: one.langfusePrompt.version, description: one.description, tools: [...one.tools], instructions: one.langfusePrompt.text }]
        : [],
    ),
  };
}

export type ActivityState = ReturnType<typeof activityState>;

/** The Insights tab for `period`, ending at `now`. */
export function insightsState(store: Store, period: Period, now: number) {
  const result = insights(store.steps(), { since: periodSince(period, now), now });
  const sections = result.empty ? [] : insightsSections(result, (issue) => store.specByIssue(issue)?.title);
  // What "Show steps" of a line sets in the Steps tab: the agent of a "Per agent" line, the outcome of a "What went
  // wrong" line (as `insightsData` of the app surface); null for a line without the button.
  const focus = (section: number, line: number) => {
    const agent = section === 1 && !result.empty ? result.perAgent[line]?.agent : undefined;
    const outcome = section === 3 && !result.empty ? result.wrong[line]?.outcome : undefined;
    return agent || outcome ? { agent: agent ?? '', outcome: outcome ?? '' } : null;
  };
  return {
    period,
    // The choices of the period picker.
    periods: PERIODS.map((p) => ({ value: p.value, label: p.label })),
    empty: result.empty ? INSIGHTS_EMPTY : '',
    sections: sections.map((section, at) => ({
      title: section.title,
      lines: section.lines,
      focus: section.lines.map((_line, line) => focus(at, line)),
      links: section.links.map((link) => ({ id: link.id, text: link.text })),
      charts: section.charts,
    })),
  };
}

export type InsightsState = ReturnType<typeof insightsState>;

/** The list of the Markdown files; throws `FileProblem` when it cannot be read. */
export function filesState(store: Store) {
  const files = listMarkdownFiles(store.projectDir);
  return { files, empty: files.length === 0 ? NO_FILES : '' };
}
