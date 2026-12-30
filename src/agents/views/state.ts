// The state of the views that the JSON API (`src/api/areas.ts`) and the Markdown writer (`src/markdown/`) both show, so
// that the browser and the Markdown view cannot drift. Plain functions of what they read, field by field. Nothing here
// is redacted: the areas wrap the free text themselves.

import { ACTIVITY_PAGE, agentNames, filterActivity, formatCount, originSuffix } from '../../core/activity.ts';
import { DONE_MODES } from '../../core/doneFilter.ts';
import type { DoneMode } from '../../core/doneFilter.ts';
import { listMarkdownFiles, readMarkdownFile } from '../../core/files.ts';
import { DEFAULT_FLOW_ID, isActiveColumn } from '../../core/flow.ts';
import { agentData, flowData } from './data.ts';
import { reportText, runChoice, runReportData } from '../run-report.ts';
import type { ChatProposal, RunRecord } from '../../core/store.ts';
import { insights } from '../../core/insights.ts';
import { iterationStatus } from '../../core/iteration.ts';
import { questionsToAnswer } from '../../core/questions.ts';
import type { Spec, Store } from '../../core/store.ts';
import { describeRun } from '../run.ts';
import { DEFAULT_DEP_PICKER, archivedData, boardData, conflictData, countData, damagedData, dependencyView, editorData, historyData } from './data.ts';
import type { DepPicker, DependencyView } from './data.ts';
import { INSIGHTS_EMPTY, PERIODS, insightsSections, periodSince } from './insights.ts';
import type { Period } from './insights.ts';

/** What the Files tab says when the project has no Markdown file. */
export const NO_FILES = 'This project has no Markdown files.';

export type CardState = { id: string; title: string; ref: string; pr: string; claim: string; state: string; tone: string; progress: string };
export type ArchivedState = { id: string; title: string; ref: string; state: string; tone: string };

export function archivedState(store: Store): ArchivedState[] {
  return (archivedData(store) as ArchivedState[]).map((spec) => ({ id: spec.id, title: spec.title, ref: spec.ref, state: spec.state, tone: spec.tone }));
}

/** What is switched off: the columns by title and the agents by name. */
export type SwitchedOff = { columns: string[]; agents: string[] };

/** Undefined when nothing is switched off. A first or closing column that is only stored as off counts as active. */
export function switchedOff(store: Store): SwitchedOff | undefined {
  const columns = store.flow.columns.filter((column) => !isActiveColumn(store.flow, column)).map((column) => column.title);
  const agents = store.agents().filter((agent) => agent.active === false).map((agent) => agent.name);
  return columns.length > 0 || agents.length > 0 ? { columns, agents } : undefined;
}

/** The line of `status` and `render` that names what is switched off. */
export function switchedOffText({ columns, agents }: SwitchedOff): string {
  const named = (what: string, names: string[]): string => (names.length > 0 ? `${what}: ${names.join(', ')}` : '');
  return `Switched off — ${[named('columns', columns), named('agents', agents)].filter(Boolean).join('; ')}`;
}

/** The titles of the columns a session works; undefined when there is none. */
export function sessionColumns(store: Store): string[] | undefined {
  const titles = store.flow.columns.filter((column) => store.sessionColumn(column.id)).map((column) => column.title);
  return titles.length > 0 ? titles : undefined;
}

/** The line of `status` and `render` that names the session columns. */
export const sessionColumnsText = (titles: string[]): string => `Worked by a session — columns: ${titles.join(', ')}`;

/** The id of the active flow as `status`, `render` and the Board name it; undefined for the default one. */
export function namedFlow(store: Store): string | undefined {
  const id = store.activeFlowId();
  return id === DEFAULT_FLOW_ID ? undefined : id;
}

