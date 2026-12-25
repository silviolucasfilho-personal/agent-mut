// The components of the main `app` surface: the header, the status card, the Ask box and the tabs
// Board, Flow, Agents, Activity, Archived, Dependencies, Insights, Steps and Screens. Plain functions of a context object, with no
// state of their own; the dashboard calls them and sends the result to the renderer.

import { Builder, bind, each, event } from '../../a2ui/protocol.ts';
import type { Component } from '../../a2ui/protocol.ts';
import type { Store } from '../../core/store.ts';
import { agentNames } from '../../core/activity.ts';
import { DONE_MODES } from '../../core/doneFilter.ts';
import { DEFAULT_CRITIC_ROUNDS } from '../../core/flow.ts';
import { stepsOptions } from '../../core/stepsView.ts';
import type { StepsOptions } from '../../core/stepsView.ts';
import { GRAPH_EMPTY } from './data.ts';
import { insightsTab } from './insights.ts';
import { API_KEY_MISSING, HARNESSES, TOOL_HARNESSES, TRACES_API_ONLY, toolUnavailable } from '../harness.ts';

/** What the components of the `app` surface read from the dashboard. */
export interface AppContext {
  store: Store;
  /** Whether the user is an admin; unknown counts as a member. */
  admin: boolean;
  /** Whether an API harness can be used: the entry point found its key. */
  apiKeySet: boolean;
  /** What the Steps tab's pickers offer; from the whole ledger with no run selected when left out. */
  stepsOptions?: StepsOptions;
}

/**
 * The choice of the `traces` tool in the Agents tab, with the offered harnesses it is not available on and why:
 * "Read Langfuse traces (not available on Claude Code, Pi and Google Antigravity: …)".
 */
export function tracesChoiceLabel(): string {
  const without = HARNESSES.filter((harness) => !harness.unavailable && toolUnavailable(harness.id, 'traces') !== undefined).map((harness) => harness.name);
  const names = without.length > 1 ? `${without.slice(0, -1).join(', ')} and ${without[without.length - 1]}` : without.join('');
  return without.length === 0 ? 'Read Langfuse traces' : `Read Langfuse traces (not available on ${names}: ${TRACES_API_ONLY})`;
}

export function appComponents(ctx: AppContext): Component[] {
  const ui = new Builder('app');

  const header = ui.row(
    [
      ui.text('agent-mut', 'h2'),
      ui.add('Text', { text: bind('/info'), variant: 'caption', weight: 1 }),
      // The label says the current state; pressing it switches.
      ui.add('Button', { child: ui.text(bind('/autoSync')), action: event('sync.auto'), variant: 'borderless' }, 'auto_sync'),
      ui.button('Sync with GitHub', event('sync.run'), 'primary', 'sync_button'),
      ui.button('Chat', event('chat.open'), 'borderless', 'chat_button'),
      ui.button('Settings', event('settings.open'), 'borderless', 'settings_button'),
      // "Health", or "Health · N failed" after a check with failures (`healthLabel`). Fixed ids keep the generated ids as they were.
      ui.add('Button', { child: ui.add('Text', { text: bind('/healthLabel') }, 'health_label'), action: event('doctor.run'), variant: 'borderless' }, 'health_button'),
      // Shown with Langfuse on and off: the panel says when it is off.
      ui.add('Button', { child: ui.add('Text', { text: 'Langfuse' }, 'langfuse_label'), action: event('langfuse.open'), variant: 'borderless' }, 'langfuse_button'),
    ],
    { align: 'center' },
  );
  // What the agents last did, on a line of its own so that a long answer has room.
  const status = ui.add('Card', { child: ui.add('Text', { text: bind('/status'), '@accessibility': { live: 'polite' } }, 'status_text') }, 'status_card');

  const prompt = ui.row(
    [
      ui.add('TextField', {
        label: 'Ask the agents',
        placeholder: 'e.g. "Use the columns Ideas, Doing, Done" or "Show a table of the specs that are not shared"',
        value: bind('/prompt'),
        weight: 1,
      }, 'ask_prompt'),
      ui.button('Ask', event('chat.send', { text: bind('/prompt'), from: 'header' }), undefined, 'ask_button'),
    ],
    { align: 'end' },
  );

  // The tabs are built in this order, so that the generated ids stay the same.
  const board = boardTab(ui, ctx);
  const flow = flowTab(ui, ctx);
  const agents = agentsTab(ui, ctx);
  const activity = activityTab(ui, ctx);
  const archived = archivedTab(ui, ctx);
  const dependencies = dependenciesTab(ui, ctx);
  const insights = insightsTab(ui);
  const steps = stepsTab(ui, ctx);
  const screens = screensTab(ui);
  const files = filesTab(ui);

  const tabs = ui.add(
    'Tabs',
    {
      tabs: [
        { title: 'Board', child: board },
        { title: 'Dependencies', child: dependencies },
        { title: 'Archived', child: archived },
        { title: 'Flow', child: flow },
        { title: 'Agents', child: agents },
        { title: 'Activity', child: activity },
        { title: 'Steps', child: steps },
        { title: 'Insights', child: insights },
        { title: 'Screens', child: screens },
        { title: 'Files', child: files },
      ],
    },
    'main_tabs',
  );

  ui.column([header, status, prompt, tabs], {}, 'root');
  return ui.components;
}

