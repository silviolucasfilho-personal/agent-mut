// The components of the panels beside the board: chat, trace tree, answer form, spec editor (with its Traces
// section), archive confirmation, settings, Health and Langfuse. Plain functions of what they read, with no state of their own;
// the dashboard calls them and sends the result to the renderer.

import { Builder, bind, each, event } from '../../a2ui/protocol.ts';
import type { Component } from '../../a2ui/protocol.ts';
import type { Spec, Store } from '../../core/store.ts';
import { questionsToAnswer } from '../../core/questions.ts';
import { LANGFUSE_OFF } from '../../langfuse-commands.ts';
import type { TraceReads } from '../../langfuse-commands.ts';
import type { Outcome } from '../../trace-step.ts';
import { ASSISTANT_HARNESSES, PROVIDER_NAMES } from '../assistant-setting.ts';
import { API_KEY_MISSING } from '../harness.ts';
import { DEFAULT_DEP_PICKER, dependencyView } from './data.ts';
import type { DepPicker, DependencyView } from './data.ts';

export const ARCHIVE_SURFACE = 'archive_confirm';
export const SETTINGS_SURFACE = 'settings';
export const TRACE_TREE_SURFACE = 'trace_tree';
export const HEALTH_SURFACE = 'health';
export const LANGFUSE_SURFACE = 'langfuse';

/** The outcomes the README names, in its order: the choices of the Langfuse panel's Outcome filter after "All". */
export const TRACE_OUTCOMES: Outcome[] = ['done', 'approved', 'rejected', 'merged', 'blocked', 'human-needed', 'budget-stopped', 'failed'];

/**
 * The Langfuse panel. With Langfuse off it is the one sentence of `LANGFUSE_OFF`. Otherwise three sections bound to
 * `LangfusePanel`: Prompts (one row per agent, *Create missing prompts* and the text of the push), Traces (the
 * filters, *Search*, one row per trace with its *Open* link and *Show the tree*) and Links. What comes from Langfuse
 * or from a field is plain text; the links are Markdown built from fixed labels.
 */
export function langfuseComponents(on: boolean): Component[] {
  const ui = new Builder('langfuse');
  if (!on) {
    ui.column([ui.add('Text', { text: LANGFUSE_OFF, plain: true }, 'langfuse_off')], {}, 'root');
    return ui.components;
  }
  const prompt = ui.add(
    'Card',
    { child: ui.row([ui.add('Text', { text: bind('agent'), plain: true, variant: 'h5' }), ui.add('Text', { text: bind('source'), plain: true, weight: 1 })], { align: 'center' }) },
    'langfuse_prompt_row',
  );
  const trace = ui.add(
    'Card',
    {
      child: ui.row(
        [
          ui.add('Text', { text: bind('time'), variant: 'caption' }),
          ui.add('Text', { text: bind('step'), plain: true, weight: 1 }),
          ui.add('Text', { text: bind('issue'), plain: true, variant: 'caption' }),
          ui.add('Text', { text: bind('outcome'), plain: true }),
          ui.add('Text', { text: bind('duration'), variant: 'caption' }),
          ui.add('Text', { text: bind('cost'), variant: 'caption' }),
          ui.add('Text', { text: bind('open') }),
          ui.button('Show the tree', event('spec.tree', { trace: bind('traceId') }), 'borderless', 'langfuse_trace_tree'),
        ],
        { align: 'center' },
      ),
    },
    'langfuse_trace_row',
  );
  const filters = { issue: bind('/filters/issue'), step: bind('/filters/step'), outcome: bind('/filters/outcome'), run: bind('/filters/run'), showCost: bind('/filters/showCost') };
  ui.column(
    [
      ui.text('Langfuse', 'h3'),
      ui.text('Prompts', 'h4'),
      ui.add('Text', { text: bind('/prompts/state'), plain: true, variant: 'caption' }, 'langfuse_prompts_state'),
      // A Column, not a List: no rows take no room, also in the Markdown render.
      ui.column(each('/prompts/rows', prompt), {}, 'langfuse_prompts'),
      ui.button('Create missing prompts', event('langfuse.push'), undefined, 'langfuse_push_button'),
      ui.add('Text', { text: bind('/push'), plain: true }, 'langfuse_push'),
      ui.add('Divider'),
      ui.text('Traces', 'h4'),
      ui.row(
        [
          ui.add('TextField', { label: 'Issue', value: filters.issue, variant: 'number' }, 'langfuse_issue'),
          ui.add('TextField', { label: 'Step', value: filters.step }, 'langfuse_step'),
          ui.add('TextField', { label: 'Run', value: filters.run }, 'langfuse_run'),
        ],
        { align: 'end' },
      ),
      ui.add(
        'ChoicePicker',
        { label: 'Outcome', options: [{ label: 'All', value: '' }, ...TRACE_OUTCOMES.map((outcome) => ({ label: outcome, value: outcome }))], value: filters.outcome, variant: 'mutuallyExclusive', displayStyle: 'chips' },
        'langfuse_outcome',
      ),
      // Off each time the panel opens: the costs take a request per trace, the list only one.
      ui.add('CheckBox', { label: 'Show cost', value: filters.showCost }, 'langfuse_show_cost'),
      ui.button('Search', event('langfuse.traces', filters), 'primary', 'langfuse_search'),
      ui.add('Text', { text: bind('/traces/state'), plain: true, variant: 'caption', '@accessibility': { live: 'polite' } }, 'langfuse_traces_state'),
      ui.column(each('/traces/rows', trace), {}, 'langfuse_traces'),
      // Empty, and so hidden, unless "Show cost" was on and some costs were not read.
      ui.add('Text', { text: bind('/traces/costs'), plain: true, variant: 'caption' }, 'langfuse_traces_costs'),
      ui.add('Divider'),
      ui.text('Links', 'h4'),
      ui.add('Text', { text: bind('/links/state'), plain: true, variant: 'caption' }, 'langfuse_links_state'),
      ui.add('Text', { text: bind('/links/text') }, 'langfuse_links'),
    ],
    {},
    'root',
  );
  return ui.components;
}

