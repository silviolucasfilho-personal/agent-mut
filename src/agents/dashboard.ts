// The dashboard agent generates the interface as A2UI: it turns the flow, the specs
// and the agents into components and a data model, and keeps them up to date.

import { isDeepStrictEqual } from 'node:util';
import { validateComponents } from '../a2ui/catalog.ts';
import type { Component, Json, JsonObject } from '../a2ui/protocol.ts';
import type { Surfaces } from '../a2ui/surfaces.ts';
import type { ChangeKind, ChatAbout, Spec, Store } from '../core/store.ts';
import { FileProblem, listMarkdownFiles, readMarkdownFile } from '../core/files.ts';
import { iterationStatus } from '../core/iteration.ts';
import { specProgress } from '../core/progress.ts';
import { questionsToAnswer } from '../core/questions.ts';
import { dependencyEntries, dependencyTarget } from '../core/select.ts';
import { DEFAULT_TRACE_LIMIT, TRACES_UNREADABLE, noSuchTrace, panelReadFailure } from '../langfuse-commands.ts';
import type { IssueTraceRow, QuietRead, TraceReads, TreeNode } from '../langfuse-commands.ts';
import { effectiveAssistant } from './assistant-setting.ts';
import { DEFAULT_HARNESS } from './harness.ts';
import type { OpenState } from './open-state.ts';
import { appComponents } from './views/app.ts';
import { NO_FILES, answerState, chatPanelState, clockTime, specState } from './views/state.ts';
import type { ChatPanelState, TracesState } from './views/state.ts';
import type { HeldInterface, PanelState } from '../markdown/interface.ts';
import { CUSTOM_TABS, SAVED_CONTROL_PREFIX, SAVED_PREFIX, customizeApp, customizeScreen } from './views/custom.ts';
import type { CustomScreen, CustomizeReply, CustomizeSession } from './views/custom.ts';
import { applyChanges, resolveShows } from '../core/customize.ts';
import { screenMessage, screenProblems } from '../core/screen-check.ts';
import { addedDataProblem, cannotDoReasons, describeScreen, evaluate, leftOutOf, nothingChanged, outcomeOf, refusalOf } from './customize-eval.ts';
import { FailureError, invalidScreen, missingItem, refusedRequest, translateReason } from '../core/failures.ts';
import type { Failure } from '../core/failures.ts';
import { Refusal } from '../core/refusal.ts';
import type { EvalScreen, Outcome, ScreenDescription } from './customize-eval.ts';
import { BOARD_COLUMN_PREFIX, FIELDS, activeViews, applyView } from '../core/dataview.ts';
import type { CannotDo, Change } from '../core/customize.ts';
import { DEFAULT_ACTIVITY_VIEW, DEFAULT_DEP_PICKER, bindViews, viewedRows, traceView, screenFields, agentData, archivedData, boardData, commentData, conflictData, damagedData, costCell, countData, dependencyView, depPickerData, editorData, flowData, generatedData, graphData, healthLabel, historyData, langfusePanelData, logData, runData, settingsData, stepsData, traceText, tracesData, VIEW_LINE_SCREENS, viewLines, viewTraceRows, historyRowFields, rowCount, traceRowFields, treeCount } from './views/data.ts';
import type { ViewCount } from './views/data.ts';
import type { DataView } from '../core/dataview.ts';
import { specHistory } from '../core/specHistory.ts';
import { DEFAULT_STEPS_FILTER, STEPS_MORE, STEPS_PAGE, buildStepsView, stepsOptions } from '../core/stepsView.ts';
import type { StepsFilter } from '../core/stepsView.ts';
import type { ActivityView } from './views/data.ts';
import type { ChatHistoryState } from './views/state.ts';
import { ARCHIVE_SURFACE, HEALTH_SURFACE, LANGFUSE_SURFACE, SETTINGS_SURFACE, TRACE_TREE_SURFACE, answerComponents, chatComponents, confirmArchiveComponents, editorComponents, langfuseComponents, settingsComponents, treeComponents } from './views/panels.ts';
import type { EditorDeps } from './views/panels.ts';
import { ACTIVITY_PAGE, agentNames } from '../core/activity.ts';
import { MAX_LOG } from '../core/store.ts';
import { insights } from '../core/insights.ts';
import { DEFAULT_PERIOD, insightsData, insightsRows, periodSince } from './views/insights.ts';
import type { Insights } from '../core/insights.ts';
import { DEFAULT_DONE_MODE } from '../core/doneFilter.ts';
import type { DoneMode } from '../core/doneFilter.ts';
import type { Period } from './views/insights.ts';
import { ViewStore, noSavedScreen, savedAtLabel, screenProblem, sourceLabel, unopenableFailure, unopenableScreen, viewsDir } from '../core/views.ts';
import { SAVE_SCREEN_ACTION } from './actions/screen.ts';
import type { ScreenEntry, ScreenSource } from '../core/views.ts';

export { tracesChoiceLabel } from './harness.ts';
export { CHAT_ANSWERING, CHAT_IDEA, CHAT_STOPPED_MARK, CHAT_SUGGESTIONS } from './views/state.ts';
export { ARCHIVE_SURFACE, HEALTH_SURFACE, LANGFUSE_SURFACE, SETTINGS_SURFACE, TRACE_TREE_SURFACE, chatComponents };

export const APP_SURFACE = 'app';
export const EDITOR_SURFACE = 'spec_editor';
export const ANSWER_SURFACE = 'spec_answers';
/** Why a request of the Spec panel is refused when the panel of that spec is not the open one. */
export const PANEL_NOT_OPEN = 'The panel of that spec is not open.';
export const CHAT_SURFACE = 'chat';
export const RUN_REPORT_SURFACE = 'run_report';
/** What the Traces section and the tree panel show while Langfuse is being read. */
export const READING_LANGFUSE = 'Reading from Langfuse…';
export const GENERATED_PREFIX = 'gen_';
export const AGENT_PREFIX = 'agent_';
export const agentSurfaceId = (agent: string): string => `${AGENT_PREFIX}${agent.replace(/-/g, '_')}`;

/**
 * The modals that Customize can change, by surface: one customization per kind of modal, for every instance of it
 * (every spec in the editor). The control goes under the content, so that what a modal starts with stays first.
 */
export const CUSTOM_MODALS: ReadonlyArray<CustomScreen & { surface: string }> = [
  { surface: EDITOR_SURFACE, id: 'spec-editor', title: 'Spec editor' },
  { surface: ANSWER_SURFACE, id: 'answers', title: 'Answers' },
  { surface: CHAT_SURFACE, id: 'chat', title: 'Chat' },
  { surface: TRACE_TREE_SURFACE, id: 'trace-tree', title: 'Trace tree' },
  { surface: HEALTH_SURFACE, id: 'health', title: 'Health' },
  { surface: SETTINGS_SURFACE, id: 'settings', title: 'Settings' },
  { surface: RUN_REPORT_SURFACE, id: 'run-report', title: 'Run report' },
  { surface: ARCHIVE_SURFACE, id: 'archive', title: 'Archive confirmation' },
  { surface: LANGFUSE_SURFACE, id: 'langfuse', title: 'Langfuse' },
].map((modal) => ({ ...modal, root: 'root', kind: 'modal' as const }));

/** A screen that Customize works on, with the surface that shows it. */
type OpenScreen = CustomScreen & { surface: string };

const mergeById = (before: Component[], changed: Component[]): Component[] => [...new Map([...before, ...changed].map((component) => [component.id, component])).values()];

// The Save screen bar under a generated screen of the Ask box or the chat. The model's `root` becomes `SCREEN_BODY`
// inside a new root, so that the bar is part of the surface; these ids are reserved, and a generated screen that uses
// one is rejected as a duplicate.
export { SAVE_SCREEN_ACTION };
export const SCREEN_BODY = 'am_screen_body';
export const SAVE_SCREEN_BUTTON = 'am_screen_save_button';
const SAVE_BAR_IDS = new Set(['am_screen_save_bar', 'am_screen_save_name', 'am_screen_save_label', SAVE_SCREEN_BUTTON, 'am_screen_save_note']);
/** What the Screens tab says when no screen is saved. */
export const NO_SCREENS = 'No screen is saved yet. Press Save screen under a screen that the Ask box or the chat made.';

/** A generated screen with the Save screen bar under it: a name field bound to `/saveScreen/name`, the button and a note line. */
export function withSaveBar(components: Component[], surfaceId: string): Component[] {
  return [
    { id: 'root', component: 'Column', children: [SCREEN_BODY, 'am_screen_save_bar', 'am_screen_save_note'] },
    ...components.map((component) => (component.id === 'root' ? { ...component, id: SCREEN_BODY } : component)),
    { id: 'am_screen_save_bar', component: 'Row', children: ['am_screen_save_name', SAVE_SCREEN_BUTTON], align: 'end' },
    { id: 'am_screen_save_name', component: 'TextField', label: 'Save as', placeholder: 'A name for this screen, at most 60 characters', value: { '@path': '/saveScreen/name' }, weight: 1 },
    { id: 'am_screen_save_label', component: 'Text', text: 'Save screen' },
    {
      id: SAVE_SCREEN_BUTTON,
      component: 'Button',
      child: 'am_screen_save_label',
      action: { event: { name: SAVE_SCREEN_ACTION, context: { surfaceId, name: { '@path': '/saveScreen/name' } } } },
    },
    { id: 'am_screen_save_note', component: 'Text', text: { '@path': '/saveScreen/note' }, plain: true, variant: 'caption' },
  ];
}

/** The components the model made, from those of a generated surface: without the Save screen bar, when it has one. */
export function generatedComponents(components: Component[]): Component[] {
  if (!components.some((component) => component.id === SCREEN_BODY)) return components;
  return components.filter((component) => component.id !== 'root' && !SAVE_BAR_IDS.has(component.id)).map((component) => (component.id === SCREEN_BODY ? { ...component, id: 'root' } : component));
}

/** What the dashboard keeps of an open generated screen: the model's components, and where they came from. */
type ShownScreen = { components: Component[] } & ({ source: ScreenSource } | { saved: string });

/** The line above the rows of the Traces section once Langfuse has answered. */
const tracesState = (count: number): string =>
  count === 0 ? 'Langfuse has no steps of this issue yet.' : `${count} step${count === 1 ? '' : 's'}, newest first (at most ${DEFAULT_TRACE_LIMIT}).`;

/** One row of the Traces section: only what the reader returned, and the link to the trace. */
const traceRowData = (row: IssueTraceRow): JsonObject => ({
  traceId: row.traceId,
  time: row.time,
  step: row.step,
  outcome: row.outcome,
  duration: row.duration,
  ...costCell(row),
  open: `[Open](${row.url})`,
});

export { NO_FILES };

/** `/files` of the app: a list, or an open file with its text or the reason there is none. */
const filesData = (part: JsonObject = {}): JsonObject => ({ rows: [], empty: '', open: [], document: [], error: '', ...part });

export class Dashboard {
  private readonly store: Store;
  private readonly surfaces: Surfaces;
  /** What is open, as plain state: read from here; written through the surfaces, which keep their data in it. */
  private readonly state: OpenState;
  private readonly info: string;
  private pending = new Set<ChangeKind>();
  private editing: { id: string; updatedAt: string; running: boolean } | undefined;
  /** The open editor's dependencies as selected now, saved or not, and its picker; reset each time a spec opens. */
  private deps: EditorDeps = { sel: [], picker: DEFAULT_DEP_PICKER };
  /** The spec whose answer form is open. */
  private answering: string | undefined;
  /** Screen generations that are running now; the renderer shows one loader while this is above zero. */
  private generating = 0;
  /** Whether the user is an admin; unknown counts as a member. */
  private admin = false;
  /** Whether an API harness can be used: the entry point found its key. */
  apiKeySet = false;
  /** Whether this process holds a claim of the issue: the Spec panel then has *Release claim*. Set with a bus. */
  claimedHere: (issue: number) => boolean = () => false;
  /** The filter of the Activity tab and how many lines it shows; in memory only, for this workspace. */
  private activityView: ActivityView = DEFAULT_ACTIVITY_VIEW;
  /** The agents the Activity tab's picker offers now; a line from another agent rebuilds the components. */
  private logAgents = '';
  /** Whether an iteration was open when the components were built: the iteration row shows the end controls then. */
  private iterationOpen = false;
  /** The filters of the Steps tab and how many rows it shows; in memory only, for this workspace. */
  private stepsFilter: StepsFilter = DEFAULT_STEPS_FILTER;
  private stepsCount = STEPS_PAGE;
  /** The options the Steps tab's pickers offer now; a change rebuilds the components. */
  private stepsChoices = '';
  /** The filter of the Done column; in memory only, so a restart is back to the default. */
  private doneMode: DoneMode = DEFAULT_DONE_MODE;
  /** The period of the Insights tab; in memory only, so a restart is back to "7 days". */
  private insightsPeriod: Period = DEFAULT_PERIOD;
  /** The workspace clock, in ms: the end of the Insights period. Tests set a fixed one. */
  clock: () => number = Date.now;
  /** The saved screens in `.agent-mut/views/`; a file it refuses is written to the activity log once. */
  readonly views: ViewStore;
  /** The open generated screens without an owner, by surface id: the model's components and where they came from. */
  private readonly shownScreens = new Map<string, ShownScreen>();
  /** The saved screen whose Delete waits for a confirmation in the Screens tab. */
  private screenToDelete: string | undefined;
  /** The built-in tab whose Reset to default waits for a confirmation. */
  private resetAsked: string | undefined;
  /** The tab that is being customized: its request field is open, or its changes are previewed and not stored. */
  private customizing: CustomizeSession | undefined;
  /** While an answer is evaluated: the changes that the data of this screen is built with, in place of its own. */
  private trial: { screen: string; changes: Change[] } | undefined;
  /** What Customize answered on each screen; kept until its next request, Cancel or leaving it. */
  private readonly customizeReplies = new Map<string, CustomizeReply>();
  /** For each screen, the newest request of each window that sent one: an earlier or dropped one is abandoned. */
  private readonly customizeRequests = new Map<string, Map<string, symbol>>();
  /** The tab each browser window reported last, by the window's id ('' for a caller without one). */
  private readonly windowTabs = new Map<string, string>();
  /** The lists (by component id) that show their full data for now, instead of their view. In memory only: never stored. */
  private readonly showingAll = new Set<string>();
  /** The components of the modals and saved screens as they were built, before their customization: Customize rebuilds from these. */
  private readonly baseOf = new Map<string, Component[]>();
  /** The tab the renderer says is open; the chat sends it with a message. Unknown until the renderer reports it. */
  private viewingTab: string | undefined;
  /** Whether the context chip was removed for the message being written; it is back after that message is sent. */
  /** The windows that removed the chip for the message they are writing; '' is everything but a browser window. */
  private readonly contextRemoved = new Set<string>();
  /** The chat's History list: whether it is open, and the conversation whose Delete waits for a confirmation. */
  private historyOpen = false;
  private historyToDelete: string | undefined;
  /** The message whose screen waits for a name in the chat panel. */
  private savingScreen: number | undefined;
  /** When each saved screen was last opened or saved, as a counter: the chat suggests the latest three. In memory only. */
  private readonly screenUses = new Map<string, number>();