export function boardTab(ui: Builder, ctx: AppContext): string {
  const flow = ctx.store.flow;

  // Board: one drop target per flow column; the cards come from the data model.
  const cardBody = ui.column([
    ui.text(bind('title')),
    ui.row([ui.add('Badge', { text: bind('ref') }), ui.add('Badge', { text: bind('state'), tone: bind('tone') })]),
    // What the agent is doing now: plain text, since a path may hold Markdown characters. A fixed id keeps the generated ids as they were.
    ui.add('Text', { text: bind('progress'), plain: true, variant: 'caption' }, 'card_progress'),
    ui.text(bind('pr')),
    ui.text(bind('claim')),
  ]);
  const card = ui.add('KanbanCard', { child: cardBody, dragData: bind('id'), action: event('spec.open', { id: bind('id') }) }, 'board_card');
  const columns = flow.columns.map((column) =>
    ui.add(
      'KanbanColumn',
      {
        title: column.agent ? `${column.title} · ${column.agent}` : column.title,
        count: bind(`/counts/${column.id}`),
        children: each(`/board/${column.id}`, card),
        dropAction: event('spec.move', { column: column.id }),
        weight: 1,
      },
      `board_column_${column.id}`,
    ),
  );
  return ui.column([
    // The autonomous run: one button starts it, one stops it, and the line shows where it is.
    ui.row(
      [
        ui.add('Text', { text: bind('/run/summary'), weight: 1 }, 'run_summary'),
        ui.button('Start run', event('run.start'), 'primary', 'run_start_button'),
        ui.button('Stop run', event('run.stop'), undefined, 'run_stop_button'),
        // Fixed ids, so that the generated ids of the rest of the surface stay as they were.
        ui.add('Button', { child: ui.add('Text', { text: 'Report' }, 'run_report_label'), action: event('run.report') }, 'run_report_button'),
      ],
      { align: 'center' },
      'run_row',
    ),
    iterationRow(ui, ctx),
    ui.row(
      [
        ui.add('TextField', { label: 'New spec', placeholder: 'What should be built?', value: bind('/draft/title'), weight: 1 }, 'board_new_title'),
        ui.button('Add spec', event('spec.create', { title: bind('/draft/title') }), undefined, 'board_add_spec'),
      ],
      { align: 'end' },
      'board_new_row',
    ),
    // The filter of the closing column(s), only when the flow has one; the Done column's count reads "shown of total".
    ...(flow.columns.some((c) => c.closes)
      ? [
          ui.add(
            'ChoicePicker',
            {
              label: 'Done column',
              options: DONE_MODES.map((m) => ({ label: m.label, value: m.value })),
              value: bind('/doneFilter'),
              variant: 'mutuallyExclusive',
              displayStyle: 'chips',
              action: event('spec.doneFilter', { mode: bind('/doneFilter') }),
            },
            'board_done_filter',
          ),
        ]
      : []),
    ui.row(columns, { align: 'stretch' }, 'board_row'),
  ], {}, 'board_tab');
}