/**
 * The Health panel: the checks of `agent-mut doctor`, run inside the workspace. It binds to `/health` (`healthData`):
 * the state line ("Not checked yet." or "Checking…"), the summary line, then one row per check with its level as a
 * Badge, its name, what was found and, when the level is not ok, what to do. The texts of the checks are plain
 * text (`plain: true`, which the Markdown renderer escapes), never Markdown. The components never change.
 */
export function healthComponents(): Component[] {
  const ui = new Builder('health');
  const row = ui.add(
    'Card',
    {
      child: ui.column([
        ui.row([ui.add('Badge', { text: bind('level'), tone: bind('tone') }), ui.add('Text', { text: bind('name'), plain: true, variant: 'h5' })], { align: 'center' }),
        ui.add('Text', { text: bind('found'), plain: true }),
        // Empty, and so hidden, when the level is ok.
        ui.add('Text', { text: bind('todo'), plain: true, variant: 'caption' }),
      ]),
    },
    'health_row',
  );
  ui.column(
    [
      ui.text('Health', 'h3'),
      ui.add('Text', { text: bind('/health/state'), plain: true, '@accessibility': { live: 'polite' } }, 'health_state'),
      ui.add('Text', { text: bind('/health/summary'), plain: true }, 'health_summary'),
      // A Column, not a List: no rows take no room, also in the Markdown render.
      ui.column(each('/health/rows', row), {}, 'health_rows'),
      ui.row([ui.button('Check again', event('doctor.run'), 'primary', 'health_check'), ui.button('Close', event('surface.close', { surfaceId: HEALTH_SURFACE }), undefined, 'health_close')]),
    ],
    {},
    'root',
  );
  return ui.components;
}

/**
 * The chat panel: the messages of the current conversation (oldest first, the list kept at its end), the live step
 * line (`/chat/answering`), *Stop* (`/chat/stop`, while an answer runs), the notice of a stopped or failed answer
 * (`/chat/notice`) with *Try again* (`/chat/retry`, after a failure), the suggestions of an empty conversation, the field and its buttons. It binds to `/chat` and `/input` only:
 * what shows depends on the data (an empty text and an empty suggestion list take no room), so the components never
 * change. A user message is plain text; the answer is Markdown. An answer that rendered a screen has an *Open screen*
 * button under its text (`screen`, a one-item list, empty otherwise). Under an answer, each proposal is a card: its title
 * as plain text, its body as Markdown, then the buttons of an open one (`open`), the button of an added one
 * (`added`) or the line of a dismissed one (`state`), each list or text empty when it does not apply.
 */
