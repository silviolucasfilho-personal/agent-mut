// The dashboard agent generates the interface as A2UI: it turns the flow, the specs
// and the agents into components and a data model, and keeps them up to date.

import { validateComponents } from '../a2ui/catalog.ts';
import { Builder, bind, each, event } from '../a2ui/protocol.ts';
import type { Component, Json, JsonObject } from '../a2ui/protocol.ts';
import type { Surfaces } from '../a2ui/surfaces.ts';
import type { ChangeKind, Spec, Store } from '../core/store.ts';
import { describeSpecUsage } from '../core/budget.ts';
import { DEFAULT_CHECK_TIMEOUT_SECONDS, effectiveBudgets } from '../core/flow.ts';
import { questionsToAnswer } from '../core/questions.ts';
import { dependencyGraph, pullRequestToShow } from '../core/select.ts';
import { describeSource } from '../langfuse.ts';
import { DEFAULT_TRACE_LIMIT, TRACES_UNREADABLE, noSuchTrace } from '../langfuse-commands.ts';
import type { IssueTraceRow, TraceReads, TreeNode } from '../langfuse-commands.ts';
import { ASSISTANT_HARNESSES, PROVIDER_NAMES, effectiveAssistant } from './assistant-setting.ts';
import { API_KEY_MISSING, DEFAULT_HARNESS, HARNESSES, TOOL_HARNESSES, TRACES_API_ONLY, harnessById, toolUnavailable } from './harness.ts';
import { describeRun } from './run.ts';

export const APP_SURFACE = 'app';
export const EDITOR_SURFACE = 'spec_editor';
export const ARCHIVE_SURFACE = 'archive_confirm';
export const ANSWER_SURFACE = 'spec_answers';
export const SETTINGS_SURFACE = 'settings';
export const TRACE_TREE_SURFACE = 'trace_tree';
export const CHAT_SURFACE = 'chat';
/** The line under the last message of the chat panel while the chat answers. */
export const CHAT_ANSWERING = 'agent-mut is answering…';
/** What an empty conversation offers to ask; each is sent as it is. */
export const CHAT_SUGGESTIONS = ['What is blocked, and why?', 'What happened in the last run?', 'What should I look at next?'];
/** What the Traces section and the tree panel show while Langfuse is being read. */
export const READING_LANGFUSE = 'Reading from Langfuse…';
export const GENERATED_PREFIX = 'gen_';
export const AGENT_PREFIX = 'agent_';
export const agentSurfaceId = (agent: string): string => `${AGENT_PREFIX}${agent.replace(/-/g, '_')}`;

const specOrder = (a: Spec, b: Spec): number => Number(a.id.slice(1)) - Number(b.id.slice(1)) || a.id.localeCompare(b.id);

/** The line above the rows of the Traces section once Langfuse has answered. */
const tracesState = (count: number): string =>
  count === 0 ? 'Langfuse has no steps of this issue yet.' : `${count} step${count === 1 ? '' : 's'}, newest first (at most ${DEFAULT_TRACE_LIMIT}).`;

/**
 * The choice of the `traces` tool in the Agents tab, with the offered harnesses it is not available on and why:
 * "Read Langfuse traces (not available on Claude Code and Pi: …)".
 */
export function tracesChoiceLabel(): string {
  const without = HARNESSES.filter((harness) => !harness.unavailable && toolUnavailable(harness.id, 'traces') !== undefined).map((harness) => harness.name);
  return without.length === 0 ? 'Read Langfuse traces' : `Read Langfuse traces (not available on ${without.join(' and ')}: ${TRACES_API_ONLY})`;
}

/** One row of the Traces section: only what the reader returned, and the link to the trace. */
const traceRowData = (row: IssueTraceRow): JsonObject => ({
  traceId: row.traceId,
  time: row.time,
  step: row.step,
  outcome: row.outcome,
  duration: row.duration,
  cost: row.cost,
  open: `[Open](${row.url})`,
});

/** A time as the activity log shows it: `14:03:12`. */
const clockTime = (time: string): string => new Date(time).toLocaleTimeString('en-GB');

/**
 * The chat panel: the messages of the current conversation (oldest first, the list kept at its end), the answering
 * line, the suggestions of an empty conversation, the field and its buttons. It binds to `/chat` and `/input` only:
 * what shows depends on the data (an empty text and an empty suggestion list take no room), so the components never
 * change. A user message is plain text; the answer is Markdown.
 */
export function chatComponents(): Component[] {
  const ui = new Builder('chat');
  const message = ui.add(
    'Card',
    {
      child: ui.column([
        ui.row([ui.text(bind('author'), 'h5'), ui.text(bind('time'), 'caption')], { align: 'center' }),
        // Also makes each message a block of its own in the Markdown render, so that an answer keeps its lines.
        ui.add('Divider'),
        ui.add('Text', { text: bind('plain'), plain: true }),
        ui.add('Text', { text: bind('markdown') }),
      ]),
    },
    'chat_message',
  );
  const suggestion = ui.add('Button', { child: ui.text(bind('text')), action: event('chat.send', { text: bind('text') }) }, 'chat_suggestion');
  ui.column(
    [
      ui.text('Chat', 'h3'),
      ui.add('List', { children: each('/chat/messages', message), stickToEnd: true }, 'chat_messages'),
      ui.add('Text', { text: bind('/chat/answering'), variant: 'caption', '@accessibility': { live: 'polite' } }, 'chat_answering'),
      ui.row(each('/chat/suggestions', suggestion), {}, 'chat_suggestions'),
      ui.add('TextField', { label: 'Message', value: bind('/input'), variant: 'longText' }, 'chat_input'),
      ui.row([ui.button('Send', event('chat.send', { text: bind('/input') }), 'primary'), ui.button('New conversation', event('chat.new'))]),
    ],
    {},
    'root',
  );
  return ui.components;
}

export class Dashboard {
  private readonly store: Store;
  private readonly surfaces: Surfaces;
  private readonly info: string;
  private pending = new Set<ChangeKind>();
  private editing: { id: string; updatedAt: string; running: boolean } | undefined;
  /** The spec whose answer form is open. */
  private answering: string | undefined;
  /** Screen generations that are running now; the renderer shows one loader while this is above zero. */
  private generating = 0;
  /** Whether the user is an admin; unknown counts as a member. */
  private admin = false;
  /** Whether an API harness can be used: the entry point found its key. */
  apiKeySet = false;