  constructor(store: Store, surfaces: Surfaces, info: string) {
    this.store = store;
    this.surfaces = surfaces;
    this.state = surfaces.state;
    this.info = info;
    this.views = new ViewStore(viewsDir(store.dir), (message) => store.log('views', message));
    // Every modal and saved screen goes through its customization when it is shown; the app surface does in `appComponents`.
    surfaces.decorate = (surfaceId, components, mode) => this.decorate(surfaceId, components, mode);
  }

  private decorate(surfaceId: string, components: Component[], mode: 'create' | 'update' | 'replace'): Component[] | undefined {
    const screen = this.screenOfSurface(surfaceId);
    if (!screen) return undefined;
    const base = mode === 'update' ? mergeById(this.baseOf.get(surfaceId) ?? [], components) : components;
    this.baseOf.set(surfaceId, base);
    // The stored components keep their views (`base`); the surface lists the rows of each view (`/views`).
    return bindViews(customizeScreen(base, this.views, screen, this.resetAsked, this.customizing, this.showingAll, this.customizeReplies));
  }

  /** The rows of the components with a view in a generated surface: those of the saved screen as customized, or the model's. */
  private viewsData(surfaceId: string, components?: Component[]): JsonObject {
    return viewedRows(this.store, this.apiKeySet, components ?? this.baseOf.get(surfaceId) ?? this.shownScreens.get(surfaceId)?.components ?? []);
  }

  /** The customizable screen that a surface other than the app shows: a modal, or an open saved screen. */
  private screenOfSurface(surfaceId: string): CustomScreen | undefined {
    const modal = CUSTOM_MODALS.find((candidate) => candidate.surface === surfaceId);
    if (modal) return modal;
    const shown = this.shownScreens.get(surfaceId);
    return shown && 'saved' in shown ? { id: `${SAVED_PREFIX}${shown.saved}`, root: 'root', title: this.views.get(shown.saved)?.name ?? 'Saved screen', kind: 'saved' } : undefined;
  }

  start(): void {
    // Read first: a saved screen that is refused writes its line to the activity log, which the Activity tab then shows.
    const screens = this.screensData();
    this.surfaces.create(APP_SURFACE, this.appComponents(), {
      status: 'Ready.',
      generating: 0,
      autoSync: 'Automatic sync: off',
      info: this.info,
      roles: 'Your role: reading from GitHub…',
      prompt: '',
      draft: { title: '' },
      agentDraft: { name: '', description: '', instructions: '', tools: [], critic: false, harness: [DEFAULT_HARNESS], model: '' },
      board: this.boardModel(),
      // The Done column's filter, as the picker binds it (a one-item list).
      doneFilter: [this.doneMode],
      archived: this.archivedModel(),
      graph: this.graphModel(),
      viewLines: this.viewLinesModel(),
      counts: this.countModel(),
      flow: this.flowModel(),
      agents: this.agentsModel(),
      log: this.logModel(),
      activityFilter: { text: '', agent: [''] },
      run: runData(this.store),
      iteration: { status: iterationStatus(this.store), title: '', outcome: '' },
      chat: this.chatData(),
      insights: this.insightsView(),
      steps: this.stepsView(),
      stepsFilter: this.stepsFilterData(),
      // No check has run yet: the checks never run on their own.
      healthLabel: healthLabel(undefined),
      pendingActions: [],
      screens,
      // Apart from `/screens`, so that refreshing the list never overwrites what is typed.
      screensForm: { name: '' },
      // Read when the Files tab is opened, not before.
      files: filesData(),
      // The request field of Customize.
      customize: { request: '' },
    });
    this.store.on('change', (kind: ChangeKind) => {
      // Many changes in one turn (a sync, for example) become one refresh.
      if (this.pending.size === 0) setImmediate(() => this.flush());
      this.pending.add(kind);
    });
    // The store sends a spec's progress at most once a second; it is shown at once.
    this.store.on('progress', () => this.showProgress());
  }

  /** Shows what the agents are doing now: the cards of the board and the progress line of the open Spec panel. */
  private showProgress(): void {
    this.surfaces.setData(APP_SURFACE, '/board', this.boardModel());
    const id = this.editingSpec;
    if (id) this.surfaces.setData(EDITOR_SURFACE, '/spec/progress', this.store.running.has(id) ? specProgress(this.store, id) : '');
  }

  /** Shows the flow rules editor to admins only; the server refuses a member anyway. */
  setAdmin(admin: boolean): void {
    if (admin === this.admin) return;
    this.admin = admin;
    this.surfaces.updateComponents(APP_SURFACE, this.appComponents());
  }

  status(text: string): void {
    this.surfaces.setData(APP_SURFACE, '/status', text);
    this.statusListener(text);
    this.panelListener(['header']);
  }

  /** Told each write of the status line; the server sets it for the state stream. */
  statusListener: (text: string) => void = () => {};

  /** The form that "Draft with the model", a save or `agent.edit` filled last; null before the app is there. */
  agentDraft(): Json {
    return (this.state.data(APP_SURFACE) as { agentDraft?: Json } | undefined)?.agentDraft ?? null;
  }

  /** Told which areas of the JSON API changed in memory only; the server sets it for the state stream. */
  panelListener: (areas: string[]) => void = () => {};

  /** What the header of the app holds only in this process: the status line, screen generations and running actions. */
  headerData(): { status: string; generating: number; pendingActions: Array<{ id: number; name: string; startedAt: number }> } {
    const data = (this.state.data(APP_SURFACE) ?? {}) as { status?: string };
    return { status: data.status ?? '', generating: this.generating, pendingActions: [...this.actions.values()] };
  }

  /** Empties the status line when it still holds one of `texts`: progress that no longer holds. */
  clearStatus(...texts: string[]): void {
    const { status } = (this.state.data(APP_SURFACE) ?? {}) as { status?: string };
    if (status !== undefined && texts.includes(status)) this.status('');
  }

  /** The page of a spec's Langfuse session; set once Langfuse is connected and the project id is known. */
  private traceLink: ((spec: Spec) => string | undefined) | undefined;

  /** The page of a trace in Langfuse, for the *Open* link of the History rows; set with the trace link. */
  private traceUrl: ((traceId: string) => string) | undefined;

  /**
   * Shows "Traces of this issue" in the Spec panel from now on, with `link` giving the page of a spec's session, and
   * with `traceUrl` an *Open* link on each History row that has a trace id.
   */
  setTraceLink(link: (spec: Spec) => string | undefined, traceUrl?: (traceId: string) => string): void {
    this.traceLink = link;
    this.traceUrl = traceUrl;
    this.refreshHistory();
    const spec = this.editing && this.surfaces.has(EDITOR_SURFACE) ? this.store.getSpec(this.editing.id) : undefined;
    if (!spec) return;
    this.surfaces.updateComponents(EDITOR_SURFACE, this.editorOf(spec.id));
    this.surfaces.setData(EDITOR_SURFACE, '/spec/traces', traceText(spec, this.traceLink));
  }

  /** The reads of the Traces section; set by the server only when Langfuse is connected, so that the section is hidden otherwise. */
  private traceReads: TraceReads | undefined;
  /** Every read gets a number, so that an answer for a panel that was closed, reopened or read again since is dropped. */
  private traceReadCount = 0;
  /** The rows of the open Spec panel's Traces section as Langfuse gave them, before the view of `traces_list`. */
  private readTraceRows: { id: string; rows: JsonObject[] } | undefined;
  private treeReadCount = 0;

  /** Shows the Traces section in the Spec panel of a spec with an issue, from the next time a panel opens. */
  setTraceReads(reads: TraceReads): void {
    this.traceReads = reads;
  }

  /** Whether Langfuse can be read, so that a trace tree can be opened. */
  get readsTraces(): boolean {
    return this.traceReads !== undefined;
  }

  // What the panel host of a browser window reads: kept by spec and by trace, which the window names, so that two
  // windows on two specs or traces do not take each other's place.

  private readonly specTraces = new Map<string, JsonObject>();
  private readonly specTraceCounts = new Map<string, number>();
  private readonly traceTrees = new Map<string, JsonObject>();

  /** The Traces section of a spec as the host last had it read; undefined before the first read. */
  issueTraces(id: string): JsonObject | undefined {
    return this.specTraces.get(id);
  }

  /** The tree of a trace as it was last read; undefined before it was, as after a restart. */
  traceTree(traceId: string): JsonObject | undefined {
    return this.traceTrees.get(traceId);
  }

  private keepSpecTraces(id: string, data: JsonObject): void {
    this.specTraces.set(id, data);
    this.panelListener(['issueTraces']);
  }

  private keepTraceTree(traceId: string, data: JsonObject): void {
    this.traceTrees.delete(traceId);
    this.traceTrees.set(traceId, data);
    // The oldest goes: a tree can be large, and it is read again when asked.
    if (this.traceTrees.size > 20) this.traceTrees.delete(this.traceTrees.keys().next().value!);
    this.panelListener(['traceTree']);
  }

  /** `readTraces` for the panel host: the spec is the one it names, whether or not the server's panel shows it. */
  async readTracesFor(id: string, cost = false): Promise<string | undefined> {
    const spec = this.store.getSpec(id);
    if (!spec) throw new Refusal('That spec no longer exists.');
    if (!this.traceReads) {
      const { text } = panelReadFailure({ message: TRACES_UNREADABLE });
      this.keepSpecTraces(id, { state: text, rows: [] });
      this.status(text);
      return undefined;
    }
    if (spec.issue === undefined) return 'The spec has no GitHub issue, so it has no traces.';
    const count = (this.specTraceCounts.get(id) ?? 0) + 1;
    this.specTraceCounts.set(id, count);
    // The rows stay while their costs are read.
    this.keepSpecTraces(id, { state: READING_LANGFUSE, rows: cost ? (this.specTraces.get(id)?.rows ?? []) : [] });
    const read = await this.traceReads.rows(spec.issue, cost);
    if (count !== this.specTraceCounts.get(id)) return undefined;
    if (!read.ok) {
      this.keepSpecTraces(id, { state: panelReadFailure(read).text, rows: [] });
      return undefined;
    }
    const { rows } = read.value;
    const data = tracesData(tracesState(rows.length), viewTraceRows(rows.map(traceRowData), this.viewChanges('spec-editor')) as JsonObject[], read.value, 'section');
    this.keepSpecTraces(id, { ...data, showCosts: rows.length > 0 });
    return undefined;
  }

