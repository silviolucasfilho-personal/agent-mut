// The spec panel and the archive confirmation as panels of the panel host (see panels.js), with the content of
// `editorComponents`, `answerComponents` and `confirmArchiveComponents` of src/agents/views/panels.ts, read from the
// `spec` area. What is typed or picked and not saved is a draft of the window (drafts.js), in one slot each for the
// title and text, the column, the dependencies and the answers of a spec.

import { conflictNote, hiddenNote } from './draft-note.js';
import { deepEqual } from './redraw.js';

/** The text of `missingItem({ outcome: 'nothing' }, 'spec', id)` of src/core/failures.ts; a test checks that they match. */
export const specGone = (id) => `The spec "${id}" was not found. It may have been removed or renamed, or it was never there. Nothing was changed. Look at what is there now and try again.`;

const readSpec = (id) => `/api/areas/spec?id=${encodeURIComponent(id)}`;

const slotsOf = (id) => ({ text: `spec:${id}`, column: `specColumn:${id}`, deps: `specDeps:${id}`, answers: `answers:${id}` });

const NO_PICKER = { open: false, filter: '', showDone: false, input: { filter: '', showDone: false } };
const NO_ANSWER = { text: '', pick: [], other: '' };

/** Line breaks as a text area writes them. */
const lines = (value) => String(value).replace(/\r\n?/g, '\n');

/** Without the `redacted` flags of the redactor: the form that the server compares a base with (src/api/drafted.ts). */
function unflagged(value) {
  if (Array.isArray(value)) return value.map(unflagged);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'redacted').map(([key, item]) => [key, unflagged(item)]));
}

/** What is saved now, as drafts.js takes it. */
const saved = (form) => ({ base: form, fields: form });
const savedText = (data) => saved({ title: data.title, body: data.body });
const savedColumn = (data) => saved({ column: data.column });
const savedDeps = (data) => saved({ targets: [...data.dependencies] });
const emptyAnswers = (questions) => Object.fromEntries(questions.map((question) => [question.id, { ...NO_ANSWER }]));
const savedAnswers = (data) => (data.deleted || data.humanNeeded === null ? null : { base: { questions: unflagged(data.humanNeeded.questions) }, fields: emptyAnswers(data.humanNeeded.questions) });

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

