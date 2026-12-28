// The panels beside the board as Markdown (chat, trace tree, Health, settings, run report, archive confirmation and
// Langfuse), from what the running workspace holds of each. The Spec panel and the answer form are in spec.ts.
// Stored customizations are not applied.

import type { providerChoices } from '../agents/assistant-setting.ts';
import { TRACE_OUTCOMES } from '../agents/views/data.ts';
import type { LangfusePanel } from '../agents/views/data.ts';
import type { ChatPanelState, RunReportState } from '../agents/views/state.ts';
import { LANGFUSE_OFF } from '../langfuse-commands.ts';
import { action, badge, button, caption, checkbox, field, inline, line, list, paragraphs, picker, plain, plainLines, pointer, quoted } from './text.ts';
import type { WriteOptions } from './text.ts';

/** A heading of the fourth level from a text that stays plain; nothing without a text. */
const heading = (text: string): string => (text.trim() ? `#### ${plain(text)}` : '');
const bold = (text: string): string => (text ? `**${text}**` : '');

type ChatMessageState = ChatPanelState['messages'][number];

function proposal(one: ChatMessageState['proposals'][number], options: WriteOptions): string {
  return paragraphs(
    heading(one.title),
    one.body.trim(),
    inline(
      ...one.open.map((open) => {
        const which = { message: open.message, proposal: open.proposal };
        return inline(button(options, line(open.add), 'chat.accept', which), button(options, 'Dismiss', 'chat.dismiss', which));
      }),
    ),
    inline(...one.added.map((added) => button(options, line(added.label), 'spec.open', { id: added.id }))),
    inline(...one.agentLink.map((link) => button(options, line(link.label), 'agent.edit', { name: link.name }))),
    caption(plain(one.state)),
  );
}

function message(one: ChatMessageState, options: WriteOptions): string {
  return paragraphs(
    inline(bold(line(one.author)), caption(line(one.time))),
    '---',
    plainLines(one.plain),
    caption(plain(one.about)),
    one.markdown.trim(),
    inline(
      ...one.screen.map((screen) => button(options, plain(screen.label), 'chat.screen', { message: screen.message })),
      ...one.save.map((save) => button(options, 'Save screen', 'chat.saveScreen', { message: save.message })),
    ),
    ...one.opened.flatMap((opened) => [button(options, plain(opened.label), 'screens.open', { id: opened.id }), caption(plain(opened.note))]),
    caption(plain(one.read)),
    ...one.proposals.map((each) => proposal(each, options)),
  );
}

/** `input` is what the field of the server's panel holds, `saveName` the name typed for a screen. */
export function chatMarkdown(state: ChatPanelState & { input: string; saveName: string }, options: WriteOptions = {}): string {
  const history = state.history.rows.map((row) =>
    paragraphs(
      inline(button(options, plain(row.label), 'chat.reopen', { id: row.id }), ...row.delete.map((one) => button(options, 'Delete', 'chat.delete', { id: one.id }))),
      inline(...row.confirm.map((one) => inline(caption(plain(one.text)), button(options, 'Delete', 'chat.delete', { id: one.id, confirm: true }), button(options, 'Cancel', 'chat.keep')))),
    ),
  );
  const saveAs = state.saveAs.map((one) =>
    inline(
      field('Save screen as', state.saveName, 'A name for this screen, at most 60 characters'),
      button(options, 'Save', 'chat.saveScreen', { message: one.message, name: state.saveName }),
      button(options, 'Cancel', 'chat.keep'),
    ),
  );
  return paragraphs(
    '### Chat',
    ...history,
    caption(plain(state.history.empty)),
    ...(state.messages.length > 0 ? state.messages.map((one) => message(one, options)) : ['_Nothing here._']),
    caption(plain(state.answering)),
    inline(...state.stop.map((one) => button(options, line(one.label), 'chat.stop'))),
    caption(plain(state.notice)),
    inline(...state.retry.map((one) => button(options, line(one.label), 'chat.retry'))),
    caption(plain(state.queued)),
    inline(
      ...state.suggestions.map((one) => button(options, line(one.text), 'chat.send', { text: one.text })),
      ...state.ideas.map((one) => button(options, line(one.text), 'chat.fill', { text: one.fill })),
      ...state.screens.map((one) => button(options, plain(one.label), 'screens.open', { id: one.id })),
    ),
    inline(...saveAs),
    inline(...state.context.map((one) => inline(caption(plain(one.label)), button(options, 'Remove', 'chat.removeContext')))),
    quoted('Message', state.input),
    inline(button(options, 'Send', 'chat.send', { text: state.input }), button(options, 'New conversation', 'chat.new'), button(options, 'History', 'chat.history')),
  );
}

export interface TraceNodeState {
  id: string;
  label: string;
  children?: TraceNodeState[];
}

export interface TraceTreeState {
  trace: string;
  /** What is going on until the tree is there. */
  text: string;
  nodes: TraceNodeState[];
  expanded: string[];
  selected: string;
  detail: string;
}

/**
 * The tree as an indented list: `▾` before an open node, `▸` before a closed one, nothing before a leaf, and the
 * selected node in bold with `(selected)`. The children of a closed node are left out. Labels are plain text.
 */
