// The spec panel and the archive confirmation as panels of the panel host (see panels.js), with the content of
// `editorComponents`, `answerComponents` and `confirmArchiveComponents` of src/agents/views/panels.ts, read from the
// `spec` area. Nothing in them is edited yet, and no control of the app opens them: that of the renderer is still in use.

import { hiddenNote } from './draft-note.js';

/** The text of `missingItem({ outcome: 'nothing' }, 'spec', id)` of src/core/failures.ts; a test checks that they match. */
export const specGone = (id) => `The spec "${id}" was not found. It may have been removed or renamed, or it was never there. Nothing was changed. Look at what is there now and try again.`;

const readSpec = (id) => `/api/areas/spec?id=${encodeURIComponent(id)}`;

/** One step of the history: time, agent, column, outcome, duration and use, then the reason and the trace. */
const historyRow = (ui, row) =>
  ui.column(
    ui.row(
      'center',
      ui.text(row.time, 'caption'),
      ui.plain(row.agent),
      ui.plain(row.column, 'caption'),
      ui.badge(row.outcome, row.tone),
      ui.text(row.duration, 'caption'),
      ui.text(row.calls, 'caption'),
      ui.text(row.tokens, 'caption'),
      ui.text(row.cost, 'caption'),
    ),
    ui.plain(row.reason, 'caption'),
    ui.row('center', ui.text(row.trace, 'caption'), ui.text(row.open)),
  );

