// The areas of the JSON API: `GET /api/areas/<name>`. This one list is used by the routes, by the state stream and by the
// tests. Each entry names what it is built from (`stored`: files and folders of `.agent-mut/`; `markdown`: the project's
// Markdown files; `memory`: the changes a running process tells of) and builds its answer field by field, so that no
// configuration or environment object is ever copied whole. Stored free text is wrapped in `free` (see redact.ts).

import { ASSISTANT_HARNESSES, PROVIDER_NAMES } from '../agents/assistant-setting.ts';
import { CHAT_IDEA, CHAT_SUGGESTIONS, NO_FILES,tracesChoiceLabel } from '../agents/dashboard.ts';
import type { Dashboard } from '../agents/dashboard.ts';
import { API_KEY_MISSING, HARNESSES, TOOL_HARNESSES, harnessNames, harnessSetting } from '../agents/harness.ts';
import { reportText, runChoice, runReportData } from '../agents/run-report.ts';
import { describeRun } from '../agents/run.ts';
import {
  DEFAULT_DEP_PICKER,
  GRAPH_EMPTY,
  agentData,
  archivedData,
  boardData,
  conflictData,
  countData,
  damagedData,
  dependencyView,
  editorData,
  flowData,
  graphData,
  healthData,
  healthLabel,
  historyData,
  langfusePanelData,
} from '../agents/views/data.ts';
import type { HealthState } from '../agents/views/data.ts';
import { TRACE_OUTCOMES } from '../agents/views/panels.ts';
import { LANGFUSE_OFF } from '../langfuse-commands.ts';
import { DEFAULT_PERIOD, INSIGHTS_EMPTY, PERIODS, insightsSections, periodSince } from '../agents/views/insights.ts';
import { ACTIVITY_PAGE, agentNames, filterActivity, formatCount, originSuffix } from '../core/activity.ts';
import { DEFAULT_DONE_MODE, DONE_MODES } from '../core/doneFilter.ts';
import { FileProblem, FILE_MISSING, listMarkdownFiles, readMarkdownFile } from '../core/files.ts';
import { DEFAULT_CRITIC_ROUNDS, effectiveBudgets } from '../core/flow.ts';
import { insights } from '../core/insights.ts';
import { iterationStatus } from '../core/iteration.ts';
import { questionsToAnswer } from '../core/questions.ts';
import { STEPS_PAGE, buildStepsView, stepsOptions } from '../core/stepsView.ts';
import type { ChangeKind, RunRecord, Spec, Store } from '../core/store.ts';
import { effectiveGuardrails } from '../guardrails/check.ts';
import { agentFields, checkFields, columnFields, settingsFields, specFields } from './drafted.ts';
import { free, hidden } from './redact.ts';

/** What the areas read besides the store: what only the running app knows. */
export interface ApiContext {
  store: Store;
  apiKeySet: boolean;
  /** The line of the header: repository, model and Langfuse content mode. */
  info: () => string;
  /** The line of the Flow tab: the user's role and the admins. */
  roles: () => string;
  admin: () => boolean;
  autoSync: () => { available: boolean; on: boolean; failing: boolean };
  claimedHere: (issue: number) => boolean;
  traceLink: () => ((spec: Spec) => string | undefined) | undefined;
  traceUrl: () => ((traceId: string) => string) | undefined;
  /** What the panels hold in this process only. */
  dashboard: Dashboard;
  /** The line of the Settings panel that says which provider and model apply now, and why. */
  settingsLine: () => string;
  health: () => HealthState;
  langfuseOn: () => boolean;
}

/** The label of the header's automatic sync button: it says the current state. */
export const autoSyncLabel = ({ on, failing }: { on: boolean; failing: boolean }): string => `Automatic sync: ${!on ? 'off' : failing ? 'on, GitHub not reachable' : 'on'}`;

export interface Area {
  name: string;
  stored: string[];
  markdown?: true;
  memory: Array<ChangeKind | 'progress'>;
  read: (context: ApiContext, query: URLSearchParams) => unknown;
}

/** A request an area refuses, with the HTTP status of the answer. */
export class ApiRefusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const LEDGER = ['steps.jsonl', 'steps-remote.json'];
const USAGE = [...LEDGER, 'open', 'usage.json', 'usage-carry.json'];

