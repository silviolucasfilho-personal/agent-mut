// A spec as Markdown: the Spec panel, and the answer form of a spec that waits for a person, from the state of
// `src/agents/views/state.ts`. Stored customizations are not applied.

import type { AnswerState, HistoryState, SpecState, StepRowState, TracesState } from '../agents/views/state.ts';
import { historyMarkdown } from '../core/specHistory.ts';
import type { SpecHistory } from '../core/specHistory.ts';
import { badge, button, caption, field, inline, line, list, paragraphs, picker, plain, plainMarkdown, pointer } from './text.ts';
import type { WriteOptions } from './text.ts';

/** A text that stays plain and keeps its lines. */
const lines = (text: string): string => plainMarkdown(text.trim());

/** A field of several lines, quoted so that headings inside it are not taken for the interface's own. */
function quoted(label: string, value: string): string {
  const text = value.trim();
  if (!text) return `**${label}:** _empty_`;
  return paragraphs(
    `**${label}:**`,
    text
      .split('\n')
      .map((one) => (one ? `> ${one}` : '>'))
      .join('\n'),
  );
}

/** One step: its fields, the reason, then the trace id and its *Open* link. */
function step(row: StepRowState): string {
  return paragraphs(
    inline(
      caption(line(row.time)),
      plain(row.agent),
      caption(plain(row.column)),
      badge(row.outcome),
      caption(line(row.duration)),
      caption(line(row.calls)),
      caption(line(row.tokens)),
      caption(line(row.cost)),
    ),
    caption(plain(row.reason)),
    inline(caption(line(row.trace)), line(row.open)),
  );
}

/** The History section as the panel draws it. */
const historySection = (history: HistoryState): string =>
  paragraphs('---', '#### History', caption(plain(history.totals)), lines(history.since), lines(history.empty), ...history.rows.map(step));

/** The History section as `render --spec` prints it, in place of the panel's: the steps as a table. */
export const historyTableMarkdown = (history: SpecHistory): string => `#### History\n\n${historyMarkdown(history)}`;

function dependencies(state: Pick<SpecState, 'id' | 'deps' | 'picker'>, options: WriteOptions): string {
  const { id, deps, picker: chosen } = state;
  const row = (one: SpecState['deps']['blocks'][number], ...buttons: string[]): string => inline(plain(one.label), badge(one.column), ...buttons);
  const open = (one: { id: string }): string => button(options, 'Open', 'spec.open', { id: one.id });
  const selected = deps.selected.map((one) =>
    row(one, ...one.open.map(open), ...one.remove.map((entry) => button(options, 'Remove', 'spec.depRemove', { id, dep: entry.id }))),
  );
  const filter = { id, filter: chosen.filter, showDone: chosen.showDone };
  return paragraphs(
    '#### Dependencies',
    '##### Depends on',
    ...(selected.length > 0 ? selected : ['_None._']),
    ...(deps.blocks.length > 0 ? ['##### Blocks', ...deps.blocks.map((one) => row(one, open(one)))] : []),
    button(options, chosen.open ? 'Done adding' : 'Add dependency', 'spec.depToggle', { id }),
    ...(chosen.open
      ? [
          inline(field('Filter', chosen.filter, 'empty'), button(options, 'Apply', 'spec.depFilter', filter)),
          `${chosen.showDone ? '[x]' : '[ ]'} Show Done specs`,
          caption(plain(deps.caption)),
          ...deps.candidates.map((one) => row(one, button(options, 'Add', 'spec.depAdd', { id, dep: one.id }))),
        ]
      : []),
  );
}

function traces(id: string, read: TracesState, options: WriteOptions): string {
  const rows = read.rows.map((row) =>
    inline(
      caption(line(row.time)),
      plain(row.step),
      plain(row.outcome),
      caption(line(row.duration)),
      caption(line(row.cost ?? '')),
      line(row.open),
      button(options, 'Show the tree', 'spec.tree', { trace: row.traceId }),
    ),
  );
  return paragraphs(
    '---',
    '#### Traces',
    caption(line(read.state)),
    list(rows),
    caption(line(read.costs ?? '')),
    button(options, 'Refresh', 'spec.traces', { id }),
    rows.length > 0 ? button(options, 'Show costs', 'spec.traceCosts', { id }) : '',
  );
}