  /**
   * Reads the traces of the open spec's issue into the Traces section, without their costs. Called when the panel
   * opens and on Refresh, never on its own; with `cost` (*Show costs*) it reads the rows again with their costs and
   * the note when some were not read. The panel is not held up: it shows "Reading from Langfuse…" until the answer
   * comes, and a failure is the message of `panelReadFailure`, inside the section only.
   */
  async readTraces(id: string, cost = false): Promise<string | undefined> {
    const spec = this.store.getSpec(id);
    if (!spec) throw new Refusal('That spec no longer exists.');
    if (!this.traceReads) {
      this.status(panelReadFailure({ message: TRACES_UNREADABLE }).text);
      return undefined;
    }
    // Only the open panel has a section to fill. What is returned says why nothing was read.
    if (this.editingSpec !== id) return PANEL_NOT_OPEN;
    if (spec.issue === undefined) return 'The spec has no GitHub issue, so it has no traces.';
    const count = ++this.traceReadCount;
    // The rows stay while their costs are read.
    if (cost) this.surfaces.setData(EDITOR_SURFACE, '/traces/state', READING_LANGFUSE);
    else {
      this.surfaces.setData(EDITOR_SURFACE, '/traces', { state: READING_LANGFUSE, rows: [] });
      // The list is empty now: no count of the rows of an earlier read.
      this.readTraceRows = undefined;
      this.refreshPanelLines('spec-editor', EDITOR_SURFACE);
    }
    const read = await this.traceReads.rows(spec.issue, cost);
    // A newer read, or a panel that was closed since: the person moved on.
    if (count !== this.traceReadCount || this.editingSpec !== id) return undefined;
    if (!read.ok) {
      this.surfaces.setData(EDITOR_SURFACE, '/traces', { state: panelReadFailure(read).text, rows: [] });
      return undefined;
    }
    const { rows } = read.value;
    const shownRows = rows.map(traceRowData);
    const data = tracesData(tracesState(rows.length), shownRows, read.value, 'section');
    // The rows as read are kept, so that a new view of the list (a preview, a save, a reset) needs no new read.
    this.readTraceRows = { id, rows: shownRows };
    this.surfaces.setData(EDITOR_SURFACE, '/traces', { ...data, rows: viewTraceRows(this.readTraceRows.rows, this.viewChanges('spec-editor')), showCosts: rows.length > 0 ? [{ id }] : [] });
    this.refreshPanelLines('spec-editor', EDITOR_SURFACE);
    return undefined;
  }

  /**
   * Opens a panel with the observation tree of one trace: a `Tree` with the root and the first level open, and the
   * detail of the selected observation beside it (the root at first). `/tree/text` says what is going on until the
   * tree is there: reading, or the message of no such trace or of a failed read (docs/errors.md).
   */
  async showTraceTree(traceId: string): Promise<void> {
    if (!traceId) throw new Refusal('Name the trace to show.');
    if (!this.traceReads) {
      const { text } = panelReadFailure({ message: TRACES_UNREADABLE });
      this.keepTraceTree(traceId, { text, missing: false, nodes: [], expanded: [] });
      return this.status(text);
    }
    const count = ++this.treeReadCount;
    this.surfaces.create(TRACE_TREE_SURFACE, treeComponents(), {
      tree: { trace: traceId, text: READING_LANGFUSE },
      trace: { nodes: [], expanded: [], selected: '', detail: '' },
    });
    this.keepTraceTree(traceId, { text: READING_LANGFUSE, missing: false, nodes: [], expanded: [] });
    const read = await this.traceReads.nodes(traceId);
    const failed = !read.ok ? panelReadFailure(read) : read.value === undefined ? refusedRequest({ outcome: 'nothing' }, { reason: noSuchTrace(traceId) }) : undefined;
    // Kept also when the server's own panel has moved on: another window may show this trace. Only a trace that
    // Langfuse does not have is missing; a failed read is not.
    this.keepTraceTree(
      traceId,
      read.ok && read.value !== undefined
        ? { text: '', missing: false, nodes: read.value.nodes, expanded: read.value.expanded, ...traceView(read.value.nodes, this.viewChanges('trace-tree')) }
        : { text: failed!.text, missing: read.ok, nodes: [], expanded: [] },
    );
    if (count !== this.treeReadCount || !this.surfaces.has(TRACE_TREE_SURFACE)) return;
    if (!read.ok || read.value === undefined) return this.surfaces.setData(TRACE_TREE_SURFACE, '/tree/text', failed!.text);
    const { nodes, expanded } = read.value;
    const root = nodes[0]!;
    this.surfaces.setData(TRACE_TREE_SURFACE, '/tree/text', '');
    // A `data` change on the tree adds `view`, the nodes it keeps and their parents; `nodes` stay whole for the selection.
    this.surfaces.setData(TRACE_TREE_SURFACE, '/trace', { nodes, expanded, selected: root.id, detail: root.detail, ...traceView(nodes, this.viewChanges('trace-tree')) });
    this.refreshPanelLines('trace-tree', TRACE_TREE_SURFACE);
  }

  /** Selects a node of the open trace tree (the `Tree`'s action) and shows its detail beside the tree. */
  selectTraceNode(id: string): void {
    const data = this.state.data(TRACE_TREE_SURFACE) as { trace?: { nodes?: TreeNode[] } } | undefined;
    if (!data) throw new Refusal('The trace tree is not open.');
    const find = (nodes: TreeNode[]): TreeNode | undefined => {
      for (const node of nodes) {
        const found = node.id === id ? node : find(Array.isArray(node.children) ? node.children : []);
        if (found) return found;
      }
      return undefined;
    };
    const node = find(data.trace?.nodes ?? []);
    if (!node) throw new Refusal('That node is not in the trace tree.');
    this.surfaces.setData(TRACE_TREE_SURFACE, '/trace/selected', node.id);
    this.surfaces.setData(TRACE_TREE_SURFACE, '/trace/detail', node.detail);
  }

  // Langfuse panel

  /** Counts the openings and closings of the Langfuse panel: an answer for an earlier panel is dropped. */
  private langfuseOpened = 0;
  /** Whether Langfuse was on when its panel was last opened. */
  private langfuseOn = false;
  /** The number of the newest read of each kind (`prompts`, `push`, `traces`, `links`) of the Langfuse panel. */
  private readonly langfuseReads = new Map<string, number>();

  /** Opens the Langfuse panel with nothing read yet; with Langfuse off it holds the one sentence of `LANGFUSE_OFF`. */
  openLangfuse(on: boolean): void {
    this.langfuseOn = on;
    this.langfuseOpened++;
    this.surfaces.create(LANGFUSE_SURFACE, langfuseComponents(on), langfusePanelData(on, READING_LANGFUSE));
    this.panelListener(['langfuse']);
  }

  /** Sets a value of the Langfuse panel while it is open; nothing when it is closed. */
  setLangfuseData(path: string, value: Json): void {
    if (!this.surfaces.has(LANGFUSE_SURFACE)) return;
    this.surfaces.setData(LANGFUSE_SURFACE, path, value);
    this.panelListener(['langfuse']);
  }

  /** What the Langfuse panel holds; undefined while it is not open. */
  langfusePanel(): JsonObject | undefined {
    return this.state.data(LANGFUSE_SURFACE) as JsonObject | undefined;
  }

  /** Whether the server's copy of the panel `id` is open. */
  isOpen(id: string): boolean {
    return this.state.has(id);
  }

  /** Starts a read of `kind`: the answer of an earlier one is dropped from now on. Returns the number of the read. */
  dropLangfuseRead(kind: string): number {
    const count = (this.langfuseReads.get(kind) ?? 0) + 1;
    this.langfuseReads.set(kind, count);
    return count;
  }

  /**
   * One read of the Langfuse panel, through the reads of the Spec panel (`setTraceReads`): each waits at most their
   * time limit (20 seconds), and a failure or Langfuse without reads is the one sentence of `TRACES_UNREADABLE`
   * (`TRACES_SLOW` for the time limit, the rate-limit message when Langfuse limits reads), never the error. `show` gets the answer only when the panel is still the one that asked: it
   * was not closed or opened again, and no newer read of the same `kind` started since. The answer is returned either way.
   */
  async readLangfuse<T>(kind: string, read: (reads: TraceReads) => Promise<QuietRead<T>>, show: (result: QuietRead<T>) => void): Promise<QuietRead<T>> {
    const opened = this.langfuseOpened;
    const count = this.dropLangfuseRead(kind);
    const result: QuietRead<T> = this.traceReads ? await read(this.traceReads) : { ok: false, message: TRACES_UNREADABLE };
    if (opened === this.langfuseOpened && count === this.langfuseReads.get(kind) && this.surfaces.has(LANGFUSE_SURFACE)) show(result);
    return result;
  }

  /**
   * Redraws the board from the store. A dragged card may already sit in another column on the
   * screen; after a refused move the store is unchanged, so this puts the card back.
   */
  redrawBoard(): void {
    this.surfaces.setData(APP_SURFACE, '/board', this.boardModel());
  }

  /** Shows the Done column for another filter: "default", "7days", "50" or "all". Only what is shown changes. */
  setDoneFilter(mode: DoneMode): void {
    this.doneMode = mode;
    this.surfaces.setData(APP_SURFACE, '/doneFilter', [mode]);
    this.surfaces.setData(APP_SURFACE, '/board', this.boardModel(mode));
    this.surfaces.setData(APP_SURFACE, '/counts', this.countModel(mode));
  }

  /** Runs a screen generation and keeps the count of pending ones, also when it fails. */
  async trackGeneration<T>(work: () => Promise<T>): Promise<T> {
    this.setGenerating(this.generating + 1);
    try {
      return await work();
    } finally {
      this.setGenerating(this.generating - 1);
    }
  }

  private setGenerating(count: number): void {
    this.generating = count;
    this.surfaces.setData(APP_SURFACE, '/generating', count);
    this.panelListener(['header']);
  }

  /** The actions that run now, by id; the renderer shows a pill for each one that runs 300 ms or more. */
  private readonly actions = new Map<number, { id: number; name: string; startedAt: number }>();
  private actionCount = 0;

  /**
   * Runs an action and keeps it in `/pendingActions` of the app (`{ id, name, startedAt }`) until it settles, also
   * when it fails. The result and the error are passed on as they are.
   */
  async trackAction<T>(name: string, work: () => Promise<T>): Promise<T> {
    const id = ++this.actionCount;
    this.actions.set(id, { id, name, startedAt: Date.now() });
    this.showActions();
    try {
      return await work();
    } finally {
      this.actions.delete(id);
      this.showActions();
    }
  }

  private showActions(): void {
    // An action may come before the app surface exists; then there is nothing to show it on.
    if (this.surfaces.has(APP_SURFACE)) this.surfaces.setData(APP_SURFACE, '/pendingActions', [...this.actions.values()]);
    this.panelListener(['header']);
  }

  /** The spec that is open in the editor. */
  get editingSpec(): string | undefined {
    return this.editing && this.state.has(EDITOR_SURFACE) ? this.editing.id : undefined;
  }

  setAppData(path: string, value: Json): void {
    this.surfaces.setData(APP_SURFACE, path, value);
    this.panelListener(['header']);
  }

  /** The spec whose answer form is open. */
  get answeringSpec(): string | undefined {
    return this.answering && this.state.has(ANSWER_SURFACE) ? this.answering : undefined;
  }

  // What `agent-mut render` is told of this process (`src/markdown/interface.ts`)

  /**
   * What is held here only: the header's texts, what the tabs are filtered by, and the open panels in the order they
   * were opened, without their customizations. Generated screens and the screens of agents are not among them.
   */
  held(): HeldInterface {
    const app = this.state.data(APP_SURFACE) as unknown as {
      info: string;
      autoSync: string;
      healthLabel: string;
      status: string;
      prompt: string;
      roles: string;
      agentDraft: Omit<NonNullable<HeldInterface['draft']>, 'harness'> & { harness: string[] };
      files: { rows: Array<{ path: string }>; empty: string; open: Array<{ path: string }>; document: Array<{ content: string }>; error: string };
    };
    const { files, agentDraft } = app;
    const [open] = files.open;
    const [read] = files.document;
    return {
      info: app.info,
      autoSync: app.autoSync,
      health: app.healthLabel,
      status: app.status,
      prompt: app.prompt,
      roles: app.roles,
      admin: this.admin,
      apiKeySet: this.apiKeySet,
      draft: { ...agentDraft, harness: agentDraft.harness[0] ?? '' },
      done: this.doneMode,
      activity: this.activityView,
      steps: { filter: this.stepsFilter, count: this.stepsCount },
      period: this.insightsPeriod,
      files: open
        ? { path: open.path, error: files.error, ...(read ? { content: read.content } : {}) }
        : { files: files.rows.map((row) => row.path), empty: files.empty, error: files.error },
      panels: this.state.ids().flatMap((id) => this.heldPanel(id) ?? []),
    };
  }