const whole = (value: string | null, fallback: number): number => (value !== null && /^\d{1,6}$/.test(value) ? Number(value) : fallback);
/** `items` with their `title` marked as free text. */
const titled = <T extends { title: string }>(items: T[]) => items.map((item) => ({ ...item, title: free(item.title) }));

/**
 * The Board. Where each field comes from, and so which change the stream tells of by naming this area (`stored` and
 * `memory` of its entry in `AREAS`):
 * - `done`: the request. `doneModes`: fixed.
 * - `columns` (ids, titles, agents, limits, `closes`): the flow.
 * - `count`, `total`, `cards`, `archived`: the specs; "agent working" and `progress` also the running agents and their
 *   progress; "waiting for a worker" also the agents; "human needed" and `claim` are kept in the specs.
 * - `iteration`: the settings. `run`: the runs, those of other workspaces included.
 */
function board({ store }: ApiContext, query: URLSearchParams) {
  const mode = DONE_MODES.find((m) => m.value === query.get('done'))?.value ?? DEFAULT_DONE_MODE;
  const now = Date.now();
  const cards = boardData(store, mode, now) as Record<string, Array<Record<string, string>>>;
  const counts = countData(store, mode, now) as Record<string, string>;
  const specs = store.specs();
  return {
    done: mode,
    // The choices of the filter of the closing column, which is offered when a column closes.
    doneModes: DONE_MODES.map((m) => ({ value: m.value, label: m.label })),
    columns: store.flow.columns.map((column) => ({
      id: column.id,
      title: column.title,
      agent: column.agent ?? '',
      wipLimit: column.wipLimit ?? null,
      closes: column.closes === true,
      count: counts[column.id],
      total: specs.filter((spec) => spec.column === column.id).length,
      cards: cards[column.id]!.map((card) => ({
        id: card.id,
        title: free(card.title),
        ref: card.ref,
        pr: card.pr,
        claim: card.claim,
        state: card.state,
        tone: card.tone,
        progress: free(card.progress),
      })),
    })),
    archived: (archivedData(store) as Array<Record<string, string>>).map((spec) => ({ id: spec.id, title: free(spec.title), ref: spec.ref, state: spec.state, tone: spec.tone })),
    iteration: { open: store.iteration !== undefined, status: free(iterationStatus(store)) },
    run: free(describeRun(store.runs().at(-1), store)),
  };
}

function spec(context: ApiContext, query: URLSearchParams) {
  const { store } = context;
  const found = store.getSpec(query.get('id') ?? '');
  if (!found) throw new ApiRefusal(404, 'That spec no longer exists.');
  const picker = { ...DEFAULT_DEP_PICKER, filter: query.get('depFilter') ?? '', showDone: query.get('showDone') === 'true' };
  const editor = editorData(store, found, context.traceLink(), picker);
  const asked = found.humanQuestions;
  const fields = specFields(found);
  // The dependencies as the window has selected them and not saved yet; without `depSel`, the saved ones.
  const selected = query.get('depSel');
  const deps = selected === null ? editor.deps : dependencyView(store, found.id, selected.split(',').filter(Boolean), picker);
  return {
    id: found.id,
    ...fields,
    // Which of the two must not be saved back.
    hidden: { title: hidden(fields.title), body: hidden(fields.body) },
    column: found.column,
    // The choices of the column, and whether any column has an agent to run.
    columns: store.flow.columns.map((column) => ({ id: column.id, title: column.title })),
    canRun: store.flow.columns.some((column) => column.agent),
    // The Traces section: offered with an issue while Langfuse is connected; the rows as `spec.traces` last read them.
    // Without a dashboard, as where the area is read on its own, no traces are offered.
    readsTraces: context.dashboard?.readsTraces === true && found.issue !== undefined,
    issueTraces: context.dashboard?.issueTraces(found.id) ?? null,
    issue: found.issue ?? null,
    url: found.url ?? null,
    dirty: found.dirty,
    archived: found.archived === true,
    updatedAt: found.updatedAt,
    taken: found.taken ?? 0,
    dependencies: [...(found.dependencies ?? [])],
    info: free(editor.info),
    progress: free(editor.progress),
    traces: editor.traces,
    conflict: free(conflictData(found)),
    damaged: damagedData(found),
    commentsInfo: editor.commentsInfo,
    comments: free(editor.comments),
    deps: free(deps),
    history: historyData(store, found.id, context.traceUrl()),
    humanNeeded:
      found.humanNeeded === undefined
        ? null
        : { reason: free(found.humanNeeded), askedBy: asked?.askedBy ?? null, askedAt: asked?.askedAt ?? null, questions: free(questionsToAnswer(asked)) },
    canRelease: found.issue !== undefined && context.claimedHere(found.issue),
  };
}