/**
 * The iteration row of the Board tab: work done outside the board (`agent-mut iteration`). The status line is plain
 * text, since the title is the user's; the field and button start an iteration when none is open, and end the open
 * one otherwise. The dashboard rebuilds the components when that changes. Fixed ids, so that the generated ids of the
 * rest of the surface stay as they were.
 */
export function iterationRow(ui: Builder, ctx: AppContext): string {
  const open = ctx.store.iteration !== undefined;
  const status = ui.add('Text', { text: bind('/iteration/status'), plain: true, weight: 1 }, 'iteration_status');
  const field = open
    ? ui.add('TextField', { label: 'Outcome', placeholder: 'What did it achieve? One paragraph.', value: bind('/iteration/outcome'), weight: 1 }, 'iteration_outcome')
    : ui.add('TextField', { label: 'Iteration', placeholder: 'What are you working on outside the board?', value: bind('/iteration/title'), weight: 1 }, 'iteration_title');
  const button = open
    ? ui.add('Button', { child: ui.add('Text', { text: 'End iteration' }, 'iteration_end_label'), action: event('iteration.end', { outcome: bind('/iteration/outcome') }) }, 'iteration_end_button')
    : ui.add('Button', { child: ui.add('Text', { text: 'Start iteration' }, 'iteration_start_label'), action: event('iteration.start', { title: bind('/iteration/title') }) }, 'iteration_start_button');
  return ui.row([status, field, button], { align: 'end' }, 'iteration_row');
}

