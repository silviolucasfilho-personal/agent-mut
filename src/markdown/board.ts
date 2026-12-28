// The Board tab as Markdown, from the state the JSON API's `board` area holds. Stored customizations are not applied.

import type { BoardState, CardState } from '../agents/views/state.ts';
import { action, badge, button, caption, field, inline, line, list, oneLine, paragraphs, picker, plain, pointer } from './text.ts';
import type { WriteOptions } from './text.ts';

function card(one: CardState, options: WriteOptions): string {
  const body = inline(line(one.title), badge(one.ref), badge(one.state), caption(plain(one.progress)), line(one.pr), line(one.claim));
  return `${body} (\`${one.id}\`)${action(options, 'spec.open', { id: one.id })}`;
}

export function boardMarkdown(state: BoardState, options: WriteOptions = {}): string {
  const iteration = state.iteration.open
    ? inline(plain(state.iteration.status), field('Outcome', '', 'What did it achieve? One paragraph.'), button(options, 'End iteration', 'iteration.end', { outcome: '' }))
    : inline(plain(state.iteration.status), field('Iteration', '', 'What are you working on outside the board?'), button(options, 'Start iteration', 'iteration.start', { title: '' }));
  const columns = state.columns.flatMap((column) => {
    const title = oneLine(column.agent ? `${column.title} · ${column.agent}` : column.title);
    const drop = action(options, 'spec.move', { column: column.id, card: '<card id>' });
    const cards = column.cards.map((one) => card(one, options));
    return [`### ${title}${column.count ? ` (${column.count})` : ''}${drop ? ` — move a card here${drop}` : ''}`, list(cards, 'empty')];
  });
  return paragraphs(
    '## Board',
    inline(line(state.run), button(options, 'Start run', 'run.start'), button(options, 'Stop run', 'run.stop'), button(options, 'Report', 'run.report')),
    iteration,
    inline(field('New spec', '', 'What should be built?'), button(options, 'Add spec', 'spec.create', { title: '' })),
    state.columns.some((column) => column.closes) ? `${picker('Done column', state.doneModes, state.done)}${action(options, 'spec.doneFilter', { mode: pointer('/doneFilter') })}` : '',
    ...columns,
  );
}