/** The Board, with the closing column(s) filtered by `mode` as of `now`. */
export function boardState(store: Store, mode: DoneMode, now: number) {
  const cards = boardData(store, mode, now) as Record<string, CardState[]>;
  const counts = countData(store, mode, now) as Record<string, string>;
  const specs = store.specs();
  const off = switchedOff(store);
  const sessions = sessionColumns(store);
  const flow = namedFlow(store);
  return {
    done: mode,
    // Only there when it is not the default one.
    ...(flow ? { flow } : {}),
    // Only there when something is switched off, as the `off` of a column is.
    ...(off ? { switchedOff: off } : {}),
    ...(sessions ? { sessionColumns: sessions } : {}),
    // The choices of the filter of the closing column, which is offered when a column closes.
    doneModes: DONE_MODES.map((m) => ({ value: m.value, label: m.label })),
    columns: store.flow.columns.map((column) => ({
      id: column.id,
      title: column.title,
      agent: column.agent ?? '',
      wipLimit: column.wipLimit ?? null,
      closes: column.closes === true,
      ...(isActiveColumn(store.flow, column) ? {} : { off: true as const }),
      count: counts[column.id] ?? '',
      total: specs.filter((spec) => spec.column === column.id).length,
      cards: cards[column.id]!.map((card) => ({
        id: card.id,
        title: card.title,
        ref: card.ref,
        pr: card.pr,
        claim: card.claim,
        state: card.state,
        tone: card.tone,
        progress: card.progress,
      })),
    })),
    archived: archivedState(store),
    iteration: { open: store.iteration !== undefined, status: iterationStatus(store) },
    run: describeRun(store.runs().at(-1), store),
  };
}

export type BoardState = ReturnType<typeof boardState>;

/** The Activity tab: the lines that hold `text` (and are of `agent`), newest first, the first `shown` of them. */
export function activityState(store: Store, { text, agent, shown = ACTIVITY_PAGE }: { text: string; agent?: string | undefined; shown?: number }) {
  const found = filterActivity(store.activity(), { text, agent });
  const entries = found.slice(0, shown);
  return {
    entries: entries.map((entry) => ({ time: entry.time, agent: entry.agent, message: entry.message, traceId: entry.traceId ?? null, origin: originSuffix(entry) })),
    total: found.length,
    // The line under the list: "60 of 187 lines".
    count: formatCount(entries.length, found.length),
    agents: agentNames(store.activity()),
    // What "Copy into <agent>" saves.
    differs: store.agents().flatMap((one) =>
      one.langfusePrompt
        ? [{ name: one.name, version: one.langfusePrompt.version, description: one.description, tools: [...one.tools], instructions: one.langfusePrompt.text }]
        : [],
    ),
  };
}

export type ActivityState = ReturnType<typeof activityState>;

/** The Insights tab for `period`, ending at `now`. */
export function insightsState(store: Store, period: Period, now: number) {
  const result = insights(store.steps(), { since: periodSince(period, now), now });
  const sections = result.empty ? [] : insightsSections(result, (issue) => store.specByIssue(issue)?.title);
  // What "Show steps" of a line sets in the Steps tab: the agent of a "Per agent" line, the outcome of a "What went
  // wrong" line (as `insightsData` has it); null for a line without the button.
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
      links: section.links.map((link) => ({ id: link.id, text: link.text })),
      charts: section.charts,
    })),
  };
}

export type InsightsState = ReturnType<typeof insightsState>;

/** The list of the Markdown files; throws `FileProblem` when it cannot be read. */
export function filesState(store: Store) {
  const files = listMarkdownFiles(store.projectDir);
  return { files, empty: files.length === 0 ? NO_FILES : '' };
}

/** One Markdown file with its text; throws `FileProblem` when it may not or cannot be read. */
export function fileState(store: Store, path: string) {
  return { path, content: readMarkdownFile(store.projectDir, path) };
}

/** The agents that the Flow tab offers for a column; a critic can also be one of its critics. */
export const agentChoices = (store: Store): Array<{ name: string; critic: boolean }> => store.agents().map((agent) => ({ name: agent.name, critic: agent.role === 'critic' }));

export type FlowColumnState = { id: string; title: string; agentSel: string[]; criticSel: string[]; criticRoundsText: string; wip: string; closes: boolean; upOff: string; downOff: string };
export type FlowRuleState = { id: string; title: string; restrict: boolean; targets: string[]; criteria: boolean };

/** The Flow tab: the columns, what their pickers offer, the checks as their fields hold them and the rules. */
export function flowState(store: Store) {
  const data = flowData(store) as unknown as {
    columns: FlowColumnState[];
    rules: FlowRuleState[];
    checks: { install: string; commands: string; timeoutSeconds: string; summary: string };
  };
  return { columns: data.columns, rules: data.rules, checks: data.checks, agents: agentChoices(store) };
}

export type FlowState = ReturnType<typeof flowState>;

export type AgentRowState = { name: string; description: string; tools: string; harness: string; state: string; instructions: string };

/** The rows of the Agents tab. */
export const agentsState = (store: Store): AgentRowState[] => agentData(store) as unknown as AgentRowState[];