  /** The panel of a surface with what it holds; undefined for a surface that is not a panel. */
  private heldPanel(surfaceId: string): PanelState | undefined {
    const data = this.state.data(surfaceId) as unknown;
    switch (surfaceId) {
      case EDITOR_SURFACE: {
        const spec = this.editing && this.store.getSpec(this.editing.id);
        if (!spec) return undefined;
        const { traces, conflictNote } = data as { traces: TracesState & { showCosts?: unknown[] }; conflictNote: string };
        // The rows as read, not as a customization shows them; `showCosts` says that the last read listed rows.
        const read = traces.showCosts?.length && this.readTraceRows?.id === spec.id ? (this.readTraceRows.rows as unknown as TracesState['rows']) : undefined;
        return {
          view: 'spec',
          state: specState(this.store, spec, {
            traceLink: this.traceLink,
            traceUrl: this.traceUrl,
            picker: this.deps.picker,
            selected: this.deps.sel,
            claimed: spec.issue !== undefined && this.claimedHere(spec.issue),
            traces: this.traceReads && spec.issue !== undefined ? { ...traces, ...(read ? { rows: read } : {}) } : undefined,
            conflictNote,
          }),
        };
      }
      case ANSWER_SURFACE: {
        const spec = this.answering === undefined ? undefined : this.store.getSpec(this.answering);
        return spec ? { view: 'answers', state: answerState(this.store, spec, this.traceUrl) } : undefined;
      }
      case CHAT_SURFACE: {
        const { chat, input, saveName } = data as { chat: ChatPanelState; input: string; saveName: string };
        return { view: 'chat', state: { ...chat, input, saveName } };
      }
      case TRACE_TREE_SURFACE: {
        const { tree, trace } = data as { tree: { trace: string; text: string }; trace: Omit<Extract<PanelState, { view: 'traceTree' }>['state'], 'trace' | 'text'> };
        return { view: 'traceTree', state: { ...trace, trace: tree.trace, text: tree.text } };
      }
      case HEALTH_SURFACE:
        return { view: 'health', state: (data as { health: Extract<PanelState, { view: 'health' }>['state'] }).health };
      case SETTINGS_SURFACE: {
        const { harness, model, current } = (data as { settings: { harness: string[]; model: string; current: string } }).settings;
        return { view: 'settings', state: { harness: harness[0] ?? '', model, current } };
      }
      case RUN_REPORT_SURFACE: {
        const { id, runs, lines } = (data as { report: { id: string; runs: Extract<PanelState, { view: 'runReport' }>['state']['runs']; lines: Array<{ text: string }> } }).report;
        return { view: 'runReport', state: { id, runs, lines: lines.map((line) => line.text) } };
      }
      case ARCHIVE_SURFACE: {
        const { id } = (data as { spec: { id: string } }).spec;
        return { view: 'archive', state: { id, title: this.store.getSpec(id)?.title ?? '' } };
      }
      case LANGFUSE_SURFACE:
        return { view: 'langfuse', state: { ...(data as Extract<PanelState, { view: 'langfuse' }>['state']), on: this.langfuseOn } };
      default:
        return undefined;
    }
  }

  // Activity tab

  /**
   * Filters the Activity tab to the lines that hold `text` (case ignored) and, with an agent, to that agent's lines;
   * it shows the first 60 again. The fields show the filter, also when it came from `agent-mut act`.
   */
  setActivityFilter(text: string, agent: string | undefined): void {
    this.activityView = { text, agent, shown: ACTIVITY_PAGE };
    this.surfaces.setData(APP_SURFACE, '/activityFilter', { text, agent: [agent ?? ''] });
    this.surfaces.setData(APP_SURFACE, '/log', this.logModel());
    this.surfaces.setData(APP_SURFACE, '/viewLines', this.viewLinesModel());
  }

  /** Shows every matching line the log holds (it keeps the newest 200), under the same filter. */
  showMoreActivity(): void {
    this.activityView = { ...this.activityView, shown: MAX_LOG };
    this.surfaces.setData(APP_SURFACE, '/log', this.logModel());
  }

  // Steps tab

  /** Filters the Steps tab (an invalid Spec text is kept in the field but not applied) and shows 50 rows again. */
  setStepsFilter(filter: StepsFilter): void {
    this.stepsFilter = filter;
    this.stepsCount = STEPS_PAGE;
    this.surfaces.setData(APP_SURFACE, '/stepsFilter', this.stepsFilterData());
    this.refreshSteps();
  }

  /** Shows 200 more rows of the Steps tab, under the same filters. */
  showMoreSteps(): void {
    this.stepsCount += STEPS_MORE;
    this.refreshSteps();
  }

  /** The filters as the field and the pickers bind them: the text, and a one-item list per picker. */
  private stepsFilterData(): JsonObject {
    const { spec, agent, outcome, run } = this.stepsFilter;
    return { spec, agent: [agent], outcome: [outcome], run: [run] };
  }

  /** The Steps rows, with the stored or previewed `data` change on `steps_rows` applied. No model is called. */
  private stepsView(): JsonObject {
    const view = activeViews(this.viewChanges('steps')).find((change) => change.target === 'steps_rows' && change.prop === 'children')?.view;
    return stepsData(buildStepsView(this.store.steps(), this.stepsFilter, this.stepsCount, view));
  }

  /** The Flow tab, with the view of its columns. */
  private flowModel(): JsonObject {
    return flowData(this.store, this.viewChanges('flow'));
  }

  /** The Agents tab, with the view of its list. */
  private agentsModel(): Json {
    return agentData(this.store, this.viewChanges('agents'));
  }

  /** Recomputes `/steps`, keeping the count; the pickers are rebuilt only when their options changed. */
  private refreshSteps(): void {
    if (JSON.stringify(stepsOptions(this.store.steps(), this.stepsFilter.run)) !== this.stepsChoices) this.surfaces.updateComponents(APP_SURFACE, this.appComponents());
    this.surfaces.setData(APP_SURFACE, '/steps', this.stepsView());
    this.surfaces.setData(APP_SURFACE, '/viewLines', this.viewLinesModel());
  }

  // Files tab

  /** The file the Files tab shows; undefined for the list. In memory only. */
  private openPath: string | undefined;

  /** Reads what the Files tab shows again, when it is opened. */
  showFiles(): void {
    if (this.openPath === undefined) this.listFiles();
    else this.openFile(this.openPath);
  }

  /** Shows the list of Markdown files, read now. Returns why it could not be listed, if it could not. */
  listFiles(): string | undefined {
    this.openPath = undefined;
    try {
      const rows = listMarkdownFiles(this.store.projectDir).map((path) => ({ path }));
      this.surfaces.setData(APP_SURFACE, '/files', filesData({ rows, empty: rows.length === 0 ? NO_FILES : '' }));
      return undefined;
    } catch (error) {
      if (!(error instanceof FileProblem)) throw error;
      this.surfaces.setData(APP_SURFACE, '/files', filesData({ error: error.message }));
      return error.message;
    }
  }

  /** Shows one file, checked and read now. Returns why it is not shown, if it is not. */
  openFile(path: string): string | undefined {
    this.openPath = path;
    const open = [{ path }];
    try {
      const content = readMarkdownFile(this.store.projectDir, path);
      this.surfaces.setData(APP_SURFACE, '/files', filesData({ open, document: [{ content }] }));
      return undefined;
    } catch (error) {
      if (!(error instanceof FileProblem)) throw error;
      this.surfaces.setData(APP_SURFACE, '/files', filesData({ open, error: error.message }));
      return error.message;
    }
  }

  // Insights tab

  /** Shows the Insights tab for another period: "24h", "7d", "30d" or "all". */
  setInsightsPeriod(period: Period): void {
    this.insightsPeriod = period;
    this.surfaces.setData(APP_SURFACE, '/insights', this.insightsView());
    this.surfaces.setData(APP_SURFACE, '/viewLines', this.viewLinesModel());
  }

  /** The figures of the Insights tab, computed now from every ledger entry; titles come from the specs. */
  private insightsView(): JsonObject {
    return insightsData(this.insightsResult(), (issue) => this.store.specByIssue(issue)?.title, this.insightsPeriod, this.viewChanges('insights'));
  }

  private insightsResult(): Insights {
    const now = this.clock();
    return insights(this.store.steps(), { since: periodSince(this.insightsPeriod, now), now });
  }

  // Spec editor

  /** Opens a spec: the answer form when it waits for a person, otherwise the editor. */
  openSpec(id: string): void {
    const spec = this.store.getSpec(id);
    if (!spec) throw new Refusal('That spec no longer exists.');
    if (spec.humanNeeded === undefined) return this.openEditor(id);
    this.closeSurface(EDITOR_SURFACE);
    this.surfaces.create(ANSWER_SURFACE, answerComponents(this.store, spec), { ...this.answerData(spec), history: historyData(this.store, spec.id, this.traceUrl) });
    this.answering = spec.id;
  }

  /** Opens the plain spec editor, also for a spec that waits for a person. */
  openEditor(id: string): void {
    const spec = this.store.getSpec(id);
    if (!spec) throw new Refusal('That spec no longer exists.');
    this.closeSurface(ANSWER_SURFACE);
    // The Traces section keeps its data apart from `/spec`, which is replaced when the spec changes.
    const reads = this.traceReads !== undefined && spec.issue !== undefined;
    const traces = { state: reads ? READING_LANGFUSE : 'Press Refresh to read the steps from Langfuse.', rows: [] };
    // So does the History section: a step that ends replaces `/history` only, never what is typed in `/spec`.
    const history = historyData(this.store, id, this.traceUrl, this.viewChanges('spec-editor'));
    this.readTraceRows = undefined;
    // Each spec starts with its saved dependencies and a collapsed picker.
    this.deps = { sel: [...(spec.dependencies ?? [])], picker: DEFAULT_DEP_PICKER };
    this.surfaces.create(EDITOR_SURFACE, this.editorOf(id), { spec: editorData(this.store, spec, this.traceLink), traces, history, conflictNote: '' });
    this.editing = { id, updatedAt: spec.updatedAt, running: this.store.running.has(id) };
    this.refreshPanelLines('spec-editor', EDITOR_SURFACE);
    this.refreshChatPanel();
    // Opening the panel is one of the two moments the traces are read; the other is Refresh. The read never throws.
    if (reads) void this.readTraces(id).catch(() => {});
  }

  /** Says in the open Spec panel why "Keep mine" or "Take theirs" was refused; '' clears it. */
  conflictNote(id: string, text: string): void {
    if (this.editingSpec === id) this.surfaces.setData(EDITOR_SURFACE, '/conflictNote', text);
  }

  /** Whether the open panel of `id` holds a dependency selection that Save has not stored. */
  unsavedDeps(id: string): boolean {
    if (this.editingSpec !== id) return false;
    const specs = this.store.allSpecs();
    const sorted = (entries: string[]): string => JSON.stringify(dependencyEntries(entries, specs).sort());
    return sorted(this.deps.sel) !== sorted(this.store.getSpec(id)?.dependencies ?? []);
  }

  // The Dependencies section of the Spec panel. Nothing is saved until Save, which sends `/spec/depSel`; an action for
  // a spec that is not open changes nothing. Only the dependency paths are sent, so what is typed in Title, Column and
  // Spec (Markdown) stays.

  /** Shows or hides the picker (*Add dependency* / *Done adding*). */
  toggleDepPicker(id: string): void {
    if (this.editingSpec !== id) return;
    this.deps = { ...this.deps, picker: { ...this.deps.picker, open: !this.deps.picker.open } };
    this.showDeps('/spec/depPicker/open', this.deps.picker.open);
  }

  /** Applies the Filter and *Show Done specs* to the candidates (*Apply*). */
  applyDepFilter(id: string, filter: string, showDone: boolean): void {
    if (this.editingSpec !== id) return;
    this.deps = { ...this.deps, picker: { ...this.deps.picker, filter, showDone } };
    this.showDeps('/spec/depPicker', depPickerData(this.deps.picker));
  }

  /** Adds `dep` to the dependencies of the open spec, without saving. */
  addDep(id: string, dep: string): void {
    if (this.editingSpec !== id || this.deps.sel.includes(dep)) return;
    const specs = this.store.allSpecs();
    const spec = dependencyTarget(dep, specs);
    if (!spec || spec.archived) throw new Refusal('That spec no longer exists.');
    if (spec.id === id) throw new Refusal('A spec cannot depend on itself.');
    const [entry] = dependencyEntries([dep], specs);
    if (dependencyEntries(this.deps.sel, specs).includes(entry!)) return;
    this.deps = { ...this.deps, sel: [...this.deps.sel, entry!] };
    this.showDeps('/spec/depSel', this.deps.sel);
  }

  /** Removes `dep` from the dependencies of the open spec, without saving; also a reference to a deleted spec. */
  removeDep(id: string, dep: string): void {
    if (this.editingSpec !== id) return;
    // `sN` and `#N` of the same spec are one dependency.
    const specs = this.store.allSpecs();
    const named = (entry: string): string => dependencyEntries([entry], specs)[0]!;
    const sel = this.deps.sel.filter((d) => named(d) !== named(dep));
    if (sel.length === this.deps.sel.length) return;
    this.deps = { ...this.deps, sel };
    this.showDeps('/spec/depSel', this.deps.sel);
  }

  /** Sets `path` to `value`, then the rows of the section, then the components, which depend on what the rows hold. */
  private showDeps(path: string, value: Json): void {
    const id = this.editing!.id;
    this.surfaces.setData(EDITOR_SURFACE, path, value);
    this.surfaces.setData(EDITOR_SURFACE, '/spec/deps', dependencyView(this.store, id, this.deps.sel, this.deps.picker));
    this.surfaces.updateComponents(EDITOR_SURFACE, this.editorOf(id));
  }

  /** The components of the Spec panel of `id`, with the dependencies as selected now. */
  private editorOf(id: string): Component[] {
    const issue = this.store.getSpec(id)?.issue;
    return editorComponents(this.store, this.traceReads, id, this.deps, issue !== undefined && this.claimedHere(issue));
  }

  /** Told when a claim ended; the server sets it for the state stream. */
  claimListener: () => void = () => {};

  /** Draws the open Spec panel again after a claim ended, which changes nothing in the store. */
  claimChanged(): void {
    this.claimListener();
    this.refreshEditor(false);
  }

  /** Opens the chat panel beside the board; when it is open already, it stays the one panel and only its messages are refreshed. */
  openChat(): void {
    if (this.surfaces.has(CHAT_SURFACE)) return this.surfaces.setData(CHAT_SURFACE, '/chat', this.chatPanelData());
    this.surfaces.create(CHAT_SURFACE, chatComponents(), { chat: this.chatPanelData(), input: '', saveName: '' });
  }