export function chatComponents(): Component[] {
  const ui = new Builder('chat');
  const which = { message: bind('message'), proposal: bind('proposal') };
  const decide = ui.row(
    [
      ui.add('Button', { child: ui.text(bind('add')), action: event('chat.accept', which), variant: 'primary' }, 'chat_proposal_accept'),
      ui.add('Button', { child: ui.text('Dismiss'), action: event('chat.dismiss', which) }, 'chat_proposal_dismiss'),
    ],
    {},
    'chat_proposal_open',
  );
  const added = ui.add('Button', { child: ui.text(bind('label')), action: event('spec.open', { id: bind('id') }) }, 'chat_proposal_added');
  const agentLink = ui.add('Button', { child: ui.text(bind('label')), action: event('agent.edit', { name: bind('name') }) }, 'chat_proposal_agent');
  const proposal = ui.add(
    'Card',
    {
      child: ui.column([
        // Model output: the title is plain text, the body Markdown that the renderers escape like every answer.
        ui.add('Text', { text: bind('title'), plain: true, variant: 'h4' }),
        ui.add('Text', { text: bind('body') }),
        ui.row(each('open', decide)),
        ui.row(each('added', added)),
        ui.row(each('agentLink', agentLink)),
        ui.add('Text', { text: bind('state'), plain: true, variant: 'caption' }),
      ]),
    },
    'chat_proposal',
  );
  // The title is model output: plain text.
  const openScreen = ui.add(
    'Button',
    { child: ui.add('Text', { text: bind('label'), plain: true }), action: event('chat.screen', { message: bind('message') }) },
    'chat_open_screen',
  );
  // Save screen: asks for a name in the panel, without opening the screen.
  const saveScreen = ui.add('Button', { child: ui.text('Save screen'), action: event('chat.saveScreen', { message: bind('message') }) }, 'chat_save_screen');
  // The screen of an answer that opened a saved screen: the name is the user's, so plain text.
  const openSaved = ui.add(
    'Button',
    { child: ui.add('Text', { text: bind('label'), plain: true }), action: event('screens.open', { id: bind('id') }) },
    'chat_open_saved',
  );
  const openedItem = ui.column([openSaved, ui.add('Text', { text: bind('note'), plain: true, variant: 'caption' }, 'chat_opened_note')], {}, 'chat_opened');
  const message = ui.add(
    'Card',
    {
      child: ui.column([
        ui.row([ui.text(bind('author'), 'h5'), ui.text(bind('time'), 'caption')], { align: 'center' }),
        // Also makes each message a block of its own in the Markdown render, so that an answer keeps its lines.
        ui.add('Divider'),
        ui.add('Text', { text: bind('plain'), plain: true }),
        // What a message was about ("About: #92 Chat screens"); empty on an answer or when the chip was removed.
        ui.add('Text', { text: bind('about'), plain: true, variant: 'caption' }, 'chat_about'),
        ui.add('Text', { text: bind('markdown') }),
        // "Open screen: <title>" and "Save screen" under an answer that rendered a screen; empty lists otherwise.
        ui.row([ui.row(each('screen', openScreen)), ui.row(each('save', saveScreen))], {}, 'chat_screen_buttons'),
        // Open "<name>" and the note that it is a saved screen, under an answer that opened one.
        ui.column(each('opened', openedItem)),
        // "Read: spec #92, …" under an answer that looked things up; empty otherwise.
        ui.add('Text', { text: bind('read'), plain: true, variant: 'caption' }),
        ui.column(each('proposals', proposal)),
      ]),
    },
    'chat_message',
  );
  const suggestion = ui.add('Button', { child: ui.text(bind('text')), action: event('chat.send', { text: bind('text') }) }, 'chat_suggestion');
  const idea = ui.add('Button', { child: ui.text(bind('text')), action: event('chat.fill', { text: bind('fill') }) }, 'chat_idea');
  const stopButton = ui.add('Button', { child: ui.text(bind('label')), action: event('chat.stop') }, 'chat_stop');
  const retryButton = ui.add('Button', { child: ui.text(bind('label')), action: event('chat.retry') }, 'chat_retry');
  // The context chip, with its Remove (for the message being written only).
  const chip = ui.row(
    [
      ui.add('Text', { text: bind('label'), plain: true, variant: 'caption' }, 'chat_context_label'),
      ui.add('Button', { child: ui.text('Remove'), action: event('chat.removeContext') }, 'chat_context_remove'),
    ],
    { align: 'center' },
    'chat_context_chip',
  );
  // The name prompt of a pressed Save screen.
  const saveAs = ui.row(
    [
      ui.add('TextField', { label: 'Save screen as', placeholder: 'A name for this screen, at most 60 characters', value: bind('/saveName'), weight: 1 }, 'chat_save_name'),
      ui.button('Save', event('chat.saveScreen', { message: bind('message'), name: bind('/saveName') }), 'primary', 'chat_save_confirm'),
      ui.button('Cancel', event('chat.keep'), undefined, 'chat_save_cancel'),
    ],
    { align: 'end' },
    'chat_save_row',
  );
  // A saved screen as a one-click button; the name is the user's, so plain text. No model call.
  const screenButton = ui.add(
    'Button',
    { child: ui.add('Text', { text: bind('label'), plain: true }), action: event('screens.open', { id: bind('id') }) },
    'chat_screen_suggestion',
  );
  // The History list: one row per conversation, with Delete, which asks Delete / Cancel first.
  const historyRow = ui.column(
    [
      ui.row(
        [
          ui.add('Button', { child: ui.add('Text', { text: bind('label'), plain: true }), action: event('chat.reopen', { id: bind('id') }) }, 'chat_history_open'),
          ui.row(each('delete', ui.add('Button', { child: ui.text('Delete'), action: event('chat.delete', { id: bind('id') }) }, 'chat_history_delete'))),
        ],
        { align: 'center' },
      ),
      ui.row(
        each(
          'confirm',
          ui.row(
            [
              ui.add('Text', { text: bind('text'), plain: true, variant: 'caption' }, 'chat_history_confirm_text'),
              ui.add('Button', { child: ui.text('Delete'), action: event('chat.delete', { id: bind('id'), confirm: true }), variant: 'primary' }, 'chat_history_confirm'),
              ui.add('Button', { child: ui.text('Cancel'), action: event('chat.keep') }, 'chat_history_cancel'),
            ],
            { align: 'center' },
          ),
        ),
      ),
    ],
    {},
    'chat_history_row',
  );
  ui.column(
    [
      ui.text('Chat', 'h3'),
      ui.column(each('/chat/history/rows', historyRow), {}, 'chat_history'),
      ui.add('Text', { text: bind('/chat/history/empty'), plain: true, variant: 'caption' }, 'chat_history_empty'),
      ui.add('List', { children: each('/chat/messages', message), stickToEnd: true }, 'chat_messages'),
      ui.add('Text', { text: bind('/chat/answering'), plain: true, variant: 'caption', '@accessibility': { live: 'polite' } }, 'chat_answering'),
      // Stop, only while an answer runs (a one-item list, empty otherwise).
      ui.row(each('/chat/stop', stopButton), {}, 'chat_stop_row'),
      // "Stopped", or "Failed: <reason>" (the reason is model or provider output: plain text), then Try again after a failure.
      ui.add('Text', { text: bind('/chat/notice'), plain: true, variant: 'caption', '@accessibility': { live: 'polite' } }, 'chat_notice'),
      ui.row(each('/chat/retry', retryButton), {}, 'chat_retry_row'),
      ui.add('Text', { text: bind('/chat/queued'), plain: true, variant: 'caption' }, 'chat_queued'),
      ui.row([ui.row(each('/chat/suggestions', suggestion)), ui.row(each('/chat/ideas', idea)), ui.row(each('/chat/screens', screenButton))], {}, 'chat_suggestions'),
      ui.row(each('/chat/saveAs', saveAs), {}, 'chat_save'),
      ui.row(each('/chat/context', chip), {}, 'chat_context'),
      ui.add('TextField', { label: 'Message', value: bind('/input'), variant: 'longText' }, 'chat_input'),
      ui.row(
        [
          ui.button('Send', event('chat.send', { text: bind('/input') }), 'primary', 'chat_send'),
          ui.button('New conversation', event('chat.new'), undefined, 'chat_new'),
          ui.button('History', event('chat.history'), undefined, 'chat_history_button'),
        ],
        {},
        'chat_buttons',
      ),
    ],
    {},
    'root',
  );
  return ui.components;
}