  constructor(store: Store, surfaces: Surfaces, info: string) {
    this.store = store;
    this.surfaces = surfaces;
    this.info = info;
  }

  start(): void {
    this.surfaces.create(APP_SURFACE, this.appComponents(), {
      status: 'Ready.',
      generating: 0,
      autoSync: 'Automatic sync: off',
      info: this.info,
      roles: 'Your role: reading from GitHub…',
      prompt: '',
      draft: { title: '' },
      agentDraft: { name: '', description: '', instructions: '', tools: [], harness: [DEFAULT_HARNESS], model: '' },
      board: this.boardData(),
      archived: this.archivedData(),
      graph: this.graphData(),
      counts: this.countData(),
      flow: this.flowData(),
      agents: this.agentData(),
      log: this.logData(),
      run: this.runData(),
      chat: this.chatData(),
    });
    this.store.on('change', (kind: ChangeKind) => {
      // Many changes in one turn (a sync, for example) become one refresh.
      if (this.pending.size === 0) setImmediate(() => this.flush());
      this.pending.add(kind);
    });
  }

  /** Shows the flow rules editor to admins only; the server refuses a member anyway. */
  setAdmin(admin: boolean): void {
    if (admin === this.admin) return;
    this.admin = admin;
    this.surfaces.updateComponents(APP_SURFACE, this.appComponents());
  }

  status(text: string): void {
    this.surfaces.setData(APP_SURFACE, '/status', text);
  }

  /** Where each agent's instructions came from at its last step: the Langfuse prompt version, or local when it is absent. */
  private readonly promptVersions = new Map<string, number>();

  /** The page of a spec's Langfuse session; set once Langfuse is connected and the project id is known. */
  private traceLink: ((spec: Spec) => string | undefined) | undefined;

  /** Shows "Traces of this issue" in the Spec panel from now on, with `link` giving the page of a spec's session. */
  setTraceLink(link: (spec: Spec) => string | undefined): void {
    this.traceLink = link;
    const spec = this.editing && this.surfaces.has(EDITOR_SURFACE) ? this.store.getSpec(this.editing.id) : undefined;
    if (!spec) return;
    this.surfaces.updateComponents(EDITOR_SURFACE, this.editorComponents(spec.id));
    this.surfaces.setData(EDITOR_SURFACE, '/spec/traces', this.traceText(spec));
  }

  /** The link to the traces of a spec's issue and the number of its steps traced on this machine (`n`); empty without a link. */
  private traceText(spec: Spec): string {
    const url = this.traceLink?.(spec);
    if (!url) return '';
    const steps = spec.traceCount ?? 0;
    return `[Traces of this issue](${url}) · ${steps} step${steps === 1 ? '' : 's'} traced on this machine`;
  }

  /** The reads of the Traces section; set by the server only when Langfuse is connected, so that the section is hidden otherwise. */
  private traceReads: TraceReads | undefined;
  /** Every read gets a number, so that an answer for a panel that was closed, reopened or read again since is dropped. */
  private traceReadCount = 0;
  private treeReadCount = 0;

  /** Shows the Traces section in the Spec panel of a spec with an issue, from the next time a panel opens. */
  setTraceReads(reads: TraceReads): void {
    this.traceReads = reads;
  }

  /**
   * Reads the traces of the open spec's issue into the Traces section. Called when the panel opens and on Refresh,
   * never on its own. The panel is not held up: it shows "Reading from Langfuse…" until the answer comes, and a
   * failure is the one sentence of `TRACES_UNREADABLE`, inside the section only.
   */
  async readTraces(id: string): Promise<void> {
    const spec = this.store.getSpec(id);
    if (!spec) throw new Error('That spec no longer exists.');
    if (!this.traceReads) return this.status(TRACES_UNREADABLE);
    // Only the open panel has a section to fill.
    if (this.editingSpec !== id || spec.issue === undefined) return;
    const count = ++this.traceReadCount;
    this.surfaces.setData(EDITOR_SURFACE, '/traces', { state: READING_LANGFUSE, rows: [] });
    const read = await this.traceReads.rows(spec.issue);
    if (count !== this.traceReadCount || this.editingSpec !== id) return;
    this.surfaces.setData(EDITOR_SURFACE, '/traces', read.ok ? { state: tracesState(read.value.length), rows: read.value.map(traceRowData) } : { state: read.message, rows: [] });
  }

  /**
   * Opens a panel with the observation tree of one trace: a `Tree` with the root and the first level open, and the
   * detail of the selected observation beside it (the root at first). `/tree/text` says what is going on until the
   * tree is there: reading, no such trace, or the one sentence of a failure.
   */
  async showTraceTree(traceId: string): Promise<void> {
    if (!traceId) throw new Error('Name the trace to show.');
    if (!this.traceReads) return this.status(TRACES_UNREADABLE);
    const count = ++this.treeReadCount;
    this.surfaces.create(TRACE_TREE_SURFACE, this.treeComponents(), {
      tree: { trace: traceId, text: READING_LANGFUSE },
      trace: { nodes: [], expanded: [], selected: '', detail: '' },
    });
    const read = await this.traceReads.nodes(traceId);
    if (count !== this.treeReadCount || !this.surfaces.has(TRACE_TREE_SURFACE)) return;
    if (!read.ok || read.value === undefined) return this.surfaces.setData(TRACE_TREE_SURFACE, '/tree/text', read.ok ? noSuchTrace(traceId) : read.message);
    const { nodes, expanded } = read.value;
    const root = nodes[0]!;
    this.surfaces.setData(TRACE_TREE_SURFACE, '/tree/text', '');
    this.surfaces.setData(TRACE_TREE_SURFACE, '/trace', { nodes, expanded, selected: root.id, detail: root.detail });
  }

  /** Selects a node of the open trace tree (the `Tree`'s action) and shows its detail beside the tree. */
  selectTraceNode(id: string): void {
    const data = this.surfaces.data(TRACE_TREE_SURFACE) as { trace?: { nodes?: TreeNode[] } } | undefined;
    if (!data) throw new Error('The trace tree is not open.');
    const find = (nodes: TreeNode[]): TreeNode | undefined => {
      for (const node of nodes) {
        const found = node.id === id ? node : find(Array.isArray(node.children) ? node.children : []);
        if (found) return found;
      }
      return undefined;
    };
    const node = find(data.trace?.nodes ?? []);
    if (!node) throw new Error('That node is not in the trace tree.');
    this.surfaces.setData(TRACE_TREE_SURFACE, '/trace/selected', node.id);
    this.surfaces.setData(TRACE_TREE_SURFACE, '/trace/detail', node.detail);
  }

