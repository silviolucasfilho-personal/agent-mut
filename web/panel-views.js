// What the panels of the browser show (see panels.js): Settings, Health, Langfuse, the trace tree and the run report, as
// src/agents/views/panels.ts and src/agents/actions/run.ts have them; the spec panel and the chat have their own modules. Each is made for one open panel and answers what
// `createTab` of tab.js takes: the area it reads, how it is drawn, and what an answer of the area asks for.

import { chatPanel } from './chat-input.js';
import { conflictNote, hiddenNote } from './draft-note.js';
import { deepEqual } from './redraw.js';
import { archiveConfirmation, specPanel } from './spec-panel.js';
import { toggleExpanded, treeKey, visibleRows } from './tree.js';

/** Copies of the server's sentences: `LANGFUSE_SEARCH_FIRST` of src/agents/views/data.ts; a test checks that it matches. */
export const SEARCH_FIRST = 'Fill in the filters and press Search to read the traces.';

/** The text of `missingItem({ outcome: 'nothing' }, 'run', id)` of src/core/failures.ts; a test checks that they match. */
export const runGone = (id) => `The run "${id}" was not found. It may have been removed or renamed, or it was never there. Nothing was changed. Look at what is there now and try again.`;

const SETTINGS_DRAFT = 'settings';
const FILTERS_DRAFT = 'langfuse';
const NO_FILTERS = { issue: '', step: '', run: '', outcome: '', showCost: false };

/**
 * Settings. `panel` is `{ entry, tab(), save(), act(component, name, context, applied, settled), close(), open(kind,
 * options), gone(message), startId() }`: `entry` is what the window keeps of the open panel.
 */
function settings({ el, drafts }, panel) {
  const savedOf = ({ assistant }) => {
    const form = { harness: assistant.harness, model: assistant.model };
    return { base: form, fields: form };
  };
  const formOf = (saved) => ({ ...saved.fields, ...drafts.get(SETTINGS_DRAFT)?.value });

  /** A form that is back to what is saved is no draft, unless a save is on its way. */
  function keep(saved, field, value) {
    const next = { ...formOf(saved), [field]: value };
    if (deepEqual(next, saved.fields) && !drafts.busy(SETTINGS_DRAFT)) drafts.drop(SETTINGS_DRAFT);
    else drafts.edit(SETTINGS_DRAFT, saved.base, next);
  }

  function save(saved) {
    if (drafts.busy(SETTINGS_DRAFT)) return;
    const entry = drafts.get(SETTINGS_DRAFT);
    const base = entry ? entry.base : saved.base;
    const sent = structuredClone(entry?.value);
    const context = { ...formOf(saved), base };
    drafts.send(SETTINGS_DRAFT, { base });
    panel.act(
      'settings_save',
      'settings.save',
      context,
      () => {
        // What was typed since the press stays.
        if (deepEqual(drafts.get(SETTINGS_DRAFT)?.value, sent)) drafts.drop(SETTINGS_DRAFT);
      },
      (done) => {
        drafts.answered(SETTINGS_DRAFT, done);
        panel.tab().repaint();
      },
    );
  }

  return {
    areas: ['settings'],
    url: () => '/api/areas/settings',
    arrived: (data) => drafts.read(SETTINGS_DRAFT, savedOf(data)),
    draw(data, ui) {
      const saved = savedOf(data);
      const form = formOf(saved);
      // A save writes both fields, so while the model is hidden nothing is picked, typed or saved.
      const locked = data.assistant.redacted === true;
      const status = drafts.status(SETTINGS_DRAFT, saved);
      const providers = data.providers.map((provider) => ({
        label: provider.unavailable ? `${provider.name} (${provider.unavailable})` : provider.name,
        value: provider.id,
        disabled: !provider.available,
      }));
      return ui.column(
        ui.text('Settings', 'h3'),
        ui.text('The provider of the Ask box, of "Draft with the model" and of the screens of the agents you build. Column agents keep their own harness.', 'caption'),
        ui.chips(
          'settings_provider',
          'Provider',
          providers,
          form.harness,
          (value) => {
            keep(saved, 'harness', value);
            panel.tab().repaint();
          },
          { disabled: locked },
        ),
        ui.text('Through the Anthropic API these calls are billed per token on your key; through the Claude Code CLI they count against its usage limit.', 'caption'),
        ui.field('settings_model', { label: "Model (optional; empty means the provider's default)", value: form.model, grow: 0, readOnly: locked, input: (value) => keep(saved, 'model', value) }),
        ...(locked ? [hiddenNote(el)] : []),
        ui.plain(data.current),
        ui.row(
          '',
          ui.button('settings_save', 'Save', () => save(saved), { variant: 'primary', disabled: locked || status === 'changed' || status === 'deleted' }),
          ui.button('settings_close', 'Close', () => panel.close()),
          conflictNote(el, SETTINGS_DRAFT, status, {
            keep: () => {
              drafts.keepMine(SETTINGS_DRAFT, saved);
              panel.tab().repaint();
            },
            theirs: () => {
              drafts.drop(SETTINGS_DRAFT);
              panel.tab().repaint();
            },
          }),
        ),
      );
    },
    closed: () => drafts.drop(SETTINGS_DRAFT),
  };
}