/**
 * The tree panel: the heading (no *Close* button: the panel has the ✕ of every panel, top right), the trace id and
 * the state line, then the `Tree` on the left and the detail of the selected node on the right. Names, inputs and
 * outputs come from Langfuse, so the detail is plain text. The two panes have no `weight`: web/style.css sizes them
 * (a wider panel, each pane scrolling on its own), and an inline `flex` would override it.
 */
export function treeComponents(): Component[] {
  const ui = new Builder('tree');
  ui.column(
    [
      ui.text('Trace tree', 'h3'),
      ui.add('Text', { text: bind('/tree/trace'), variant: 'caption', plain: true }, 'tree_trace'),
      ui.add('Text', { text: bind('/tree/text'), plain: true }, 'tree_text'),
      ui.row(
        [
          ui.add(
            'Tree',
            { nodes: bind('/trace/nodes'), selected: bind('/trace/selected'), expanded: bind('/trace/expanded'), action: event('spec.treeSelect') },
            'trace_nodes',
          ),
          ui.add('Text', { text: bind('/trace/detail'), plain: true }, 'trace_detail'),
        ],
        { align: 'stretch' },
        'trace_tree_split',
      ),
    ],
    {},
    'root',
  );
  return ui.components;
}

/** The History section of the Spec panel; `agent-mut render --spec` prints it as a table instead. */
export const HISTORY_SECTION = 'history_section';

