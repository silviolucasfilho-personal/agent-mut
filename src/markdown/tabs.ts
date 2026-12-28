// The data tabs as Markdown (Dependencies, Archived, Activity, Steps, Insights and Files with an open file), from the
// state the JSON API's areas hold. Stored customizations are not applied.

import { documentMarkdown } from '../../web/markdown-view.js';
import { stepsData } from '../agents/views/data.ts';
import type { ActivityState, ArchivedState, InsightsState } from '../agents/views/state.ts';
import { stepsMarkdown } from '../core/stepsView.ts';
import type { StepsFilter, StepsOptions, StepsView } from '../core/stepsView.ts';
import { action, badge, button, caption, field, inline, line, list, paragraphs, picker, plain, plainMarkdown, pointer } from './text.ts';
import type { WriteOptions } from './text.ts';

/** The graph itself has no text: the tab is what it says about the graph. */
export function dependenciesMarkdown(): string {
  return paragraphs(
    '## Dependencies',
    '_Every spec, in every column. An arrow points from a spec to the spec it depends on. Specs in a dependency cycle are marked in red; a dependency on a deleted spec is shown as "missing". Select a spec to open it._',
  );
}

export function archivedMarkdown(archived: ArchivedState[], options: WriteOptions = {}): string {
  return paragraphs(
    '## Archived',
    '_Archived specs are closed as "not planned" on GitHub. Restore one to put it back in the first column of the board._',
    list(archived.map((spec) => inline(line(spec.title), badge(spec.ref), badge(spec.state), button(options, 'Restore', 'spec.restore', { id: spec.id })))),
  );
}

/** `filter` is what the tab's field and picker hold; `state` is already filtered by it. */
export function activityMarkdown(state: ActivityState, filter: { text: string; agent?: string | undefined }, options: WriteOptions = {}): string {
  const copy = state.differs.map((one, index) =>
    button(options, line(`Copy into ${one.name}`), 'agent.save', { name: one.name, description: one.description, instructions: one.instructions, tools: pointer(`/log/differs/${index}/tools`) }),
  );
  const agents = [{ label: 'All', value: '' }, ...state.agents.map((name) => ({ label: name, value: name }))];
  const rows = state.entries.map((entry) => {
    // The trace id of a step is shown as code, so that it reads (and copies) as one word.
    const suffix = entry.traceId ? ` · trace ${entry.traceId}` : '';
    const message = suffix && entry.message.endsWith(suffix) ? entry.message.slice(0, -suffix.length) : entry.message;
    const trace = entry.traceId ? ` · trace \`${entry.traceId}\`` : '';
    return line(`\`${new Date(entry.time).toLocaleTimeString('en-GB')}\` **${entry.agent}** ${message}${entry.origin}${trace}`);
  });
  return paragraphs(
    '## Activity',
    inline(...copy),
    picker('Agent', agents, filter.agent ?? ''),
    inline(
      field('Filter', filter.text, 'Text in the agent, the message or the trace id'),
      button(options, 'Apply filter', 'activity.filter', { text: filter.text, agent: pointer('/activityFilter/agent') }),
    ),
    list(rows),
    caption(line(state.count)),
    state.entries.length < state.total ? button(options, 'Show more', 'activity.more') : '',
  );
}

/** The Steps tab as `render --tab steps` prints it: the rows as a table. */
export const stepsTableMarkdown = (view: StepsView): string => `## Steps\n\n${stepsMarkdown(view)}`;

/** The Steps tab as part of the whole interface: the filters, and each row on a line of its own. */
export function stepsTabMarkdown(view: StepsView, filter: StepsFilter, choices: StepsOptions, options: WriteOptions = {}): string {
  const apply = { spec: filter.spec, agent: pointer('/stepsFilter/agent'), outcome: pointer('/stepsFilter/outcome'), run: pointer('/stepsFilter/run') };
  const choose = (label: string, values: string[], selected: string): string =>
    `${picker(label, [{ label: 'All', value: '' }, ...values.map((value) => ({ label: value, value }))], selected)}${action(options, 'steps.filter', apply)}`;
  const data = stepsData(view) as {
    rows: Array<{ time: string; agent: string; column: string; outcome: string; duration: string; calls: string; tokens: string; cost: string; reason: string; open: Array<{ id: string; label: string }> }>;
  };
  const rows = data.rows.flatMap((row) => [
    inline(
      caption(line(row.time)),
      plain(row.agent),
      inline(...row.open.map((spec) => button(options, plain(spec.label), 'spec.open', { id: spec.id }))),
      caption(plain(row.column)),
      badge(row.outcome),
      caption(line(row.duration)),
      caption(line(row.calls)),
      caption(line(row.tokens)),
      caption(line(row.cost)),
    ),
    caption(plain(row.reason)),
  ]);
  return paragraphs(
    '## Steps',
    inline(
      field('Spec', filter.spec, 'An issue number (121 or #121) or a card id (s62)'),
      button(options, 'Apply', 'steps.filter', apply),
      button(options, 'Clear filters', 'steps.clear'),
    ),
    caption(plain(view.hint)),
    choose('Agent', choices.agents, filter.agent),
    choose('Outcome', choices.outcomes, filter.outcome),
    choose('Run', choices.runs, filter.run),
    caption(plain(view.summary)),
    plain(view.since),
    plain(view.empty),
    ...rows,
    view.rows.length < view.total ? button(options, 'Show more', 'steps.more') : '',
  );
}

export function insightsMarkdown(state: InsightsState, options: WriteOptions = {}): string {
  const sections = state.sections.flatMap((section) => [
    `#### ${line(section.title)}`,
    ...section.lines.map((text, index) => {
      const focus = section.focus[index];
      return inline(plain(text), focus ? button(options, 'Show steps', 'steps.focus', focus) : '');
    }),
    // The chart has no text.
    ...section.links.map((link) => button(options, plain(link.text), 'spec.open', { id: link.id })),
  ]);
  return paragraphs(
    '## Insights',
    `${picker('Period', state.periods, state.period)}${action(options, 'insights.period', { period: pointer('/insights/period') })}`,
    plain(state.empty),
    ...sections,
  );
}

/** One open file of the Files tab: its text written again as safe Markdown, or `error`, why it is not shown. */
export function fileMarkdown(file: { path: string; content?: string; error?: string }, options: WriteOptions = {}): string {
  return paragraphs(
    '## Files',
    inline(button(options, 'Back to the files', 'files.list', {}), caption(plain(file.path))),
    plainMarkdown((file.error ?? '').trim()),
    documentMarkdown(file.content ?? ''),
  );
}

/** The list of the Markdown files; `error` says why there is none. */
export function filesMarkdown(state: { files: string[]; empty: string; error?: string }, options: WriteOptions = {}): string {
  return paragraphs(
    '## Files',
    plain(state.error ?? ''),
    plain(state.empty),
    ...state.files.map((path) => button(options, plain(path), 'files.open', { path })),
  );
}