function health(_deps, panel) {
  return {
    areas: ['health'],
    url: () => '/api/areas/health',
    send: () => panel.act('health_check', 'doctor.run', {}),
    draw(data, ui) {
      const state = ui.plain(data.state);
      state.setAttribute('aria-live', 'polite');
      return ui.column(
        ui.text('Health', 'h3'),
        state,
        ui.plain(data.summary),
        ui.column(
          ...data.rows.map((row) =>
            ui.card(ui.column(ui.row('center', ui.badge(row.level, row.tone), ui.plain(row.name, 'h5')), ui.plain(row.found), ui.plain(row.todo, 'caption'))),
          ),
        ),
        ui.row('', ui.button('health_check', 'Check again', () => panel.act('health_check', 'doctor.run', {}), { variant: 'primary' }), ui.button('health_close', 'Close', () => panel.close())),
      );
    },
  };
}

function langfuse({ el, drafts }, panel) {
  const formOf = () => ({ ...NO_FILTERS, ...drafts.get(FILTERS_DRAFT)?.value });
  function keep(field, value) {
    const next = { ...formOf(), [field]: value };
    if (deepEqual(next, NO_FILTERS)) drafts.drop(FILTERS_DRAFT);
    else drafts.edit(FILTERS_DRAFT, undefined, next);
  }
  /** What the app holds of an earlier opening of the panel: not shown until this window searches or it changes. */
  const found = (data) => JSON.stringify([data.traces, data.push]);
  const send = () => {
    panel.entry.asked = panel.startId();
    panel.act('langfuse_search', 'langfuse.open', {});
  };

  return {
    areas: ['langfuse'],
    url: () => '/api/areas/langfuse',
    send,
    arrived(data) {
      // After a restart the app holds no panel: it is opened again, so that the prompts and links are read.
      if (data.on && !data.open && panel.entry.asked !== panel.startId()) send();
      if (data.open && panel.entry.stale === undefined) {
        panel.entry.stale = found(data);
        panel.save();
      }
      return false;
    },
    draw(data, ui) {
      if (!data.on) return ui.column(ui.plain(data.off));
      const form = formOf();
      const stale = panel.entry.stale === undefined || panel.entry.stale === found(data);
      const traces = stale ? { state: SEARCH_FIRST, rows: [] } : data.traces;
      const searched = () => {
        panel.entry.stale = null;
        panel.save();
      };
      const field = (id, key, label, variant) => ui.field(id, { label, value: form[key], variant, input: (value) => keep(key, value) });
      const search = () => {
        const { issue, step, run, outcome, showCost } = formOf();
        searched();
        panel.act('langfuse_search', 'langfuse.traces', { issue, step, run, outcome: [outcome], showCost });
      };
      const status = ui.plain(traces.state, 'caption');
      status.setAttribute('aria-live', 'polite');
      return ui.column(
        ui.text('Langfuse', 'h3'),
        ui.text('Prompts', 'h4'),
        ui.plain(data.prompts.state, 'caption'),
        ui.column(...data.prompts.rows.map((row) => ui.card(ui.row('center', ui.plain(row.agent, 'h5'), ui.plain(row.source))))),
        ui.button('langfuse_push_button', 'Create missing prompts', () => {
          searched();
          panel.act('langfuse_push_button', 'langfuse.push', {});
        }),
        ui.plain(stale ? '' : data.push),
        el('hr', { class: 'divider' }),
        ui.text('Traces', 'h4'),
        ui.row('flex-end', field('langfuse_issue', 'issue', 'Issue', 'number'), field('langfuse_step', 'step', 'Step'), field('langfuse_run', 'run', 'Run')),
        ui.chips(
          'langfuse_outcome',
          'Outcome',
          [{ label: 'All', value: '' }, ...data.outcomes.map((outcome) => ({ label: outcome, value: outcome }))],
          form.outcome,
          (value) => {
            keep('outcome', value);
            panel.tab().repaint();
          },
        ),
        ui.checkbox('langfuse_show_cost', 'Show cost', form.showCost, (value) => keep('showCost', value)),
        ui.button('langfuse_search', 'Search', search, { variant: 'primary' }),
        status,
        ui.column(
          ...traces.rows.map((row) => {
            const step = ui.plain(row.step);
            step.style.flex = '1 1 0';
            return ui.card(
              ui.row(
                'center',
                ui.text(row.time, 'caption'),
                step,
                ui.plain(row.issue, 'caption'),
                ui.plain(row.outcome),
                ui.text(row.duration, 'caption'),
                ui.text(row.cost ?? '', 'caption'),
                ui.text(row.open),
                ui.button('langfuse_trace_tree', 'Show the tree', () => panel.open('trace_tree', { id: row.traceId, opener: `langfuse_trace_tree|${row.traceId}` }), {
                  variant: 'borderless',
                  item: row.traceId,
                }),
              ),
            );
          }),
        ),
        ui.plain(traces.costs ?? '', 'caption'),
        el('hr', { class: 'divider' }),
        ui.text('Links', 'h4'),
        ui.plain(data.links.state, 'caption'),
        ui.text(data.links.text),
      );
    },
    closed: () => drafts.drop(FILTERS_DRAFT),
  };
}