  /**
   * The tree panel: the `Tree` on the left, the detail of the selected node on the right. Names, inputs and outputs
   * come from Langfuse, so the detail is plain text.
   */
  private treeComponents(): Component[] {
    const ui = new Builder('tree');
    ui.column(
      [
        ui.text('Trace tree', 'h3'),
        ui.add('Text', { text: bind('/tree/text'), plain: true }, 'tree_text'),
        ui.row(
          [
            ui.add(
              'Tree',
              { nodes: bind('/trace/nodes'), selected: bind('/trace/selected'), expanded: bind('/trace/expanded'), action: event('spec.treeSelect'), weight: 1 },
              'trace_nodes',
            ),
            ui.add('Text', { text: bind('/trace/detail'), plain: true, weight: 1 }, 'trace_detail'),
          ],
          { align: 'start' },
        ),
        ui.button('Close', event('surface.close', { surfaceId: TRACE_TREE_SURFACE })),
      ],
      {},
      'root',
    );
    return ui.components;
  }

  /** Remembers the prompt version an agent's step ran on (undefined: local instructions) and shows it in the Agents tab. */
  setPromptVersion(agent: string, version: number | undefined): void {
    if (version === undefined) this.promptVersions.delete(agent);
    else this.promptVersions.set(agent, version);
    this.surfaces.setData(APP_SURFACE, '/agents', this.agentData());
  }

  /**
   * Redraws the board from the store. A dragged card may already sit in another column on the
   * screen; after a refused move the store is unchanged, so this puts the card back.
   */
  redrawBoard(): void {
    this.surfaces.setData(APP_SURFACE, '/board', this.boardData());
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
  }

  /** The spec that is open in the editor. */
  get editingSpec(): string | undefined {
    return this.editing && this.surfaces.has(EDITOR_SURFACE) ? this.editing.id : undefined;
  }

  setAppData(path: string, value: Json): void {
    this.surfaces.setData(APP_SURFACE, path, value);
  }

  // Spec editor

  /** Opens a spec: the answer form when it waits for a person, otherwise the editor. */
  openSpec(id: string): void {
    const spec = this.store.getSpec(id);
    if (!spec) throw new Error('That spec no longer exists.');
    if (spec.humanNeeded === undefined) return this.openEditor(id);
    this.closeSurface(EDITOR_SURFACE);
    this.surfaces.create(ANSWER_SURFACE, this.answerComponents(spec), this.answerData(spec));
    this.answering = spec.id;
  }

  /** Opens the plain spec editor, also for a spec that waits for a person. */
  openEditor(id: string): void {
    const spec = this.store.getSpec(id);
    if (!spec) throw new Error('That spec no longer exists.');
    this.closeSurface(ANSWER_SURFACE);
    // The Traces section keeps its data apart from `/spec`, which is replaced when the spec changes.
    const reads = this.traceReads !== undefined && spec.issue !== undefined;
    const traces = { state: reads ? READING_LANGFUSE : 'Press Refresh to read the steps from Langfuse.', rows: [] };
    this.surfaces.create(EDITOR_SURFACE, this.editorComponents(id), { spec: this.editorData(spec), traces });
    this.editing = { id, updatedAt: spec.updatedAt, running: this.store.running.has(id) };
    // Opening the panel is one of the two moments the traces are read; the other is Refresh. The read never throws.
    if (reads) void this.readTraces(id).catch(() => {});
  }

  /** Opens the chat panel beside the board; when it is open already, it stays the one panel and only its messages are refreshed. */
  openChat(): void {
    if (this.surfaces.has(CHAT_SURFACE)) return this.surfaces.setData(CHAT_SURFACE, '/chat', this.chatPanelData());
    this.surfaces.create(CHAT_SURFACE, chatComponents(), { chat: this.chatPanelData(), input: '' });
  }

  /** Empties the field of the chat panel once a message is accepted. */
  clearChatInput(): void {
    if (this.surfaces.has(CHAT_SURFACE)) this.surfaces.setData(CHAT_SURFACE, '/input', '');
  }

  closeSurface(surfaceId: string): void {
    if (surfaceId === EDITOR_SURFACE) this.editing = undefined;
    if (surfaceId === ANSWER_SURFACE) this.answering = undefined;
    if (surfaceId === EDITOR_SURFACE || surfaceId === ANSWER_SURFACE || surfaceId === ARCHIVE_SURFACE || surfaceId === SETTINGS_SURFACE || surfaceId === TRACE_TREE_SURFACE || surfaceId === CHAT_SURFACE || surfaceId.startsWith(GENERATED_PREFIX) || surfaceId.startsWith(AGENT_PREFIX)) {
      this.surfaces.delete(surfaceId);
    }
  }

  /** Asks the user to confirm archiving a spec. Nothing changes until the confirm button is pressed. */
  confirmArchive(id: string): void {
    const spec = this.store.getSpec(id);
    if (!spec) throw new Error('That spec no longer exists.');
    const ui = new Builder('archive');
    ui.column(
      [
        ui.text('Archive this spec?', 'h3'),
        ui.text(`"${spec.title}" leaves the board and its issue is closed as "not planned". You can restore it from the Archived tab.`),
        ui.row([
          ui.button('Archive', event('spec.archiveConfirm', { id: bind('/spec/id') }), 'primary'),
          ui.button('Cancel', event('surface.close', { surfaceId: ARCHIVE_SURFACE })),
        ]),
      ],
      {},
      'root',
    );
    this.surfaces.create(ARCHIVE_SURFACE, ui.components, { spec: { id: spec.id } });
  }