export function flowTab(ui: Builder, ctx: AppContext): string {
  // Flow: the columns are edited in the data model and sent back whole, also those that a view does not draw.
  const all = { columns: bind('/flow/columns'), fromTab: true };
  // ↑ and ↓ move past the nearest shown column; they are off where there is none, and under a sort.
  const move = (label: string, name: 'up' | 'down'): string =>
    ui.add(
      'Button',
      {
        child: ui.text(label, undefined, `flow_column_${name}_label`),
        action: event(`flow.${name}`, { id: bind('id'), shown: bind('/flow/shown'), ...all }),
        variant: 'borderless',
        disabledFor: { value: bind(`${name}Off`), values: ['off'] },
      },
      `flow_column_${name}`,
    );
  const agentOptions = [{ label: 'No agent', value: 'none' }, ...ctx.store.agents().map((a) => ({ label: a.name, value: a.name }))];
  const criticOptions = ctx.store.agents().filter((a) => a.role === 'critic').map((a) => ({ label: a.name, value: a.name }));
  const flowRow = ui.add(
    'Card',
    {
      child: ui.row(
        [
          ui.add('TextField', { label: 'Column', value: bind('title'), weight: 2 }, 'flow_column_title'),
          ui.add('ChoicePicker', { label: 'Agent', options: agentOptions, value: bind('agentSel'), displayStyle: 'chips', weight: 3 }, 'flow_column_agent'),
          ui.add(
            'ChoicePicker',
            { label: 'Critics (need an agent)', options: criticOptions, value: bind('criticSel'), variant: 'multipleSelection', displayStyle: 'chips', weight: 3, disabledFor: { value: bind('agentSel'), values: ['none'] } },
            'flow_column_critics',
          ),
          ui.add(
            'TextField',
            { label: 'Critic rounds', placeholder: String(DEFAULT_CRITIC_ROUNDS), value: bind('criticRoundsText'), variant: 'digits', disabledFor: { value: bind('agentSel'), values: ['none'] } },
            'flow_column_rounds',
          ),
          ui.add('TextField', { label: 'Limit', placeholder: 'none', value: bind('wip'), variant: 'number' }, 'flow_column_limit'),
          ui.add('CheckBox', { label: 'Closes the issue', value: bind('closes') }, 'flow_column_closes'),
          move('↑', 'up'),
          move('↓', 'down'),
          ui.button('Remove', event('flow.remove', { id: bind('id'), ...all }), 'borderless', 'flow_column_remove'),
        ],
        { align: 'end' },
        'flow_row_fields',
      ),
    },
    'flow_row',
  );
  const targetOptions = ctx.store.flow.columns.map((c) => ({ label: c.title, value: c.id }));
  const rulesRow = ui.add(
    'Card',
    {
      child: ui.row(
        [
          ui.text(bind('title'), 'h4', 'rules_title'),
          ui.add('CheckBox', { label: 'Only allow moves to:', value: bind('restrict') }, 'rules_restrict'),
          ui.add('ChoicePicker', { label: 'Allowed targets', options: targetOptions, value: bind('targets'), variant: 'multipleSelection', displayStyle: 'chips', weight: 3 }, 'rules_targets'),
          ui.add('CheckBox', { label: 'Entering needs all acceptance criteria checked', value: bind('criteria') }, 'rules_criteria'),
        ],
        { align: 'center' },
        'rules_row_fields',
      ),
    },
    'rules_row',
  );
  // The two rows and the title above had counter ids: the ids after them stay as they were.
  ui.skip(3);
  return ui.column([
    ui.text(bind('/roles'), 'caption', 'flow_roles'),
    ui.text(
      'Each column is a step of the flow and a `flow:` label on GitHub. A spec that enters a column with an agent is handed to that agent.',
      'caption',
      'flow_help',
    ),
    // Empty, and so hidden, unless the view sorts the columns.
    ui.add('Text', { text: bind('/flow/sortNote'), variant: 'caption' }, 'flow_sort_note'),
    ui.add('List', { children: { ...each('/flow/columns', flowRow), order: '/flow/order' } }, 'flow_list'),
    ui.row(
      [
        ui.add('TextField', { label: 'New column', value: bind('/flow/newTitle'), weight: 1 }, 'flow_new_title'),
        ui.button('Add column', event('flow.add', { title: bind('/flow/newTitle'), ...all }), undefined, 'flow_add_button'),
        ui.button('Save flow', event('flow.save', all), 'primary', 'flow_save_button'),
      ],
      { align: 'end' },
      'flow_add_row',
    ),
    // Checks: everybody sees them; only an admin edits them (the server refuses a member as well).
    ui.text('Checks', 'h4', 'flow_checks_title'),
    ui.text(bind('/flow/checks/summary'), 'caption', 'flow_checks_summary'),
    ...(ctx.admin
      ? [
          ui.add('TextField', { label: 'Install commands (with network, one per line, e.g. npm ci --ignore-scripts)', value: bind('/flow/checks/install'), variant: 'longText' }, 'flow_checks_install'),
          ui.add('TextField', { label: 'Check commands (no network, one per line, e.g. npx tsc --noEmit)', value: bind('/flow/checks/commands'), variant: 'longText' }, 'flow_checks_commands'),
          ui.add('TextField', { label: 'Time limit per command (seconds)', value: bind('/flow/checks/timeoutSeconds'), variant: 'number' }, 'flow_checks_timeout'),
          ui.button(
            'Save checks',
            event('checks.save', { install: bind('/flow/checks/install'), commands: bind('/flow/checks/commands'), timeoutSeconds: bind('/flow/checks/timeoutSeconds') }),
            'primary',
            'flow_checks_save',
          ),
        ]
      : []),
    // Rules: one row per column, for admins only. The server refuses a member as well.
    ...(ctx.admin
      ? [
          ui.text('Flow rules (admins only)', 'h4', 'flow_rules_title'),
          ui.text(
            'A column that is not restricted lets a spec move to any column. A restricted column with no target allows no move. A move that breaks a rule is refused, and the message names the rule. A spec with no acceptance criteria meets "all criteria checked".',
            'caption',
            'flow_rules_help',
          ),
          ui.add('List', { children: each('/flow/rules', rulesRow) }, 'flow_rules_list'),
          ui.button('Save rules', event('rules.save', { rows: bind('/flow/rules') }), 'primary', 'flow_rules_save'),
        ]
      : []),
  ], {}, 'flow_tab');
}

