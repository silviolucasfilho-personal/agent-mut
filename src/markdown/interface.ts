// The whole interface as Markdown (`agent-mut render`): the header, the status line, the Ask box, the tabs and the open
// panels. What is stored comes from the store; what only the running workspace knows (the server's copy of what is open)
// is passed in, and has the value of a fresh workspace where it is left out. Stored customizations are not applied.

import { providerChoices } from '../agents/assistant-setting.ts';
import { API_KEY_MISSING } from '../agents/harness.ts';
import { healthLabel } from '../agents/views/data.ts';
import type { LangfusePanel } from '../agents/views/data.ts';
import { DEFAULT_PERIOD } from '../agents/views/insights.ts';
import type { Period } from '../agents/views/insights.ts';
import { activityState, agentsState, archivedState, boardState, flowState, insightsState } from '../agents/views/state.ts';
import type { AnswerState, ChatPanelState, RunReportState, SpecState } from '../agents/views/state.ts';
import { DEFAULT_DONE_MODE } from '../core/doneFilter.ts';
import type { DoneMode } from '../core/doneFilter.ts';
import { DEFAULT_STEPS_FILTER, STEPS_PAGE, buildStepsView, stepsOptions } from '../core/stepsView.ts';
import type { StepsFilter } from '../core/stepsView.ts';
import type { Store } from '../core/store.ts';
import { boardMarkdown } from './board.ts';
import { archiveMarkdown, chatMarkdown, healthMarkdown, langfuseMarkdown, runReportMarkdown, settingsMarkdown, traceTreeMarkdown } from './panels.ts';
import type { TraceTreeState } from './panels.ts';
import { answerMarkdown, specMarkdown } from './spec.ts';
import { activityMarkdown, agentsMarkdown, archivedMarkdown, dependenciesMarkdown, fileMarkdown, filesMarkdown, flowMarkdown, insightsMarkdown, stepsTabMarkdown } from './tabs.ts';
import type { AgentDraft } from './tabs.ts';
import { button, caption, field, inline, line, paragraphs } from './text.ts';
import type { WriteOptions } from './text.ts';

/** The tabs, in the order they are written; `Screens` only when its section is passed in. */
export const TABS = ['Board', 'Dependencies', 'Archived', 'Flow', 'Agents', 'Activity', 'Steps', 'Insights', 'Screens', 'Files'] as const;

/** What the Files tab shows once it was opened: one file, or the list. */
export type FilesState = { path: string; content?: string; error?: string } | { files: string[]; empty: string; error?: string };

/** An open panel, with what it holds. */
export type PanelState =
  | { view: 'spec'; state: Omit<SpecState, 'history'> & { history?: SpecState['history'] | undefined } }
  | { view: 'answers'; state: AnswerState }
  | { view: 'chat'; state: ChatPanelState & { input: string; saveName: string } }
  | { view: 'traceTree'; state: TraceTreeState }
  | { view: 'health'; state: Parameters<typeof healthMarkdown>[0] }
  | { view: 'settings'; state: { harness: string; model: string; current: string } }
  | { view: 'runReport'; state: RunReportState }
  | { view: 'archive'; state: { id: string; title: string } }
  | { view: 'langfuse'; state: LangfusePanel & { on: boolean } };

/** What only the running workspace knows; `actions` of a panel are sent to the surface named over it. */
export interface HeldInterface {
  /** The line of the header: repository, model and Langfuse content mode. */
  info?: string;
  /** The label of the automatic sync button. */
  autoSync?: string;
  /** The label of the Health button. */
  health?: string;
  status?: string;
  /** What the Ask box holds. */
  prompt?: string;
  roles?: string;
  admin?: boolean;
  apiKeySet?: boolean;
  draft?: AgentDraft;
  done?: DoneMode;
  activity?: { text: string; agent?: string | undefined; shown?: number };
  steps?: { filter: StepsFilter; count: number };
  period?: Period;
  files?: FilesState;
  /** The Screens tab, written by the converter of its surface. */
  screens?: string;
  /** In the order they were opened. */
  panels?: PanelState[];
}

export function interfaceState(store: Store, held: HeldInterface, now: number) {
  const activity = held.activity ?? { text: '' };
  const steps = held.steps ?? { filter: DEFAULT_STEPS_FILTER, count: STEPS_PAGE };
  return {
    header: {
      info: held.info ?? '',
      autoSync: held.autoSync ?? 'Automatic sync: off',
      health: held.health ?? healthLabel(undefined),
      status: held.status ?? 'Ready.',
      prompt: held.prompt ?? '',
    },
    roles: held.roles ?? 'Your role: reading from GitHub…',
    admin: held.admin === true,
    apiKeySet: held.apiKeySet === true,
    draft: held.draft ?? { name: '', description: '', instructions: '', tools: [], critic: false, harness: 'claude', model: '' },
    board: boardState(store, held.done ?? DEFAULT_DONE_MODE, now),
    archived: archivedState(store),
    flow: flowState(store),
    agents: agentsState(store),
    activity: { filter: activity, state: activityState(store, activity) },
    steps: { filter: steps.filter, view: buildStepsView(store.steps(), steps.filter, steps.count), choices: stepsOptions(store.steps(), steps.filter.run) },
    insights: insightsState(store, held.period ?? DEFAULT_PERIOD, now),
    files: held.files,
    screens: held.screens,
    panels: held.panels ?? [],
  };
}