  private refreshChatPanel(): void {
    if (this.surfaces.has(CHAT_SURFACE)) this.surfaces.setData(CHAT_SURFACE, '/chat', this.chatPanelData());
  }

  // The chat's context: the tab the renderer reports and the spec whose editor is open.

  /**
   * Records the tab that is open now (a title from `CUSTOM_TABS`); the context chip follows. What this window asked
   * Customize on the tab it had open before is dropped, and its request abandoned: that window left the tab.
   */
  setViewingTab(tab: string, windowId = ''): void {
    if (!CUSTOM_TABS.some((candidate) => candidate.title === tab)) throw new Refusal('That is not a tab.');
    const before = this.windowTabs.get(windowId);
    const gone = CUSTOM_TABS.find((candidate) => candidate.title === before && candidate.title !== tab);
    if (gone && this.leaveCustomize(gone.id, windowId)) this.refreshScreen(gone.id);
    this.windowTabs.set(windowId, tab);
    this.viewingTab = tab;
    // The renderer reports a tab when it is opened: the files are read then.
    if (tab === 'Files') this.showFiles();
    this.refreshChatContext();
  }

  /** The tab and the removed chip are held by this process only: the `chat` area is told of them here. */
  private refreshChatContext(): void {
    this.refreshChatPanel();
    this.panelListener(['chat']);
  }

  /**
   * What the chat is told now: the open spec, else the tab; undefined when neither is known. `named` is the spec that
   * the asking window has open ('' for none), in place of the server's.
   */
  chatContext(named?: string): ChatAbout | undefined {
    const id = named ?? this.editing?.id;
    const spec = id ? this.store.getSpec(id) : undefined;
    if (!spec && !this.viewingTab) return undefined;
    const ref = spec ? { id: spec.id, title: spec.title.slice(0, 80), ...(spec.issue !== undefined ? { issue: spec.issue } : {}) } : undefined;
    return {
      ...(this.viewingTab ? { tab: this.viewingTab } : {}),
      ...(ref ? { spec: ref } : {}),
      label: ref ? `About: ${ref.issue !== undefined ? `#${ref.issue}` : ref.id} ${ref.title}` : `About: ${this.viewingTab}`,
    };
  }

  /**
   * The context of the message that the window `windowId` sends, or undefined when it removed its chip; the chip is back
   * for its next one.
   */
  takeChatContext(named?: string, windowId = ''): ChatAbout | undefined {
    if (!this.contextRemoved.delete(windowId)) return this.chatContext(named);
    this.refreshChatContext();
    return undefined;
  }

  /** Removes the chip of the window `windowId`, for the message being written there only. */
  removeChatContext(windowId = ''): void {
    this.contextRemoved.add(windowId);
    this.refreshChatContext();
  }

  /** The chip of a window that has the spec `named` open ('' for none): '' when it was removed or nothing is known. */
  chatContextLabel(named: string, windowId = ''): string {
    return this.contextRemoved.has(windowId) ? '' : (this.chatContext(named)?.label ?? '');
  }

  /**
   * The id of the screen "here" means for Customize: the saved screen opened last when one is open, else the tab. Undefined
   * without a context (no tab known, or the chip removed).
   */
  customizeTarget(about: ChatAbout | undefined): string | undefined {
    if (!about?.tab) return undefined;
    for (const [surface, shown] of [...this.shownScreens].reverse()) {
      if ('saved' in shown && this.surfaces.has(surface)) return `${SAVED_PREFIX}${shown.saved}`;
    }
    return CUSTOM_TABS.find((candidate) => candidate.title === about.tab)?.id;
  }

  /** Whether the changes of `screen` are previewed now (Save, Try again and Discard are shown on it). */
  isCustomizePreview(screen: string): boolean {
    return this.customizing?.screen === screen && this.customizing.stage === 'preview';
  }

  /** The title of a screen that Customize can work on, for the chat's reply. */
  customizeTitle(screen: string): string {
    return this.customScreen(screen).title;
  }

  // The chat's saved screens: the name prompt of an answer's Save screen, and the three suggestions.

  /** Asks for the name of the screen of message `message`, in the chat panel. */
  askChatScreenName(message: number): void {
    this.savingScreen = message;
    if (this.surfaces.has(CHAT_SURFACE)) this.surfaces.setData(CHAT_SURFACE, '/saveName', '');
    this.refreshChatPanel();
  }

  /** Saves the components of an answer's screen under `name`, without opening it; a refused name keeps the prompt. */
  saveChatScreen(components: Component[], name: unknown): ScreenEntry {
    this.checkScreenToSave(components, this.generatedData());
    const saved = this.views.save({ name, source: 'chat', components });
    this.savingScreen = undefined;
    if (this.surfaces.has(CHAT_SURFACE)) this.surfaces.setData(CHAT_SURFACE, '/saveName', '');
    this.markUsed(saved.id);
    this.refreshScreens();
    return saved;
  }

  private useCount = 0;

  private markUsed(id: string): void {
    this.screenUses.set(id, ++this.useCount);
    this.panelListener(['chat']);
  }

  /** Up to three saved screens that can be opened, the most recently used first (else the newest saved). */
  screenSuggestions(): Array<{ id: string; label: string }> {
    return this.views
      .list()
      .filter((entry) => entry.components !== undefined)
      .sort((a, b) => (this.screenUses.get(b.id) ?? 0) - (this.screenUses.get(a.id) ?? 0) || b.savedAt.localeCompare(a.savedAt))
      .slice(0, 3)
      .map((entry) => ({ id: entry.id, label: entry.name }));
  }

  // The chat's History list.

  toggleChatHistory(): void {
    this.historyOpen = !this.historyOpen;
    this.historyToDelete = undefined;
    this.refreshChatPanel();
  }

  /** Asks to confirm the deletion of a conversation; nothing is deleted yet. */
  askDeleteChat(id: string): void {
    this.historyToDelete = id;
    this.refreshChatPanel();
  }

  /** Ends a History request: the list closes after a conversation is opened, and a pending Delete is dropped. */
  endChatHistory(close = false): void {
    this.historyToDelete = undefined;
    this.savingScreen = undefined;
    if (close) this.historyOpen = false;
    this.refreshChatPanel();
  }

  private historyData(): ChatHistoryState {
    if (!this.historyOpen) return { rows: [], empty: '' };
    const list = this.store.chatList();
    return {
      rows: list.map((chat) => {
        const first = chat.first.replace(/\s+/g, ' ').trim();
        const asked = chat.id === this.historyToDelete;
        return {
          id: chat.id,
          label: `${new Date(chat.time).toLocaleDateString('en-GB')} ${clockTime(chat.time)} · ${first.length > 80 ? `${first.slice(0, 79)}…` : first}${chat.id === this.store.currentChat ? ' (current)' : ''}`,
          delete: asked ? [] : [{ id: chat.id }],
          confirm: asked ? [{ id: chat.id, text: 'Delete this conversation? This cannot be undone.' }] : [],
        };
      }),
      empty: list.length === 0 ? 'No earlier conversations.' : '',
    };
  }

  /**
   * Empties the field of the chat panel once a message is accepted. When `sent` is given, the field is emptied only if
   * it still holds that text: what was typed after the message was sent is never lost.
   */
  clearChatInput(sent?: string): void {
    if (!this.state.has(CHAT_SURFACE)) return;
    const held = (this.state.data(CHAT_SURFACE) as { input?: unknown } | undefined)?.input;
    if (sent !== undefined && typeof held === 'string' && held.trim() !== sent) return;
    this.surfaces.setData(CHAT_SURFACE, '/input', '');
  }

  /** Opens the chat panel when it is closed and puts `text` in its field; nothing is sent. */
  fillChatInput(text: string): void {
    this.openChat();
    this.surfaces.setData(CHAT_SURFACE, '/input', text);
  }

  closeSurface(surfaceId: string): void {
    if (surfaceId === EDITOR_SURFACE) {
      this.editing = undefined;
      this.refreshChatPanel();
    }
    if (surfaceId === ANSWER_SURFACE) this.answering = undefined;
    // A Customize request that was open on this surface ends with it, and so does its answer.
    const closing = this.screenOfSurface(surfaceId);
    if (closing && this.customizing?.screen === closing.id) this.customizing = undefined;
    if (closing) this.dropCustomizeAnswer(closing.id);
    this.baseOf.delete(surfaceId);
    if (surfaceId === LANGFUSE_SURFACE) {
      this.langfuseOpened++;
      // The stream sends it after this turn, when the surface is gone.
      this.panelListener(['langfuse']);
    }
    if (surfaceId === EDITOR_SURFACE || surfaceId === ANSWER_SURFACE || surfaceId === ARCHIVE_SURFACE || surfaceId === SETTINGS_SURFACE || surfaceId === TRACE_TREE_SURFACE || surfaceId === CHAT_SURFACE || surfaceId === RUN_REPORT_SURFACE || surfaceId === HEALTH_SURFACE || surfaceId === LANGFUSE_SURFACE || surfaceId.startsWith(GENERATED_PREFIX) || surfaceId.startsWith(AGENT_PREFIX)) {
      this.surfaces.delete(surfaceId);
      this.shownScreens.delete(surfaceId);
    }
  }

  /** Asks the user to confirm archiving a spec. Nothing changes until the confirm button is pressed. */
  confirmArchive(id: string): void {
    const spec = this.store.getSpec(id);
    if (!spec) throw new Refusal('That spec no longer exists.');
    this.surfaces.create(ARCHIVE_SURFACE, confirmArchiveComponents(spec), { spec: { id: spec.id } });
  }

  /**
   * The settings panel: the provider of the Ask box, agent drafts and agent screens, built here from
   * catalog components like the Agents tab's harness picker, so it does not depend on a model.
   * `current` is the one line that says what applies now.
   */
  openSettings(current: string): void {
    const { harness, model } = effectiveAssistant(this.store, this.apiKeySet);
    this.surfaces.create(SETTINGS_SURFACE, settingsComponents(this.apiKeySet), { settings: { harness: [harness], model: model ?? '', current } });
  }

  /**
   * Shows generated components in a surface of their own. This is the only way to the
   * renderer for generated components: they are validated here, and a failure throws.
   * Without `owner` the surface is the assistant's; with one it is the interface of
   * that user-built agent, and its actions are delivered to that agent only.
   * `from` says where a screen without an owner came from: the Ask box or the chat (`source`), whose screens get the
   * Save screen bar, or a saved screen (`saved`, its id), which is shown as it was saved, without the bar.
   */
  showGenerated(components: Component[], owner?: string, from: { source: ScreenSource } | { saved: string } = { source: 'ask' }): string {
    if (owner !== undefined) {
      const problems = validateComponents(components, { requireRoot: true });
      if (problems.length > 0) throw new Error(`the generated interface was rejected: ${problems.slice(0, 3).join('; ')}`);
      if (components.some((component) => component.view !== undefined)) throw new Error('the generated interface was rejected: a view works on the screens of the Ask box, the chat and the saved screens');
      if (components.some((component) => component.hiddenText !== undefined)) throw new Error('the generated interface was rejected: only agent-mut sets `hiddenText`');
      const surfaceId = agentSurfaceId(owner);
      this.surfaces.create(surfaceId, components, this.generatedData(), owner);
      return surfaceId;
    }
    this.checkScreen(components, this.generatedData());
    const surfaceId = `${GENERATED_PREFIX}${Date.now().toString(36)}`;
    const savable = 'source' in from;
    // A saved screen is bound to its views when its surface decorates it; the others here, before the bar renames
    // `root`: the rows under `/views` are kept by the model's ids.
    const shown = savable ? withSaveBar(bindViews(components), surfaceId) : components;
    // A screen that uses an id of the bar is a duplicate here, and is rejected.
    const wrapped = savable ? validateComponents(shown, { requireRoot: true }) : [];
    if (wrapped.length > 0) throw new Error(screenMessage(wrapped));
    const existing = this.surfaces.ids().filter((id) => id.startsWith(GENERATED_PREFIX));
    for (const id of existing.slice(0, Math.max(0, existing.length - 2))) {
      const closing = this.screenOfSurface(id);
      if (closing) this.dropCustomizeAnswer(closing.id);
      this.surfaces.delete(id);
    }
    for (const id of this.shownScreens.keys()) if (!this.surfaces.has(id)) this.shownScreens.delete(id);
    // Recorded first: the surface's customization control depends on whether it is a saved screen.
    this.shownScreens.set(surfaceId, { components, ...from });
    const data = { ...this.generatedData(), views: this.viewsData(surfaceId, components) };
    this.surfaces.create(surfaceId, shown, savable ? { ...data, saveScreen: { name: '', note: '' } } : data);
    return surfaceId;
  }

  /** Throws the one message that names every problem of a generated screen with this data. */
  private checkScreen(components: Component[], data: unknown): void {
    const problems = screenProblems(components, data);
    if (problems.length > 0) throw new Error(screenMessage(problems));
  }