export function agentsTab(ui: Builder, ctx: AppContext): string {
  // Agents: the list, and a form to build a new one by hand or with the model.
  const agentRow = ui.add(
    'Card',
    {
      child: ui.row(
        [
          ui.column([ui.text(bind('name'), 'h4'), ui.text(bind('description')), ui.text(bind('instructions'), 'caption')], { weight: 1 }),
          ui.add('Badge', { text: bind('harness') }),
          ui.add('Badge', { text: bind('tools'), tone: bind('toolsTone') }),
          ui.add('Badge', { text: bind('state'), tone: bind('tone') }),
          ui.button('Edit', event('agent.edit', { name: bind('name') }), 'borderless', 'agents_edit'),
          ui.button('Delete', event('agent.delete', { name: bind('name') }), 'borderless', 'agents_delete'),
        ],
        { align: 'center' },
      ),
    },
    'agent_row',
  );
  const draft = {
    name: bind('/agentDraft/name'),
    description: bind('/agentDraft/description'),
    instructions: bind('/agentDraft/instructions'),
    tools: bind('/agentDraft/tools'),
    critic: bind('/agentDraft/critic'),
    harness: bind('/agentDraft/harness'),
    model: bind('/agentDraft/model'),
  };
  return ui.column([
    ...(ctx.admin ? [] : [ui.text('Only an admin can change agents. You can still change the tools of an agent here; others apply a change you share only once an admin edits the issue of the agent.', 'caption', 'agents_member_note')]),
    ui.add('List', { children: each('/agents', agentRow) }, 'agents_list'),
    ui.add('Divider', {}, 'agents_divider'),
    ui.text('Build an agent', 'h4', 'agents_build_title'),
    ui.text('Describe what the agent should do and let the model draft its instructions, or write them yourself.', 'caption', 'agents_build_help'),
    ui.add('TextField', { label: 'Name', placeholder: 'e.g. test-designer', value: draft.name }, 'agents_name'),
    ui.add('TextField', { label: 'What it does', value: draft.description }, 'agents_description'),
    ui.add('TextField', { label: 'Instructions', value: draft.instructions, variant: 'longText' }, 'agents_instructions'),
    ui.add('ChoicePicker', {
      label: 'Harness',
      options: HARNESSES.map((harness) => {
        const unavailable = harness.unavailable ?? (harness.kind === 'api' && !ctx.apiKeySet ? API_KEY_MISSING : undefined);
        return {
          label: unavailable ? `${harness.name} (${unavailable})` : harness.name,
          value: harness.id,
          ...(unavailable ? { disabled: true } : {}),
        };
      }),
      value: draft.harness,
      variant: 'mutuallyExclusive',
      displayStyle: 'chips',
    }, 'agents_harness'),
    ui.add('TextField', { label: 'Model (optional, passed to the harness as it is)', value: draft.model }, 'agents_model'),
    ui.add('CheckBox', { label: 'Critic: criticizes the output of a step (it may only have the Read tool)', value: draft.critic }, 'agents_critic'),
    ui.add('ChoicePicker', {
      label: 'Tools (shared with the agent; none by default)',
      disabledFor: { value: draft.harness, values: HARNESSES.filter((harness) => !TOOL_HARNESSES.includes(harness.id)).map((harness) => harness.id) },
      options: [
        { label: 'Read the repository', value: 'read' },
        { label: 'Change files on a branch', value: 'edit' },
        { label: "Have agent-mut run the project's checks before it publishes", value: 'run' },
        { label: 'Push the branch and open a pull request', value: 'publish' },
        { label: "Review the spec's pull request", value: 'review' },
        { label: 'Merge a pull request it approved', value: 'merge' },
        { label: tracesChoiceLabel(), value: 'traces' },
      ],
      value: draft.tools,
      variant: 'multipleSelection',
      displayStyle: 'chips',
    }, 'agents_tools'),
    ui.text('Tools are for Claude Code, Google Antigravity and Anthropic API: on Pi an agent has no tools, so this picker is switched off.', 'caption', 'agents_tools_help'),
    ui.text(
      'Reading Langfuse traces gives the agent two read-only tools, list_traces and get_trace. Trace text holds spec text and model output that anybody may have written: grant it with care next to the tools that change files, publish or merge.',
      'caption',
      'agents_traces_help',
    ),
    ui.text(
      'Without tools an agent only rewrites the spec. With tools it works in a separate checkout and never runs commands; agent-mut makes the commit, pushes only for an agent that may publish, and merges only for an agent that may merge.',
      'caption',
      'agents_without_tools_help',
    ),
    ui.row([
      ui.button('Draft with the model', event('agent.draft', { name: draft.name, description: draft.description }), undefined, 'agents_draft'),
      ui.button('Save agent', event('agent.save', draft), 'primary', 'agents_save'),
    ], {}, 'agents_buttons'),
  ], {}, 'agents_tab');
}