  /**
   * The settings panel: the provider of the Ask box, agent drafts and agent screens, built here from
   * catalog components like the Agents tab's harness picker, so it does not depend on a model.
   * `current` is the one line that says what applies now.
   */
  openSettings(current: string): void {
    const { harness, model } = effectiveAssistant(this.store, this.apiKeySet);
    const ui = new Builder('settings');
    ui.column(
      [
        ui.text('Settings', 'h3'),
        ui.text('The provider of the Ask box, of "Draft with the model" and of the screens of the agents you build. Column agents keep their own harness.', 'caption'),
        ui.add('ChoicePicker', {
          label: 'Provider',
          options: ASSISTANT_HARNESSES.map((id) => {
            const unavailable = id === 'anthropic-api' && !this.apiKeySet ? API_KEY_MISSING : undefined;
            return { label: unavailable ? `${PROVIDER_NAMES[id]} (${unavailable})` : PROVIDER_NAMES[id], value: id, ...(unavailable ? { disabled: true } : {}) };
          }),
          value: bind('/settings/harness'),
          variant: 'mutuallyExclusive',
          displayStyle: 'chips',
        }),
        ui.text('Through the Anthropic API these calls are billed per token on your key; through the Claude Code CLI they count against its usage limit.', 'caption'),
        ui.add('TextField', { label: "Model (optional; empty means the provider's default)", value: bind('/settings/model') }),
        ui.text(bind('/settings/current')),
        ui.row([
          ui.button('Save', event('settings.save', { harness: bind('/settings/harness'), model: bind('/settings/model') }), 'primary'),
          ui.button('Close', event('surface.close', { surfaceId: SETTINGS_SURFACE })),
        ]),
      ],
      {},
      'root',
    );
    this.surfaces.create(SETTINGS_SURFACE, ui.components, { settings: { harness: [harness], model: model ?? '', current } });
  }

  /**
   * Shows generated components in a surface of their own. This is the only way to the
   * renderer for generated components: they are validated here, and a failure throws.
   * Without `owner` the surface is the assistant's; with one it is the interface of
   * that user-built agent, and its actions are delivered to that agent only.
   */
  showGenerated(components: Component[], owner?: string): string {
    const problems = validateComponents(components, { requireRoot: true });
    if (problems.length > 0) throw new Error(`the generated interface was rejected: ${problems.slice(0, 3).join('; ')}`);
    if (owner !== undefined) {
      const surfaceId = agentSurfaceId(owner);
      this.surfaces.create(surfaceId, components, this.generatedData(), owner);
      return surfaceId;
    }
    const existing = this.surfaces.ids().filter((id) => id.startsWith(GENERATED_PREFIX));
    for (const id of existing.slice(0, Math.max(0, existing.length - 2))) this.surfaces.delete(id);
    const surfaceId = `${GENERATED_PREFIX}${Date.now().toString(36)}`;
    this.surfaces.create(surfaceId, components, this.generatedData());
    return surfaceId;
  }

  /** The data model that generated surfaces can bind to. */
  generatedData(): JsonObject {
    const flow = this.store.flow;
    const specs = this.store.specs().sort(specOrder);
    return {
      specs: specs.map((spec) => ({
        id: spec.id,
        title: spec.title,
        body: spec.body,
        column: spec.column,
        columnTitle: flow.columns.find((c) => c.id === spec.column)?.title ?? spec.column,
        issue: spec.issue === undefined ? 'local' : `#${spec.issue}`,
        shared: !spec.dirty,
      })),
      columns: flow.columns.map((column) => ({
        id: column.id,
        title: column.title,
        agent: column.agent ?? '',
        count: specs.filter((spec) => spec.column === column.id).length,
      })),
      settings: this.settingsData(),
    };
  }

  /** The provider setting as generated screens see it; `harness` is a one-item list, as a ChoicePicker binds it. */
  private settingsData(): JsonObject {
    const { harness, model } = effectiveAssistant(this.store, this.apiKeySet);
    return { harness: [harness], model: model ?? '', apiAvailable: this.apiKeySet };
  }

  private flush(): void {
    const kinds = this.pending;
    this.pending = new Set();
    const structure = kinds.has('flow') || kinds.has('agents');
    if (structure) {
      this.surfaces.updateComponents(APP_SURFACE, this.appComponents());
      this.surfaces.setData(APP_SURFACE, '/flow', this.flowData());
      this.surfaces.setData(APP_SURFACE, '/agents', this.agentData());
    }
    if (structure || kinds.has('specs')) {
      this.surfaces.setData(APP_SURFACE, '/board', this.boardData());
      this.surfaces.setData(APP_SURFACE, '/archived', this.archivedData());
      this.surfaces.setData(APP_SURFACE, '/graph', this.graphData());
      this.surfaces.setData(APP_SURFACE, '/counts', this.countData());
      const generated = this.generatedData();
      for (const id of this.surfaces.ids().filter((s) => s.startsWith(GENERATED_PREFIX) || s.startsWith(AGENT_PREFIX))) {
        this.surfaces.setData(id, '/specs', generated.specs!);
        this.surfaces.setData(id, '/columns', generated.columns!);
      }
      this.refreshEditor(structure);
      // The form goes away once the mark is gone (answered, cleared, or the card moved); what is typed is never overwritten.
      if (this.answering && this.surfaces.has(ANSWER_SURFACE) && this.store.getSpec(this.answering)?.humanNeeded === undefined) this.closeSurface(ANSWER_SURFACE);
    }
    // Only a change of the provider setting itself, so that other settings never overwrite what is typed in a generated settings screen.
    if (kinds.has('assistant')) {
      for (const id of this.surfaces.ids().filter((s) => s.startsWith(GENERATED_PREFIX) || s.startsWith(AGENT_PREFIX))) this.surfaces.setData(id, '/settings', this.settingsData());
    }
    if (kinds.has('log')) this.surfaces.setData(APP_SURFACE, '/log', this.logData());
    if (kinds.has('runs') || kinds.has('specs')) this.surfaces.setData(APP_SURFACE, '/run', this.runData());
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
    // Also on spec changes: the dependency options list the other specs.
    this.surfaces.updateComponents(EDITOR_SURFACE, this.editorComponents(spec.id));
    const running = this.store.running.has(spec.id);
    if (spec.updatedAt !== this.editing.updatedAt || running !== this.editing.running) {
      this.editing = { id: spec.id, updatedAt: spec.updatedAt, running };
      this.surfaces.setData(EDITOR_SURFACE, '/spec', this.editorData(spec));
    } else {
      // New comments must not overwrite what is being typed in the spec fields.
      const data = this.surfaces.data(EDITOR_SURFACE) as { spec?: JsonObject } | undefined;
      // The use against the budget changes while an agent works; the info line is read-only text.
      const info = this.editorData(spec).info!;
      if (data?.spec?.info !== info) this.surfaces.setData(EDITOR_SURFACE, '/spec/info', info);
      // The step count grows with every traced step.
      const traces = this.traceText(spec);
      if (data?.spec?.traces !== traces) this.surfaces.setData(EDITOR_SURFACE, '/spec/traces', traces);
      const comments = this.commentData(spec.id);
      if (JSON.stringify(data?.spec?.comments) !== JSON.stringify(comments.comments)) {
        this.surfaces.setData(EDITOR_SURFACE, '/spec/commentsInfo', comments.commentsInfo!);
        this.surfaces.setData(EDITOR_SURFACE, '/spec/comments', comments.comments!);
      }
    }
  }