export type InterfaceState = ReturnType<typeof interfaceState>;

function headerMarkdown(header: InterfaceState['header'], options: WriteOptions): string {
  return paragraphs(
    inline(
      '**agent-mut**',
      caption(line(header.info)),
      button(options, line(header.autoSync), 'sync.auto'),
      button(options, 'Sync with GitHub', 'sync.run'),
      button(options, 'Chat', 'chat.open'),
      button(options, 'Settings', 'settings.open'),
      button(options, line(header.health), 'doctor.run'),
      button(options, 'Langfuse', 'langfuse.open'),
    ),
    header.status.trim(),
    inline(
      field('Ask the agents', header.prompt, 'e.g. "Use the columns Ideas, Doing, Done" or "Show a table of the specs that are not shared"'),
      button(options, 'Ask', 'chat.send', { text: header.prompt, from: 'header' }),
    ),
  );
}

function filesSection(files: FilesState | undefined, options: WriteOptions): string {
  if (!files) return '## Files';
  return 'path' in files ? fileMarkdown(files, options) : filesMarkdown(files, options);
}

/** A panel with the id of its surface, which `agent-mut act` names. */
export function panelMarkdown(panel: PanelState,apiKeySet: boolean, options: WriteOptions): { surface: string; markdown: string } {
  switch (panel.view) {
    case 'spec':
      return { surface: 'spec_editor', markdown: specMarkdown(panel.state, options) };
    case 'answers':
      return { surface: 'spec_answers', markdown: answerMarkdown(panel.state, options) };
    case 'chat':
      return { surface: 'chat', markdown: chatMarkdown(panel.state, options) };
    case 'traceTree':
      return { surface: 'trace_tree', markdown: traceTreeMarkdown(panel.state, options) };
    case 'health':
      return { surface: 'health', markdown: healthMarkdown(panel.state, options) };
    case 'settings':
      return { surface: 'settings', markdown: settingsMarkdown({ ...panel.state, providers: providerChoices(apiKeySet, API_KEY_MISSING) }, options) };
    case 'runReport':
      return { surface: 'run_report', markdown: runReportMarkdown(panel.state, options) };
    case 'archive':
      return { surface: 'archive_confirm', markdown: archiveMarkdown(panel.state, options) };
    case 'langfuse':
      return { surface: 'langfuse', markdown: langfuseMarkdown(panel.state, options) };
  }
}

/**
 * The header and the tabs, then each open panel under its surface's name. With `tab` (a title, case ignored) only that
 * tab is written, without the panels; `tabFound` says whether there is such a tab, and without one all are written.
 */
export function interfaceMarkdown(state: InterfaceState, options: WriteOptions & { tab?: string | undefined } = {}): { markdown: string; tabFound: boolean } {
  const { activity, steps, screens } = state;
  const tabs: Record<(typeof TABS)[number], (() => string) | undefined> = {
    Board: () => boardMarkdown(state.board, options),
    Dependencies: () => dependenciesMarkdown(),
    Archived: () => archivedMarkdown(state.archived, options),
    Flow: () => flowMarkdown(state.flow, state, options),
    Agents: () => agentsMarkdown(state.agents, state, options),
    Activity: () => activityMarkdown(activity.state, activity.filter, options),
    Steps: () => stepsTabMarkdown(steps.view, steps.filter, steps.choices, options),
    Insights: () => insightsMarkdown(state.insights, options),
    Screens: screens === undefined ? undefined : () => screens,
    Files: () => filesSection(state.files, options),
  };
  const wanted = options.tab?.trim().toLowerCase();
  const match = TABS.filter((title) => title.toLowerCase() === wanted && tabs[title] !== undefined);
  const tabFound = match.length > 0;
  const shown = tabFound ? match : TABS;
  const panels = tabFound ? [] : state.panels.map((panel) => panelMarkdown(panel, state.apiKeySet, options));
  const markdown = paragraphs(
    headerMarkdown(state.header, options),
    ...shown.map((title) => tabs[title]?.() ?? ''),
    ...panels.map((panel) => `---\n\n**Panel \`${panel.surface}\`**\n\n${panel.markdown}`),
  );
  return { markdown, tabFound };
}