/**
 * One step of the history, bound to a row of `historyData`: time, agent, column, the outcome as a Badge, duration,
 * model calls, tokens and cost, then the reason, then the trace id as code and its *Open* link. Names and reasons
 * are plain text.
 */
function historyRow(ui: Builder): string {
  return ui.column(
    [
      ui.row(
        [
          ui.add('Text', { text: bind('time'), variant: 'caption' }),
          ui.add('Text', { text: bind('agent'), plain: true }),
          ui.add('Text', { text: bind('column'), plain: true, variant: 'caption' }),
          ui.add('Badge', { text: bind('outcome'), tone: bind('tone') }),
          ui.add('Text', { text: bind('duration'), variant: 'caption' }),
          ui.add('Text', { text: bind('calls'), variant: 'caption' }),
          ui.add('Text', { text: bind('tokens'), variant: 'caption' }),
          ui.add('Text', { text: bind('cost'), variant: 'caption' }),
        ],
        { align: 'center' },
      ),
      ui.add('Text', { text: bind('reason'), plain: true, variant: 'caption' }),
      ui.row([ui.add('Text', { text: bind('trace'), variant: 'caption' }), ui.add('Text', { text: bind('open') })], { align: 'center' }),
    ],
    {},
    'history_row',
  );
}

/**
 * The answer form: what the person decides, then one box per question. Everything
 * that a model wrote is a Text with `plain`, a label or an option: never Markdown or markup.
 */
export function answerComponents(store: Store, spec: Spec): Component[] {
  const ui = new Builder('answers');
  const column = store.flow.columns.find((c) => c.id === spec.column)?.title ?? spec.column;
  const asked = spec.humanQuestions;
  const who = asked ? `Asked by ${asked.askedBy} on ${asked.askedAt.slice(0, 10)}` : 'Asked by: not recorded';
  const plain = (text: string, variant?: string): string => ui.add('Text', { text, plain: true, ...(variant ? { variant } : {}) });

  const boxes = questionsToAnswer(asked).map((question, index) => {
    const path = `/answers/${question.id}`;
    const inputs: string[] = [plain(`${index + 1}. ${question.text}`, 'h4')];
    if (question.kind === 'text') {
      inputs.push(ui.add('TextField', { label: 'Your answer', value: bind(`${path}/text`), variant: 'longText' }, `answer_${question.id}_text`));
    } else {
      inputs.push(
        ui.add('ChoicePicker', {
          label: question.kind === 'one' ? 'Pick one' : 'Pick any',
          options: (question.options ?? []).map((option) => ({ label: option, value: option })),
          value: bind(`${path}/pick`),
          variant: question.kind === 'one' ? 'mutuallyExclusive' : 'multipleSelection',
          displayStyle: 'checkbox',
        }, `answer_${question.id}_pick`),
        ui.add('TextField', { label: 'Other (an answer that is not in the list)', value: bind(`${path}/other`), variant: 'shortText' }, `answer_${question.id}_other`),
      );
    }
    if (question.answer) inputs.push(plain(`Answered: ${question.answer}`, 'caption'));
    return ui.add('Card', { child: ui.column(inputs) }, `answer_${question.id}`);
  });

  ui.column(
    [
      ui.text('Answer needed', 'h3'),
      plain(spec.title, 'h4'),
      plain(`${spec.id} · ${column} · ${who}`, 'caption'),
      plain(`Why: ${spec.humanNeeded ?? ''}`),
      // What the agent did before it asked: the newest step of the history, nothing without one.
      ui.column(each('/history/last', historyRow(ui)), {}, 'answer_last_step'),
      ...boxes,
      ui.row([
        ui.button('Send answers', event('spec.answer', { id: bind('/spec/id'), answers: bind('/answers') }), 'primary', 'answers_send'),
        ui.button('Open the full spec', event('spec.edit', { id: bind('/spec/id') }), undefined, 'answers_open_spec'),
        ui.button('Clear the mark without answering', event('spec.clear', { id: bind('/spec/id') }), undefined, 'answers_clear'),
      ], {}, 'answers_buttons'),
    ],
    {},
    'root',
  );
  return ui.components;
}