function tree(state: TraceTreeState): string {
  const open = new Set(state.expanded);
  const lines: string[] = [];
  const walk = (nodes: TraceNodeState[], depth: number): void => {
    if (depth > 40) return;
    for (const node of nodes) {
      const children = node.children ?? [];
      const arrow = children.length === 0 ? '' : open.has(node.id) ? '▾ ' : '▸ ';
      const label = plain(node.label);
      lines.push(`${'  '.repeat(depth)}- ${arrow}${node.id === state.selected ? `**${label}** (selected)` : label}`);
      if (arrow === '▾ ') walk(children, depth + 1);
    }
  };
  walk(state.nodes, 0);
  return lines.length > 0 ? lines.join('\n') : '_Nothing here._';
}

export function traceTreeMarkdown(state: TraceTreeState, options: WriteOptions = {}): string {
  const select = action(options, 'spec.treeSelect', { id: '<node id>' });
  return paragraphs('### Trace tree', caption(plain(state.trace)), plainLines(state.text), tree(state), select ? `Select a node${select}` : '', plainLines(state.detail));
}

/** `state` is what `healthData` gives. */
export function healthMarkdown(state: { state: string; summary: string; rows: Array<{ level: string; name: string; found: string; todo: string }> }, options: WriteOptions = {}): string {
  return paragraphs(
    '### Health',
    plainLines(state.state),
    plainLines(state.summary),
    ...state.rows.map((row) => paragraphs(inline(badge(row.level), bold(plain(row.name))), plainLines(row.found), caption(plain(row.todo)))),
    inline(button(options, 'Check again', 'doctor.run'), button(options, 'Close', 'surface.close', { surfaceId: 'health' })),
  );
}

/** `current` is the line that says which provider and model apply now. */
export function settingsMarkdown(state: { providers: ReturnType<typeof providerChoices>; harness: string; model: string; current: string }, options: WriteOptions = {}): string {
  const providers = state.providers.map((one) => ({ value: one.id, label: one.unavailable ? `${one.name} (${one.unavailable})` : one.name }));
  return paragraphs(
    '### Settings',
    '_The provider of the Ask box, of "Draft with the model" and of the screens of the agents you build. Column agents keep their own harness._',
    picker('Provider', providers, state.harness),
    '_Through the Anthropic API these calls are billed per token on your key; through the Claude Code CLI they count against its usage limit._',
    field("Model (optional; empty means the provider's default)", state.model, 'empty'),
    state.current.trim(),
    inline(button(options, 'Save', 'settings.save', { harness: pointer('/settings/harness'), model: state.model }), button(options, 'Close', 'surface.close', { surfaceId: 'settings' })),
  );
}

export function runReportMarkdown(state: RunReportState, options: WriteOptions = {}): string {
  return paragraphs(
    '### Run report',
    picker('Run', state.runs, state.id),
    inline(button(options, 'Show this run', 'run.report', { id: pointer('/report/pick') }), button(options, 'Close', 'surface.close', { surfaceId: 'run_report' })),
    list(state.lines.map(plain)),
  );
}

export function archiveMarkdown(state: { id: string; title: string }, options: WriteOptions = {}): string {
  return paragraphs(
    '### Archive this spec?',
    `"${state.title}" leaves the board and its issue is closed as "not planned". You can restore it from the Archived tab.`.trim(),
    inline(button(options, 'Archive', 'spec.archiveConfirm', { id: state.id }), button(options, 'Cancel', 'surface.close', { surfaceId: 'archive_confirm' })),
  );
}

export function langfuseMarkdown(state: LangfusePanel & { on: boolean }, options: WriteOptions = {}): string {
  if (!state.on) return plainLines(LANGFUSE_OFF);
  const { filters, traces } = state;
  const rows = traces.rows as Array<{ traceId: string; time: string; step: string; issue: string | number; outcome: string; duration: string; cost?: string; open: string }>;
  const outcomes = [{ label: 'All', value: '' }, ...TRACE_OUTCOMES.map((outcome) => ({ label: outcome, value: outcome }))];
  return paragraphs(
    '### Langfuse',
    '#### Prompts',
    caption(plain(state.prompts.state)),
    ...state.prompts.rows.map((row) => inline(bold(plain(row.agent)), plain(row.source))),
    button(options, 'Create missing prompts', 'langfuse.push'),
    plainLines(state.push),
    '---',
    '#### Traces',
    inline(field('Issue', filters.issue, 'empty'), field('Step', filters.step, 'empty'), field('Run', filters.run, 'empty')),
    picker('Outcome', outcomes, filters.outcome[0] ?? ''),
    checkbox(filters.showCost, 'Show cost'),
    button(options, 'Search', 'langfuse.traces', { issue: filters.issue, step: filters.step, outcome: pointer('/filters/outcome'), run: filters.run, showCost: filters.showCost }),
    caption(plain(traces.state)),
    ...rows.map((row) =>
      inline(
        caption(line(row.time)),
        plain(row.step),
        caption(plain(String(row.issue ?? ''))),
        plain(row.outcome),
        caption(line(row.duration)),
        caption(line(row.cost ?? '')),
        line(row.open),
        button(options, 'Show the tree', 'spec.tree', { trace: row.traceId }),
      ),
    ),
    caption(plain((traces as { costs?: string }).costs ?? '')),
    '---',
    '#### Links',
    caption(plain(state.links.state)),
    state.links.text.trim(),
  );
}
