// The Flow tab: the columns of the board, the checks and the flow rules. What is typed or picked is a draft until it is saved (see drafts.js). Add column, Remove, ↑ and ↓ apply at once
// and save every pending column edit with them.

import { conflictNote, hiddenNote } from './draft-note.js';
import { DELETED, columnBase, columnForm, rulesBase } from './drafts.js';
import { deepEqual } from './redraw.js';
import { createTab } from './tab.js';

const COLUMNS = 'flow:columns';
const RULES = 'flow:rules';
const CHECKS = 'flow:checks';
const NEW_COLUMN = 'flow:newColumn';
const NO_RULE = { restrict: false, targets: [], criteria: false };

/** What is saved of each slot, from an answer of the `flow` area. */
function savedOf(data) {
  const checks = { install: data.checks.install, commands: data.checks.commands, timeoutSeconds: data.checks.timeoutSeconds };
  return {
    columns: { base: data.columns.map(columnBase), fields: Object.fromEntries(data.columns.map((column) => [column.id, columnForm(column)])) },
    rules: {
      base: rulesBase(data.rules),
      fields: Object.fromEntries(data.rules.map(({ id, restrict, targets, criteria }) => [id, { restrict, targets, criteria }])),
    },
    checks: { base: checks, fields: checks },
  };
}