/** The Spec panel; without `history`, the History section is left out. */
export function specMarkdown(state: Omit<SpecState, 'history'> & { history?: HistoryState | undefined }, options: WriteOptions = {}): string {
  const { id } = state;
  const input = { id, title: state.title, body: state.body, loaded: pointer('/spec/loaded'), column: pointer('/spec/columnSel') };
  const conflict = state.conflict.map((one) =>
    paragraphs(
      '#### Conflict: this spec and its issue were both changed',
      lines(one.fields),
      '##### Mine',
      lines(one.mineTitle),
      one.mine.trim(),
      '---',
      '##### Theirs (the issue)',
      lines(one.theirsTitle),
      one.theirs.trim(),
      inline(button(options, 'Keep mine', 'spec.keepMine', input), button(options, 'Take theirs', 'spec.takeTheirs', input)),
    ),
  );
  const damaged = state.damaged.map((one) => paragraphs(lines(one.text), button(options, 'Keep mine', 'spec.keepMine', { id })));
  const save = {
    id,
    title: state.title,
    body: state.body,
    column: pointer('/spec/columnSel'),
    dependencies: pointer('/spec/depSel'),
    loaded: pointer('/spec/loaded'),
  };
  const actions = inline(
    button(options, 'Save', 'spec.save', save),
    button(options, 'Clear "human needed"', 'spec.clear', { id }),
    state.canRelease ? button(options, 'Release claim', 'spec.release', { id }) : '',
    button(options, 'Archive', 'spec.archive', { id }),
    state.canRun ? button(options, "Run the column's agent", 'spec.run', { id }) : '',
  );
  const comments = state.comments.map((one) => inline(caption(line(one.header)), line(one.body)));
  return paragraphs(
    '### Spec',
    caption(line(state.info)),
    ...conflict,
    ...damaged,
    lines(state.conflictNote),
    caption(plain(state.progress)),
    caption(line(state.traceLine)),
    field('Title', state.title, 'empty'),
    picker(
      'Column',
      state.columns.map((column) => ({ label: column.title, value: column.id })),
      state.column,
    ),
    dependencies(state, options),
    quoted('Spec (Markdown)', state.body),
    actions,
    state.traces ? traces(id, state.traces, options) : '',
    state.history ? historySection(state.history) : '',
    '---',
    '#### Discussion on GitHub',
    caption(line(state.commentsInfo)),
    list(comments),
  );
}

function question(one: AnswerState['questions'][number], index: number): string {
  const many = one.kind !== 'one';
  const options = (one.options ?? []).map((option) => `${many ? '☐' : '○'} ${plain(option)}`);
  return paragraphs(
    `#### ${plain(`${index + 1}. ${one.text}`)}`,
    ...(one.kind === 'text'
      ? ['**Your answer:** _empty_']
      : [`**${many ? 'Pick any' : 'Pick one'}:** ${options.join(' ')}`, '**Other (an answer that is not in the list):** _empty_']),
    one.answer ? caption(plain(`Answered: ${one.answer}`)) : '',
  );
}

/** The answer form, with nothing typed in: what a person types is in their browser window only. */
export function answerMarkdown(state: AnswerState, options: WriteOptions = {}): string {
  const { id } = state;
  const who = state.askedBy !== null && state.askedAt !== null ? `Asked by ${state.askedBy} on ${state.askedAt.slice(0, 10)}` : 'Asked by: not recorded';
  return paragraphs(
    '### Answer needed',
    state.title.trim() ? `#### ${plain(state.title)}` : '',
    caption(plain(`${id} · ${state.column} · ${who}`)),
    lines(`Why: ${state.reason}`),
    ...state.last.map(step),
    ...state.questions.map(question),
    inline(
      button(options, 'Send answers', 'spec.answer', { id, answers: pointer('/answers') }),
      button(options, 'Open the full spec', 'spec.edit', { id }),
      button(options, 'Clear the mark without answering', 'spec.clear', { id }),
    ),
  );
}