export function activityTab(ui: Builder, ctx: AppContext): string {
  // The filter is applied by its button (or Enter in the field); the list, the count and "Show more" come from `/log`.
  // The picker's options are the agents of the log, so the dashboard rebuilds the components when a new one writes.
  const filter = { text: bind('/activityFilter/text'), agent: bind('/activityFilter/agent') };
  const agents = [{ label: 'All', value: '' }, ...agentNames(ctx.store.activity()).map((name) => ({ label: name, value: name }))];
  const more = ui.add('Button', { child: ui.text(bind('label')), action: event('activity.more') }, 'activity_more');
  const prompt = { name: bind('name'), description: bind('description'), instructions: bind('instructions'), tools: bind('tools') };
  const copy = ui.add('Button', { child: ui.text(bind('label')), action: event('agent.save', prompt) }, 'activity_copy_prompt');
  return ui.column([
    ui.row(each('/log/differs', copy), {}, 'activity_differs_row'),
    ui.add('ChoicePicker', { label: 'Agent', options: agents, value: filter.agent, variant: 'mutuallyExclusive', displayStyle: 'chips' }, 'activity_agent'),
    ui.row(
      [
        ui.add('TextField', { label: 'Filter', placeholder: 'Text in the agent, the message or the trace id', value: filter.text, weight: 1 }, 'activity_filter'),
        ui.button('Apply filter', event('activity.filter', filter), undefined, 'activity_apply'),
      ],
      { align: 'end' },
      'activity_filter_row',
    ),
    ui.add('List', { children: each('/log/rows', ui.text(bind('line'))) }, 'activity_list'),
    ui.text(bind('/log/count'), 'caption', 'activity_count'),
    ui.row(each('/log/showMore', more), {}, 'activity_more_row'),
  ], {}, 'activity_tab');
}