export function specPanel({ el }, panel) {
  const { entry } = panel;
  const id = entry.id;

  const act = (component, name) => panel.act(component, name, { id });

  /** The answer form of a waiting spec: what the person decides, and the questions. */
  function waiting(data, ui) {
    const asked = data.humanNeeded;
    const column = data.columns.find((one) => one.id === data.column)?.title ?? data.column;
    const who = asked.askedBy ? `Asked by ${asked.askedBy} on ${asked.askedAt.slice(0, 10)}` : 'Asked by: not recorded';
    return ui.column(
      ui.text('Answer needed', 'h3'),
      ui.plain(data.title, 'h4'),
      ui.plain(`${data.id} · ${column} · ${who}`, 'caption'),
      ui.plain(`Why: ${asked.reason}`),
      ui.column(...data.history.last.map((row) => historyRow(ui, row))),
      ...asked.questions.map((question, index) =>
        ui.card(
          ui.column(
            ui.plain(`${index + 1}. ${question.text}`, 'h4'),
            ...(question.options ?? []).map((option) => ui.plain(option)),
            ...(question.answer ? [ui.plain(`Answered: ${question.answer}`, 'caption')] : []),
          ),
        ),
      ),
      ui.row(
        '',
        ui.button('answers_open_spec', 'Open the full spec', () => {
          entry.full = true;
          entry.waiting = false;
          panel.save();
          panel.tab().repaint();
        }),
        ui.button('answers_clear', 'Clear the mark without answering', () => act('answers_clear', 'spec.clear')),
      ),
    );
  }

  /** A row of the Dependencies section; *Open* shows only for a spec that exists. */
  const dependency = (ui, key) => (row) =>
    ui.row(
      'center',
      ui.plain(row.label),
      ui.badge(row.column, row.tone),
      ...row.open.map((open) =>
        ui.button(key, 'Open', () => panel.open('spec', { id: open.id, opener: `${key}|${open.id}`, send: false }), { variant: 'borderless', item: open.id }),
      ),
    );

  function dependencies(data, ui) {
    const { selected, blocks } = data.deps;
    return [
      ui.text('Dependencies', 'h4'),
      ui.text('Depends on', 'h5'),
      selected.length === 0 ? ui.text('None.', 'caption') : ui.column(...selected.map(dependency(ui, 'dep_selected_open'))),
      ...(blocks.length > 0 ? [ui.text('Blocks', 'h5'), ui.column(...blocks.map(dependency(ui, 'dep_blocks_open')))] : []),
    ];
  }

  function traces(data, ui) {
    if (!data.readsTraces) return [];
    const read = data.issueTraces ?? { state: 'Press Refresh to read the steps from Langfuse.', rows: [] };
    return [
      el('hr', { class: 'divider' }),
      ui.text('Traces', 'h4'),
      ui.text(read.state, 'caption'),
      ui.column(
        ...read.rows.map((row) =>
          ui.card(
            ui.row(
              'center',
              ui.text(row.time, 'caption'),
              ui.plain(row.step),
              ui.plain(row.outcome),
              ui.text(row.duration, 'caption'),
              ui.text(row.cost ?? '', 'caption'),
              ui.text(row.open),
              ui.button('trace_tree_button', 'Show the tree', () => panel.open('trace_tree', { id: row.traceId, opener: `trace_tree_button|${row.traceId}` }), {
                variant: 'borderless',
                item: row.traceId,
              }),
            ),
          ),
        ),
      ),
      ui.text(read.costs ?? '', 'caption'),
      ui.button('traces_refresh', 'Refresh', () => act('traces_refresh', 'spec.traces')),
      ...(read.rows.length > 0 ? [ui.button('traces_show_costs', 'Show costs', () => act('traces_show_costs', 'spec.traceCosts'))] : []),
    ];
  }

  function editor(data, ui) {
    const locked = () => {};
    const actions = [
      ui.button('spec_clear', 'Clear "human needed"', () => act('spec_clear', 'spec.clear')),
      ...(data.canRelease ? [ui.button('spec_release', 'Release claim', () => act('spec_release', 'spec.release'))] : []),
      ui.button('spec_archive', 'Archive', () =>
        panel.act('spec_archive', 'spec.archive', { id }, () => panel.open('archive', { id, opener: 'spec_archive|', send: false })),
      ),
      ...(data.canRun ? [ui.button('spec_run', "Run the column's agent", () => act('spec_run', 'spec.run'))] : []),
    ];
    return ui.column(
      ui.text('Spec', 'h3'),
      ui.text(data.info, 'caption'),
      ...data.conflict.map((conflict) =>
        ui.card(
          ui.column(
            ui.text('Conflict: this spec and its issue were both changed', 'h4'),
            ui.plain(conflict.fields),
            ui.text('Mine', 'h5'),
            ui.plain(conflict.mineTitle),
            ui.text(conflict.mine),
            el('hr', { class: 'divider' }),
            ui.text('Theirs (the issue)', 'h5'),
            ui.plain(conflict.theirsTitle),
            ui.text(conflict.theirs),
          ),
        ),
      ),
      ...data.damaged.map((damaged) => ui.card(ui.plain(damaged.text))),
      ui.plain(data.progress, 'caption'),
      ui.text(data.traces, 'caption'),
      ui.field('spec_title', { label: 'Title', value: data.title, readOnly: true, grow: 0, input: locked }),
      ...(data.hidden.title ? [hiddenNote(el)] : []),
      ui.chips(
        'spec_column',
        'Column',
        data.columns.map((column) => ({ label: column.title, value: column.id })),
        data.column,
        locked,
        { disabled: true },
      ),
      ...dependencies(data, ui),
      ui.field('spec_body', { label: 'Spec (Markdown)', value: data.body, variant: 'longText', readOnly: true, grow: 0, input: locked }),
      ...(data.hidden.body ? [hiddenNote(el)] : []),
      ui.row('', ...actions),
      ...traces(data, ui),
      el('hr', { class: 'divider' }),
      ui.text('History', 'h4'),
      ui.plain(data.history.totals, 'caption'),
      ui.plain(data.history.since),
      ui.plain(data.history.empty),
      ui.column(...data.history.rows.map((row) => historyRow(ui, row))),
      el('hr', { class: 'divider' }),
      ui.text('Discussion on GitHub', 'h4'),
      ui.text(data.commentsInfo, 'caption'),
      ui.column(...data.comments.map((comment) => ui.card(ui.column(ui.text(comment.header, 'caption'), ui.text(comment.body))))),
    );
  }

  return {
    areas: ['spec', 'issueTraces'],
    url: () => readSpec(id),
    // Deleted elsewhere. After an archive confirmed here, the confirmation is still open and nothing is said.
    missing: () => panel.gone(panel.has('archive', id) ? undefined : specGone(id)),
    arrived(data) {
      // Archived while it was shown, it is gone; a spec that was archived when the panel opened is shown.
      if (data.archived && entry.archived === false) panel.gone(panel.has('archive', id) ? undefined : specGone(id));
      // The answer form goes once the mark is gone: answered, cleared, or the card moved.
      if (entry.waiting === true && data.humanNeeded === null) panel.gone();
      if (entry.archived !== data.archived || entry.waiting === undefined) {
        entry.archived = data.archived;
        entry.waiting ??= !entry.full && data.humanNeeded !== null;
        panel.save();
      }
      // The traces are read when the panel opens, and again after a restart, which forgets them.
      if (data.readsTraces && data.issueTraces === null && entry.asked !== panel.startId()) {
        entry.asked = panel.startId();
        act('traces_refresh', 'spec.traces');
      }
      return false;
    },
    draw: (data, ui) => (entry.waiting && data.humanNeeded !== null ? waiting(data, ui) : editor(data, ui)),
  };
}

/** The archive confirmation: archiving changes nothing until its *Archive* button is pressed. */
export function archiveConfirmation(_deps, panel) {
  const { id } = panel.entry;
  let sending = false;
  const confirm = () => {
    if (sending) return;
    sending = true;
    panel.act(
      'archive_confirm_button',
      'spec.archiveConfirm',
      { id },
      () => panel.gone(),
      () => {
        sending = false;
      },
    );
  };
  return {
    areas: ['spec'],
    url: () => readSpec(id),
    missing: () => panel.gone(),
    draw: (data, ui) =>
      ui.column(
        ui.text('Archive this spec?', 'h3'),
        ui.text(`"${data.title}" leaves the board and its issue is closed as "not planned". You can restore it from the Archived tab.`),
        ui.row(
          '',
          ui.button('archive_confirm_button', 'Archive', confirm, { variant: 'primary' }),
          ui.button('archive_cancel', 'Cancel', () => panel.close()),
        ),
      ),
  };
}