export function specPanel({ el, drafts }, panel) {
  const { entry } = panel;
  const id = entry.id;
  const slots = slotsOf(id);

  const act = (component, name, context = {}, applied, settled) => panel.act(component, name, { id, ...context }, applied, settled);
  const repaint = () => panel.tab().repaint();
  const drafted = () => Object.values(slots).some((slot) => drafts.get(slot));
  const picker = () => entry.picker ?? NO_PICKER;

  /** The dependencies as selected in this window, saved or not. */
  const selection = (data) => drafts.get(slots.deps)?.value.targets ?? data.dependencies ?? [];

  /** A form that is back to what is saved is no draft, unless a save is on its way. */
  function keep(slot, current, next, same = deepEqual(next, current?.fields)) {
    if (current && same && !drafts.busy(slot)) drafts.drop(slot);
    else drafts.edit(slot, current?.base, next);
  }

  /** The draft slots of the editor, each with what is saved now; null for a spec that is gone. */
  const editorSlots = (data) => [
    [slots.text, data.deleted ? null : savedText(data)],
    [slots.column, data.deleted ? null : savedColumn(data)],
    [slots.deps, data.deleted ? null : savedDeps(data)],
  ];

  /** *Keep mine*: the drafts `held` of a form stay, typed against what is saved now. */
  function keepMine(data, held) {
    // An archived spec is still there and takes a save: the panel goes on as for one that was archived when it opened.
    if (data.deleted && data.archived) {
      delete data.deleted;
      entry.archived = true;
      panel.save();
    }
    const now = new Map([...editorSlots(data), [slots.answers, savedAnswers(data)]]);
    for (const [one] of held) drafts.keepMine(one, now.get(one));
    repaint();
    // What is on screen may be older than what was last read, so the spec is read again.
    panel.tab().refresh();
  }

  /** The note of the drafts of a form, with *Keep mine* and *Use theirs*, and what holds its button back. */
  function noteOf(ui, data, slot, held) {
    const all = held.map(([one, current]) => drafts.status(one, current));
    const status = all.includes('deleted') ? 'deleted' : all.includes('changed') ? 'changed' : 'ok';
    // A deleted spec takes no save: after *Keep mine* what was typed stays, to be copied, and this says why.
    if (data.deleted && status !== 'deleted') return { blocked: true, note: ui.plain(specGone(id), 'caption') };
    return {
      blocked: status !== 'ok',
      note: conflictNote(el, slot, status, {
        keep: () => keepMine(data, held),
        theirs: () => {
          for (const [one] of held) drafts.drop(one);
          if (data.deleted) return panel.gone(specGone(id));
          // An answer form whose mark is gone has nothing left to show.
          if (entry.waiting && data.humanNeeded === null) return panel.gone();
          repaint();
          panel.tab().refresh();
        },
      }),
    };
  }

  /** Sends what the form holds with one action, and tells the drafts `held` of it. */
  function send(component, name, context, held) {
    const sent = held.filter((slot) => drafts.get(slot));
    if (sent.some((slot) => drafts.busy(slot))) return;
    for (const slot of sent) drafts.send(slot);
    act(component, name, context, undefined, (done) => {
      // What was sent stops being a draft when it is read back; a refused save keeps it.
      for (const slot of sent) drafts.answered(slot, done);
      repaint();
    });
  }

  function save(data) {
    const text = drafts.get(slots.text);
    const column = drafts.get(slots.column);
    const deps = drafts.get(slots.deps);
    const base = text?.base ?? savedText(data).base;
    const context = { base };
    // Only what was changed is written, and never a text that is not shown in full.
    for (const field of ['title', 'body']) {
      if (text && !data.hidden?.[field] && lines(text.value[field]) !== lines(base[field])) context[field] = text.value[field];
    }
    if (column && column.value.column !== column.base?.column) context.column = column.value.column;
    if (deps) context.dependencies = deps.value.targets;
    send('spec_save', 'spec.save', context, [slots.text, slots.column, slots.deps]);
  }

  /** *Keep mine* and *Take theirs* of a conflict: they are told what the window holds and has not saved. */
  function resolve(data, component, name) {
    const text = drafts.get(slots.text)?.value;
    act(component, name, {
      title: text?.title ?? data.title,
      body: text?.body ?? data.body,
      loaded: { title: data.title, body: data.body },
      column: drafts.get(slots.column)?.value.column ?? data.column,
      dependencies: selection(data),
    });
  }

  /** The answer form of a waiting spec: what the person decides, and one box per question. */
  function waiting(data, ui) {
    const asked = data.deleted ? null : data.humanNeeded;
    // A form that stays for its draft after the mark went shows the questions that were answered.
    const questions = asked?.questions ?? entry.questions ?? [];
    const current = savedAnswers(data);
    const formOf = () => ({ ...emptyAnswers(questions), ...drafts.get(slots.answers)?.value });
    const form = formOf();
    const put = (question, field, value) => {
      const now = formOf();
      keep(slots.answers, current, { ...now, [question]: { ...now[question], [field]: value } });
    };
    const { blocked, note } = noteOf(ui, data, slots.answers, [[slots.answers, current]]);

    function choices(question) {
      const one = question.kind === 'one';
      const label = one ? 'Pick one' : 'Pick any';
      const picked = form[question.id].pick;
      return el(
        'div',
        { class: 'field' },
        el('span', { class: 'field-label' }, label),
        el(
          'div',
          { class: 'choices', role: 'group', 'aria-label': label },
          ...(question.options ?? []).map((option, index) =>
            el(
              'label',
              { class: 'checkbox' },
              el('input', {
                type: one ? 'radio' : 'checkbox',
                name: `answer_${question.id}_pick`,
                checked: picked.includes(option),
                dataset: ui.place(`answer_${question.id}_pick`, index),
                onchange: () => {
                  const now = formOf()[question.id].pick;
                  put(question.id, 'pick', one ? [option] : now.includes(option) ? now.filter((value) => value !== option) : [...now, option]);
                  repaint();
                },
              }),
              el('span', {}, option),
            ),
          ),
        ),
      );
    }

    const typed = (question, field, label, variant) =>
      ui.field(`answer_${question.id}_${field}`, { label, value: form[question.id][field], variant, grow: 0, input: (value) => put(question.id, field, value) });

    const column = asked ? (data.columns.find((one) => one.id === data.column)?.title ?? data.column) : '';
    const who = asked?.askedBy ? `Asked by ${asked.askedBy} on ${asked.askedAt.slice(0, 10)}` : 'Asked by: not recorded';
    return ui.column(
      ui.text('Answer needed', 'h3'),
      ...(asked
        ? [
            ui.plain(data.title, 'h4'),
            ui.plain(`${data.id} · ${column} · ${who}`, 'caption'),
            ui.plain(`Why: ${asked.reason}`),
            ui.column(...data.history.last.map((row) => historyRow(ui, row))),
          ]
        : []),
      ...questions.map((question, index) =>
        ui.card(
          ui.column(
            ui.plain(`${index + 1}. ${question.text}`, 'h4'),
            ...(question.kind === 'text' ? [typed(question, 'text', 'Your answer', 'longText')] : [choices(question), typed(question, 'other', 'Other (an answer that is not in the list)')]),
            ...(question.answer ? [ui.plain(`Answered: ${question.answer}`, 'caption')] : []),
          ),
        ),
      ),
      ui.row(
        '',
        ui.button(
          'answers_send',
          'Send answers',
          () => {
            const held = drafts.get(slots.answers);
            const base = held?.base ?? current?.base ?? { questions: [] };
            send('answers_send', 'spec.answer', { answers: formOf(), base }, [slots.answers]);
          },
          { variant: 'primary', disabled: blocked },
        ),
        ui.button('answers_open_spec', 'Open the full spec', () => {
          entry.full = true;
          entry.waiting = false;
          panel.save();
          panel.tell('spec.edit', { id });
          repaint();
        }),
        ui.button('answers_clear', 'Clear the mark without answering', () => act('answers_clear', 'spec.clear', {}, () => drafts.drop(slots.answers))),
        note,
      ),
    );
  }

  /** A row of the Dependencies section; *Open* shows only for a spec that exists. */
  const dependency = (ui, key, buttons = () => []) => (row) =>
    ui.row(
      'center',
      ui.plain(row.label),
      ui.badge(row.column, row.tone),
      ...row.open.map((open) =>
        ui.button(key, 'Open', () => panel.open('spec', { id: open.id, opener: `${key}|${open.id}`, send: false }), { variant: 'borderless', item: open.id }),
      ),
      ...buttons(row),
    );

  /** The window's selection changed: the rows are read again for it. */
  function select(data, targets) {
    const current = savedDeps(data);
    keep(slots.deps, current, { targets }, deepEqual([...targets].sort(), [...current.fields.targets].sort()));
    repaint();
    panel.tab().refresh();
  }

  function setPicker(values) {
    entry.picker = { ...picker(), ...values };
    panel.save();
  }

  function dependencies(data, ui) {
    const { selected, blocks, candidates, caption } = data.deps;
    const { open, input } = picker();
    const remove = (row) =>
      row.remove.map(() => ui.button('dep_remove', 'Remove', () => select(data, selection(data).filter((one) => one !== row.id)), { variant: 'borderless', item: row.id }));
    const add = (row) => [
      ui.button(
        'dep_add',
        'Add',
        () => {
          if (!selection(data).includes(row.id)) select(data, [...selection(data), row.id]);
        },
        { variant: 'borderless', item: row.id },
      ),
    ];
    const section = [
      ui.text('Dependencies', 'h4'),
      ui.text('Depends on', 'h5'),
      selected.length === 0 ? ui.text('None.', 'caption') : ui.column(...selected.map(dependency(ui, 'dep_selected_open', remove))),
      ...(blocks.length > 0 ? [ui.text('Blocks', 'h5'), ui.column(...blocks.map(dependency(ui, 'dep_blocks_open')))] : []),
      ui.button('deps_toggle', open ? 'Done adding' : 'Add dependency', () => {
        setPicker({ open: !open });
        repaint();
      }),
    ];
    if (!open) return section;
    return [
      ...section,
      ui.row(
        'flex-end',
        ui.field('deps_filter', { label: 'Filter', value: input.filter, input: (value) => setPicker({ input: { ...picker().input, filter: value } }) }),
        ui.button('deps_apply', 'Apply', () => {
          setPicker({ ...picker().input });
          repaint();
          panel.tab().refresh();
        }),
      ),
      ui.checkbox('deps_show_done', 'Show Done specs', input.showDone, (value) => setPicker({ input: { ...picker().input, showDone: value } })),
      ui.plain(caption, 'caption'),
      // A candidate that was just added is gone before the next read says so.
      ui.column(...candidates.filter((row) => !selection(data).includes(row.id)).map((row) => dependency(ui, 'dep_candidate', add)({ ...row, open: [] }))),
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

  /** The title or the text field, with the note of a text that cannot be saved back. */
  function textField(data, ui, field, key, label, variant) {
    const locked = data.hidden?.[field] === true;
    const value = locked ? data[field] : (drafts.get(slots.text)?.value[field] ?? data[field]);
    const input = (typed) => {
      const current = data.deleted ? null : savedText(data);
      const next = { ...(drafts.get(slots.text)?.value ?? current?.fields), [field]: typed };
      keep(slots.text, current, next, current !== null && lines(next.title) === lines(current.fields.title) && lines(next.body) === lines(current.fields.body));
    };
    return [ui.field(key, { label, value, variant, readOnly: locked, grow: 0, input }), ...(locked ? [hiddenNote(el)] : [])];
  }

  /** A spec that was deleted or archived while something of it was not saved: what was typed, and the note. */
  function gone(data, ui) {
    const { blocked, note } = noteOf(ui, data, slots.text, editorSlots(data));
    const typed = drafts.get(slots.text) !== undefined;
    return ui.column(
      ui.text('Spec', 'h3'),
      ...(typed ? [...textField(data, ui, 'title', 'spec_title', 'Title'), ...textField(data, ui, 'body', 'spec_body', 'Spec (Markdown)', 'longText')] : []),
      ui.row('', ui.button('spec_save', 'Save', () => save(data), { variant: 'primary', disabled: blocked }), note),
    );
  }

  function editor(data, ui) {
    const { blocked, note } = noteOf(ui, data, slots.text, editorSlots(data));
    const column = drafts.get(slots.column)?.value.column ?? data.column;
    const actions = [
      ui.button('spec_save', 'Save', () => save(data), { variant: 'primary', disabled: blocked }),
      note,
      ui.button('spec_clear', 'Clear "human needed"', () => act('spec_clear', 'spec.clear')),
      ...(data.canRelease ? [ui.button('spec_release', 'Release claim', () => act('spec_release', 'spec.release'))] : []),
      ui.button('spec_archive', 'Archive', () =>
        act('spec_archive', 'spec.archive', {}, () => panel.open('archive', { id, opener: 'spec_archive|', send: false })),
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
            ui.row(
              '',
              ui.button('conflict_keep', 'Keep mine', () => resolve(data, 'conflict_keep', 'spec.keepMine')),
              ui.button('conflict_take', 'Take theirs', () => resolve(data, 'conflict_take', 'spec.takeTheirs')),
            ),
          ),
        ),
      ),
      ...data.damaged.map((damaged) =>
        ui.card(
          ui.column(
            ui.plain(damaged.text),
            ui.button('damaged_keep', 'Keep mine', () => act('damaged_keep', 'spec.keepMine', { dependencies: selection(data) })),
          ),
        ),
      ),
      ui.plain(data.progress, 'caption'),
      ui.text(data.traces, 'caption'),
      ...textField(data, ui, 'title', 'spec_title', 'Title'),
      ui.chips(
        'spec_column',
        'Column',
        data.columns.map((one) => ({ label: one.title, value: one.id })),
        column,
        (value) => {
          keep(slots.column, savedColumn(data), { column: value });
          repaint();
        },
      ),
      ...dependencies(data, ui),
      ...textField(data, ui, 'body', 'spec_body', 'Spec (Markdown)', 'longText'),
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

  /** Deleted or archived elsewhere. After an archive confirmed here nothing is said. */
  function lost() {
    if (panel.archiving(id)) return panel.gone();
    if (!drafted()) return panel.gone(specGone(id));
    return undefined;
  }

  return {
    areas: ['spec', 'issueTraces'],
    url: () => {
      const { filter, showDone } = picker();
      const deps = drafts.get(slots.deps);
      return `${readSpec(id)}${filter ? `&depFilter=${encodeURIComponent(filter)}` : ''}${showDone ? '&showDone=true' : ''}${deps ? `&depSel=${encodeURIComponent(deps.value.targets.join(','))}` : ''}`;
    },
    missing: () => {
      lost();
      if (drafted()) panel.tab().show({ deleted: true });
    },
    arrived(data) {
      // Archived while it was shown, it is gone; a spec that was archived when the panel opened is shown.
      if (data.archived && entry.archived === false) {
        lost();
        data.deleted = true;
        return false;
      }
      const read = [...editorSlots(data), [slots.answers, savedAnswers(data)]].map(([slot, current]) => drafts.read(slot, current));
      const questions = data.humanNeeded?.questions;
      if (questions && !deepEqual(questions, entry.questions)) {
        entry.questions = questions;
        panel.save();
      }
      // The answer form goes once the mark is gone: answered, cleared, or the card moved. Typed answers keep it.
      const unmarked = entry.waiting === true && data.humanNeeded === null;
      if (unmarked && !drafts.get(slots.answers)) panel.gone();
      if (entry.archived !== data.archived || entry.waiting === undefined) {
        entry.archived = data.archived;
        entry.waiting ??= !entry.full && data.humanNeeded !== null;
        panel.save();
      }
      // The server is told what the window shows, when it does not know: after a link of a panel and after a restart.
      if (!unmarked && entry.told !== panel.startId()) {
        entry.told = panel.startId();
        panel.save();
        panel.tell(entry.waiting ? 'spec.open' : 'spec.edit', { id });
      }
      // The traces are read when the panel opens, and again after a restart, which forgets them.
      if (data.readsTraces && data.issueTraces === null && entry.asked !== panel.startId()) {
        entry.asked = panel.startId();
        act('traces_refresh', 'spec.traces');
      }
      return read.includes(true);
    },
    draw(data, ui) {
      if (entry.waiting && (data.deleted || data.humanNeeded !== null || drafts.get(slots.answers))) return waiting(data, ui);
      return data.deleted ? gone(data, ui) : editor(data, ui);
    },
    /** The person closed the panel: what was typed goes, and the server's copy of the panel closes. */
    closed() {
      for (const slot of Object.values(slots)) drafts.drop(slot);
      const surfaces = entry.waiting === undefined ? ['spec_editor', 'spec_answers'] : [entry.waiting ? 'spec_answers' : 'spec_editor'];
      for (const surfaceId of surfaces) panel.tell('surface.close', { surfaceId, spec: id });
    },
  };
}

/** The archive confirmation: archiving changes nothing until its *Archive* button is pressed. */
export function archiveConfirmation({ drafts }, panel) {
  const { id } = panel.entry;
  let sending = false;
  const confirm = () => {
    if (sending) return;
    sending = true;
    panel.act(
      'archive_confirm_button',
      'spec.archiveConfirm',
      { id },
      () => {
        // What was typed and not saved goes with the spec that the person archived.
        for (const slot of Object.values(slotsOf(id))) drafts.drop(slot);
        panel.gone();
      },
      (applied) => {
        // An applied one stays confirmed: the spec panel may read the archived spec after this.
        if (!applied) sending = false;
      },
    );
  };
  return {
    areas: ['spec'],
    url: () => readSpec(id),
    confirmed: () => sending,
    missing: () => panel.gone(),
    // Archived elsewhere while it asked, there is nothing left to confirm.
    arrived(data) {
      if (panel.entry.archived === undefined) {
        panel.entry.archived = data.archived;
        panel.save();
      }
      if (data.archived && !panel.entry.archived && !sending) panel.gone();
      return false;
    },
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