  /** As `checkScreen`, with the message that the save controls show. */
  private checkScreenToSave(components: Component[], data: unknown): void {
    const problems = screenProblems(components, data, { saving: true });
    if (problems.length === 0) return;
    throw new FailureError(invalidScreen({ outcome: 'nothing' }, { reason: translateReason(problems[0]!).sentence }), problems.join('; '));
  }

  /** Why a saved screen cannot be opened now, as a sentence after its name; undefined when it can. */
  openRefusal(entry: ScreenEntry): string | undefined {
    if (!entry.components) return entry.note;
    const problems = screenProblems(entry.components, this.generatedData());
    return problems.length > 0 ? `cannot be opened: ${problems.join('; ')}.` : undefined;
  }

  // Saved screens: `.agent-mut/views/screens/`, through `views`. Opening one makes no model call and shows no
  // loader; it binds to the same live data model as a generated screen. Each change refreshes `/screens` of the app
  // only, so what is typed anywhere else stays.

  /**
   * Whether `componentId` is the Save screen button of the generated surface `surfaceId`: only a screen of the Ask
   * box or the chat has one, and its id is reserved, so a button the model made never is.
   */
  isSaveControl(surfaceId: string, componentId: string | undefined): boolean {
    const shown = this.shownScreens.get(surfaceId);
    return componentId === SAVE_SCREEN_BUTTON && shown !== undefined && 'source' in shown && this.surfaces.has(surfaceId);
  }

  /**
   * Saves the open generated screen `surfaceId` under `name`; the note under the bar says that it was saved. A refusal
   * is shown once, as every failure of a control, so the note is emptied then.
   */
  saveScreen(surfaceId: string, name: unknown): ScreenEntry {
    const shown = this.shownScreens.get(surfaceId);
    if (!shown || !('source' in shown) || !this.surfaces.has(surfaceId)) throw noSavedScreen();
    let saved: ScreenEntry;
    try {
      this.checkScreenToSave(shown.components, this.surfaces.data(surfaceId));
      saved = this.views.save({ name, source: shown.source, components: shown.components });
    } catch (error) {
      this.surfaces.setData(surfaceId, '/saveScreen/note', '');
      throw error;
    }
    this.surfaces.setData(surfaceId, '/saveScreen', { name: '', note: `Saved as "${saved.name}". Open it again from the Screens tab.` });
    this.markUsed(saved.id);
    this.refreshScreens();
    return saved;
  }

  /** Opens a saved screen by id, checked again as it is read. Returns the entry and the surface it opened in. */
  openSavedScreen(id: string): ScreenEntry & { surfaceId: string } {
    const entry = this.views.get(id);
    if (!entry) throw noSavedScreen();
    return this.openEntry(entry);
  }

  /** Opens a saved screen by name (trimmed, case ignored), as the Ask box, the chat and `render --screen` name it. */
  openScreenNamed(name: string): ScreenEntry & { surfaceId: string } {
    const entry = this.views.find(name);
    if (!entry) throw noSavedScreen(name.trim().slice(0, 80));
    return this.openEntry(entry);
  }

  private openEntry(entry: ScreenEntry): ScreenEntry & { surfaceId: string } {
    const refusal = this.openRefusal(entry);
    if (refusal !== undefined || !entry.components) throw unopenableScreen(entry.name, refusal ?? '');
    const surfaceId = this.showGenerated(entry.components, undefined, { saved: entry.id });
    this.markUsed(entry.id);
    this.refreshChatPanel();
    return { ...entry, surfaceId };
  }

  /** The names of the saved screens that can be opened, for the prompts of the Ask box and the chat. */
  savedScreenNames(): string[] {
    return this.views.names();
  }

  /** Renames a saved screen with the name rules of Save; the field of the Screens tab is emptied once it worked. */
  renameSavedScreen(id: string, name: unknown): ScreenEntry {
    const renamed = this.views.rename(id, name);
    this.surfaces.setData(APP_SURFACE, '/screensForm/name', '');
    this.refreshScreens();
    return renamed;
  }

  /** Asks in the Screens tab to confirm the deletion of a saved screen; nothing is deleted yet. */
  askDeleteScreen(id: string): ScreenEntry {
    const entry = this.views.get(id);
    if (!entry) throw noSavedScreen();
    this.screenToDelete = id;
    this.refreshScreens();
    return entry;
  }

  /** Keeps the screen whose deletion was asked for. */
  keepScreen(): void {
    this.screenToDelete = undefined;
    if (this.resetAsked !== undefined) {
      const asked = this.resetAsked;
      this.resetAsked = undefined;
      this.refreshScreen(asked, true);
    }
    this.refreshScreens();
  }

  /** Deletes a saved screen and closes every open copy of it. */
  deleteSavedScreen(id: string): ScreenEntry {
    const entry = this.views.delete(id);
    if (this.screenToDelete === id) this.screenToDelete = undefined;
    for (const [surfaceId, shown] of [...this.shownScreens]) if ('saved' in shown && shown.saved === id) this.closeSurface(surfaceId);
    this.refreshScreens();
    return entry;
  }

  private refreshScreens(): void {
    this.surfaces.setData(APP_SURFACE, '/screens', this.screensData());
    // The numbers of the line above a viewed list of screens.
    this.surfaces.setData(APP_SURFACE, '/viewLines', this.viewLinesModel());
    // The chat's suggestions and saved-screen buttons follow the saved screens.
    this.refreshChatPanel();
  }

  /** The Screens tab: one row per saved screen, the oldest first, a refused one with its note and no Open. */
  private screensData(): JsonObject {
    const entries = this.views.list();
    const asked = this.screenToDelete === undefined ? undefined : entries.find((entry) => entry.id === this.screenToDelete);
    const view = activeViews(this.viewChanges('screens')).find((change) => change.target === 'screens_rows' && change.prop === 'children')?.view;
    const shown = view
      ? applyView(
          entries.map((entry) => ({ ...screenFields(entry), entry })),
          view,
          FIELDS.screen,
        ).items.map((item) => item.entry)
      : entries;
    return {
      rows: shown.map((entry) => {
        const saved = savedAtLabel(entry.savedAt);
        return {
          id: entry.id,
          name: entry.name,
          detail: `${saved ? `Saved ${saved}` : 'Saved'} · from ${sourceLabel(entry.source)}`,
          note: entry.note ? unopenableFailure(entry.name, entry.note).text : '',
          open: entry.components ? [{ id: entry.id }] : [],
        };
      }),
      empty: entries.length === 0 ? NO_SCREENS : '',
      confirm: asked ? [{ id: asked.id, text: `Delete the screen "${asked.name}"? This cannot be undone.` }] : [],
    };
  }

  /**
   * Whether a surface is a generated screen without an owner (the Ask box's or the chat's): `showGenerated` gives
   * those, and only those, an id that starts with `gen_`. Its actions are limited to `SCREEN_ACTIONS`. A surface of a
   * user-built agent (`agent_*`) is not one.
   */
  isGeneratedSurface(surfaceId: string): boolean {
    return surfaceId.startsWith(GENERATED_PREFIX);
  }

  /** The data model that generated surfaces can bind to. */
  generatedData(): JsonObject {
    return generatedData(this.store, this.apiKeySet);
  }

  private flush(): void {
    const kinds = this.pending;
    this.pending = new Set();
    // A sync changed saved screens or customizations: the tabs are built and filled again through them.
    const views = kinds.has('views');
    const structure = views || kinds.has('flow') || kinds.has('agents');
    if (views) {
      // An open saved screen that is no longer what is stored is closed: its Save would undo the change.
      for (const [surfaceId, shown] of [...this.shownScreens]) {
        // As JSON, so that a property that is undefined is none; the order of the keys is no difference.
        if ('saved' in shown && !isDeepStrictEqual(this.views.get(shown.saved)?.components, JSON.parse(JSON.stringify(shown.components)))) this.closeSurface(surfaceId);
      }
      this.refreshScreens();
    }
    // A line from an agent the Activity tab's picker does not offer yet: its options are part of the components.
    const newLogAgents = kinds.has('log') && agentNames(this.store.activity()).join('\n') !== this.logAgents;
    // An iteration started or ended: the Board tab's iteration row switches its field and button.
    const iterationSwitched = kinds.has('settings') && (this.store.iteration !== undefined) !== this.iterationOpen;
    if (structure || newLogAgents || iterationSwitched) this.surfaces.updateComponents(APP_SURFACE, this.appComponents());
    // Only the status line: what is typed in the row's fields stays.
    if (kinds.has('settings')) this.surfaces.setData(APP_SURFACE, '/iteration/status', iterationStatus(this.store));
    if (structure) {
      this.surfaces.setData(APP_SURFACE, '/flow', this.flowModel());
      this.surfaces.setData(APP_SURFACE, '/agents', this.agentsModel());
      this.surfaces.setData(APP_SURFACE, '/viewLines', this.viewLinesModel());
    }
    if (structure || kinds.has('specs')) {
      this.surfaces.setData(APP_SURFACE, '/board', this.boardModel());
      this.surfaces.setData(APP_SURFACE, '/archived', this.archivedModel());
      this.surfaces.setData(APP_SURFACE, '/graph', this.graphModel());
      this.surfaces.setData(APP_SURFACE, '/counts', this.countModel());
      const generated = this.generatedData();
      for (const id of this.surfaces.ids().filter((s) => s.startsWith(GENERATED_PREFIX) || s.startsWith(AGENT_PREFIX))) {
        this.surfaces.setData(id, '/specs', generated.specs!);
        this.surfaces.setData(id, '/columns', generated.columns!);
        if (this.shownScreens.has(id)) this.surfaces.setData(id, '/views', this.viewsData(id));
      }
      this.refreshEditor(structure);
      // The form goes away once the mark is gone (answered, cleared, or the card moved); what is typed is never overwritten.
      if (this.answering && this.surfaces.has(ANSWER_SURFACE) && this.store.getSpec(this.answering)?.humanNeeded === undefined) this.closeSurface(ANSWER_SURFACE);
    }
    if (views || kinds.has('steps')) {
      this.refreshHistory();
      this.surfaces.setData(APP_SURFACE, '/insights', this.insightsView());
      this.refreshSteps();
    }
    // Only a change of the provider setting itself, so that other settings never overwrite what is typed in a generated settings screen.
    if (kinds.has('assistant')) {
      for (const id of this.surfaces.ids().filter((s) => s.startsWith(GENERATED_PREFIX) || s.startsWith(AGENT_PREFIX))) this.surfaces.setData(id, '/settings', settingsData(this.store, this.apiKeySet));
    }
    // The filter is applied again, so a new line shows at once when it matches, and only then.
    // The buttons of the Langfuse prompts that differ follow the agents.
    if (views || kinds.has('log') || kinds.has('agents')) this.surfaces.setData(APP_SURFACE, '/log', this.logModel());
    // The numbers of the lines above the viewed lists follow the data they count.
    if (structure || kinds.has('specs') || kinds.has('log')) this.surfaces.setData(APP_SURFACE, '/viewLines', this.viewLinesModel());
    if (kinds.has('runs') || kinds.has('specs')) this.surfaces.setData(APP_SURFACE, '/run', runData(this.store));
    if (kinds.has('chat')) {
      this.surfaces.setData(APP_SURFACE, '/chat', this.chatData());
      // Only `/chat`: what is typed in the field stays.
      if (this.surfaces.has(CHAT_SURFACE)) this.surfaces.setData(CHAT_SURFACE, '/chat', this.chatPanelData());
    }
  }

  private refreshEditor(structure: boolean): void {
    if (!this.editing || !this.surfaces.has(EDITOR_SURFACE)) return;
    const spec = this.store.getSpec(this.editing.id);
    if (!spec || spec.archived) return this.closeSurface(EDITOR_SURFACE);
    const running = this.store.running.has(spec.id);
    if (spec.updatedAt !== this.editing.updatedAt || running !== this.editing.running) {
      this.editing = { id: spec.id, updatedAt: spec.updatedAt, running };
      // Reloaded from disk: the dependencies as saved; the picker stays as it was.
      this.deps = { ...this.deps, sel: [...(spec.dependencies ?? [])] };
      this.surfaces.setData(EDITOR_SURFACE, '/spec', editorData(this.store, spec, this.traceLink, this.deps.picker));
    } else {
      // New comments must not overwrite what is being typed in the spec fields.
      const data = this.surfaces.data(EDITOR_SURFACE) as { spec?: JsonObject } | undefined;
      // The use against the budget changes while an agent works; the info line is read-only text.
      const info = editorData(this.store, spec, this.traceLink).info!;
      if (data?.spec?.info !== info) this.surfaces.setData(EDITOR_SURFACE, '/spec/info', info);
      // Its minutes move with the usage, once a second while an agent works.
      const progress = this.store.running.has(spec.id) ? specProgress(this.store, spec.id) : '';
      if (data?.spec?.progress !== progress) this.surfaces.setData(EDITOR_SURFACE, '/spec/progress', progress);
      // The step count grows with every traced step.
      // A conflict is marked, refreshed and cleared without a change of the local text.
      const conflict = conflictData(spec);
      if (JSON.stringify(data?.spec?.conflict) !== JSON.stringify(conflict)) this.surfaces.setData(EDITOR_SURFACE, '/spec/conflict', conflict);
      const damaged = damagedData(spec);
      if (JSON.stringify(data?.spec?.damaged) !== JSON.stringify(damaged)) this.surfaces.setData(EDITOR_SURFACE, '/spec/damaged', damaged);
      const traces = traceText(spec, this.traceLink);
      if (data?.spec?.traces !== traces) this.surfaces.setData(EDITOR_SURFACE, '/spec/traces', traces);
      const comments = commentData(this.store, spec.id);
      if (JSON.stringify(data?.spec?.comments) !== JSON.stringify(comments.comments)) {
        this.surfaces.setData(EDITOR_SURFACE, '/spec/commentsInfo', comments.commentsInfo!);
        this.surfaces.setData(EDITOR_SURFACE, '/spec/comments', comments.comments!);
      }
      // Other specs' columns, titles and dependencies; `/spec/depSel` and `/spec/depPicker` keep what is not saved.
      const deps = dependencyView(this.store, spec.id, this.deps.sel, this.deps.picker);
      if (JSON.stringify(data?.spec?.deps) !== JSON.stringify(deps)) this.surfaces.setData(EDITOR_SURFACE, '/spec/deps', deps);
    }
    // Also on spec changes: the Dependencies section shows Blocks and "None." from the other specs.
    this.surfaces.updateComponents(EDITOR_SURFACE, this.editorOf(spec.id));
  }