/** The Flow tab. `columns`, `rules` and `checks` are also what its drafts are typed against (see drafted.ts). */
function flow(context: ApiContext) {
  const { store } = context;
  return {
    name: store.flow.name,
    columns: columnFields(store).map((column) => ({ ...column, titleHidden: hidden(column.title) })),
    // The choices of a column's agent and critics.
    agents: store.agents().map((agent) => ({ name: agent.name, critic: agent.role === 'critic' })),
    defaultCriticRounds: DEFAULT_CRITIC_ROUNDS,
    rules: titled(flowData(store).rules as Array<{ id: string; title: string; restrict: boolean; targets: string[]; criteria: boolean }>),
    checks: checks(context),
    roles: context.roles(),
    admin: context.admin(),
  };
}

const budgets = ({ store }: ApiContext) => {
  const { spec: perSpec, run } = effectiveBudgets(store.flow);
  return { spec: { modelRuns: perSpec.modelRuns, minutes: perSpec.minutes, attempts: perSpec.attempts }, run: { modelRuns: run.modelRuns, hours: run.hours } };
};

function checks({ store }: ApiContext) {
  const shown = flowData(store).checks as { summary: string };
  // The commands are text a person edits: when redaction changes them the answer says `redacted`, and must not be saved.
  const fields = checkFields(store);
  return { declared: store.flow.checks !== undefined, ...fields, hidden: { install: hidden(fields.install), commands: hidden(fields.commands) }, summary: shown.summary };
}

function guardrails({ store }: ApiContext) {
  const { protectedPaths, sizeLimits } = effectiveGuardrails(store.flow.guardrails);
  return { protectedPaths: [...protectedPaths], sizeLimits: { maxFiles: sizeLimits.maxFiles, maxLines: sizeLimits.maxLines } };
}

function agents({ store, apiKeySet, admin }: ApiContext) {
  const rows = agentData(store) as Array<Record<string, string>>;
  return {
    agents: store.agents().map((agent, index) => {
      const fields = agentFields(agent);
      return {
        name: agent.name,
        description: fields.description,
        instructions: fields.instructions,
        tools: fields.tools,
        role: agent.role ?? null,
        external: agent.external === true,
        harness: harnessSetting(agent) ?? null,
        harnessNames: harnessNames(agent),
        model: fields.model,
        issue: agent.issue ?? null,
        state: rows[index]!.state,
        tone: rows[index]!.tone,
        source: rows[index]!.instructions,
        hidden: { description: hidden(fields.description), instructions: hidden(fields.instructions), model: hidden(fields.model) },
      };
    }),
    harnesses: HARNESSES.map((harness) => ({
      id: harness.id,
      name: harness.name,
      kind: harness.kind,
      unavailable: harness.unavailable ?? (harness.kind === 'api' && !apiKeySet ? API_KEY_MISSING : null),
      tools: TOOL_HARNESSES.includes(harness.id),
    })),
    apiAvailable: apiKeySet,
    tracesLabel: tracesChoiceLabel(),
    admin: admin(),
  };
}

function steps({ store }: ApiContext, query: URLSearchParams) {
  const filter = { spec: query.get('spec') ?? '', agent: query.get('agent') ?? '', outcome: query.get('outcome') ?? '', run: query.get('run') ?? '' };
  const entries = store.steps();
  const view = buildStepsView(entries, filter, whole(query.get('count'), STEPS_PAGE));
  return { ...view, rows: view.rows.map((row) => ({ ...row, spec: free(row.spec) })), options: stepsOptions(entries, filter.run) };
}