/**
 * The Traces section of the Spec panel: only for a spec with an issue while Langfuse is connected. One row per step,
 * with the outcome word as Langfuse has it (so `blocked` and `failed` read as such), a link to the trace and a
 * button for its tree; the cost only after *Show costs*. Names and outcomes come from Langfuse, so they are plain text.
 */
export function tracesSection(store: Store, traceReads: TraceReads | undefined, ui: Builder, specId: string): string[] {
  if (!traceReads || store.getSpec(specId)?.issue === undefined) return [];
  const row = ui.add(
    'Card',
    {
      child: ui.row(
        [
          ui.add('Text', { text: bind('time'), variant: 'caption' }),
          ui.add('Text', { text: bind('step'), plain: true, weight: 1 }),
          ui.add('Text', { text: bind('outcome'), plain: true }),
          ui.add('Text', { text: bind('duration'), variant: 'caption' }),
          ui.add('Text', { text: bind('cost'), variant: 'caption' }),
          ui.add('Text', { text: bind('open') }),
          ui.button('Show the tree', event('spec.tree', { trace: bind('traceId') }), 'borderless', 'trace_tree_button'),
        ],
        { align: 'center' },
      ),
    },
    'trace_row',
  );
  // One item in `/traces/showCosts` while the section lists a row, none otherwise: the button is there only then.
  const showCosts = ui.add('Button', { child: ui.text('Show costs'), action: event('spec.traceCosts', { id: bind('id') }) }, 'traces_show_costs');
  return [
    ui.add('Divider'),
    ui.text('Traces', 'h4'),
    ui.add('Text', { text: bind('/traces/state'), variant: 'caption' }, 'traces_state'),
    ui.add('List', { children: each('/traces/rows', row) }, 'traces_list'),
    // Empty, and so hidden, unless *Show costs* was pressed and some costs were not read.
    ui.add('Text', { text: bind('/traces/costs'), variant: 'caption' }, 'traces_costs'),
    ui.button('Refresh', event('spec.traces', { id: bind('/spec/id') }), undefined, 'traces_refresh'),
    ui.row(each('/traces/showCosts', showCosts), {}, 'traces_costs_button'),
  ];
}

/** The dependencies of the open editor as selected now (`/spec/depSel`, saved or not) and its picker. */
export interface EditorDeps {
  sel: string[];
  picker: DepPicker;
}

/**
 * The Dependencies section of the Spec panel, bound to `/spec/deps` (`dependencyView`): Depends on (or "None."), Blocks
 * when other specs depend on this one, the *Add dependency* button and, while the picker is open, its Filter, *Show
 * Done specs*, the count and the candidates. What shows is decided from `deps`, so the dashboard sends the components
 * again when they change. *Open* shows on a row only when its `open` list holds the spec, so not for a missing one;
 * *Remove* likewise follows its `remove` list, so not for a dependency that the text names.
 */
function dependencySection(ui: Builder, view: DependencyView, picker: DepPicker): string[] {
  const row = (buttons: string[], id: string): string =>
    ui.row([ui.add('Text', { text: bind('label'), plain: true, weight: 1 }), ui.add('Badge', { text: bind('column'), tone: bind('tone') }), ...buttons], { align: 'center' }, id);
  const open = (id: string): string => ui.button('Open', event('spec.open', { id: bind('id') }), 'borderless', id);
  const section = [ui.text('Dependencies', 'h4'), ui.text('Depends on', 'h5')];
  if (view.selected.length === 0) section.push(ui.text('None.', 'caption'));
  else {
    const remove = ui.button('Remove', event('spec.depRemove', { id: bind('/spec/id'), dep: bind('id') }), 'borderless', 'dep_remove');
    section.push(ui.column(each('/spec/deps/selected', row([ui.row(each('open', open('dep_selected_open'))), ui.row(each('remove', remove))], 'dep_selected_row')), {}, 'deps_selected'));
  }
  if (view.blocks.length > 0) section.push(ui.text('Blocks', 'h5'), ui.column(each('/spec/deps/blocks', row([open('dep_blocks_open')], 'dep_blocks_row')), {}, 'deps_blocks'));
  section.push(ui.button(picker.open ? 'Done adding' : 'Add dependency', event('spec.depToggle', { id: bind('/spec/id') }), undefined, 'deps_toggle'));
  if (!picker.open) return section;
  const input = { filter: bind('/spec/depPicker/input/filter'), showDone: bind('/spec/depPicker/input/showDone') };
  const add = ui.button('Add', event('spec.depAdd', { id: bind('/spec/id'), dep: bind('id') }), 'borderless', 'dep_add');
  section.push(
    ui.row([ui.add('TextField', { label: 'Filter', value: input.filter }, 'deps_filter'), ui.button('Apply', event('spec.depFilter', { id: bind('/spec/id'), ...input }), undefined, 'deps_apply')], { align: 'end' }),
    ui.add('CheckBox', { label: 'Show Done specs', value: input.showDone }, 'deps_show_done'),
    ui.add('Text', { text: bind('/spec/deps/caption'), plain: true, variant: 'caption' }, 'deps_caption'),
    ui.column(each('/spec/deps/candidates', row([add], 'dep_candidate_row')), {}, 'deps_candidates'),
  );
  return section;
}