  /**
   * Shows the ledger's steps in the History section of the open Spec panel and in the last-step row of the open answer
   * form. Like `refreshEditor` with comments, it sets `/history` only, so what is typed in the spec fields or the
   * answers stays.
   */
  private refreshHistory(): void {
    const id = this.editingSpec;
    if (id) {
      this.surfaces.setData(EDITOR_SURFACE, '/history', historyData(this.store, id, this.traceUrl, this.viewChanges('spec-editor')));
      this.refreshPanelLines('spec-editor', EDITOR_SURFACE);
    }
    if (this.answering && this.surfaces.has(ANSWER_SURFACE)) this.surfaces.setData(ANSWER_SURFACE, '/history', historyData(this.store, this.answering, this.traceUrl));
  }

  // Data models

  /** The current chat conversation and whether it is answering; `who` is the message's role. */
  private chatData(): JsonObject {
    return { messages: this.store.chatMessages().map((m) => ({ who: m.role, text: m.text, time: m.time })), busy: this.store.chatBusy };
  }

  /** The conversation as the chat panel shows it (`chatPanelState`), with what only this process knows. */
  private chatPanelData(): JsonObject {
    return chatPanelState(this.store, {
      context: this.contextRemoved.has('') ? undefined : this.chatContext()?.label,
      saveAs: this.savingScreen,
      screens: this.screenSuggestions(),
      history: this.historyData(),
    });
  }

  // Components

  /** The components of the `app` surface; they are built in `views/app.ts`. */
  private appComponents(): Component[] {
    this.logAgents = agentNames(this.store.activity()).join('\n');
    this.iterationOpen = this.store.iteration !== undefined;
    const choices = stepsOptions(this.store.steps(), this.stepsFilter.run);
    this.stepsChoices = JSON.stringify(choices);
    // Every tab goes through the customizations stored in `.agent-mut/views/custom/`; no model is called.
    return customizeApp(appComponents({ store: this.store, admin: this.admin, apiKeySet: this.apiKeySet, stepsOptions: choices }), this.views, this.resetAsked, this.customizing, this.showingAll, this.customizeReplies);
  }

  /** Starts a request of a screen's field: its answer goes. The result says whether the request is still wanted. */
  startCustomizeRequest(screen: string, windowId = ''): () => boolean {
    const request = Symbol(screen);
    const shown = this.customizeReplies.delete(screen);
    const requests = this.customizeRequests.get(screen) ?? new Map<string, symbol>();
    this.customizeRequests.set(screen, requests.set(windowId, request));
    if (shown) this.refreshScreen(screen);
    return () => this.customizeRequests.get(screen)?.get(windowId) === request;
  }

  /** Shows `reply` under the field of the screen; false, and nothing shown, when the screen is not open. */
  answerCustomize(screen: string, reply: CustomizeReply): boolean {
    if (!this.findScreen(screen)) return false;
    this.customizeReplies.set(screen, reply);
    this.refreshScreen(screen);
    return true;
  }

  /** Whether the screen, and so its Customize control, is there now. */
  hasScreen(screen: string): boolean {
    return this.findScreen(screen) !== undefined;
  }

  /** The control of the screen is used again: a failure that it showed goes. True when there was one. */
  private dropCustomizeFailure(screen: string): boolean {
    return this.customizeReplies.get(screen)?.failed === true && this.customizeReplies.delete(screen);
  }

  /**
   * Replaces the answer of the screen that speaks of the hand-off `handOff` with `text`. Dropped when another answer
   * took its place or it was forgotten. True when the text is shown.
   */
  endCustomizeHandOff(screen: string, handOff: symbol, text: string, failed = false): boolean {
    const reply = this.customizeReplies.get(screen);
    return reply?.handOff === handOff && this.answerCustomize(screen, { ...reply, text, ...(failed ? { failed } : {}) });
  }

  /**
   * One window moves on: its request on the screen is abandoned, and the answer it got (or one that belongs to no
   * window) is forgotten; a failure stays. True when an answer was forgotten: the caller rebuilds the screen.
   */
  leaveCustomize(screen: string, windowId = ''): boolean {
    this.customizeRequests.get(screen)?.delete(windowId);
    const reply = this.customizeReplies.get(screen);
    if (reply?.failed) return false;
    const owner = reply?.windowId;
    return (owner === undefined || owner === windowId) && this.customizeReplies.delete(screen);
  }

  /** The screen closes, for every window: its answer is forgotten and all its requests are abandoned. */
  dropCustomizeAnswer(screen: string): void {
    this.customizeReplies.delete(screen);
    this.customizeRequests.delete(screen);
  }

  /** The context of a message that Customize hands to the chat: the screen, and the spec of a spec's panel. */
  customizeAbout(screen: string): ChatAbout {
    const { id, title } = this.customScreen(screen);
    const open = id === 'spec-editor' ? this.editingSpec : id === 'answers' ? this.answering : undefined;
    const spec = open ? this.store.getSpec(open) : undefined;
    const ref = spec ? { id: spec.id, title: spec.title.slice(0, 80), ...(spec.issue !== undefined ? { issue: spec.issue } : {}) } : undefined;
    return { tab: title, ...(ref ? { spec: ref } : {}), label: `About: ${title}` };
  }

  /** Cancel: closes the field or the preview, drops the answer and abandons the request that runs. */
  cancelCustomize(windowId = ''): void {
    if (!this.customizing) return;
    this.leaveCustomize(this.customizing.screen, windowId);
    // Cancel closes the shared field, so its answer goes whoever asked.
    this.customizeReplies.delete(this.customizing.screen);
    this.showSession(undefined);
  }

  // Customize: the control of a tab, a modal or a saved screen, one model call in the agent, the preview, Save. Only the
  // surface of the screen is rebuilt, so that what is typed in the fields of other surfaces stays.

  /** Opens the request field of a screen (a tab, a modal that is open, or a saved screen that is open). */
  openCustomize(screen: string): string {
    const target = this.customScreen(screen);
    this.surfaces.setData(target.surface, '/customize/request', '');
    this.dropCustomizeFailure(target.id);
    this.showSession({ screen: target.id, stage: 'ask', changes: [], lines: [], notApplied: [], skipped: 0 });
    return target.title;
  }

  /**
   * What the user sees now on a screen (stored customization applied, without a preview): the model is given these
   * components. A saved screen has no customization: it is what was saved.
   */
  customizedScreen(screen: string): Component[] {
    const target = this.customScreen(screen);
    const saved = this.customizing;
    this.customizing = undefined;
    try {
      if (target.kind === 'tab') return this.appComponents();
      return customizeScreen(this.baseOf.get(target.surface) ?? [], this.views, target, this.resetAsked);
    } finally {
      this.customizing = saved;
    }
  }

  /** The data of the Dependencies graph: the full graph, and the viewed one when a stored or previewed `data` change asks for it. No model is called. */
  private graphModel(): JsonObject {
    return graphData(this.store, this.viewChanges('dependencies'));
  }

  /** The changes of a tab, stored and, while it is previewed, previewed. Only `data` changes are read from them. */
  private lineChanges(screen: string): Change[] {
    if (this.trial?.screen === screen) return this.trial.changes;
    const preview = this.customizing?.screen === screen && this.customizing.stage === 'preview' ? this.customizing.changes : [];
    return [...this.views.customization(screen).changes, ...preview];
  }

  /** The changes of a tab that count now: those of `lineChanges`, without the views of the lists that show all. */
  private viewChanges(screen: string): Change[] {
    if (this.trial?.screen === screen) return this.trial.changes;
    return this.lineChanges(screen).filter((change) => change.op !== 'data' || !this.showingAll.has(change.target));
  }

  /** The History and Traces rows of the open Spec panel after their views changed; no new read, no model call. */
  private refreshEditorViews(): void {
    const id = this.editingSpec;
    if (!id || !this.surfaces.has(EDITOR_SURFACE)) return;
    const changes = this.viewChanges('spec-editor');
    this.surfaces.setData(EDITOR_SURFACE, '/history/rows', (historyData(this.store, id, this.traceUrl, changes) as { rows: Json }).rows);
    if (this.readTraceRows?.id === id) this.surfaces.setData(EDITOR_SURFACE, '/traces/rows', viewTraceRows(this.readTraceRows.rows, changes));
    this.refreshPanelLines('spec-editor', EDITOR_SURFACE);
  }

  /** The viewed trace tree, at `/trace/view`, after its view changed (a preview, a save or a reset); the full nodes are as they were. */
  private refreshTraceView(): void {
    const nodes = (this.surfaces.data(TRACE_TREE_SURFACE) as { trace?: { nodes?: TreeNode[] } } | undefined)?.trace?.nodes;
    if (!nodes || nodes.length === 0) return;
    this.surfaces.setData(TRACE_TREE_SURFACE, '/trace/view', traceView(nodes, this.viewChanges('trace-tree')).view ?? { nodes });
    this.refreshPanelLines('trace-tree', TRACE_TREE_SURFACE);
  }

  /** The line above each viewed list, at `/viewLines`: "Showing N of M: ..." (or all, with Show all). */
  private viewLinesModel(): JsonObject {
    const lines: JsonObject = {};
    // The lines of a panel are in the panel's own data (`refreshPanelLines`).
    const panels = new Set(CUSTOM_MODALS.map((modal) => modal.id));
    for (const screen of new Set(Object.values(VIEW_LINE_SCREENS))) if (!panels.has(screen)) Object.assign(lines, this.linesOf(screen));
    return lines;
  }

  private linesOf(screen: string): JsonObject {
    return viewLines(this.store, this.lineChanges(screen), this.showingAll, this.activityView, this.stepsFilter, () => this.views.list(), (target, view) => this.heldCount(target, view));
  }

  /** The count of a list that is not in the store: the Insights sections and the lists of the panels. */
  private heldCount(target: string, view: DataView): ViewCount | undefined {
    if (target === 'insights_sections') return rowCount(insightsRows(this.insightsResult(), (issue) => this.store.specByIssue(issue)?.title), view, 'insightsSection');
    const id = this.editingSpec;
    if (target === 'history_rows') return id ? rowCount(specHistory(this.store.steps(), id).rows.map(historyRowFields), view, 'historyRow') : undefined;
    if (target === 'traces_list') return id && this.readTraceRows?.id === id ? rowCount(this.readTraceRows.rows.map(traceRowFields), view, 'issueTrace') : undefined;
    if (target === 'trace_nodes') {
      const nodes = (this.surfaces.data(TRACE_TREE_SURFACE) as { trace?: { nodes?: TreeNode[] } } | undefined)?.trace?.nodes;
      return nodes && nodes.length > 0 ? treeCount(nodes, view) : undefined;
    }
    return undefined;
  }

  /** Sets `/viewLines` of an open panel that has a view, so that its lines follow what its lists hold. */
  private refreshPanelLines(screen: string, surface: string): void {
    if (this.surfaces.has(surface) && activeViews(this.lineChanges(screen)).length > 0) this.surfaces.setData(surface, '/viewLines', this.linesOf(screen));
  }

  /** A new preview, a save or a reset changes the views of a tab: its lists show their views again. */
  private forgetShowAll(screen: string): void {
    for (const [target, of] of Object.entries(VIEW_LINE_SCREENS)) if (of === screen) this.showingAll.delete(target);
  }

  /** Show all (`all`) or back to the view of the list `target`, for now: nothing is stored. */
  showAllOf(target: string, all: boolean): void {
    const screen = VIEW_LINE_SCREENS[target];
    if (screen === undefined || !Object.hasOwn(VIEW_LINE_SCREENS, target)) throw new FailureError(refusedRequest({ outcome: 'nothing' }, { reason: 'That list has no view to show all of.' }));
    if (all) this.showingAll.add(target);
    else this.showingAll.delete(target);
    this.refreshScreen(screen);
  }

  /** The Board's cards, with the views of its columns applied. No model is called. */
  private boardModel(mode: DoneMode = this.doneMode): JsonObject {
    return boardData(this.store, mode, this.clock(), this.viewChanges('board'));
  }

  private countModel(mode: DoneMode = this.doneMode): JsonObject {
    return countData(this.store, mode, this.clock(), this.viewChanges('board'));
  }