/** The report panel of `run`: the runs its picker offers (the newest `count`) and the report's lines. */
export function runReportState(store: Store, run: RunRecord, count: number) {
  return {
    id: run.id,
    runs: store.latestRuns(count).map(runChoice),
    lines: reportText(runReportData(run, store.steps(), store.allSpecs(), store.flow)),
  };
}

export type RunReportState = ReturnType<typeof runReportState>;

/** The line under the last message of the chat panel while the chat answers. */
export const CHAT_ANSWERING = 'agent-mut is answering…';
/** The mark of a stopped answer in the chat panel and in text. */
export const CHAT_STOPPED_MARK = 'Stopped';
/** What an empty conversation offers to ask; each is sent as it is. */
export const CHAT_SUGGESTIONS = ['What is blocked, and why?', 'What happened in the last run?', 'What should I look at next?', 'What did the last run cost?', 'Show the specs in Review as a table'];
/** The last suggestion of an empty conversation: it fills the field with `fill` instead of sending. */
export const CHAT_IDEA = { text: 'I have an idea…', fill: 'I have an idea: ' };

/** A time as the activity log shows it: `14:03:12`. */
export const clockTime =(time: string): string => new Date(time).toLocaleTimeString('en-GB');

/** The button that takes an open proposal; `first` is the title of the flow's first column. */
export const applyLabel = (proposal: ChatProposal, first: string): string => (proposal.operation ? 'Apply' : `Add to ${first}`);

export type ChatHistoryState = {
  rows: Array<{ id: string; label: string; delete: Array<{ id: string }>; confirm: Array<{ id: string; text: string }> }>;
  empty: string;
};

/** What the chat panel shows that only the running process knows; a command without a workspace has none of it. */
export interface HeldChat {
  /** The label of what the next message is about. */
  context?: string | undefined;
  history?: ChatHistoryState | undefined;
}

/**
 * The conversation as the chat panel shows it: who wrote each message and when, its text as `plain` (the user's)
 * or `markdown` (the answer) with the other one empty, `read` ("Read: spec #92, …" or empty), the proposals of an
 * answer, the answering line, and the suggestions while it is empty. A message and a proposal are named by their
 * index in the stored conversation, as `chat.accept` and `chat.dismiss` look them up.
 */
export function chatPanelState(store: Store, held: HeldChat = {}) {
  const messages = store.chatMessages();
  const first = store.flow.columns[0]?.title ?? 'Backlog';
  const run = store.chatRun;
  return {
    messages: messages.map((m, index) => {
      const user = m.role === 'user';
      const read = m.read && m.read.length > 0 ? `Read: ${m.read.join(', ')}` : '';
      const proposals = (m.proposals ?? []).map((p, at) => ({
        title: p.title,
        body: p.body,
        open: p.state === 'open' ? [{ message: index, proposal: at, add: applyLabel(p, first) }] : [],
        added:
          p.state === 'added' && p.card
            ? [{ label: `Added as ${p.card}`, id: p.card }]
            : p.state === 'applied' && p.link?.kind === 'spec' && p.link.id
              ? [{ label: `Open ${p.link.id}`, id: p.link.id }]
              : [],
        agentLink: p.state === 'applied' && p.link?.kind === 'agent' && p.link.id ? [{ label: `Open the agent ${p.link.id}`, name: p.link.id }] : [],
        state: p.state === 'dismissed' ? 'Dismissed' : p.state === 'applied' ? (p.result ?? 'Applied') : '',
      }));
      return { author: user ? 'You' : 'agent-mut', time: clockTime(m.time), plain: user ? m.text : '', markdown: user ? '' : m.text, about: m.about?.label ?? '', read, proposals };
    }),
    // The chip of what the next message is about; empty when it was removed or nothing is known.
    context: held.context ? [{ label: held.context }] : [],
    history: held.history ?? { rows: [], empty: '' },
    // The live step line (a chat that answers without a run, from outside, keeps the general caption), Stop while it
    // runs, the notice of a stopped answer, and Try again after a failed one, whose failure message is its answer in
    // the conversation. All read the store's run.
    answering: run?.state === 'running' ? `${run.step}…` : store.chatBusy && !run ? CHAT_ANSWERING : '',
    stop: run?.state === 'running' ? [{ label: 'Stop' }] : [],
    notice: run?.state === 'stopped' ? CHAT_STOPPED_MARK : '',
    retry: run?.state === 'failed' && !store.chatBusy ? [{ label: 'Try again' }] : [],
    // The messages that wait for the answer, one line each; the user's own text, shown as plain text.
    queued: store.chatQueue.map((text) => `Queued: ${text.length > 80 ? `${text.slice(0, 79)}…` : text}`.replace(/\s+/g, ' ')).join('\n'),
    suggestions: messages.length === 0 ? CHAT_SUGGESTIONS.map((text) => ({ text })) : [],
    ideas: messages.length === 0 ? [CHAT_IDEA] : [],
  };
}