  // Data models

  private boardData(): JsonObject {
    const board: JsonObject = {};
    for (const column of this.store.flow.columns) board[column.id] = [];
    for (const spec of this.store.specs().sort(specOrder)) {
      const cards = board[spec.column];
      if (!Array.isArray(cards)) continue;
      const running = this.store.running.has(spec.id);
      const waiting = spec.humanNeeded !== undefined;
      // A mark without questions still asks one: what should happen next.
      const asked = questionsToAnswer(spec.humanQuestions).length;
      const waitingText = `${asked} question${asked === 1 ? '' : 's'}`;
      const pullRequest = pullRequestToShow(spec.pullRequests);
      cards.push({
        id: spec.id,
        title: spec.title,
        ref: spec.issue === undefined ? 'local' : `#${spec.issue}`,
        // A Markdown link, empty when there is no open pull request.
        pr: pullRequest ? `PR [#${pullRequest.number}](${pullRequest.url})` : '',
        // Who has claimed the spec; empty when nobody.
        claim: spec.assignees && spec.assignees.length > 0 ? `claimed by ${spec.assignees.join(', ')}` : '',
        state: running ? 'agent working' : waiting ? `human needed · ${waitingText}` : spec.dirty ? 'not shared' : 'shared',
        tone: running ? 'busy' : waiting || spec.dirty ? 'warn' : 'ok',
      });
    }
    return board;
  }

  private archivedData(): Json {
    return this.store
      .archivedSpecs()
      .sort(specOrder)
      .map((spec) => ({
        id: spec.id,
        title: spec.title,
        ref: spec.issue === undefined ? 'local' : `#${spec.issue}`,
        state: spec.dirty ? 'not shared' : 'shared',
        tone: spec.dirty ? 'warn' : 'ok',
      }));
  }

  private graphData(): JsonObject {
    const { nodes, edges } = dependencyGraph(this.store.specs().sort(specOrder), this.store.flow);
    return { nodes, edges };
  }

  private runData(): JsonObject {
    return { summary: describeRun(this.store.runs().at(-1), this.store) };
  }

  /** The current chat conversation and whether it is answering; `who` is the message's role. */
  private chatData(): JsonObject {
    return { messages: this.store.chatMessages().map((m) => ({ who: m.role, text: m.text, time: m.time })), busy: this.store.chatBusy };
  }

  /**
   * The conversation as the chat panel shows it: who wrote each message and when, its text as `plain` (the user's)
   * or `markdown` (the answer) with the other one empty, the answering line, and the suggestions while it is empty.
   */
  private chatPanelData(): JsonObject {
    const messages = this.store.chatMessages();
    return {
      messages: messages.map((m) => {
        const user = m.role === 'user';
        return { author: user ? 'You' : 'agent-mut', time: clockTime(m.time), plain: user ? m.text : '', markdown: user ? '' : m.text };
      }),
      answering: this.store.chatBusy ? CHAT_ANSWERING : '',
      suggestions: messages.length === 0 ? CHAT_SUGGESTIONS.map((text) => ({ text })) : [],
    };
  }

  private countData(): JsonObject {
    const counts: JsonObject = {};
    for (const column of this.store.flow.columns) {
      const count = this.store.specs().filter((spec) => spec.column === column.id).length;
      counts[column.id] = column.wipLimit ? `${count}/${column.wipLimit}` : String(count);
    }
    return counts;
  }

  private flowData(): JsonObject {
    const checks = this.store.flow.checks;
    // One command per line; a command with an argument that holds a space is written as a JSON list.
    const lines = (commands: string[][] = []): string => commands.map((c) => (c.some((arg) => /\s/.test(arg)) ? JSON.stringify(c) : c.join(' '))).join('\n');
    return {
      newTitle: '',
      checks: {
        install: lines(checks?.install),
        commands: lines(checks?.commands),
        timeoutSeconds: String(checks?.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS),
        summary: checks
          ? `Install: ${lines(checks.install).split('\n').filter(Boolean).join('; ') || 'none'}. Checks: ${lines(checks.commands).split('\n').filter(Boolean).join('; ') || 'none'}. Time limit ${checks.timeoutSeconds} seconds per command.`
          : 'No checks are declared: an agent with the run tool publishes without any check.',
      },
      rules: this.store.flow.columns.map((column) => {
        const rules = this.store.flow.rules;
        return {
          id: column.id,
          title: column.title,
          restrict: rules?.allowedMoves[column.id] !== undefined,
          targets: rules?.allowedMoves[column.id] ?? [],
          criteria: rules?.requiredConditions[column.id]?.includes('all_criteria_checked') === true,
        };
      }),
      columns: this.store.flow.columns.map((column) => ({
        id: column.id,
        title: column.title,
        agentSel: [column.agent ?? 'none'],
        wip: column.wipLimit ? String(column.wipLimit) : '',
        closes: column.closes === true,
      })),
    };
  }

  private agentData(): Json {
    return this.store.agents().map((agent) => ({
      name: agent.name,
      description: agent.description || 'No description.',
      tools: agent.tools.length > 0 ? `tools: ${agent.tools.join(', ')}` : 'no tools',
      harness: harnessById(agent.harness ?? DEFAULT_HARNESS)?.name ?? 'Claude Code',
      toolsTone: agent.tools.includes('publish') || agent.tools.includes('merge') ? 'warn' : agent.tools.length > 0 ? 'busy' : '',
      state: agent.dirty || agent.issue === undefined ? 'not shared' : `shared in #${agent.issue}`,
      tone: agent.dirty || agent.issue === undefined ? 'warn' : 'ok',
      instructions: `Instructions: ${describeSource(agent.name, this.promptVersions.get(agent.name))}`,
    }));
  }