  private archivedModel(): Json {
    return archivedData(this.store, this.viewChanges('archived'));
  }

  private logModel(): JsonObject {
    return logData(this.store, this.activityView, this.viewChanges('activity'));
  }

  /** Whether the view of a Board column sorts it: its order is then fixed by the view, and a card cannot be reordered in it. */
  columnSorted(columnId: string): boolean {
    const change = activeViews(this.viewChanges('board')).find((one) => one.target === `${BOARD_COLUMN_PREFIX}${columnId}` && one.prop === 'children');
    return (change?.view.sort?.length ?? 0) > 0;
  }

  /** Sets the Customize request in progress and rebuilds the surface it left and the one it is on, and nothing else. */
  private showSession(next: CustomizeSession | undefined, replace = false): void {
    const before = this.customizing;
    this.customizing = next;
    for (const id of new Set([before?.screen, next?.screen])) if (id !== undefined) this.refreshScreen(id, replace);
  }

  /** Rebuilds the surface of a screen; a screen that is no longer open is left alone. */
  private refreshScreen(screen: string, replace = false): void {
    const target = this.findScreen(screen);
    if (!target) return;
    const draw = (): void => {
      if (target.kind !== 'tab') this.surfaces.replaceComponents(target.surface, this.baseOf.get(target.surface) ?? []);
      else if (replace) this.surfaces.replaceComponents(APP_SURFACE, this.appComponents());
      else this.surfaces.updateComponents(APP_SURFACE, this.appComponents());
    };
    // Into a preview the components go first: the renderer must see the banner before the viewed data, or it takes a
    // frame between the two for a normal render and drops what was typed in the rows that the preview hides.
    const previewed = this.customizing?.screen === target.id && this.customizing.stage === 'preview';
    if (previewed) draw();
    // Otherwise the viewed data is set first, so that the graph never points at data that is not there.
    if (target.id === 'dependencies') this.surfaces.setData(APP_SURFACE, '/graph', this.graphModel());
    // The same for the lists that a view changes in place.
    if (target.id === 'board') {
      this.surfaces.setData(APP_SURFACE, '/board', this.boardModel());
      this.surfaces.setData(APP_SURFACE, '/counts', this.countModel());
    }
    if (target.id === 'archived') this.surfaces.setData(APP_SURFACE, '/archived', this.archivedModel());
    if (target.id === 'activity') this.surfaces.setData(APP_SURFACE, '/log', this.logModel());
    if (target.id === 'steps') this.surfaces.setData(APP_SURFACE, '/steps', this.stepsView());
    if (target.id === 'agents') this.surfaces.setData(APP_SURFACE, '/agents', this.agentsModel());
    if (target.id === 'flow') this.surfaces.setData(APP_SURFACE, '/flow', this.flowModel());
    if (target.id === 'screens') this.surfaces.setData(APP_SURFACE, '/screens', this.screensData());
    if (target.id === 'trace-tree') this.refreshTraceView();
    if (target.id === 'insights') this.surfaces.setData(APP_SURFACE, '/insights', this.insightsView());
    if (target.id === 'spec-editor') this.refreshEditorViews();
    if (Object.values(VIEW_LINE_SCREENS).includes(target.id)) this.surfaces.setData(APP_SURFACE, '/viewLines', this.viewLinesModel());
    if (!previewed) draw();
  }

  /** Whether `componentId` is a control that agent-mut added to the saved screen `surfaceId`; the model's components never are (they are checked as saved). */
  isCustomizeControl(surfaceId: string, componentId: string | undefined): boolean {
    const shown = this.shownScreens.get(surfaceId);
    return shown !== undefined && 'saved' in shown && componentId !== undefined && componentId.startsWith(SAVED_CONTROL_PREFIX) && this.surfaces.has(surfaceId);
  }

  /**
   * Evaluates the operations of an answer and shows the accepted ones as a preview on the screen, not stored, with what
   * was not applied (refused operations and `cannotDo` entries). Without a visible change nothing is previewed, and the
   * result is the answer that says why. `direct` is for operations written by the caller, not by the model.
   */
  showCustomizePreview(screen: string, operations: unknown, cannotDo: CannotDo[] = [], options: { direct?: boolean } = {}): { refused: string; failure?: Failure } | (Outcome & { failure?: Failure }) {
    const target = this.customScreen(screen);
    const result = evaluate(this.evalScreen(target), operations, options);
    const where = target.kind === 'saved' ? `The screen "${target.title}"` : `The ${target.title} ${target.kind === 'tab' ? 'tab' : 'panel'}`;
    const reasons = cannotDoReasons(result.lists, where, cannotDo);
    if (!result.save) {
      const failure = refusalOf(result, reasons, target.title);
      return { refused: nothingChanged(result, reasons), ...(failure ? { failure } : {}) };
    }
    // Only these are saved. A hide or set of a list records the list's name, never one the answer gave; a column of the
    // Board is a part of its own, not a list that may be missing.
    const changes = result.accepted.map(({ change }): Change => {
      if (change.op !== 'hide' && change.op !== 'set') return change;
      const { list: _given, ...rest } = change;
      const name = change.target.startsWith(BOARD_COLUMN_PREFIX) ? undefined : result.lists.find((list) => list.id === change.target)?.name;
      return name === undefined ? rest : { ...rest, list: name };
    });
    const outcome = outcomeOf(result, reasons);
    this.forgetShowAll(target.id);
    this.showSession({ screen: target.id, stage: 'preview', changes, ...outcome, skipped: 0 });
    const failure = leftOutOf(result, reasons, options.direct === true);
    return failure ? { ...outcome, failure } : outcome;
  }

  /** What a screen holds: its changeable parts and its data lists. */
  screenDescription(screen: string): ScreenDescription {
    return describeScreen(this.evalScreen(this.customScreen(screen)));
  }

  /** The screen as the evaluation reads it: built and filled by what draws it, with the changes it is asked about. */
  private evalScreen(target: OpenScreen): EvalScreen {
    const stored = target.kind === 'saved' ? undefined : this.views.customization(target.id);
    return {
      components:
        target.kind === 'tab'
          ? appComponents({ store: this.store, admin: this.admin, apiKeySet: this.apiKeySet, stepsOptions: stepsOptions(this.store.steps(), this.stepsFilter.run) })
          : (this.baseOf.get(target.surface) ?? []),
      root: target.root,
      savedScreen: target.kind === 'saved',
      // A list that shows all is seen without its view.
      saved: !stored || stored.note ? [] : stored.changes.filter((change) => change.op !== 'data' || !this.showingAll.has(change.target)),
      data: (changes) => {
        this.trial = { screen: target.id, changes };
        try {
          return this.screenData(target);
        } finally {
          this.trial = undefined;
        }
      },
      problem: (components) => (target.kind === 'saved' ? screenProblem(components) : validateComponents(components, { requireRoot: true })[0]),
    };
  }

  /** The data of the surface of a screen, with the lists that a view changes built again; nothing is sent. */
  private screenData(target: OpenScreen): Json {
    const data = structuredClone((this.surfaces.data(target.surface) ?? {}) as JsonObject);
    if (target.id === 'dependencies') data.graph = this.graphModel();
    if (target.id === 'board') {
      data.board = this.boardModel();
      data.counts = this.countModel();
    }
    if (target.id === 'archived') data.archived = this.archivedModel();
    if (target.id === 'activity') data.log = this.logModel();
    if (target.id === 'steps') data.steps = this.stepsView();
    if (target.id === 'agents') data.agents = this.agentsModel();
    if (target.id === 'flow') data.flow = this.flowModel();
    if (target.id === 'screens') data.screens = this.screensData();
    if (target.id === 'insights') data.insights = this.insightsView();
    if (target.id === 'trace-tree') {
      const trace = data.trace as { nodes?: TreeNode[] } | undefined;
      if (trace?.nodes) data.trace = { ...(trace as JsonObject), ...traceView(trace.nodes, this.viewChanges('trace-tree')) };
    }
    const id = this.editingSpec;
    if (target.id === 'spec-editor' && id) {
      const changes = this.viewChanges('spec-editor');
      data.history = historyData(this.store, id, this.traceUrl, changes);
      if (this.readTraceRows?.id === id) data.traces = { ...(data.traces as JsonObject), rows: viewTraceRows(this.readTraceRows.rows, changes) };
    }
    return data;
  }

  /** Back to the request field of the screen, with the text of the request still in it. */
  retryCustomize(): void {
    const session = this.customizing;
    if (!session) throw new FailureError(missingItem({ outcome: 'nothing' }, 'preview'));
    this.dropCustomizeFailure(session.screen);
    this.showSession({ ...session, stage: 'ask', changes: [], lines: [], notApplied: [], skipped: 0 });
  }

  /** Closes the field or the preview; nothing is stored. */
  discardCustomize(): void {
    if (this.customizing) this.showSession(undefined);
  }

  /**
   * Stores the previewed changes (checked again): after the changes already stored for a tab or a modal, or over the
   * stored screen for a saved screen. The screen is shown with them.
   */
  saveCustomize(screen: string): string {
    const target = this.customScreen(screen);
    const session = this.customizing;
    if (!session || session.screen !== target.id || session.stage !== 'preview') throw new FailureError(missingItem({ outcome: 'nothing' }, 'preview'));
    if (session.changes.length === 0) throw new FailureError(refusedRequest({ outcome: 'nothing' }, { reason: 'There are no changes to save.' }));
    // Bound data can grow after the preview: a free HTML page that is added must be within its limit now.
    const evaluated = this.evalScreen(target);
    const all = [...evaluated.saved, ...session.changes];
    const oversized = addedDataProblem(evaluated, applyChanges(evaluated.components, all, target.root).components, session.changes, all);
    if (oversized) throw new FailureError(invalidScreen({ outcome: 'nothing' }, { name: target.title, reason: translateReason(oversized).sentence }), oversized);
    if (target.kind === 'saved') {
      const next = applyChanges(this.baseOf.get(target.surface) ?? [], session.changes, target.root);
      const id = target.id.slice(SAVED_PREFIX.length);
      this.views.update(id, next.components);
      for (const shown of this.shownScreens.values()) if ('saved' in shown && shown.saved === id) shown.components = next.components;
      this.baseOf.set(target.surface, next.components);
    } else {
      // A `data` change replaces the stored one for the same component and property.
      const replaced = new Set(activeViews(session.changes).map((change) => `${change.target}\n${change.prop}`));
      const kept = this.views.customization(target.id).changes.filter((change) => change.op !== 'data' || !replaced.has(`${change.target}\n${change.prop}`));
      // A `show` takes its hides out of the file; when nothing is left, there is no customization.
      const changes = resolveShows([...kept, ...session.changes]);
      if (changes.length > 0) this.views.saveCustomization(target.id, changes);
      else this.views.deleteCustomization(target.id);
    }
    this.surfaces.setData(target.surface, '/customize/request', '');
    this.forgetShowAll(target.id);
    this.dropCustomizeFailure(target.id);
    this.showSession(undefined, true);
    return target.title;
  }

  /** Asks, in the Customized mark of a screen, whether to reset its customization. */
  askResetCustomization(screen: string): string {
    const target = this.customScreen(screen);
    if (target.kind === 'saved') throw new FailureError(refusedRequest({ outcome: 'nothing' }, { reason: 'A saved screen has no default to go back to.' }));
    this.resetAsked = target.id;
    this.refreshScreen(target.id);
    return target.title;
  }

  /** Deletes the customization file of a built-in screen and shows the default screen again; only its surface is rebuilt. */
  resetCustomization(screen: string): string {
    const target = this.customScreen(screen);
    if (target.kind === 'saved') throw new FailureError(refusedRequest({ outcome: 'nothing' }, { reason: 'A saved screen has no default to go back to.' }));
    this.views.deleteCustomization(target.id);
    this.forgetShowAll(target.id);
    this.resetAsked = undefined;
    this.refreshScreen(target.id, true);
    return target.title;
  }

  /** The screen with this id that Customize can work on now: a tab, or a modal or saved screen that is open. */
  private findScreen(screen: string): OpenScreen | undefined {
    const tab = CUSTOM_TABS.find((candidate) => candidate.id === screen);
    if (tab) return { ...tab, surface: APP_SURFACE };
    const modal = CUSTOM_MODALS.find((candidate) => candidate.id === screen);
    if (modal) return this.surfaces.has(modal.surface) ? modal : undefined;
    if (!screen.startsWith(SAVED_PREFIX)) return undefined;
    for (const [surface, shown] of this.shownScreens) {
      if ('saved' in shown && `${SAVED_PREFIX}${shown.saved}` === screen && this.surfaces.has(surface)) return { ...this.screenOfSurface(surface)!, surface };
    }
    return undefined;
  }

  private customScreen(screen: string): OpenScreen {
    const found = this.findScreen(screen);
    if (!found) throw new FailureError(missingItem({ outcome: 'nothing' }, 'screen'), `no open screen "${screen.slice(0, 40)}" to customize`);
    return found;
  }

  /** The values of the answer form: one empty answer per question. */
  private answerData(spec: Spec): JsonObject {
    const answers: JsonObject = {};
    for (const question of questionsToAnswer(spec.humanQuestions)) answers[question.id] = { text: '', pick: [], other: '' };
    return { spec: { id: spec.id }, answers };
  }
}