export function createFlow({ drafts, ...deps }) {
  const { el } = deps;

  /** Sends an action that saves the draft of `slot`; a second press before its answer is read does nothing. */
  function send(slot, component, item, name, context, applied, op) {
    if (drafts.busy(slot)) return;
    drafts.send(slot, { base: context.base, op });
    tab.act(component, item, name, context, applied, (done) => {
      drafts.answered(slot, done);
      tab.repaint();
    });
  }

  /** The note of a slot's conflict, next to its save button. */
  const note = (slot, saved) =>
    conflictNote(el, slot, drafts.status(slot, saved), {
      keep: () => {
        drafts.keepMine(slot, saved);
        tab.repaint();
      },
      theirs: () => {
        drafts.drop(slot);
        tab.repaint();
      },
    });

  const conflicted = (slot, saved) => ['changed', 'deleted'].includes(drafts.status(slot, saved));

  function columnsPart(data, saved, ui) {
    const edits = () => drafts.get(COLUMNS)?.value ?? {};
    const conflict = conflicted(COLUMNS, saved.columns);
    // Every one of these actions sends every column, names included.
    const hidden = data.columns.some((column) => column.titleHidden);
    const locked = conflict || hidden;
    // A switched-off agent stays a choice and says so; what is picked and saved is its name.
    const option = (agent) => ({ label: agent.off ? `${agent.name} (switched off)` : agent.name, value: agent.name });
    const agentOptions = [{ label: 'No agent', value: 'none' }, ...data.agents.map(option)];
    const criticOptions = data.agents.filter((agent) => agent.critic).map(option);

    function edit(id, field, value) {
      const next = structuredClone(edits());
      const fields = { ...next[id], [field]: value };
      // Back to what is saved: not an edit any more. While a save is on its way, what is saved is about to change.
      if (!drafts.busy(COLUMNS) && JSON.stringify(value) === JSON.stringify(saved.columns.fields[id]?.[field])) delete fields[field];
      if (Object.keys(fields).length > 0) next[id] = fields;
      else delete next[id];
      if (Object.keys(next).length > 0) drafts.edit(COLUMNS, saved.columns.base, next);
      else drafts.drop(COLUMNS);
    }
    const pick = (id, field, value) => {
      edit(id, field, value);
      tab.repaint();
    };

    /** What the actions send: every column with its drafted fields, and the columns that were typed against. */
    const context = (extra = {}) => ({
      ...extra,
      fromTab: true,
      base: drafts.get(COLUMNS)?.base ?? saved.columns.base,
      columns: data.columns.map((column) => {
        const form = { ...saved.columns.fields[column.id], ...edits()[column.id] };
        // Only the critics that have a chip: one that is gone could not be taken out, and would refuse every save.
        const critics = form.critics.filter((name) => criticOptions.some((option) => option.value === name));
        return { id: column.id, title: form.title, agentSel: [form.agent], wip: form.wip, closes: form.closes, criticSel: critics, criticRoundsText: form.rounds };
      }),
    });

    const row = (column, index) => {
      const id = column.id;
      const form = { ...columnForm(column), ...edits()[id] };
      const noAgent = form.agent === 'none';
      const action = (component, label, name, disabled, op, applied) =>
        ui.button(component, label, () => send(COLUMNS, component, id, name, context({ id }), applied, op), { variant: 'borderless', item: id, disabled });
      const line = ui.row(
        'flex-end',
        ui.field('flow_column_title', { label: 'Column', value: form.title, item: id, grow: 2, readOnly: column.titleHidden, input: (value) => edit(id, 'title', value) }),
        // A switched-off column is listed like any other, and marked.
        ...(column.off ? [ui.badge('switched off', 'warn')] : []),
        ui.chips('flow_column_agent', 'Agent', agentOptions, form.agent, (value) => pick(id, 'agent', value), { item: id }),
        ui.chips(
          'flow_column_critics',
          'Critics (need an agent)',
          criticOptions,
          form.critics,
          (value) => {
            // What is held now: a second press may come before the redraw.
            const critics = edits()[id]?.critics ?? column.critics;
            pick(id, 'critics', critics.includes(value) ? critics.filter((name) => name !== value) : [...critics, value]);
          },
          { item: id, disabled: noAgent },
        ),
        ui.field('flow_column_rounds', { label: 'Critic rounds', placeholder: String(data.defaultCriticRounds), value: form.rounds, variant: 'digits', item: id, disabled: noAgent, input: (value) => edit(id, 'rounds', value) }),
        ui.field('flow_column_limit', { label: 'Limit', placeholder: 'none', value: form.wip, variant: 'number', item: id, input: (value) => edit(id, 'wip', value) }),
        ui.checkbox('flow_column_closes', 'Closes the issue', form.closes, (value) => pick(id, 'closes', value), { item: id }),
        action('flow_column_up', '↑', 'flow.up', locked || index === 0, { move: { id, step: -1 } }),
        action('flow_column_down', '↓', 'flow.down', locked || index === data.columns.length - 1, { move: { id, step: 1 } }),
        action('flow_column_remove', 'Remove', 'flow.remove', locked, { remove: id }, () => drafts.removedColumn(id)),
      );
      return ui.card(column.titleHidden ? ui.column(line, hiddenNote(el)) : line);
    };

    const rows = data.columns.map(row);
    // A column that was removed outside stays in its place while it has edits, read-only.
    const entry = drafts.get(COLUMNS);
    // Not while this window's own action is read back: its Remove is no change from outside.
    for (const [at, before] of (drafts.busy(COLUMNS) ? [] : (entry?.base ?? [])).entries()) {
      if (!entry.value[before.id] || saved.columns.fields[before.id]) continue;
      const form = { ...columnForm(before), ...entry.value[before.id] };
      rows.splice(
        at,
        0,
        ui.card(
          ui.row(
            'flex-end',
            ui.plain(`${form.title} · Agent: ${form.agent === 'none' ? 'No agent' : form.agent} · Limit: ${form.wip || 'none'}`),
            ui.plain(DELETED, 'caption'),
          ),
        ),
      );
    }

    const newName = drafts.get(NEW_COLUMN)?.value ?? '';
    return [
      ...rows,
      ui.row(
        'flex-end',
        ui.field('flow_new_title', {
          label: 'New column',
          value: newName,
          input: (value) => (value ? drafts.edit(NEW_COLUMN, undefined, value) : drafts.drop(NEW_COLUMN)),
        }),
        ui.button(
          'flow_add_button',
          'Add column',
          () => {
            if (drafts.busy(COLUMNS)) return;
            const sent = context({ title: drafts.get(NEW_COLUMN)?.value ?? '' });
            drafts.send(NEW_COLUMN);
            drafts.send(COLUMNS, { base: sent.base, op: { add: sent.title.trim() } });
            // The typed name is kept when the column is refused.
            tab.act('flow_add_button', '', 'flow.add', sent, undefined, (done) => {
              drafts.answered(NEW_COLUMN, done);
              drafts.answered(COLUMNS, done);
              tab.repaint();
            });
          },
          { disabled: locked },
        ),
        ui.button('flow_save_button', 'Save flow', () => send(COLUMNS, 'flow_save_button', '', 'flow.save', context()), { variant: 'primary', disabled: locked }),
        note(COLUMNS, saved.columns),
      ),
    ];
  }

  function checksPart(data, saved, ui) {
    const form = { ...saved.checks.fields, ...drafts.get(CHECKS)?.value };
    const conflict = conflicted(CHECKS, saved.checks);
    const hidden = data.checks.hidden;
    const input = (field) => (value) => {
      const next = { ...saved.checks.fields, ...drafts.get(CHECKS)?.value, [field]: value };
      // Back to what is saved: no draft any more. While a save is on its way, what is saved is about to change.
      if (!drafts.busy(CHECKS) && deepEqual(next, saved.checks.fields)) drafts.drop(CHECKS);
      else drafts.edit(CHECKS, saved.checks.base, next);
    };
    // A draft holds all three fields, so none is typed in while one is hidden.
    const readOnly = hidden.install || hidden.commands;
    const commands = (id, field, label) => [
      ui.field(id, { label, value: form[field], variant: 'longText', grow: 0, readOnly, input: input(field) }),
      ...(hidden[field] ? [hiddenNote(el)] : []),
    ];
    return [
      ui.text('Checks', 'h4'),
      ui.text(data.checks.summary, 'caption'),
      ...(data.admin
        ? [
            ...commands('flow_checks_install', 'install', 'Install commands (with network, one per line, e.g. npm ci --ignore-scripts)'),
            ...commands('flow_checks_commands', 'commands', 'Check commands (no network, one per line, e.g. npx tsc --noEmit)'),
            ui.field('flow_checks_timeout', { label: 'Time limit per command (seconds)', value: form.timeoutSeconds, variant: 'number', readOnly, input: input('timeoutSeconds') }),
            ui.button(
              'flow_checks_save',
              'Save checks',
              () => {
                const sent = { ...saved.checks.fields, ...drafts.get(CHECKS)?.value };
                send(CHECKS, 'flow_checks_save', '', 'checks.save', { ...sent, base: drafts.get(CHECKS)?.base ?? saved.checks.base });
              },
              { variant: 'primary', disabled: conflict || readOnly },
            ),
            note(CHECKS, saved.checks),
          ]
        : []),
    ];
  }

  function rulesPart(data, saved, ui) {
    if (!data.admin) return [];
    const edits = () => drafts.get(RULES)?.value ?? {};
    const formOf = (id) => ({ ...NO_RULE, ...saved.rules.fields[id], ...edits()[id] });
    function edit(id, field, value) {
      const next = structuredClone(edits());
      const fields = { ...next[id], [field]: value };
      // Back to what is saved: not an edit any more, unless a save is on its way.
      const before = { ...NO_RULE, ...saved.rules.fields[id] }[field];
      const sorted = (one) => (Array.isArray(one) ? [...one].sort() : one);
      if (!drafts.busy(RULES) && deepEqual(sorted(value), sorted(before))) delete fields[field];
      if (Object.keys(fields).length > 0) next[id] = fields;
      else delete next[id];
      if (Object.keys(next).length > 0) drafts.edit(RULES, saved.rules.base, next);
      else drafts.drop(RULES);
      tab.repaint();
    }
    const targetOptions = data.columns.map((column) => ({ label: column.title, value: column.id }));
    const rows = data.rules.map((rule) => {
      const form = formOf(rule.id);
      return ui.card(
        ui.row(
          'center',
          ui.text(rule.title, 'h4'),
          ui.checkbox('rules_restrict', 'Only allow moves to:', form.restrict, (value) => edit(rule.id, 'restrict', value), { item: rule.id }),
          ui.chips(
            'rules_targets',
            'Allowed targets',
            targetOptions,
            form.targets,
            (value) => {
              const { targets } = formOf(rule.id);
              edit(rule.id, 'targets', targets.includes(value) ? targets.filter((id) => id !== value) : [...targets, value]);
            },
            { item: rule.id },
          ),
          ui.checkbox('rules_criteria', 'Entering needs all acceptance criteria checked', form.criteria, (value) => edit(rule.id, 'criteria', value), { item: rule.id }),
        ),
      );
    });
    return [
      ui.text('Flow rules (admins only)', 'h4'),
      ui.text(
        'A column that is not restricted lets a spec move to any column. A restricted column with no target allows no move. A move that breaks a rule is refused, and the message names the rule. A spec with no acceptance criteria meets "all criteria checked".',
        'caption',
      ),
      ...rows,
      ui.button(
        'flow_rules_save',
        'Save rules',
        () =>
          send(RULES, 'flow_rules_save', '', 'rules.save', {
            rows: data.rules.map((rule) => ({ id: rule.id, ...formOf(rule.id) })),
            base: drafts.get(RULES)?.base ?? saved.rules.base,
          }),
        { variant: 'primary', disabled: conflicted(RULES, saved.rules) },
      ),
      note(RULES, saved.rules),
    ];
  }

  const tab = createTab(deps, {
    name: 'flow',
    areas: ['flow', 'checks'],
    url: () => '/api/areas/flow',
    arrived(data) {
      const saved = savedOf(data);
      return [
        // Before the drafts are compared with what is saved.
        drafts.keepExisting({
          agents: data.agents.map((agent) => agent.name),
          critics: data.agents.filter((agent) => agent.critic).map((agent) => agent.name),
          columns: data.columns.map((column) => column.id),
        }),
        drafts.read(COLUMNS, saved.columns),
        drafts.read(RULES, saved.rules),
        drafts.read(CHECKS, saved.checks),
        drafts.read(NEW_COLUMN, null),
      ].includes(true);
    },
    draw(data, ui) {
      const saved = savedOf(data);
      return ui.column(
        ui.text(data.roles, 'caption'),
        ui.text('Each column is a step of the flow and a `flow:` label on GitHub. A spec that enters a column with an agent is handed to that agent.', 'caption'),
        ...columnsPart(data, saved, ui),
        ...checksPart(data, saved, ui),
        ...rulesPart(data, saved, ui),
      );
    },
  });
  return tab;
}