/** A conflict: both titles and both texts, and the buttons "Keep mine" and "Take theirs". */
function conflictCard(ui: Builder): string {
  const input = { id: bind('/spec/id'), title: bind('/spec/title'), body: bind('/spec/body'), loaded: bind('/spec/loaded'), column: bind('/spec/columnSel') };
  return ui.add(
    'Card',
    {
      child: ui.column(
        [
          ui.text('Conflict: this spec and its issue were both changed', 'h4', 'conflict_heading'),
          ui.add('Text', { text: bind('fields'), plain: true }, 'conflict_fields'),
          ui.text('Mine', 'h5', 'conflict_mine_heading'),
          ui.add('Text', { text: bind('mineTitle'), plain: true }, 'conflict_mine_title'),
          ui.add('Text', { text: bind('mine') }, 'conflict_mine'),
          ui.add('Divider', {}, 'conflict_divider'),
          ui.text('Theirs (the issue)', 'h5', 'conflict_theirs_heading'),
          ui.add('Text', { text: bind('theirsTitle'), plain: true }, 'conflict_theirs_title'),
          ui.add('Text', { text: bind('theirs') }, 'conflict_theirs'),
          ui.row(
            [ui.button('Keep mine', event('spec.keepMine', input), undefined, 'conflict_keep'), ui.button('Take theirs', event('spec.takeTheirs', input), undefined, 'conflict_take')],
            {},
            'conflict_buttons',
          ),
        ],
        {},
        'conflict_body',
      ),
    },
    'conflict_card',
  );
}

/** A damaged block: what it means, and "Keep mine", which replaces it. */
function damagedCard(ui: Builder): string {
  const keep = ui.button('Keep mine', event('spec.keepMine', { id: bind('/spec/id') }), undefined, 'damaged_keep');
  return ui.add('Card', { child: ui.column([ui.add('Text', { text: bind('text'), plain: true }, 'damaged_text'), keep], {}, 'damaged_body') }, 'damaged_card');
}

export function editorComponents(store: Store, traceReads: TraceReads | undefined, specId: string, deps?: EditorDeps, claimed = false): Component[] {
  const ui = new Builder('editor');
  const flow = store.flow;
  const sel = deps?.sel ?? store.getSpec(specId)?.dependencies ?? [];
  const picker = deps?.picker ?? DEFAULT_DEP_PICKER;
  const actions = [
    ui.button(
      'Save',
      event('spec.save', {
        id: bind('/spec/id'),
        title: bind('/spec/title'),
        body: bind('/spec/body'),
        column: bind('/spec/columnSel'),
        dependencies: bind('/spec/depSel'),
        loaded: bind('/spec/loaded'),
      }),
      'primary',
      'spec_save',
    ),
    ui.button('Clear "human needed"', event('spec.clear', { id: bind('/spec/id') }), undefined, 'spec_clear'),
  ];
  if (claimed) actions.push(ui.button('Release claim', event('spec.release', { id: bind('/spec/id') }), undefined, 'spec_release'));
  actions.push(ui.button('Archive', event('spec.archive', { id: bind('/spec/id') }), undefined, 'spec_archive'));
  if (flow.columns.some((column) => column.agent)) {
    actions.push(ui.button("Run the column's agent", event('spec.run', { id: bind('/spec/id') }), undefined, 'spec_run'));
  }
  ui.column(
    [
      ui.text('Spec', 'h3'),
      ui.text(bind('/spec/info'), 'caption'),
      // Mine and theirs with the two choices, while the spec is in conflict; the note says why a choice was refused.
      ui.column(each('/spec/conflict', conflictCard(ui)), {}, 'conflict_section'),
      ui.column(each('/spec/damaged', damagedCard(ui)), {}, 'damaged_section'),
      ui.add('Text', { text: bind('/conflictNote'), plain: true }, 'conflict_note'),
      // What the agent is doing now, as on the board card; plain text, empty (and hidden) when no agent works.
      ui.add('Text', { text: bind('/spec/progress'), plain: true, variant: 'caption' }, 'spec_progress'),
      // Always there, so that a spec that gains its issue while the panel is open shows the link at once: the text is
      // empty (and hidden) unless Langfuse is connected and the spec has an issue.
      ui.add('Text', { text: bind('/spec/traces'), variant: 'caption' }, 'spec_traces'),
      ui.add('TextField', { label: 'Title', value: bind('/spec/title') }, 'spec_title'),
      ui.add('ChoicePicker', {
        label: 'Column',
        options: flow.columns.map((column) => ({ label: column.title, value: column.id })),
        value: bind('/spec/columnSel'),
        displayStyle: 'chips',
      }, 'spec_column'),
      ...dependencySection(ui, dependencyView(store, specId, sel, picker), picker),
      ui.add('TextField', { label: 'Spec (Markdown)', value: bind('/spec/body'), variant: 'longText' }, 'spec_body'),
      ui.row(actions, {}, 'spec_actions'),
      ...tracesSection(store, traceReads, ui, specId),
      // The steps of the step ledger, with or without Langfuse: the totals line and the rows, or the empty state.
      ui.column(
        [
          ui.add('Divider'),
          ui.text('History', 'h4'),
          ui.add('Text', { text: bind('/history/totals'), plain: true, variant: 'caption' }, 'history_totals'),
          ui.add('Text', { text: bind('/history/since'), plain: true }, 'history_since'),
          ui.add('Text', { text: bind('/history/empty'), plain: true }, 'history_empty'),
          ui.column(each('/history/rows', historyRow(ui)), {}, 'history_rows'),
        ],
        {},
        HISTORY_SECTION,
      ),
      // The discussion of the issue: shown as pulled from GitHub, with nothing to type into or press.
      ui.add('Divider'),
      ui.text('Discussion on GitHub', 'h4'),
      ui.text(bind('/spec/commentsInfo'), 'caption'),
      ui.add('List', {
        children: each(
          '/spec/comments',
          ui.add('Card', { child: ui.column([ui.text(bind('header'), 'caption'), ui.text(bind('body'))]) }, 'comment_card'),
        ),
      }),
    ],
    {},
    'root',
  );
  return ui.components;
}