export type ChatPanelState = ReturnType<typeof chatPanelState>;

/** What a spec waits for a person for: the reason, who asked and the questions; null when it does not wait. */
export function humanNeededState(spec: Spec) {
  if (spec.humanNeeded === undefined) return null;
  const asked = spec.humanQuestions;
  return { reason: spec.humanNeeded, askedBy: asked?.askedBy ?? null, askedAt: asked?.askedAt ?? null, questions: questionsToAnswer(asked) };
}

/** One step of the History section, as the Spec panel and the answer form draw it. */
export type StepRowState = { time: string; agent: string; column: string; outcome: string; duration: string; calls: string; tokens: string; cost: string; reason: string; trace: string; open: string };
export type HistoryState = { totals: string; since: string; empty: string; rows: StepRowState[]; last: StepRowState[] };

/** The rows of a spec's Traces section as Langfuse was last read, with the line above them and the note under them. */
export type TracesState = {
  state: string;
  rows: Array<{ traceId: string; time: string; step: string; outcome: string; duration: string; cost?: string; open: string }>;
  costs?: string;
};

/** What the Spec panel holds besides what is stored; all of it is empty for a spec that nothing has open. */
export interface HeldSpec {
  traceLink?: ((spec: Spec) => string | undefined) | undefined;
  traceUrl?: ((traceId: string) => string) | undefined;
  picker?: DepPicker | undefined;
  /** The dependencies as selected and not saved yet; without it, the saved ones. */
  selected?: string[] | undefined;
  /** Whether this process holds a claim on the spec. */
  claimed?: boolean | undefined;
  /** Present only where the Traces section is offered. */
  traces?: TracesState | undefined;
  /** Why "Keep mine" or "Take theirs" was refused. */
  conflictNote?: string | undefined;
}

/** The Spec panel of one spec. */
export function specState(store: Store, spec: Spec, held: HeldSpec = {}) {
  const picker = held.picker ?? DEFAULT_DEP_PICKER;
  const editor = editorData(store, spec, held.traceLink, picker) as unknown as {
    info: string;
    progress: string;
    traces: string;
    conflict: ReturnType<typeof conflictData>;
    damaged: ReturnType<typeof damagedData>;
    deps: DependencyView;
    commentsInfo: string;
    comments: Array<{ header: string; body: string }>;
  };
  return {
    id: spec.id,
    title: spec.title,
    body: spec.body,
    column: spec.column,
    columns: store.flow.columns.map((column) => ({ id: column.id, title: column.title })),
    canRun: store.flow.columns.some((column) => column.agent),
    canRelease: held.claimed === true,
    info: editor.info,
    progress: editor.progress,
    traceLine: editor.traces,
    conflict: editor.conflict,
    damaged: editor.damaged,
    conflictNote: held.conflictNote ?? '',
    picker,
    deps: held.selected ? dependencyView(store, spec.id, held.selected, picker) : editor.deps,
    commentsInfo: editor.commentsInfo,
    comments: editor.comments,
    traces: held.traces,
    history: historyData(store, spec.id, held.traceUrl) as unknown as HistoryState,
  };
}

export type SpecState = ReturnType<typeof specState>;

/** The answer form of a spec that waits for a person. */
export function answerState(store: Store, spec: Spec, traceUrl?: (traceId: string) => string) {
  const waiting = humanNeededState(spec);
  return {
    id: spec.id,
    title: spec.title,
    column: store.flow.columns.find((column) => column.id === spec.column)?.title ?? spec.column,
    reason: waiting?.reason ?? '',
    askedBy: waiting?.askedBy ?? null,
    askedAt: waiting?.askedAt ?? null,
    questions: waiting?.questions ?? [],
    // What the agent did before it asked: the newest step, none without one.
    last: (historyData(store, spec.id, traceUrl) as unknown as HistoryState).last,
  };
}

export type AnswerState = ReturnType<typeof answerState>;