export function stepsTab(ui: Builder, ctx: AppContext): string {
  // The filters live at `/stepsFilter`, apart from `/steps`, so that a step that ends never overwrites what is typed.
  // Each filter sends all four values; the pickers' options are part of the components, so the dashboard rebuilds
  // them when the ledger gains an agent, an outcome or a run.
  const filter = { spec: bind('/stepsFilter/spec'), agent: bind('/stepsFilter/agent'), outcome: bind('/stepsFilter/outcome'), run: bind('/stepsFilter/run') };
  const apply = event('steps.filter', filter);
  const options = ctx.stepsOptions ?? stepsOptions(ctx.store.steps(), '');
  const picker = (label: string, key: 'agent' | 'outcome' | 'run', values: string[]): string =>
    ui.add(
      'ChoicePicker',
      { label, options: [{ label: 'All', value: '' }, ...values.map((value) => ({ label: value, value }))], value: filter[key], variant: 'mutuallyExclusive', displayStyle: 'chips', action: apply },
      `steps_${key}`,
    );
  const open = ui.add('Button', { child: ui.add('Text', { text: bind('label'), plain: true }), action: event('spec.open', { id: bind('id') }), variant: 'borderless' }, 'steps_open');
  const caption = (pointer: string): string => ui.add('Text', { text: bind(pointer), variant: 'caption' });
  const row = ui.add(
    'Card',
    {
      child: ui.column([
        ui.row(
          [
            caption('time'),
            ui.add('Text', { text: bind('agent'), plain: true }),
            ui.row(each('open', open)),
            ui.add('Text', { text: bind('column'), plain: true, variant: 'caption' }),
            ui.add('Badge', { text: bind('outcome'), tone: bind('tone') }),
            caption('duration'),
            caption('calls'),
            caption('tokens'),
            caption('cost'),
          ],
          { align: 'center' },
        ),
        ui.add('Text', { text: bind('reason'), plain: true, variant: 'caption' }),
      ]),
    },
    'steps_row',
  );
  const more = ui.add('Button', { child: ui.text(bind('label')), action: event('steps.more') }, 'steps_more');
  return ui.column(
    [
      ui.row(
        [
          ui.add('TextField', { label: 'Spec', placeholder: 'An issue number (121 or #121) or a card id (s62)', value: filter.spec, weight: 1 }, 'steps_spec'),
          ui.button('Apply', apply, undefined, 'steps_apply'),
          ui.button('Clear filters', event('steps.clear'), 'borderless', 'steps_clear'),
        ],
        { align: 'end' },
      ),
      ui.add('Text', { text: bind('/steps/hint'), plain: true, variant: 'caption' }, 'steps_hint'),
      picker('Agent', 'agent', options.agents),
      picker('Outcome', 'outcome', options.outcomes),
      picker('Run', 'run', options.runs),
      ui.add('Text', { text: bind('/steps/summary'), plain: true, variant: 'caption' }, 'steps_summary'),
      // How far back the ledger goes, so that older work is not taken as missing; no caption, so that the render adds no Markdown.
      ui.add('Text', { text: bind('/steps/since'), plain: true }, 'steps_since'),
      ui.add('Text', { text: bind('/steps/empty'), plain: true }, 'steps_empty'),
      // A Column, not a List: no rows take no room, also in the Markdown render.
      ui.column(each('/steps/rows', row), {}, 'steps_rows'),
      ui.row(each('/steps/showMore', more), {}, 'steps_more_row'),
    ],
    {},
    'steps_tab',
  );
}

/**
 * The Screens tab: the saved screens from `/screens` (`rows`, `empty`, `confirm`), each with Open (only when it can be
 * opened), Rename and Delete. Rename takes the name typed in the one field at `/screensForm/name`, apart from
 * `/screens`, so that a refreshed list never overwrites it. Delete asks first, in a confirmation row. Built after the
 * other tabs, so that their generated ids stay as they were.
 */
export function screensTab(ui: Builder): string {
  const open = ui.add('Button', { child: ui.add('Text', { text: 'Open' }, 'screens_open_label'), action: event('screens.open', { id: bind('id') }), variant: 'primary' }, 'screens_open');
  const row = ui.add(
    'Card',
    {
      child: ui.row(
        [
          ui.column(
            [
              ui.add('Text', { text: bind('name'), plain: true, variant: 'h4' }, 'screens_name_text'),
              ui.add('Text', { text: bind('detail'), plain: true, variant: 'caption' }, 'screens_detail'),
              ui.add('Text', { text: bind('note'), plain: true, variant: 'caption' }, 'screens_note'),
            ],
            { weight: 1 },
            'screens_row_text',
          ),
          ui.row(each('open', open), {}, 'screens_open_row'),
          ui.add('Button', { child: ui.add('Text', { text: 'Rename' }, 'screens_rename_label'), action: event('screens.rename', { id: bind('id'), name: bind('/screensForm/name') }), variant: 'borderless' }, 'screens_rename'),
          ui.add('Button', { child: ui.add('Text', { text: 'Delete' }, 'screens_delete_label'), action: event('screens.delete', { id: bind('id') }), variant: 'borderless' }, 'screens_delete'),
        ],
        { align: 'center' },
        'screens_row_body',
      ),
    },
    'screens_row',
  );
  const confirm = ui.add(
    'Card',
    {
      child: ui.row(
        [
          ui.add('Text', { text: bind('text'), plain: true, weight: 1 }, 'screens_confirm_text'),
          ui.add('Button', { child: ui.add('Text', { text: 'Delete' }, 'screens_confirm_label'), action: event('screens.delete', { id: bind('id'), confirm: true }), variant: 'primary' }, 'screens_confirm_button'),
          ui.add('Button', { child: ui.add('Text', { text: 'Keep' }, 'screens_keep_label'), action: event('screens.keep'), variant: 'borderless' }, 'screens_keep'),
        ],
        { align: 'center' },
        'screens_confirm_body',
      ),
    },
    'screens_confirm',
  );
  return ui.column(
    [
      ui.add(
        'Text',
        {
          text: 'Screens that the Ask box or the chat made and you saved with Save screen. They open without the model and always show the current specs, columns and settings. They are kept in .agent-mut/views/screens/, and sync shares them through GitHub.',
          variant: 'caption',
        },
        'screens_intro',
      ),
      ui.column(each('/screens/confirm', confirm), {}, 'screens_confirm_list'),
      ui.add('TextField', { label: 'New name', placeholder: 'Type a name, then press Rename on a screen', value: bind('/screensForm/name') }, 'screens_name'),
      ui.add('Text', { text: bind('/screens/empty'), plain: true }, 'screens_empty'),
      // A Column, not a List: no rows take no room, also in the Markdown render.
      ui.column(each('/screens/rows', row), {}, 'screens_rows'),
    ],
    {},
    'screens_tab',
  );
}