/** The detail of the node `id`, looked for in the whole tree. */
function detailOf(nodes, id) {
  for (const node of nodes) {
    const found = node.id === id ? node.detail : detailOf(node.children ?? [], id);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The trace tree. Which nodes are open and which is selected are the window's own. */
function traceTree({ el }, panel) {
  const { entry } = panel;
  let seed;
  let expanded = [];
  let selected = '';
  let focused;
  const send = () => {
    entry.asked = panel.startId();
    panel.act('tree_read', 'spec.tree', { trace: entry.id });
  };

  return {
    areas: ['traceTree'],
    url: () => `/api/areas/traceTree?trace=${encodeURIComponent(entry.id)}`,
    send,
    arrived(data) {
      // A tree that was never read, as after a restart, is read.
      if (!data.read && entry.asked !== panel.startId()) send();
      return false;
    },
    draw(data, ui) {
      const next = JSON.stringify([data.expanded, data.nodes[0]?.id ?? '']);
      if (next !== seed) {
        seed = next;
        expanded = data.expanded.map(String);
        selected = data.nodes[0]?.id ?? '';
        focused = undefined;
      }
      const split = el('div', { class: 'row' });
      split.style.alignItems = 'stretch';
      const itemKey = (id) => `trace_nodes|${id}`;

      /** Draws the tree and the detail again, and puts the focus on the node `focus`. */
      function fill(focus) {
        const rows = visibleRows(data.nodes, expanded, 40);
        const current = (rows.find((row) => row.id === focused) ?? rows.find((row) => row.id === selected) ?? rows[0])?.id;
        const redraw = (id) => {
          focused = id;
          fill(id);
        };
        const select = (id) => {
          selected = id;
          redraw(id);
        };
        const tree = el('div', { class: 'tree', role: 'tree', 'aria-label': 'Tree', dataset: { key: 'trace_nodes' } });
        for (const row of rows) {
          const toggle = () => {
            expanded = toggleExpanded(expanded, row.id);
            redraw(row.id);
          };
          const arrow = row.hasChildren
            ? el('button', { type: 'button', class: 'tree-arrow', tabIndex: -1, 'aria-hidden': 'true', onclick: toggle }, row.isExpanded ? '▾' : '▸')
            : el('span', { class: 'tree-arrow', 'aria-hidden': 'true' });
          const item = el(
            'div',
            {
              class: row.id === selected ? 'tree-item tree-selected' : 'tree-item',
              role: 'treeitem',
              'aria-level': String(row.depth + 1),
              'aria-selected': String(row.id === selected),
              'aria-expanded': row.hasChildren ? String(row.isExpanded) : undefined,
              tabIndex: row.id === current ? 0 : -1,
              dataset: { key: itemKey(row.id) },
              onkeydown: (event) => {
                const move = treeKey(rows, row.id, expanded, event.key);
                if (!move) return;
                event.preventDefault();
                expanded = move.expanded;
                if (move.select !== undefined) select(move.select);
                else redraw(move.focusedId);
              },
            },
            arrow,
            el('span', { class: 'tree-label', onclick: () => select(row.id) }, row.label),
          );
          item.style.paddingLeft = `${row.depth * 1.25}rem`;
          tree.append(item);
        }
        split.replaceChildren(rows.length === 0 ? el('p', { class: 'empty' }, 'Nothing to show.') : tree, ui.plain(detailOf(data.nodes, selected) ?? ''));
        if (focus !== undefined) split.querySelector(`[data-key="${CSS.escape(itemKey(focus))}"]`)?.focus();
      }
      fill();
      return ui.column(ui.text('Trace tree', 'h3'), ui.plain(data.trace, 'caption'), ui.plain(data.text), split);
    },
  };
}

/** The report of one run, with a picker of the newest runs to see another. */
function runReport({ el }, panel) {
  const { entry } = panel;
  const show = () => {
    entry.id = entry.pick ?? entry.id;
    delete entry.pick;
    panel.save();
    panel.tab().refresh();
  };

  return {
    areas: ['runs'],
    url: () => `/api/areas/runs?report=${encodeURIComponent(entry.id)}`,
    arrived(data) {
      if (data.report === null) panel.gone(runGone(entry.id));
      return false;
    },
    draw(data, ui) {
      const picked = entry.pick ?? entry.id;
      const choices = data.choices.map((choice) =>
        el(
          'label',
          { class: 'checkbox' },
          el('input', {
            type: 'radio',
            name: 'report_runs',
            checked: choice.value === picked,
            dataset: ui.place('report_runs', choice.value),
            onchange: () => {
              entry.pick = choice.value;
              panel.save();
              // Drawn again with the same data, so that the pick holds over a redraw.
              panel.tab().repaint();
            },
          }),
          el('span', {}, choice.label),
        ),
      );
      return ui.column(
        ui.text('Run report', 'h3'),
        el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Run'), el('div', { class: 'choices', role: 'group', 'aria-label': 'Run' }, ...choices)),
        ui.row('', ui.button('report_show', 'Show this run', show, { variant: 'primary' }), ui.button('report_close', 'Close', () => panel.close())),
        ui.column(...data.lines.map((line) => ui.plain(line))),
      );
    },
  };
}

/** By the id of the surface that the server makes for each. */
export const PANEL_VIEWS = { settings, health, langfuse, trace_tree: traceTree, run_report: runReport, spec: specPanel, archive: archiveConfirmation, chat: chatPanel };