function insightsArea({ store }: ApiContext, query: URLSearchParams) {
  const period = PERIODS.find((p) => p.value === query.get('period'))?.value ?? DEFAULT_PERIOD;
  const now = Date.now();
  const result = insights(store.steps(), { since: periodSince(period, now), now });
  const sections = result.empty ? [] : insightsSections(result, (issue) => store.specByIssue(issue)?.title);
  // What "Show steps" of a line sets in the Steps tab: the agent of a "Per agent" line, the outcome of a "What went
  // wrong" line (as `insightsData` of the app surface); null for a line without the button.
  const focus = (section: number, line: number) => {
    const agent = section === 1 && !result.empty ? result.perAgent[line]?.agent : undefined;
    const outcome = section === 3 && !result.empty ? result.wrong[line]?.outcome : undefined;
    return agent || outcome ? { agent: agent ?? '', outcome: outcome ?? '' } : null;
  };
  return {
    period,
    // The choices of the period picker.
    periods: PERIODS.map((p) => ({ value: p.value, label: p.label })),
    empty: result.empty ? INSIGHTS_EMPTY : '',
    sections: sections.map((section, at) => ({
      title: section.title,
      lines: section.lines,
      focus: section.lines.map((_line, line) => focus(at, line)),
      links: section.links.map((link) => ({ id: link.id, text: free(link.text) })),
      charts: section.charts,
    })),
  };
}

function activity({ store }: ApiContext, query: URLSearchParams) {
  const agent = query.get('agent') || undefined;
  const found = filterActivity(store.activity(), { text: query.get('text') ?? '', agent });
  const shown = found.slice(0, whole(query.get('shown'), ACTIVITY_PAGE));
  return {
    entries: shown.map((entry) => ({ time: entry.time, agent: entry.agent, message: free(entry.message), traceId: entry.traceId ?? null, origin: originSuffix(entry) })),
    total: found.length,
    // The line under the list: "60 of 187 lines".
    count: formatCount(shown.length, found.length),
    agents: agentNames(store.activity()),
    // What "Copy into <agent>" saves; an item that says `redacted` must not be saved.
    differs: store.agents().flatMap((one) =>
      one.langfusePrompt
        ? [{ name: one.name, version: one.langfusePrompt.version, description: free(one.description), tools: [...one.tools], instructions: free(one.langfusePrompt.text) }]
        : [],
    ),
  };
}

/** The list of the Markdown files, or one of them with `?path=`; what may be read is decided in core/files.ts. */
function files({ store }: ApiContext, query: URLSearchParams) {
  const path = query.get('path');
  try {
    if (path === null) {
      const list = listMarkdownFiles(store.projectDir);
      return { files: list, empty: list.length === 0 ? NO_FILES : '' };
    }
    return { path, content: free(readMarkdownFile(store.projectDir, path)) };
  } catch (error) {
    if (!(error instanceof FileProblem)) throw error;
    throw new ApiRefusal(error.message === FILE_MISSING ? 404 : 403, error.message);
  }
}

function dependencies({ store }: ApiContext) {
  const graph = graphData(store) as unknown as { nodes: Array<Record<string, unknown>>; edges: unknown[] };
  return { nodes: graph.nodes.map((node) => ({ ...node, title: free(node.title) })), edges: graph.edges, empty: GRAPH_EMPTY };
}

/**
 * The chat. `?spec=` names the spec that is open in the asking window: `about` is then what its next message is sent
 * with. `?window=` names that window, which may have removed its own chip. A screen of an answer is not held here, only
 * that there was one (`hadScreen`).
 */
function chat({ store, dashboard }: ApiContext, query: URLSearchParams) {
  const first = store.flow.columns[0]?.title ?? 'Backlog';
  const run = store.chatRun;
  return {
    current: store.currentChat ?? null,
    messages: store.chatMessages().map((message, index) => ({
      index,
      role: message.role,
      time: message.time,
      text: free(message.text),
      about: free(message.about?.label ?? ''),
      read: free([...(message.read ?? [])]),
      failed: message.failed === true,
      hadScreen: message.screen !== undefined,
      opened: message.opened ? { id: message.opened.id, name: free(message.opened.name) } : null,
      proposals: (message.proposals ?? []).map((proposal, at) => ({
        proposal: at,
        title: free(proposal.title),
        body: free(proposal.body),
        state: proposal.state,
        apply: proposal.operation ? 'Apply' : `Add to ${first}`,
        card: proposal.card ?? null,
        result: free(proposal.result ?? ''),
        link: proposal.link ? { kind: proposal.link.kind, id: proposal.link.id ?? null } : null,
      })),
    })),
    busy: store.chatBusy,
    run: run ? { state: run.state, step: run.state === 'running' ? free(run.step) : '', reason: run.state === 'failed' ? free(run.reason) : '' } : null,
    queued: free([...store.chatQueue]),
    history: store.chatList().map((one) => ({ id: one.id, time: one.time, first: free(one.first) })),
    suggestions: [...CHAT_SUGGESTIONS],
    // The suggestion that fills the field with `fill` instead of sending.
    idea: { text: CHAT_IDEA.text, fill: CHAT_IDEA.fill },
    // Without a dashboard, as where the area is read on its own, there is no context and no saved screen.
    about: free(dashboard?.chatContextLabel(query.get('spec') ?? '', query.get('window') ?? '') ?? ''),
    savedScreens: (dashboard?.screenSuggestions() ?? []).map((screen) => ({ id: screen.id, label: free(screen.label) })),
  };
}