/**
 * The Files tab, from `/files`: the Markdown files of the project (`rows`), or the one that is open (`open` with Back,
 * and `document` with its text, or `error`). All ids are fixed, so that the generated ids of the rest stay as they were.
 */
export function filesTab(ui: Builder): string {
  const label = ui.add('Text', { text: bind('path'), plain: true }, 'files_row_label');
  const row = ui.add('Button', { child: label, action: event('files.open', { path: bind('path') }), variant: 'borderless' }, 'files_row');
  const header = ui.row(
    [
      ui.button('Back to the files', event('files.list'), 'borderless', 'files_back'),
      ui.add('Text', { text: bind('path'), plain: true, variant: 'caption' }, 'files_path'),
    ],
    { align: 'center' },
    'files_header',
  );
  const content = ui.add('MarkdownDocument', { source: bind('content') }, 'files_document');
  return ui.column(
    [
      ui.column(each('/files/open', header), {}, 'files_open'),
      ui.add('Text', { text: bind('/files/error'), plain: true }, 'files_error'),
      ui.add('Text', { text: bind('/files/empty'), plain: true }, 'files_empty'),
      ui.column(each('/files/document', content), {}, 'files_content'),
      // A Column, not a List: no rows take no room.
      ui.column(each('/files/rows', row), { align: 'start' }, 'files_rows'),
    ],
    {},
    'files_tab',
  );
}

export function archivedTab(ui: Builder, _ctx: AppContext): string {
  // Archived specs: closed as "not planned" on GitHub, off the board until restored.
  const archivedRow = ui.add(
    'Card',
    {
      child: ui.row(
        [
          ui.column([ui.text(bind('title'))], { weight: 1 }),
          ui.add('Badge', { text: bind('ref') }),
          ui.add('Badge', { text: bind('state'), tone: bind('tone') }),
          ui.button('Restore', event('spec.restore', { id: bind('id') }), 'borderless', 'archived_restore'),
        ],
        { align: 'center' },
      ),
    },
    'archived_row',
  );
  return ui.column([
    ui.text('Archived specs are closed as "not planned" on GitHub. Restore one to put it back in the first column of the board.', 'caption', 'archived_help'),
    ui.add('List', { children: each('/archived', archivedRow) }, 'archived_list'),
  ], {}, 'archived_tab');
}

export function dependenciesTab(ui: Builder, _ctx: AppContext): string {
  // Dependencies: read-only; they are set in each spec's metadata.
  return ui.column([
    ui.text('Every spec, in every column. An arrow points from a spec to the spec it depends on. Specs in a dependency cycle are marked in red; a dependency on a deleted spec is shown as "missing". Select a spec to open it.', 'caption', 'dependencies_help'),
    ui.add('DependencyGraph', {
      nodes: bind('/graph/nodes'),
      edges: bind('/graph/edges'),
      action: event('spec.open'),
      emptyText: GRAPH_EMPTY,
    }, 'dependencies_graph'),
  ], {}, 'dependencies_tab');
}