  private logData(): Json {
    return this.store
      .activity()
      .slice(-60)
      .reverse()
      .map((entry) => {
        // The trace id of a step is shown as code, so that it reads (and copies) as one word.
        const suffix = entry.traceId ? ` · trace ${entry.traceId}` : '';
        const message = suffix && entry.message.endsWith(suffix) ? entry.message.slice(0, -suffix.length) : entry.message;
        const trace = entry.traceId ? ` · trace \`${entry.traceId}\`` : '';
        return { line: `\`${new Date(entry.time).toLocaleTimeString('en-GB')}\` **${entry.agent}** ${message}${trace}` };
      });
  }

  private editorData(spec: Spec): JsonObject {
    const running = this.store.running.has(spec.id);
    const where = spec.issue === undefined ? 'Not shared yet: sync to create its GitHub issue.' : `Issue [#${spec.issue}](${spec.url ?? ''})`;
    const state = running ? ' An agent is working on it.' : spec.dirty && spec.issue !== undefined ? ' Has changes that are not shared yet.' : '';
    const waiting = spec.humanNeeded === undefined ? '' : ` Human needed: ${spec.humanNeeded}. Clear the mark or move the card when it is answered.`;
    const used = ` ${describeSpecUsage(this.store.usage(spec.id), effectiveBudgets(this.store.flow).spec)}`;
    return {
      id: spec.id,
      title: spec.title,
      body: spec.body,
      columnSel: [spec.column],
      depSel: spec.dependencies ?? [],
      info: where + state + waiting + used,
      traces: this.traceText(spec),
      ...this.commentData(spec.id),
    };
  }

  private commentData(specId: string): JsonObject {
    const comments = this.store.comments(specId);
    return {
      commentsInfo: comments.length === 0 ? 'No comments on the issue yet. They are pulled when you sync.' : 'Read-only: comments are pulled from the issue when you sync.',
      comments: comments.map((c) => ({
        header: `**${c.author}**${c.agent ? ' · agent' : ''} · ${c.createdAt}`,
        body: c.body,
      })),
    };
  }

  // Components