const runFields = (run: RunRecord) => ({
  id: run.id,
  status: run.status,
  startedAt: run.startedAt,
  endedAt: run.endedAt ?? null,
  limits: { maxSpecs: run.limits?.maxSpecs, maxRounds: run.limits?.maxRounds, maxParallelBuilds: run.limits?.maxParallelBuilds },
  current: run.current ?? null,
  specs: [...run.specs],
  steps: run.steps.map((step) => ({ time: step.time, spec: step.spec ?? null, message: step.message, commands: [...(step.commands ?? [])] })),
  use: { agentRuns: run.use?.agentRuns, seconds: run.use?.seconds, modelRuns: run.use?.modelRuns ?? 0 },
  stopReason: run.stopReason ?? null,
  skipped: (run.skipped ?? []).map((skip) => ({ spec: skip.spec, issue: skip.issue ?? null, reason: skip.reason, waitsFor: [...(skip.waitsFor ?? [])] })),
  interrupted: run.interrupted === true,
});

/** The runs, newest first, as their files hold them now (another process may run one), and the report of one (`?report=<id>`, else the newest). */
function runs({ store }: ApiContext, query: URLSearchParams) {
  const ids = store.runIds();
  // A run whose file was deleted is gone, also when this process still holds it.
  const byId = new Map(store.runs().filter((run) => ids.includes(run.id)).map((run) => [run.id, run]));
  for (const id of ids) {
    const run = store.readRun(id);
    if (run) byId.set(run.id, run);
  }
  const all = [...byId.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const asked = query.get('report') === null ? all[0] : byId.get(query.get('report')!);
  const report = asked && runReportData(asked, store.steps(), store.allSpecs(), store.flow);
  return {
    summary: free(describeRun(all[0], store)),
    runs: all.map(runFields),
    // The picker of the report panel, and the report as the lines the panel shows.
    choices: free(all.slice(0, 10).map(runChoice)),
    lines: free(report ? reportText(report) : []),
    remote: store.remoteRuns().map((run) => ({ id: run.id, startedAt: run.startedAt, issue: run.issue })),
    report: report
      ? {
          ...report,
          merged: titled(report.merged),
          waiting: titled(report.waiting).map((item) => ({ ...item, reason: free(item.reason), questions: free(item.questions) })),
          inProgress: titled(report.inProgress),
          notStarted: titled(report.notStarted),
        }
      : null,
  };
}

function settings(context: ApiContext) {
  const { store, apiKeySet } = context;
  return {
    // Says `redacted` when the model must not be saved back.
    assistant: settingsFields(store, apiKeySet),
    providers: ASSISTANT_HARNESSES.map((id) => {
      const available = id !== 'anthropic-api' || apiKeySet;
      return { id, name: PROVIDER_NAMES[id], available, unavailable: available ? null : API_KEY_MISSING };
    }),
    current: context.settingsLine(),
    autoSync: context.autoSync(),
    project: store.flow.project?.number ?? null,
    info: context.info(),
    roles: context.roles(),
  };
}

/** The header and the status line. */
function header(context: ApiContext) {
  const { status, generating, pendingActions } = context.dashboard.headerData();
  const autoSync = context.autoSync();
  return {
    status: free(status),
    generating,
    pendingActions,
    info: context.info(),
    autoSync: { ...autoSync, label: autoSyncLabel(autoSync) },
    health: healthLabel(context.health().last?.checks),
  };
}

function health(context: ApiContext) {
  const state = context.health();
  return { running: state.running, ...healthData(state) };
}

/** The Langfuse panel; `open` is false until `langfuse.open` was sent, as after a restart. */
function langfuse(context: ApiContext) {
  const on = context.langfuseOn();
  const held = context.dashboard.langfusePanel();
  return {
    on,
    off: on ? '' : LANGFUSE_OFF,
    open: held !== undefined,
    outcomes: [...TRACE_OUTCOMES],
    ...(held ?? langfusePanelData(on, '')),
  };
}

/** The Traces section of the spec `?id=`, as `spec.traces` last read it; `read` is false before. */
function issueTraces({ store, dashboard }: ApiContext, query: URLSearchParams) {
  const id = query.get('id') ?? '';
  if (id && !store.getSpec(id)) throw new ApiRefusal(404, 'That spec no longer exists.');
  const held = dashboard.issueTraces(id);
  return { id, read: held !== undefined, state: '', rows: [], ...held };
}

/** The tree of the trace `?trace=`, as `spec.tree` last read it; `read` is false before, `missing` for no such trace. */
function traceTree({ dashboard }: ApiContext, query: URLSearchParams) {
  const trace = query.get('trace') ?? '';
  const held = dashboard.traceTree(trace);
  return {
    trace,
    read: held !== undefined,
    text: '',
    missing: false,
    expanded: [],
    ...held,
    // What a trace holds is free text.
    nodes: free(held?.nodes ?? []),
    ...(held?.view ? { view: free(held.view) } : {}),
  };
}

export const AREAS: readonly Area[] = [
  { name: 'board', stored: ['specs', 'flow.json', 'agents', 'meta.json', 'runs', 'runs-remote.json', ...USAGE], memory: ['specs', 'flow', 'agents', 'settings', 'runs', 'steps', 'progress'], read: board },
  { name: 'spec', stored: ['specs', 'comments', 'flow.json', 'agents', 'meta.json', 'bus', ...USAGE], memory: ['specs', 'flow', 'agents', 'steps', 'progress'], read: spec },
  { name: 'flow', stored: ['flow.json', 'agents', 'meta.json'], memory: ['flow', 'agents'], read: flow },
  { name: 'budgets', stored: ['flow.json'], memory: ['flow'], read: budgets },
  { name: 'checks', stored: ['flow.json'], memory: ['flow'], read: checks },
  { name: 'guardrails', stored: ['flow.json'], memory: ['flow'], read: guardrails },
  { name: 'agents', stored: ['agents', 'meta.json'], memory: ['agents'], read: agents },
  { name: 'steps', stored: ['specs', 'steps-posted.jsonl', ...LEDGER], memory: ['steps', 'specs'], read: steps },
  { name: 'insights', stored: ['specs', ...LEDGER], memory: ['steps', 'specs'], read: insightsArea },
  { name: 'activity', stored: ['activity.jsonl', 'agents'], memory: ['log', 'agents'], read: activity },
  // The specs and agents are Markdown files of `.agent-mut/`, which the Files list holds too.
  { name: 'files', stored: ['agents', 'specs'], markdown: true, memory: ['agents', 'specs'], read: files },
  { name: 'dependencies', stored: ['specs', 'flow.json'], memory: ['specs', 'flow'], read: dependencies },
  // A proposal's button names the first column of the flow, `about` a spec, and the saved screens are offered. The tab
  // and the removed chip are held by this process only; the dashboard tells the stream of them (`panelListener`).
  { name: 'chat', stored: ['chats', 'meta.json', 'flow.json', 'specs', 'views'], memory: ['chat', 'flow', 'specs'], read: chat },
  { name: 'runs', stored: ['runs', 'runs-remote.json', 'runs-posted.jsonl', 'specs', 'flow.json', ...LEDGER], memory: ['runs', 'specs', 'steps', 'flow'], read: runs },
  { name: 'settings', stored: ['meta.json', 'flow.json'], memory: ['settings', 'assistant'], read: settings },
  // The next areas also hold what only this process knows; the dashboard tells the stream of it (`panelListener`).
  { name: 'header', stored: ['meta.json'], memory: ['settings', 'assistant'], read: header },
  { name: 'health', stored: [], memory: [], read: health },
  { name: 'langfuse', stored: [], memory: [], read: langfuse },
  { name: 'issueTraces', stored: ['specs'], memory: ['specs'], read: issueTraces },
  { name: 'traceTree', stored: [], memory: [], read: traceTree },
];