/** The archive confirmation: archiving `spec` changes nothing until its confirm button is pressed. */
export function confirmArchiveComponents(spec: Spec): Component[] {
  const ui = new Builder('archive');
  ui.column(
    [
      ui.text('Archive this spec?', 'h3'),
      ui.text(`"${spec.title}" leaves the board and its issue is closed as "not planned". You can restore it from the Archived tab.`),
      ui.row([
        ui.button('Archive', event('spec.archiveConfirm', { id: bind('/spec/id') }), 'primary', 'archive_confirm_button'),
        ui.button('Cancel', event('surface.close', { surfaceId: ARCHIVE_SURFACE }), undefined, 'archive_cancel'),
      ], {}, 'archive_buttons'),
    ],
    {},
    'root',
  );
  return ui.components;
}

/** The settings panel; `apiKeySet` says whether the Anthropic API can be picked. */
export function settingsComponents(apiKeySet: boolean): Component[] {
  const ui = new Builder('settings');
  ui.column(
    [
      ui.text('Settings', 'h3'),
      ui.text('The provider of the Ask box, of "Draft with the model" and of the screens of the agents you build. Column agents keep their own harness.', 'caption'),
      ui.add('ChoicePicker', {
        label: 'Provider',
        options: ASSISTANT_HARNESSES.map((id) => {
          const unavailable = id === 'anthropic-api' && !apiKeySet ? API_KEY_MISSING : undefined;
          return { label: unavailable ? `${PROVIDER_NAMES[id]} (${unavailable})` : PROVIDER_NAMES[id], value: id, ...(unavailable ? { disabled: true } : {}) };
        }),
        value: bind('/settings/harness'),
        variant: 'mutuallyExclusive',
        displayStyle: 'chips',
      }, 'settings_provider'),
      ui.text('Through the Anthropic API these calls are billed per token on your key; through the Claude Code CLI they count against its usage limit.', 'caption'),
      ui.add('TextField', { label: "Model (optional; empty means the provider's default)", value: bind('/settings/model') }, 'settings_model'),
      ui.text(bind('/settings/current'), undefined, 'settings_current'),
      ui.row([
        ui.button('Save', event('settings.save', { harness: bind('/settings/harness'), model: bind('/settings/model') }), 'primary', 'settings_save'),
        ui.button('Close', event('surface.close', { surfaceId: SETTINGS_SURFACE }), undefined, 'settings_close'),
      ], {}, 'settings_buttons'),
    ],
    {},
    'root',
  );
  return ui.components;
}