  private appComponents(): Component[] {
    const ui = new Builder('app');
    const flow = this.store.flow;

    const header = ui.row(
      [
        ui.text('agent-mut', 'h2'),
        ui.add('Text', { text: bind('/info'), variant: 'caption', weight: 1 }),
        // The label says the current state; pressing it switches.
        ui.add('Button', { child: ui.text(bind('/autoSync')), action: event('sync.auto'), variant: 'borderless' }, 'auto_sync'),
        ui.button('Sync with GitHub', event('sync.run'), 'primary'),
        ui.button('Chat', event('chat.open'), 'borderless'),
        ui.button('Settings', event('settings.open'), 'borderless'),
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
        }),
        ui.button('Ask', event('assistant.prompt', { prompt: bind('/prompt') })),
      ],
      { align: 'end' },
    );

    // Board: one drop target per flow column; the cards come from the data model.
    const cardBody = ui.column([
      ui.text(bind('title')),
      ui.row([ui.add('Badge', { text: bind('ref') }), ui.add('Badge', { text: bind('state'), tone: bind('tone') })]),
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
    const board = ui.column([
      // The autonomous run: one button starts it, one stops it, and the line shows where it is.
      ui.row(
        [
          ui.add('Text', { text: bind('/run/summary'), weight: 1 }, 'run_summary'),
          ui.button('Start run', event('run.start'), 'primary'),
          ui.button('Stop run', event('run.stop')),
        ],
        { align: 'center' },
        'run_row',
      ),
      ui.row(
        [
          ui.add('TextField', { label: 'New spec', placeholder: 'What should be built?', value: bind('/draft/title'), weight: 1 }),
          ui.button('Add spec', event('spec.create', { title: bind('/draft/title') })),
        ],
        { align: 'end' },
      ),
      ui.row(columns, { align: 'stretch' }, 'board_row'),
    ]);

    // Flow: the columns are edited in the data model and sent back whole.
    const all = { columns: bind('/flow/columns') };
    const agentOptions = [{ label: 'No agent', value: 'none' }, ...this.store.agents().map((a) => ({ label: a.name, value: a.name }))];
    const flowRow = ui.add(
      'Card',
      {
        child: ui.row(
          [
            ui.add('TextField', { label: 'Column', value: bind('title'), weight: 2 }),
            ui.add('ChoicePicker', { label: 'Agent', options: agentOptions, value: bind('agentSel'), displayStyle: 'chips', weight: 3 }),
            ui.add('TextField', { label: 'Limit', placeholder: 'none', value: bind('wip'), variant: 'number' }),
            ui.add('CheckBox', { label: 'Closes the issue', value: bind('closes') }),
            ui.button('↑', event('flow.up', { id: bind('id'), ...all }), 'borderless'),
            ui.button('↓', event('flow.down', { id: bind('id'), ...all }), 'borderless'),
            ui.button('Remove', event('flow.remove', { id: bind('id'), ...all }), 'borderless'),
          ],
          { align: 'end' },
        ),
      },
      'flow_row',
    );
    const targetOptions = this.store.flow.columns.map((c) => ({ label: c.title, value: c.id }));
    const rulesRow = ui.add(
      'Card',
      {
        child: ui.row(
          [
            ui.text(bind('title'), 'h4'),
            ui.add('CheckBox', { label: 'Only allow moves to:', value: bind('restrict') }),
            ui.add('ChoicePicker', { label: 'Allowed targets', options: targetOptions, value: bind('targets'), variant: 'multipleSelection', displayStyle: 'chips', weight: 3 }),
            ui.add('CheckBox', { label: 'Entering needs all acceptance criteria checked', value: bind('criteria') }),
          ],
          { align: 'center' },
        ),
      },
      'rules_row',
    );
    const flowTab = ui.column([
      ui.text(bind('/roles'), 'caption'),
      ui.text(
        'Each column is a step of the flow and a `flow:` label on GitHub. A spec that enters a column with an agent is handed to that agent.',
        'caption',
      ),
      ui.add('List', { children: each('/flow/columns', flowRow) }),
      ui.row(
        [
          ui.add('TextField', { label: 'New column', value: bind('/flow/newTitle'), weight: 1 }),
          ui.button('Add column', event('flow.add', { title: bind('/flow/newTitle'), ...all })),
          ui.button('Save flow', event('flow.save', all), 'primary'),
        ],
        { align: 'end' },
      ),
      // Checks: everybody sees them; only an admin edits them (the server refuses a member as well).
      ui.text('Checks', 'h4'),
      ui.text(bind('/flow/checks/summary'), 'caption'),
      ...(this.admin
        ? [
            ui.add('TextField', { label: 'Install commands (with network, one per line, e.g. npm ci --ignore-scripts)', value: bind('/flow/checks/install'), variant: 'longText' }),
            ui.add('TextField', { label: 'Check commands (no network, one per line, e.g. npx tsc --noEmit)', value: bind('/flow/checks/commands'), variant: 'longText' }),
            ui.add('TextField', { label: 'Time limit per command (seconds)', value: bind('/flow/checks/timeoutSeconds'), variant: 'number' }),
            ui.button(
              'Save checks',
              event('checks.save', { install: bind('/flow/checks/install'), commands: bind('/flow/checks/commands'), timeoutSeconds: bind('/flow/checks/timeoutSeconds') }),
              'primary',
            ),
          ]
        : []),
      // Rules: one row per column, for admins only. The server refuses a member as well.
      ...(this.admin
        ? [
            ui.text('Flow rules (admins only)', 'h4'),
            ui.text(
              'A column that is not restricted lets a spec move to any column. A restricted column with no target allows no move. A move that breaks a rule is refused, and the message names the rule. A spec with no acceptance criteria meets "all criteria checked".',
              'caption',
            ),
            ui.add('List', { children: each('/flow/rules', rulesRow) }),
            ui.button('Save rules', event('rules.save', { rows: bind('/flow/rules') }), 'primary'),
          ]
        : []),
    ]);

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
            ui.button('Edit', event('agent.edit', { name: bind('name') }), 'borderless'),
            ui.button('Delete', event('agent.delete', { name: bind('name') }), 'borderless'),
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
      harness: bind('/agentDraft/harness'),
      model: bind('/agentDraft/model'),
    };
    const agentsTab = ui.column([
      ...(this.admin ? [] : [ui.text('Only an admin can change agents. You can still change the tools of an agent on this machine.', 'caption')]),
      ui.add('List', { children: each('/agents', agentRow) }),
      ui.add('Divider'),
      ui.text('Build an agent', 'h4'),
      ui.text('Describe what the agent should do and let the model draft its instructions, or write them yourself.', 'caption'),
      ui.add('TextField', { label: 'Name', placeholder: 'e.g. test-designer', value: draft.name }),
      ui.add('TextField', { label: 'What it does', value: draft.description }),
      ui.add('TextField', { label: 'Instructions', value: draft.instructions, variant: 'longText' }),
      ui.add('ChoicePicker', {
        label: 'Harness',
        options: HARNESSES.map((harness) => {
          const unavailable = harness.unavailable ?? (harness.kind === 'api' && !this.apiKeySet ? API_KEY_MISSING : undefined);
          return {
            label: unavailable ? `${harness.name} (${unavailable})` : harness.name,
            value: harness.id,
            ...(unavailable ? { disabled: true } : {}),
          };
        }),
        value: draft.harness,
        variant: 'mutuallyExclusive',
        displayStyle: 'chips',
      }),
      ui.add('TextField', { label: 'Model (optional, passed to the harness as it is)', value: draft.model }),
      ui.add('ChoicePicker', {
        label: 'Tools (granted on this machine only; none by default)',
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
      }),
      ui.text('Tools are for Claude Code and Anthropic API: on Pi an agent has no tools, so this picker is switched off.', 'caption'),
      ui.text(
        'Reading Langfuse traces gives the agent two read-only tools, list_traces and get_trace. Trace text holds spec text and model output that anybody may have written: grant it with care next to the tools that change files, publish or merge.',
        'caption',
      ),
      ui.text(
        'Without tools an agent only rewrites the spec. With tools it works in a separate checkout and never runs commands; agent-mut makes the commit, pushes only for an agent that may publish, and merges only for an agent that may merge.',
        'caption',
      ),
      ui.row([
        ui.button('Draft with the model', event('agent.draft', { name: draft.name, description: draft.description })),
        ui.button('Save agent', event('agent.save', draft), 'primary'),
      ]),
    ]);

    const activityTab = ui.add('List', { children: each('/log', ui.text(bind('line'))) });

    // Archived specs: closed as "not planned" on GitHub, off the board until restored.
    const archivedRow = ui.add(
      'Card',
      {
        child: ui.row(
          [
            ui.column([ui.text(bind('title'))], { weight: 1 }),
            ui.add('Badge', { text: bind('ref') }),
            ui.add('Badge', { text: bind('state'), tone: bind('tone') }),
            ui.button('Restore', event('spec.restore', { id: bind('id') }), 'borderless'),
          ],
          { align: 'center' },
        ),
      },
      'archived_row',
    );
    const archivedTab = ui.column([
      ui.text('Archived specs are closed as "not planned" on GitHub. Restore one to put it back in the first column of the board.', 'caption'),
      ui.add('List', { children: each('/archived', archivedRow) }),
    ]);

    // Dependencies: read-only; they are set in each spec's metadata.
    const dependenciesTab = ui.column([
      ui.text('Every spec, in every column. An arrow points from a spec to the spec it depends on. Specs in a dependency cycle are marked in red; a dependency on a deleted spec is shown as "missing". Select a spec to open it.', 'caption'),
      ui.add('DependencyGraph', {
        nodes: bind('/graph/nodes'),
        edges: bind('/graph/edges'),
        action: event('spec.open'),
        emptyText: 'There are no specs yet.',
      }),
    ]);

    const tabs = ui.add(
      'Tabs',
      {
        tabs: [
          { title: 'Board', child: board },
          { title: 'Dependencies', child: dependenciesTab },
          { title: 'Archived', child: archivedTab },
          { title: 'Flow', child: flowTab },
          { title: 'Agents', child: agentsTab },
          { title: 'Activity', child: activityTab },
        ],
      },
      'main_tabs',
    );

    ui.column([header, status, prompt, tabs], {}, 'root');
    return ui.components;
  }

  /** The values of the answer form: one empty answer per question. */
  private answerData(spec: Spec): JsonObject {
    const answers: JsonObject = {};
    for (const question of questionsToAnswer(spec.humanQuestions)) answers[question.id] = { text: '', pick: [], other: '' };
    return { spec: { id: spec.id }, answers };
  }

  /**
   * The answer form: what the person decides, then one box per question. Everything
   * that a model wrote is a Text with `plain`, a label or an option: never Markdown or markup.
   */
  private answerComponents(spec: Spec): Component[] {
    const ui = new Builder('answers');
    const column = this.store.flow.columns.find((c) => c.id === spec.column)?.title ?? spec.column;
    const asked = spec.humanQuestions;
    const who = asked ? `Asked by ${asked.askedBy} on ${asked.askedAt.slice(0, 10)}` : 'Asked by: not recorded';
    const plain = (text: string, variant?: string): string => ui.add('Text', { text, plain: true, ...(variant ? { variant } : {}) });

    const boxes = questionsToAnswer(asked).map((question, index) => {
      const path = `/answers/${question.id}`;
      const inputs: string[] = [plain(`${index + 1}. ${question.text}`, 'h4')];
      if (question.kind === 'text') {
        inputs.push(ui.add('TextField', { label: 'Your answer', value: bind(`${path}/text`), variant: 'longText' }));
      } else {
        inputs.push(
          ui.add('ChoicePicker', {
            label: question.kind === 'one' ? 'Pick one' : 'Pick any',
            options: (question.options ?? []).map((option) => ({ label: option, value: option })),
            value: bind(`${path}/pick`),
            variant: question.kind === 'one' ? 'mutuallyExclusive' : 'multipleSelection',
            displayStyle: 'checkbox',
          }),
          ui.add('TextField', { label: 'Other (an answer that is not in the list)', value: bind(`${path}/other`), variant: 'shortText' }),
        );
      }
      return ui.add('Card', { child: ui.column(inputs) });
    });

    ui.column(
      [
        ui.text('Answer needed', 'h3'),
        plain(spec.title, 'h4'),
        plain(`${spec.id} · ${column} · ${who}`, 'caption'),
        plain(`Why: ${spec.humanNeeded ?? ''}`),
        ...boxes,
        ui.row([
          ui.button('Send answers', event('spec.answer', { id: bind('/spec/id'), answers: bind('/answers') }), 'primary'),
          ui.button('Open the full spec', event('spec.edit', { id: bind('/spec/id') })),
          ui.button('Clear the mark without answering', event('spec.clear', { id: bind('/spec/id') })),
        ]),
      ],
      {},
      'root',
    );
    return ui.components;
  }

  /**
   * The Traces section of the Spec panel: only for a spec with an issue while Langfuse is connected. One row per step,
   * with the outcome word as Langfuse has it (so `blocked` and `failed` read as such), a link to the trace and a
   * button for its tree. Names and outcomes come from Langfuse, so they are plain text.
   */
  private tracesSection(ui: Builder, specId: string): string[] {
    if (!this.traceReads || this.store.getSpec(specId)?.issue === undefined) return [];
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
            ui.button('Show the tree', event('spec.tree', { trace: bind('traceId') }), 'borderless'),
          ],
          { align: 'center' },
        ),
      },
      'trace_row',
    );
    return [
      ui.add('Divider'),
      ui.text('Traces', 'h4'),
      ui.add('Text', { text: bind('/traces/state'), variant: 'caption' }, 'traces_state'),
      ui.add('List', { children: each('/traces/rows', row) }, 'traces_list'),
      ui.button('Refresh', event('spec.traces', { id: bind('/spec/id') })),
    ];
  }

  private editorComponents(specId: string): Component[] {
    const ui = new Builder('editor');
    const flow = this.store.flow;
    const others = this.store
      .specs()
      .filter((spec) => spec.id !== specId)
      .sort(specOrder);
    // References to deleted specs are listed too, so they can be removed.
    const missing = (this.store.getSpec(specId)?.dependencies ?? []).filter((d) => d !== specId && !this.store.getSpec(d));
    const options = [
      ...others.map((other) => ({ label: `${other.id}: ${other.title}`, value: other.id })),
      ...missing.map((d) => ({ label: `${d}: missing`, value: d })),
    ];
    const actions = [
      ui.button(
        'Save',
        event('spec.save', {
          id: bind('/spec/id'),
          title: bind('/spec/title'),
          body: bind('/spec/body'),
          column: bind('/spec/columnSel'),
          dependencies: bind('/spec/depSel'),
        }),
        'primary',
      ),
      ui.button('Clear "human needed"', event('spec.clear', { id: bind('/spec/id') })),
    ];
    actions.push(ui.button('Archive', event('spec.archive', { id: bind('/spec/id') })));
    if (flow.columns.some((column) => column.agent)) {
      actions.push(ui.button("Run the column's agent", event('spec.run', { id: bind('/spec/id') })));
    }
    ui.column(
      [
        ui.text('Spec', 'h3'),
        ui.text(bind('/spec/info'), 'caption'),
        // Always there, so that a spec that gains its issue while the panel is open shows the link at once: the text is
        // empty (and hidden) unless Langfuse is connected and the spec has an issue.
        ui.add('Text', { text: bind('/spec/traces'), variant: 'caption' }, 'spec_traces'),
        ui.add('TextField', { label: 'Title', value: bind('/spec/title') }),
        ui.add('ChoicePicker', {
          label: 'Column',
          options: flow.columns.map((column) => ({ label: column.title, value: column.id })),
          value: bind('/spec/columnSel'),
          displayStyle: 'chips',
        }),
        ...(options.length > 0
          ? [
              ui.add('ChoicePicker', {
                label: 'Depends on (shown in the Dependencies tab)',
                options,
                value: bind('/spec/depSel'),
                variant: 'multipleSelection',
                displayStyle: 'chips',
              }),
            ]
          : []),
        ui.add('TextField', { label: 'Spec (Markdown)', value: bind('/spec/body'), variant: 'longText' }),
        ui.row(actions),
        ...this.tracesSection(ui, specId),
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
}
