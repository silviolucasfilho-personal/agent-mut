// Local state, kept under `.agent-mut/` in the project. Nothing here is shared
// through git: the sync agent shares it through GitHub issues.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { harnessById, harnessSetting } from '../agents/harness.ts';
import { readMark, readSeen } from './conflict.ts';
import type { Mark, Seen } from './conflict.ts';
import { BLOCK_FIELDS } from '../github/block-merge.ts';
import type { BlockBase } from '../github/block-merge.ts';
import { readBlockFields } from '../github/spec-block.ts';
import { defaultFlow, definitionOf, fallbackColumn, isSessionColumn, normalizeFlow, readFlows, switchedOffRefusal } from './flow.ts';
import { Refusal } from './refusal.ts';
import type { Flow, Flows } from './flow.ts';
import { parseActivity } from './activity.ts';
import { LEDGER_FILE, REMOTE_FILE, appendLedgerLine, mergeSteps, readLedgerFile, recordIds } from './ledger.ts';
import type { LedgerEntry, Recorded, RemoteSteps, UsageEntry } from './ledger.ts';
import { CARRY_FILE, OPEN_DIR, carryFrom, openFile, takeInterrupted, usageOf } from './usage.ts';
import type { Carry, OpenStep } from './usage.ts';
import type { Limits } from './budget.ts';
import { readStoredQuestions } from './questions.ts';
import type { HumanQuestions } from './questions.ts';
import { dependencyEntries } from './select.ts';
import type { Progress } from './progress.ts';

/** The interface hears of a spec's progress at most once in this many ms; the last report of the interval is sent at its end. */
export const PROGRESS_INTERVAL_MS = 1000;

/** A pull request linked to a spec's issue, as the last sync saw it. Read-only in agent-mut. */
export interface LinkedPullRequest {
  number: number;
  url: string;
  open: boolean;
}

export interface Spec {
  id: string;
  title: string;
  body: string;
  column: string;
  issue?: number;
  url?: string;
  /** Changed locally since the last sync. */
  dirty: boolean;
  updatedAt: string;
  /** The issue's updatedAt when it was last pulled. */
  remoteUpdatedAt?: string;
  /** Comments from agents, posted to the issue on the next sync. */
  pendingComments: string[];
  /** Why the spec waits for a person ("human needed"); undefined when it does not. */
  humanNeeded?: string;
  /** The questions behind the mark, when an agent asked some. Cleared with the mark. */
  humanQuestions?: HumanQuestions;
  /** Pull requests that close the issue, pulled by sync. */
  pullRequests?: LinkedPullRequest[];
  /** The logins assigned to the issue: who has claimed the spec. Pulled by sync; undefined when nobody. */
  assignees?: string[];
  /** Archived: the issue is closed as "not planned" and the card is off the board. */
  archived?: boolean;
  /** The specs this one depends on, as `#N`, or `sN` while the target has no issue; undefined when none. */
  dependencies?: string[];
  /** How many steps of the spec were traced on this machine: the `n` of their trace-id seeds. Never shared. */
  traceCount?: number;
  /** When the spec entered a closing column (ISO 8601); undefined for specs that were done before it was recorded. */
  completedAt?: string;
  /** The title and body as of the last pull or push; undefined before the first sync of an upgraded or rebuilt cache. */
  seen?: Seen;
  /** The column, archived state and human-needed mark as of the last pull or push, so that a move on GitHub is told from a move here. */
  seenRest?: string;
  /** The column the Status of the spec's project item stood for at the last sync, and which item of which project. */
  seenStatus?: { project: number; item: string; column: string };
  /** The mark "conflict": the issue's title and body, which differ from the local ones; undefined when there is none. */
  theirs?: Mark;
  /** The fields of the issue's hidden block as of the last pull or push; undefined before the first. */
  seenBlock?: BlockBase;
  /** The mark "damaged block": a hash of the content of the issue's block that cannot be read. */
  damaged?: string;
  /** A person saved a block field while the block was damaged: the next sync writes a fresh one. */
  replaceBlock?: boolean;
  /** How many times the spec was marked "conflict", so that an agent that started before a mark is told. */
  conflicts?: number;
  /** How many times "Take theirs" replaced the local text, so that an open editor keeps what was typed meanwhile. */
  taken?: number;
}

/** A comment of a spec's GitHub issue, pulled by sync. Read-only in agent-mut; `id` is the GitHub comment id. */
export interface SpecComment {
  id: number;
  author: string;
  /** Written by an agent rather than a person. */
  agent: boolean;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface RunLimits {
  /** At most this many specs are started in one run. */
  maxSpecs: number;
  /** At most this many build-and-review rounds per spec. */
  maxRounds: number;
  /** At most this many specs are worked on at the same time, each in a worktree of its own. */
  maxParallelBuilds: number;
}

export interface RunStep {
  time: string;
  spec?: string;
  message: string;
  /** What agent-mut ran for this step, e.g. `git push`. */
  commands?: string[];
}

/** A spec a run left alone, and why; `waitsFor` lists what a `dependency` skip waits for (spec ids, or `#<issue>` off the board). */
export interface RunSkip {
  spec: string;
  issue?: number;
  reason: 'marked' | 'claimed' | 'leased' | 'dependency';
  waitsFor?: string[];
}

/** One autonomous run, kept in `.agent-mut/runs/<id>.json`. */
export interface RunRecord {
  id: string;
  status: 'running' | 'finished' | 'stopped';
  startedAt: string;
  endedAt?: string;
  limits: RunLimits;
  /** The spec being worked on right now. */
  current?: string;
  /** The specs this run started, in order. */
  specs: string[];
  steps: RunStep[];
  use: { agentRuns: number; seconds: number; /** Absent in records written before budgets. */ modelRuns?: number };
  /** Why the run ended. */
  stopReason?: string;
  /** The specs the run left alone, one entry per spec with the newest reason. Absent in records written before the run report. */
  skipped?: RunSkip[];
  /** The run is to be posted as an issue. A record without it is old history, which is never posted on its own. */
  outbox?: true;
  /** The host and process that ran it, so that a later start on the host can tell that it died. */
  host?: string;
  pid?: number;
  /** The process of the run ended before the run did. */
  interrupted?: true;
}

/** The open run issues as last read from GitHub: `.agent-mut/runs-remote.json`. */
export interface RemoteRuns {
  /** The repository they were read from. */
  repo?: string;
  runs: Array<{ id: string; host: string; startedAt: string; issue: number }>;
}

const REMOTE_RUNS_FILE = 'runs-remote.json';
/** The flows beside the active one, which stays in `flow.json`. */
const FLOWS_FILE = 'flows.json';

/** What the agents of one spec have used so far; it is compared with the spec budget. */
export interface SpecUsage {
  modelRuns: number;
  attempts: number;
  seconds: number;
  /** The limit that stopped the spec, e.g. "spec: attempts 3/3". */
  stoppedBy?: string;
}

/**
 * What an agent may do beyond rewriting a spec. Tools are shared with the agent
 * through its issue: `read` reads the repository, `edit` changes files in it,
 * `publish` lets agent-mut push the agent's branch and open a pull request, `traces` gives an agent on the
 * Anthropic API two read-only tools over the Langfuse traces (`list_traces`, `get_trace`).
 */
export type Tool = 'read' | 'edit' | 'run' | 'publish' | 'review' | 'merge' | 'traces';
export const TOOLS: Tool[] = ['read', 'edit', 'run', 'publish', 'review', 'merge', 'traces'];

/**
 * A valid tool list from untrusted input. Changing files, reviewing or reading traces needs reading (the tools
 * of a model only exist in the working loop over a checkout); merging needs a review.
 * `run` means agent-mut runs the project's checks on the agent's change before it publishes; it needs `edit`.
 */
export function normalizeTools(input: unknown): Tool[] {
  const asked = new Set(Array.isArray(input) ? input : []);
  if (asked.has('run')) asked.add('edit');
  if (asked.has('merge')) asked.add('review');
  if (asked.has('edit') || asked.has('review') || asked.has('traces')) asked.add('read');
  return TOOLS.filter((tool) => asked.has(tool));
}

export interface AgentDef {
  name: string;
  description: string;
  instructions: string;
  tools: Tool[];
  /** `critic` marks an agent that criticizes the output of a step; it may only read. Absent for every other agent. */
  role?: 'critic';
  /**
   * agent-mut never starts the agent: a harness session takes its column's steps. It may name any harness, and is
   * neither a critic nor a reviewer. Absent for every other agent.
   */
  external?: true;
  /** `false` marks an agent that is switched off; it keeps its instructions and settings. Absent means active. */
  active?: false;
  /** The coding harness the agent runs on: an id of `agents/harness.ts`. Undefined means Claude Code. */
  harness?: string;
  /** The harnesses tried after `harness`, in order, when it is not available. Absent for an agent with one harness. */
  fallbacks?: string[];
  /** The model, passed to the harness as it is. Undefined means the harness's own default. */
  model?: string;
  /**
   * The screen of an earlier version. None is shown or made any more, and it is not read or checked: what a definition
   * holds is kept and shared as it is, so that no agent is edited.
   */
  interface?: unknown[];
  /** The hash of the instructions last copied to Langfuse; shared in the agent's issue, not a setting of the agent. */
  langfuseHash?: string;
  /** `langfuseHash` as this machine last saw it in the issue: tells a newer local hash from a newer one of the issue. */
  langfuseShared?: string;
  /** A Langfuse prompt that differs from `instructions`, as last read on this machine: offered to be copied, never used. */
  langfusePrompt?: { version: number; hash: string; text: string };
  issue?: number;
  dirty: boolean;
}

export interface LogEntry {
  time: string;
  agent: string;
  message: string;
  /** The Langfuse trace id of the step the line is about; the message ends with it too. */
  traceId?: string;
  /** Where the change came from, when not the web app. */
  origin?: Origin;
}

/** `cli` is a command of the command line; `mcp:<harness>` a harness that came over MCP. */
export type Origin = 'cli' | `mcp:${string}`;

export type ChangeKind = 'flow' | 'specs' | 'agents' | 'log' | 'settings' | 'runs' | 'assistant' | 'chat' | 'steps';

/**
 * The state of the chat's current answer (in memory only): `running` with the step it is at, `stopped` by the user, or
 * `failed` with a one-line reason. `text` is the request, kept so that Try again resends it unchanged. A finished answer has none.
 */
export type ChatRun = { state: 'running'; step: string; text: string } | { state: 'stopped'; text: string } | { state: 'failed'; reason: string; text: string };

/** One message of a chat conversation, kept in `.agent-mut/chats/<id>.json`. `time` is ISO 8601 UTC. */
export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  time: string;
  /** Of an answer: what the chat read for it, as short labels such as `spec #92`; absent when it read nothing. */
  read?: string[];
  /** Of an answer: the specs it proposed; absent when it proposed none. */
  proposals?: ChatProposal[];
  /** Of an answer stored by an earlier version: the screen it rendered. Only its text is shown now. */
  screen?: ChatScreen;
  /** Of an answer of an earlier version: the saved screen it opened. It is kept with the message and not shown. */
  opened?: { id: string; name: string };
  /** Of a user message: where the user was when it was sent; absent when the chip was removed or nothing was known. */
  about?: ChatAbout;
  /** Of a user message that an earlier version handed to the chat: Try again sends it to the model, whatever it says. */
  handed?: true;
  /** Of an answer: it is only a failure message, so Try again does not take it for the answer to the request. */
  failed?: true;
}

/** The context sent with a message: the active tab and, when one is open, the spec. `label` is the chip's text. */
export interface ChatAbout {
  tab?: string;
  spec?: { id: string; issue?: number; title: string };
  label: string;
}

/** One line of the History list: a stored conversation's id, its first message and when that was written. */
export interface ChatSummary {
  id: string;
  first: string;
  time: string;
}

/** A screen that an earlier version of the chat rendered: its button's title and its components, kept as they are. */
export interface ChatScreen {
  title: string;
  components: unknown[];
}

/**
 * A proposal of the chat: `open` until a person adds it (`added`, with the id of the new card) or dismisses it. A
 * proposal with an `operation` is a change of the workspace (flow, spec, agent): `title` is its one-line description,
 * and Apply runs it and sets `applied`, with `result` (what was done) and `link` (what to open: a spec id, an agent
 * name or the Flow tab).
 */
export interface ChatProposal {
  title: string;
  body: string;
  state: 'open' | 'added' | 'applied' | 'dismissed';
  card?: string;
  operation?: Record<string, unknown>;
  result?: string;
  link?: { kind: 'spec' | 'agent' | 'flow'; id?: string };
}

/** The id of a conversation started at `date`: its UTC time as `YYYYMMDD-HHMMSS`. */
export const chatIdOf = (date: Date): string => date.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');

/** A stored proposal, or undefined when it is not one; `card` only on an added one. */
const chatProposalOf = (raw: unknown): ChatProposal | undefined => {
  if (raw === null || typeof raw !== 'object') return undefined;
  const { title, body, state, card, operation, result, link } = raw as Record<string, unknown>;
  if (typeof title !== 'string' || typeof body !== 'string' || (state !== 'open' && state !== 'added' && state !== 'applied' && state !== 'dismissed')) return undefined;
  const op = operation !== null && typeof operation === 'object' && !Array.isArray(operation) ? (operation as Record<string, unknown>) : undefined;
  const l = link !== null && typeof link === 'object' ? (link as Record<string, unknown>) : undefined;
  const kept: ChatProposal['link'] =
    l && (l.kind === 'spec' || l.kind === 'agent' || l.kind === 'flow')
      ? { kind: l.kind as 'spec' | 'agent' | 'flow', ...(typeof l.id === 'string' ? { id: l.id } : {}) }
      : undefined;
  return {
    title,
    body,
    state,
    ...(state === 'added' && typeof card === 'string' ? { card } : {}),
    ...(op ? { operation: op } : {}),
    ...(state === 'applied' && typeof result === 'string' ? { result } : {}),
    ...(state === 'applied' && kept ? { link: kept } : {}),
  };
};

/** A stored screen, or undefined when it is not one: a title and a non-empty list of components. */
const chatScreenOf = (raw: unknown): ChatScreen | undefined => {
  if (raw === null || typeof raw !== 'object') return undefined;
  const { title, components } = raw as Record<string, unknown>;
  if (typeof title !== 'string' || !Array.isArray(components) || components.length === 0) return undefined;
  if (!components.every((c) => c !== null && typeof c === 'object' && !Array.isArray(c))) return undefined;
  return { title, components };
};

/** A stored context, or undefined when it is not one. */
const chatAboutOf = (raw: unknown): ChatAbout | undefined => {
  if (raw === null || typeof raw !== 'object') return undefined;
  const { tab, spec, label } = raw as Record<string, unknown>;
  if (typeof label !== 'string' || label === '') return undefined;
  const s = spec !== null && typeof spec === 'object' ? (spec as Record<string, unknown>) : undefined;
  const kept = s && typeof s.id === 'string' && typeof s.title === 'string' ? { id: s.id, title: s.title, ...(typeof s.issue === 'number' ? { issue: s.issue } : {}) } : undefined;
  return { label, ...(typeof tab === 'string' ? { tab } : {}), ...(kept ? { spec: kept } : {}) };
};

/** The message as it is kept: `read` and `proposals` only when they list something, `screen`, `opened` and `about` only when they are valid. */
const chatMessageOf = (m: ChatMessage): ChatMessage => {
  const read = Array.isArray(m.read) ? m.read.filter((label): label is string => typeof label === 'string') : [];
  const proposals = Array.isArray(m.proposals) ? m.proposals.map(chatProposalOf).filter((p): p is ChatProposal => p !== undefined) : [];
  const screen = chatScreenOf(m.screen);
  const opened = m.opened !== null && typeof m.opened === 'object' && typeof m.opened.id === 'string' && typeof m.opened.name === 'string' ? { id: m.opened.id, name: m.opened.name } : undefined;
  const about = chatAboutOf(m.about);
  return {
    role: m.role,
    text: m.text,
    time: m.time,
    ...(read.length > 0 ? { read } : {}),
    ...(proposals.length > 0 ? { proposals } : {}),
    ...(screen ? { screen } : {}),
    ...(opened ? { opened } : {}),
    ...(about ? { about } : {}),
    ...(m.handed === true ? { handed: true as const } : {}),
    ...(m.failed === true ? { failed: true as const } : {}),
  };
};

function readChat(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((m): m is ChatMessage => m !== null && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && typeof m.time === 'string')
    .map(chatMessageOf);
}

/** The providers of the calls that are not a column agent's step: the Ask box and agent drafts. */
export type AssistantHarness = 'claude' | 'anthropic-api';

/** The choice of this machine for those calls. Unset fields mean the default: the API with a key, else the CLI, and the provider's model. */
export interface AssistantSetting {
  harness?: AssistantHarness;
  model?: string;
}

function readAssistant(raw: unknown): AssistantSetting {
  if (raw === null || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  return {
    ...(r.harness === 'claude' || r.harness === 'anthropic-api' ? { harness: r.harness as AssistantHarness } : {}),
    ...(typeof r.model === 'string' && r.model.trim() ? { model: r.model.trim() } : {}),
  };
}

/** The iteration that is open in this workspace: work done outside the board. */
export interface OpenIteration {
  title: string;
  startedAt: string;
  /** The commit at the start; empty when the repository had none. */
  commit: string;
  branch: string;
  /** Absent when there is no GitHub repository: the iteration is in the activity log only. */
  issue?: number;
  url?: string;
}

interface Meta {
  repo?: string;
  flowIssue?: number;
  flowDirty: boolean;
  /** `flows.json` changed locally since the last sync. */
  flowsDirty?: true;
  /** The active flow id as last synced with the flows issue; a switch made here is told from it. */
  flowsBase?: string;
  /** A local `flow.json` was pushed, and the flows issue is not yet reconciled with the local active flow. */
  flowPushed?: true;
  /** Issues of agents that were deleted locally and must be closed on the next sync. */
  closeIssues: number[];
  /** Per agent name: the refused version of its issue and the local content at that time, as sync recorded it. */
  refusedAgents: Record<string, string>;
  nextSpec: number;
  /** Whether a running workspace syncs on its own. A choice of this machine; not shared. */
  autoSync: boolean;
  /** The provider of the Ask box and agent drafts. A choice of this machine; not shared. */
  assistant: AssistantSetting;
  /** The open iteration, if any. Kept on this machine so that a later process can end it. */
  iteration?: OpenIteration;
  /** The id of the current chat conversation, if any. Conversations are local; never shared. */
  currentChat?: string;
  /** The Status option id of each column, as last written to the project with this number: a renamed column keeps its option. */
  projectOptions?: { project: number; ids: Record<string, string> };
  /** The budget limits as last synced with the flow issue; a change on either side is told from it. */
  budgetBase?: Limits;
  /** Set while the workspace is being recreated from GitHub, until a sync gets through. */
  recreating?: true;
}

export const AGENT_NAME = /^[a-z][a-z0-9-]{1,39}$/;
const SAFE_ID = /^[a-z0-9_-]+$/i;
/** The activity log holds the newest this many lines, in memory and in `.agent-mut/activity.jsonl`. */
export const MAX_LOG = 200;

/** A harness id of a stored agent that can still be chosen. */
const usableHarness = (id: unknown): id is string => typeof id === 'string' && harnessById(id) !== undefined && !harnessById(id)!.unavailable;

// Documents are stored as Markdown with a header of `key: <JSON value>` lines.
export function encodeDoc(meta: Record<string, unknown>, body: string): string {
  const lines = Object.entries(meta)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  return `---\n${lines.join('\n')}\n---\n${body}`;
}

export function decodeDoc(text: string): { meta: Record<string, unknown>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta: Record<string, unknown> = {};
  for (const line of match[1]!.split('\n')) {
    const colon = line.indexOf(': ');
    if (colon < 1) continue;
    try {
      meta[line.slice(0, colon)] = JSON.parse(line.slice(colon + 2));
    } catch {
      // A hand-edited value that is not JSON is kept as plain text.
      meta[line.slice(0, colon)] = line.slice(colon + 2);
    }
  }
  return { meta, body: match[2]! };
}

function writeAtomic(path: string, content: string): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function readBlockBase(raw: unknown): BlockBase | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const { fields, unknown } = raw as Record<string, unknown>;
  const read = readBlockFields(fields);
  const names = Array.isArray(unknown) ? BLOCK_FIELDS.filter((field) => unknown.includes(field)) : [];
  return read && { fields: read, ...(names.length > 0 ? { unknown: names } : {}) };
}

function readSeenStatus(raw: unknown): Spec['seenStatus'] {
  if (raw === null || typeof raw !== 'object') return undefined;
  const { project, item, column } = raw as Record<string, unknown>;
  return typeof project === 'number' && typeof item === 'string' && typeof column === 'string' ? { project, item, column } : undefined;
}

/** A spec as its file holds it; a missing or unusable field gets its default. */
function parseSpec(id: string, text: string, flow: Flow): Spec {
  const { meta, body } = decodeDoc(text);
  return {
    id,
    title: typeof meta.title === 'string' ? meta.title : id,
    body,
    column: typeof meta.column === 'string' ? meta.column : fallbackColumn(flow),
    issue: typeof meta.issue === 'number' ? meta.issue : undefined,
    url: typeof meta.url === 'string' ? meta.url : undefined,
    dirty: meta.dirty === true,
    updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : new Date().toISOString(),
    remoteUpdatedAt: typeof meta.remoteUpdatedAt === 'string' ? meta.remoteUpdatedAt : undefined,
    pendingComments: Array.isArray(meta.pendingComments) ? meta.pendingComments.filter((c) => typeof c === 'string') : [],
    humanNeeded: typeof meta.humanNeeded === 'string' ? meta.humanNeeded : undefined,
    humanQuestions: typeof meta.humanNeeded === 'string' ? readStoredQuestions(meta.humanQuestions) : undefined,
    pullRequests: Array.isArray(meta.pullRequests)
      ? (meta.pullRequests as Array<Record<string, unknown>>)
          .filter((p) => typeof p?.number === 'number' && typeof p.url === 'string')
          .map((p) => ({ number: p.number as number, url: p.url as string, open: p.open === true }))
      : undefined,
    assignees:
      Array.isArray(meta.assignees) && meta.assignees.some((a) => typeof a === 'string')
        ? meta.assignees.filter((a): a is string => typeof a === 'string')
        : undefined,
    archived: meta.archived === true ? true : undefined,
    dependencies:
      Array.isArray(meta.dependencies) && meta.dependencies.some((d) => typeof d === 'string')
        ? meta.dependencies.filter((d): d is string => typeof d === 'string')
        : undefined,
    traceCount: typeof meta.traceCount === 'number' && Number.isInteger(meta.traceCount) && meta.traceCount > 0 ? meta.traceCount : undefined,
    completedAt: typeof meta.completedAt === 'string' ? meta.completedAt : undefined,
    seen: readSeen(meta.seen),
    seenRest: typeof meta.seenRest === 'string' ? meta.seenRest : undefined,
    seenStatus: readSeenStatus(meta.seenStatus),
    theirs: readMark(meta.theirs),
    seenBlock: readBlockBase(meta.seenBlock),
    damaged: typeof meta.damaged === 'string' ? meta.damaged : undefined,
    replaceBlock: meta.replaceBlock === true ? true : undefined,
    conflicts: typeof meta.conflicts === 'number' ? meta.conflicts : undefined,
    taken: typeof meta.taken === 'number' ? meta.taken : undefined,
  };
}

function readIteration(raw: unknown): OpenIteration | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.title !== 'string' || typeof r.startedAt !== 'string') return undefined;
  return {
    title: r.title,
    startedAt: r.startedAt,
    commit: typeof r.commit === 'string' ? r.commit : '',
    branch: typeof r.branch === 'string' ? r.branch : '',
    issue: typeof r.issue === 'number' ? r.issue : undefined,
    url: typeof r.url === 'string' ? r.url : undefined,
  };
}

const SEED_AGENTS: AgentDef[] = [
  {
    name: 'spec-writer',
    description: 'Turns an idea into a spec with requirements and acceptance criteria.',
    instructions: [
      'You write software specifications. Rewrite the spec so that it has these sections:',
      '## Problem - who needs this and why, in two or three sentences.',
      '## Requirements - a numbered list of what the solution must do.',
      '## Acceptance criteria - a checklist (`- [ ]`) of observable, testable outcomes.',
      '## Out of scope - what is deliberately left out.',
      '## Open questions - only what the author must decide; leave the section out if there is none.',
      "Keep the author's intent and every decision already in the spec. Do not invent requirements that the idea does not imply.",
    ].join('\n'),
    tools: [],
    dirty: false,
  },
  {
    name: 'planner',
    description: 'Adds an implementation plan and a task list to a spec.',
    instructions: [
      'You plan implementation work. Keep the existing spec text unchanged and add or replace these sections at the end:',
      '## Plan - the approach in a few short paragraphs: the parts to build or change and how they fit together.',
      '## Tasks - a checklist (`- [ ]`) of small tasks in the order they should be done, each one independently verifiable.',
      '## Files - the files the change touches, one bullet each with a path or glob (`*`, `**`, `?`) relative to the repository, in backticks; leave the section out if there is none.',
      '## Risks - what could go wrong and how to notice it; leave the section out if there is none.',
      'Plan only what the acceptance criteria need.',
    ].join('\n'),
    tools: [],
    dirty: false,
  },
];

export class Store extends EventEmitter {
  readonly projectDir: string;
  readonly dir: string;
  private readonly readOnly: boolean;
  private flowValue: Flow;
  private meta: Meta;
  private readonly specMap = new Map<string, Spec>();
  /** The mark of each spec file as this store last read or wrote it (see `refresh`). */
  private readonly specFiles = new Map<string, string>();
  /** The marks of the files that `readChanges` reads again (the specs aside), as it last saw them. */
  private readonly seenFiles = new Map<string, string>();
  private readonly agentMap = new Map<string, AgentDef>();
  private readonly runMap = new Map<string, RunRecord>();
  private remoteRunsValue: RemoteRuns = { runs: [] };
  private readonly commentMap = new Map<string, SpecComment[]>();
  private logEntries: LogEntry[] = [];
  /** What `usage.json` held before the records counted the usage. */
  private carry: Carry | undefined;
  /** The record of each running step, by spec. */
  private readonly openSteps = new Map<string, OpenStep>();
  /** Ids of specs that an agent is working on right now (not persisted). */
  readonly running = new Set<string>();
  /** What the agent of each running spec is doing now. In memory only: never written to a file, never shared. */
  private readonly progressMap = new Map<string, Progress>();
  /** The throttle of each spec's `progress` event: the timer of the running interval, and whether a report waits for its end. */
  private readonly progressWindows = new Map<string, { timer: ReturnType<typeof setTimeout>; waiting: boolean }>();
  /** The messages of the current chat conversation. */
  private chatLog: ChatMessage[] = [];
  /** Whether the chat is answering now (not persisted: a call does not survive a restart). */
  private chatBusyValue = false;
  /** The current answer's state, and the controller that cancels its request (not persisted). */
  private chatRunValue: ChatRun | undefined;
  private chatController: AbortController | undefined;
  /** The messages sent while the chat was answering; they are sent one by one when the answer ends. */
  private chatQueueValue: Array<{ text: string; carried?: unknown }> = [];
  /** The step ledger, all of it, in the order it was appended. */
  private ledger: Recorded[] = [];
  /** `recordIds` of the ledger, computed when first needed after a change of it. */
  private ledgerIds: string[] | undefined;
  /** The step records read from GitHub, of every workspace. */
  private remote: RemoteSteps = { records: {} };
  /** Set once an append failed: the activity log gets one note, not one per step. */
  private ledgerFailed = false;
  /** The origin of the action being run for the command line or MCP (see `withOrigin`); in memory only. */
  private readonly origins = new AsyncLocalStorage<{ origin: Origin | undefined; open: boolean }>();

  /**
   * `readOnly` (for `agent-mut doctor` and the reads of MCP) creates no directory and writes no file while loading: a
   * new workspace is seeded in memory only. Its caller must not call a method that saves; `log` keeps its line in memory.
   */
  constructor(projectDir: string, options: { readOnly?: boolean } = {}) {
    super();
    this.readOnly = options.readOnly === true;
    this.projectDir = projectDir;
    this.dir = join(projectDir, '.agent-mut');
    if (!options.readOnly) {
      for (const sub of ['specs', 'agents', 'runs', 'comments', 'chats']) mkdirSync(join(this.dir, sub), { recursive: true });
    }
    const list = (sub: string): string[] => (existsSync(join(this.dir, sub)) ? readdirSync(join(this.dir, sub)) : []);

    const firstRun = readJson(join(this.dir, 'meta.json')) === undefined;
    const savedMeta = (readJson(join(this.dir, 'meta.json')) ?? {}) as Partial<Meta>;
    this.meta = {
      repo: typeof savedMeta.repo === 'string' ? savedMeta.repo : undefined,
      flowIssue: typeof savedMeta.flowIssue === 'number' ? savedMeta.flowIssue : undefined,
      // A new workspace starts with defaults, which must not overwrite what the team already shares.
      flowDirty: savedMeta.flowDirty ?? false,
      flowsDirty: savedMeta.flowsDirty === true ? true : undefined,
      flowsBase: typeof savedMeta.flowsBase === 'string' ? savedMeta.flowsBase : undefined,
      flowPushed: savedMeta.flowPushed === true ? true : undefined,
      closeIssues: Array.isArray(savedMeta.closeIssues) ? savedMeta.closeIssues.filter((n) => typeof n === 'number') : [],
      refusedAgents:
        savedMeta.refusedAgents && typeof savedMeta.refusedAgents === 'object' && !Array.isArray(savedMeta.refusedAgents)
          ? Object.fromEntries(Object.entries(savedMeta.refusedAgents as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
          : {},
      nextSpec: typeof savedMeta.nextSpec === 'number' ? savedMeta.nextSpec : 1,
      autoSync: savedMeta.autoSync !== false,
      assistant: readAssistant(savedMeta.assistant),
      iteration: readIteration(savedMeta.iteration),
      projectOptions: typeof savedMeta.projectOptions?.project === 'number' && savedMeta.projectOptions.ids !== null && typeof savedMeta.projectOptions.ids === 'object' ? savedMeta.projectOptions : undefined,
      currentChat: typeof savedMeta.currentChat === 'string' && SAFE_ID.test(savedMeta.currentChat) ? savedMeta.currentChat : undefined,
      budgetBase: savedMeta.budgetBase !== null && typeof savedMeta.budgetBase === 'object' ? savedMeta.budgetBase : undefined,
      recreating: savedMeta.recreating === true ? true : undefined,
    };
    if (this.meta.currentChat) this.chatLog = readChat(readJson(join(this.dir, 'chats', `${this.meta.currentChat}.json`)));

    try {
      this.flowValue = normalizeFlow(readJson(join(this.dir, 'flow.json')));
    } catch {
      this.flowValue = defaultFlow();
    }

    for (const file of list('specs')) {
      const id = file.slice(0, -3);
      if (file.endsWith('.md') && SAFE_ID.test(id)) this.readSpec(id);
    }
    if (!options.readOnly) this.shareDependencies();

    for (const file of list('comments')) {
      const id = file.slice(0, -5);
      if (!file.endsWith('.json') || !SAFE_ID.test(id)) continue;
      const saved = readJson(join(this.dir, 'comments', file));
      if (Array.isArray(saved)) this.commentMap.set(id, saved as SpecComment[]);
    }

    for (const id of this.runIds()) {
      const run = this.readRun(id);
      if (run) this.runMap.set(run.id, run);
    }
    const remoteRuns = readJson(join(this.dir, REMOTE_RUNS_FILE)) as RemoteRuns | undefined;
    if (Array.isArray(remoteRuns?.runs)) this.remoteRunsValue = remoteRuns;

    for (const file of list('agents')) {
      if (file.endsWith('.md')) this.readAgent(file.slice(0, -3));
    }

    this.logEntries = this.readActivity();

    const ledger = readLedgerFile(join(this.dir, LEDGER_FILE));
    this.ledger = ledger.entries;
    const remote = readJson(join(this.dir, REMOTE_FILE)) as RemoteSteps | undefined;
    if (remote?.records !== null && typeof remote?.records === 'object') this.remote = remote;
    // Before the first new record is counted, what only `usage.json` holds is carried over, once.
    this.carry = readJson(join(this.dir, CARRY_FILE)) as Carry | undefined;
    const savedUsage = this.carry ? undefined : readJson(join(this.dir, 'usage.json'));
    if (savedUsage !== undefined) {
      this.carry = carryFrom(savedUsage, this.ledger, recordIds(this.ledger), new Date().toISOString());
      if (!options.readOnly) writeAtomic(join(this.dir, CARRY_FILE), JSON.stringify(this.carry) + '\n');
    }
    if (!options.readOnly) {
      const known = new Set(recordIds(this.ledger));
      for (const step of takeInterrupted(this.dir, known)) this.appendStep(step);
    }
    // `log` writes activity.jsonl: a read-only store does not note the skipped lines.
    if (ledger.skipped > 0 && !options.readOnly) this.log('ledger', `skipped ${ledger.skipped} line${ledger.skipped === 1 ? '' : 's'} of ${LEDGER_FILE} that ${ledger.skipped === 1 ? 'is' : 'are'} not a valid entry`);

    if (firstRun && options.readOnly) {
      for (const agent of SEED_AGENTS) this.agentMap.set(agent.name, { ...agent });
    } else if (firstRun) {
      for (const agent of SEED_AGENTS) this.saveAgent({ ...agent });
      this.writeFlow();
      this.writeMeta();
    }
  }

  // What another process wrote

  /** Reads the file of an agent into memory. */
  private readAgent(name: string): void {
    if (!AGENT_NAME.test(name)) return;
    const { meta, body } = decodeDoc(readFileSync(join(this.dir, 'agents', `${name}.md`), 'utf8'));
    // A critic or a reviewer is never external. An external agent may name a harness that agent-mut does not start.
    const external = meta.external === true && meta.role !== 'critic' && !normalizeTools(meta.tools).includes('review');
    const usable = (id: unknown): id is string => usableHarness(id) || (external && typeof id === 'string' && harnessById(id) !== undefined);
    this.agentMap.set(name, {
      name,
      description: typeof meta.description === 'string' ? meta.description : '',
      instructions: body,
      tools: normalizeTools(meta.tools),
      ...(meta.role === 'critic' ? { role: 'critic' as const } : {}),
      ...(external ? { external: true as const } : {}),
      // Only an explicit `false` switches an agent off.
      ...(meta.active === false ? { active: false as const } : {}),
      harness: usable(meta.harness) ? meta.harness : undefined,
      ...(Array.isArray(meta.fallbacks) && meta.fallbacks.some(usable) ? { fallbacks: meta.fallbacks.filter(usable) } : {}),
      model: typeof meta.model === 'string' && meta.model.trim() ? meta.model.trim() : undefined,
      // Not trusted: nothing reads or shows it.
      interface: Array.isArray(meta.interface) ? (meta.interface as unknown[]) : undefined,
      ...(typeof meta.langfuseHash === 'string' ? { langfuseHash: meta.langfuseHash } : {}),
      ...(typeof meta.langfuseShared === 'string' ? { langfuseShared: meta.langfuseShared } : {}),
      ...(meta.langfusePrompt ? { langfusePrompt: meta.langfusePrompt as AgentDef['langfusePrompt'] } : {}),
      issue: typeof meta.issue === 'number' ? meta.issue : undefined,
      dirty: meta.dirty === true,
    });
  }

  /** New, changed and removed agents. A read-only store holds seeded agents that no file has: it removes none. */
  private readAgentChanges(): void {
    const dir = join(this.dir, 'agents');
    const files = existsSync(dir) ? readdirSync(dir) : [];
    const names = new Set(files.filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -3)));
    if (!this.readOnly) for (const name of this.agentMap.keys()) if (!names.has(name)) this.agentMap.delete(name);
    for (const name of names) {
      if (this.changedFile(`agent:${name}`, join(dir, `${name}.md`))) this.readAgent(name);
    }
  }

  /** The comment files that are new, changed or removed. */
  private readCommentChanges(): void {
    const dir = join(this.dir, 'comments');
    const files = existsSync(dir) ? readdirSync(dir) : [];
    const ids = new Set(files.filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -5)).filter((id) => SAFE_ID.test(id)));
    for (const id of this.commentMap.keys()) if (!ids.has(id)) this.commentMap.delete(id);
    for (const id of ids) {
      const file = join(dir, `${id}.json`);
      if (!this.changedFile(`comments:${id}`, file)) continue;
      const saved = readJson(file);
      if (Array.isArray(saved)) this.commentMap.set(id, saved as SpecComment[]);
    }
  }

  /** Whether the file is there and not as `readChanges` last saw it under `key`. */
  private changedFile(key: string, path: string): boolean {
    const found = statSync(path, { throwIfNoEntry: false });
    const mark = found ? `${path} ${found.ino} ${found.mtimeMs} ${found.size}` : '';
    if (mark === (this.seenFiles.get(key) ?? '')) return false;
    this.seenFiles.set(key, mark);
    return mark !== '';
  }

  /** The lines of `activity.jsonl`, the newest `MAX_LOG`; empty when there is no file. */
  private readActivity(): LogEntry[] {
    try {
      // A line that does not parse (one cut off while it was written) is skipped, not the whole log.
      return parseActivity(readFileSync(join(this.dir, 'activity.jsonl'), 'utf8'))
        .slice(-MAX_LOG)
        .map(({ stored: _stored, ...entry }) => entry);
    } catch {
      return [];
    }
  }

  /**
   * Reads again what another process may have written since: new, changed and removed specs and agents, the flow, the
   * current chat, the comments, the assistant setting, the activity log and the steps. Nothing is saved and no `change` is
   * emitted: the JSON API calls it before it answers.
   */
  readChanges(): void {
    // Each file holds what this store wrote to it too, so it replaces what is in memory and nothing is there twice.
    // What only memory holds stays: the lines of a read-only store, and a step whose append failed.
    if (!this.readOnly && this.changedFile('activity', join(this.dir, 'activity.jsonl'))) this.logEntries = this.readActivity();
    const ledgerFile = join(this.dir, LEDGER_FILE);
    if (!this.ledgerFailed && this.changedFile('ledger', ledgerFile)) {
      this.ledger = readLedgerFile(ledgerFile).entries;
      this.ledgerIds = undefined;
    }
    const remoteFile = join(this.dir, REMOTE_FILE);
    if (this.changedFile('remoteSteps', remoteFile)) {
      const remote = readJson(remoteFile) as RemoteSteps | undefined;
      if (remote?.records !== null && typeof remote?.records === 'object') this.remote = remote;
    }

    this.readAgentChanges();

    const flowFile = join(this.dir, 'flow.json');
    if (this.changedFile('flow', flowFile)) {
      try {
        this.flowValue = normalizeFlow(readJson(flowFile));
      } catch {
        // A file that is no flow leaves the one that was read before.
      }
    }

    const dir = join(this.dir, 'specs');
    const files = existsSync(dir) ? readdirSync(dir) : [];
    const ids = new Set(files.filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -3)).filter((id) => SAFE_ID.test(id)));
    for (const id of this.specMap.keys()) if (!ids.has(id)) this.specMap.delete(id);
    for (const id of ids) {
      if (this.specMap.has(id)) this.refresh(id);
      else this.readSpec(id);
    }

    const metaFile = join(this.dir, 'meta.json');
    if (this.changedFile('meta', metaFile)) {
      const saved = readJson(metaFile) as Partial<Meta> | undefined;
      if (saved) {
        this.meta.currentChat = typeof saved.currentChat === 'string' && SAFE_ID.test(saved.currentChat) ? saved.currentChat : undefined;
        this.meta.assistant = readAssistant(saved.assistant);
        this.meta.autoSync = saved.autoSync !== false;
      }
    }
    this.readCommentChanges();
    const current = this.meta.currentChat;
    if (!current) this.chatLog = [];
    else {
      const chatFile = join(this.dir, 'chats', `${current}.json`);
      if (this.changedFile('chat', chatFile)) this.chatLog = readChat(readJson(chatFile));
    }
  }

  // Flow

  get flow(): Flow {
    return this.flowValue;
  }

  get flowIssue(): number | undefined {
    return this.meta.flowIssue;
  }

  get flowDirty(): boolean {
    return this.meta.flowDirty;
  }

  /**
   * Replaces the flow. Specs whose column disappeared move to the first column. An archived spec moves only when this
   * change removed its column: one that a switch left in a column of another flow stays there.
   */
  setFlow(flow: Flow, options: { dirty: boolean; issue?: number }): void {
    const before = new Set(this.flowValue.columns.map((c) => c.id));
    this.flowValue = normalizeFlow(flow);
    this.meta.flowDirty = options.dirty;
    if (options.issue !== undefined) this.meta.flowIssue = options.issue;
    this.writeFlow();
    this.writeMeta();
    const columns = new Set(this.flowValue.columns.map((c) => c.id));
    for (const spec of this.allSpecs()) {
      if (!columns.has(spec.column) && (!spec.archived || before.has(spec.column))) this.saveSpec({ ...spec, column: fallbackColumn(this.flowValue), dirty: true });
    }
    this.emit('change', 'flow');
  }

  // The stored flows: read from the file each time, so that what another process wrote counts.

  flows(): Flows {
    return readFlows(readJson(join(this.dir, FLOWS_FILE)));
  }

  /** The flows as they are shared; undefined while there is no `flows.json`. */
  sharedFlows(): Flows | undefined {
    return existsSync(join(this.dir, FLOWS_FILE)) ? this.flows() : undefined;
  }

  activeFlowId(): string {
    return this.flows().active;
  }

  /** `flow.json` and `flows.json` as they are on disk, to tell whether either changed during a wait of a sync. */
  flowFiles(): string {
    const read = (file: string): string | null => (existsSync(join(this.dir, file)) ? readFileSync(join(this.dir, file), 'utf8') : null);
    return JSON.stringify([read('flow.json'), read(FLOWS_FILE)]);
  }

  /** Records the flow issue without writing `flow.json`. */
  setFlowIssue(number: number): void {
    this.meta.flowIssue = number;
    this.writeMeta();
  }

  get flowsDirty(): boolean {
    return this.meta.flowsDirty === true;
  }

  setFlowsDirty(dirty: boolean): void {
    this.meta.flowsDirty = dirty ? true : undefined;
    this.writeMeta();
  }

  get flowsBase(): string | undefined {
    return this.meta.flowsBase;
  }

  setFlowsBase(active: string): void {
    if (this.meta.flowsBase === active) return;
    this.meta.flowsBase = active;
    this.writeMeta();
  }

  get flowPushed(): boolean {
    return this.meta.flowPushed === true;
  }

  setFlowPushed(pushed: boolean): void {
    if (this.flowPushed === pushed) return;
    this.meta.flowPushed = pushed ? true : undefined;
    this.writeMeta();
  }

  writeFlows(flows: Flows): void {
    writeAtomic(join(this.dir, FLOWS_FILE), JSON.stringify(readFlows(flows), null, 2) + '\n');
    this.emit('change', 'flow');
  }

  /** Stores the active flow under the new id `id`; the active flow stays as it is. */
  copyFlow(id: string): void {
    const { active, flows } = this.flows();
    this.writeFlows({ active, flows: { ...flows, [id]: definitionOf(this.flowValue) } });
    this.setFlowsDirty(true);
  }

  /**
   * Makes `next` the active flow, under the id `id`, and stores the one that is left. It happens whole or not at all:
   * `flows.json` is written first, and put back when `flow.json` cannot be written. No card is moved. There is no await
   * between the two writes.
   */
  switchFlow(id: string, next: Flow): void {
    const path = join(this.dir, FLOWS_FILE);
    const previous = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    const { active, flows } = this.flows();
    const left = this.flowValue;
    this.writeFlows({ active: id, flows: { ...flows, [active]: definitionOf(left) } });
    this.flowValue = normalizeFlow(next);
    try {
      this.writeFlow();
    } catch (error) {
      this.flowValue = left;
      if (previous === undefined) rmSync(path, { force: true });
      else writeAtomic(path, previous);
      throw error;
    }
    this.meta.flowDirty = true;
    this.setFlowsDirty(true);
    this.emit('change', 'flow');
  }

  // Repository

  get repo(): string | undefined {
    return this.meta.repo;
  }

  setRepo(repo: string): void {
    this.meta.repo = repo;
    this.writeMeta();
  }

  // GitHub Project

  /** The Status option id of each column of this project, as last written; empty when none is known. */
  projectOptions(project: number): Record<string, string> {
    return this.meta.projectOptions?.project === project ? this.meta.projectOptions.ids : {};
  }

  setProjectOptions(project: number, ids: Record<string, string>): void {
    this.meta.projectOptions = { project, ids };
    this.writeMeta();
  }

  // Specs

  /** Changes with every write of the spec's file (each replaces the file); empty when there is none. */
  private fileMark(id: string): string {
    const found = statSync(join(this.dir, 'specs', `${id}.md`), { throwIfNoEntry: false });
    return found ? `${found.ino} ${found.mtimeMs} ${found.size}` : '';
  }

  /**
   * Reads a spec again when another process wrote its file, such as a hand-in while the web app runs, so that a later
   * save here does not undo what it wrote.
   */
  private refresh(id: string): void {
    const mark = this.fileMark(id);
    if (!this.specMap.has(id) || mark === '' || mark === this.specFiles.get(id)) return;
    this.readSpec(id);
  }

  /** Reads the file of one spec into the store. */
  private readSpec(id: string): void {
    this.specFiles.set(id, this.fileMark(id));
    this.specMap.set(id, parseSpec(id, readFileSync(join(this.dir, 'specs', `${id}.md`), 'utf8'), this.flowValue));
  }

  /** The specs on the board: archived specs are left out. */
  specs(): Spec[] {
    return this.allSpecs().filter((spec) => !spec.archived);
  }

  /** The archived specs. */
  archivedSpecs(): Spec[] {
    return this.allSpecs().filter((spec) => spec.archived);
  }

  /** Every spec, archived or not: what sync has to look at. */
  allSpecs(): Spec[] {
    for (const id of this.specMap.keys()) this.refresh(id);
    return [...this.specMap.values()];
  }

  getSpec(id: string): Spec | undefined {
    this.refresh(id);
    return this.specMap.get(id);
  }

  specByIssue(issue: number): Spec | undefined {
    return this.allSpecs().find((spec) => spec.issue === issue);
  }

  /**
   * The spec a person or a harness names: `#12` or `12` (its issue, the same on every machine), or its id on this
   * machine (`s3`). Archived specs count too.
   */
  specByRef(ref: string): Spec | undefined {
    const text = ref.trim();
    const issue = /^#?(\d+)$/.exec(text)?.[1];
    return issue === undefined ? this.getSpec(text) : this.specByIssue(Number(issue));
  }

  /**
   * Refuses to put a card into an inactive column. Every write of a card's column comes through `createSpec` or
   * `saveSpec`; only what `arrived` through a sync or a rebuild is taken as it is.
   */
  private takesCard(columnId: string): void {
    const refusal = switchedOffRefusal(this.flowValue, columnId);
    if (refusal) throw new Refusal(refusal);
  }

  createSpec(input: { title: string; body?: string; column?: string; issue?: number }, { arrived = false } = {}): Spec {
    const column = input.column ?? fallbackColumn(this.flowValue);
    // Before the number is taken: a refusal writes nothing.
    if (!arrived) this.takesCard(column);
    const spec: Spec = {
      id: `s${this.meta.nextSpec++}`,
      title: input.title,
      body: input.body ?? '',
      column,
      issue: input.issue,
      dirty: true,
      updatedAt: new Date().toISOString(),
      pendingComments: [],
    };
    this.writeMeta();
    this.saveSpec(spec);
    return spec;
  }

  saveSpec(spec: Spec, { arrived = false } = {}): void {
    if (!SAFE_ID.test(spec.id)) throw new Error(`Invalid spec id: ${spec.id}`);
    // The time a spec enters a closing column is recorded here, where every move passes; leaving the column clears it.
    const before = this.specMap.get(spec.id);
    if (before && before.column !== spec.column) {
      // Only the column a card goes to counts: a card can always be saved where it is, and moved out.
      if (!arrived) this.takesCard(spec.column);
      const closes = this.flowValue.columns.find((c) => c.id === spec.column)?.closes === true;
      spec = { ...spec, completedAt: closes ? new Date().toISOString() : undefined };
    }
    this.specMap.set(spec.id, spec);
    const { id: _id, body, ...meta } = spec;
    writeAtomic(join(this.dir, 'specs', `${spec.id}.md`), encodeDoc(meta, body));
    this.specFiles.set(spec.id, this.fileMark(spec.id));
    this.emit('change', 'specs');
  }

  /** Replaces each `sN` dependency on a spec that has an issue by now with `#N`. Not an edit: `updatedAt` and `dirty` stay. */
  shareDependencies(): void {
    const specs = this.allSpecs();
    for (const { id } of specs) {
      const spec = this.specMap.get(id)!;
      if (!spec.dependencies) continue;
      const dependencies = dependencyEntries(spec.dependencies, specs);
      if (JSON.stringify(dependencies) !== JSON.stringify(spec.dependencies)) this.saveSpec({ ...spec, dependencies });
    }
  }

  /**
   * Counts one more traced step of the spec and returns its number, from 1; kept in the spec's file. Synchronous,
   * so that two steps of the same spec never get the same number. 0 when the spec does not exist.
   */
  countTrace(id: string): number {
    const spec = this.getSpec(id);
    if (!spec) return 0;
    const n = (spec.traceCount ?? 0) + 1;
    this.saveSpec({ ...spec, traceCount: n });
    return n;
  }

  /** Archives a spec: its issue is closed as "not planned" on the next sync. */
  archiveSpec(id: string): Spec {
    const spec = this.getSpec(id);
    if (!spec) throw new Refusal('That spec no longer exists.');
    const next: Spec = { ...spec, archived: true, humanNeeded: undefined, humanQuestions: undefined, dirty: true, updatedAt: new Date().toISOString() };
    this.saveSpec(next);
    return next;
  }

  /** Restores an archived spec to the first column, replacing whatever column it had; its issue is reopened on the next sync. */
  restoreSpec(id: string): Spec {
    const spec = this.getSpec(id);
    if (!spec) throw new Refusal('That spec no longer exists.');
    const next: Spec = { ...spec, archived: undefined, column: fallbackColumn(this.flowValue), dirty: true, updatedAt: new Date().toISOString() };
    this.saveSpec(next);
    return next;
  }

  /** Marks a spec as waiting for a person, with the reason and the questions; `undefined` clears the mark and the questions. */
  setHumanNeeded(id: string, reason: string | undefined, questions?: HumanQuestions): void {
    const spec = this.getSpec(id);
    const asked = reason === undefined ? undefined : questions;
    if (!spec || (spec.humanNeeded === reason && JSON.stringify(spec.humanQuestions) === JSON.stringify(asked))) return;
    this.saveSpec({ ...spec, humanNeeded: reason, humanQuestions: asked, dirty: true, updatedAt: new Date().toISOString() });
  }

  // Usage: what the agents of a spec have used, counted from the records of every workspace

  usage(specId: string): SpecUsage {
    const skip = new Set(this.carry?.skip);
    let records = this.records();
    if (skip.size > 0) {
      // The merged list starts with the local ledger, in its order.
      const ids = (this.ledgerIds ??= recordIds(this.ledger));
      records = records.filter((_, i) => i >= ids.length || !skip.has(ids[i]!));
    }
    const open = this.openSteps.get(specId);
    return usageOf(open ? [...records, open] : records, specId, this.carry);
  }

  /** The ids of the old records that the budgets of this machine count no more (see `Carry.skip`). */
  uncounted(): Set<string> {
    return new Set(this.carry?.skip);
  }

  /**
   * Counts use (synchronously, so two agent runs never count the same slot): into the record of the spec's running step,
   * or without one into a usage record of its own. `attempts: 0` in `set` marks a clean step, and `run` names the run
   * that a record of its own belongs to (a step's record has its run already).
   */
  addUsage(specId: string, add: Partial<Pick<SpecUsage, 'modelRuns' | 'attempts' | 'seconds'>>, set: { attempts?: 0; stoppedBy?: string; run?: string } = {}): SpecUsage {
    if (!SAFE_ID.test(specId)) throw new Error(`Invalid spec id: ${specId}`);
    const used = { modelRuns: add.modelRuns ?? 0, attempts: add.attempts ?? 0, seconds: add.seconds ?? 0 };
    const stopped = set.stoppedBy === undefined ? {} : { stopped: set.stoppedBy };
    const open = this.openSteps.get(specId);
    if (open) {
      open.used = { modelRuns: open.used.modelRuns + used.modelRuns, attempts: open.used.attempts + used.attempts, seconds: open.used.seconds + used.seconds };
      if (set.attempts === 0) open.clean = true;
      this.saveOpen(Object.assign(open, stopped));
    } else if (used.modelRuns || used.attempts || used.seconds || set.stoppedBy !== undefined) {
      this.appendUsage(specId, { used, ...stopped, ...(set.run === undefined ? {} : { run: set.run }) });
    }
    this.emit('change', 'specs');
    return this.usage(specId);
  }

  /** Starts counting again, e.g. when a person resumes a spec that a limit stopped: a record says from when. */
  resetUsage(specId: string): void {
    const { modelRuns, attempts, seconds, stoppedBy } = this.usage(specId);
    if (!modelRuns && !attempts && !seconds && stoppedBy === undefined) return;
    this.appendUsage(specId, { used: { modelRuns: 0, attempts: 0, seconds: 0 }, reset: true });
    this.emit('change', 'specs');
  }

  private appendUsage(specId: string, fields: Pick<UsageEntry, 'used' | 'stopped' | 'reset' | 'run'>): void {
    const at = new Date().toISOString();
    const issue = this.specMap.get(specId)?.issue;
    this.appendStep({ kind: 'usage', id: randomUUID(), outbox: true, time: at, ended: at, seconds: 0, spec: specId, ...(issue === undefined ? {} : { issue }), agent: 'budget', outcome: 'done', ...fields });
  }

  /** Starts the record of a step, which counts from now on; `closeStep` gives it back for the step's ledger line. */
  openStep(step: OpenStep): void {
    this.openSteps.set(step.spec, step);
    this.saveOpen(step);
  }

  /** Keeps what the model calls of the running step have reported so far. */
  noteStep(specId: string, sums: Partial<Pick<OpenStep, 'modelCalls' | 'tokens' | 'cost' | 'harness' | 'model'>>): void {
    const open = this.openSteps.get(specId);
    if (open) this.saveOpen(Object.assign(open, sums));
  }

  closeStep(specId: string): OpenStep | undefined {
    const open = this.openSteps.get(specId);
    this.openSteps.delete(specId);
    return open;
  }

  private saveOpen(step: OpenStep): void {
    step.ended = new Date().toISOString();
    try {
      mkdirSync(join(this.dir, OPEN_DIR), { recursive: true });
      writeAtomic(join(this.dir, OPEN_DIR, `${step.id}.json`), openFile(step));
    } catch {
      // Only a process that dies mid-step needs the file: the step goes on.
    }
  }

  // Budget limits as last synced

  get budgetBase(): Limits | undefined {
    return this.meta.budgetBase;
  }

  setBudgetBase(limits: Limits): void {
    this.meta.budgetBase = limits;
    this.writeMeta();
  }

  // Comments of the spec's issue (pulled from GitHub; there is no way to write them from the interface)

  /** The comments of a spec, oldest first. */
  comments(specId: string): SpecComment[] {
    return this.commentMap.get(specId) ?? [];
  }

  /** Adds new comments and updates known ones by GitHub comment id; a comment is never stored twice. */
  saveComments(specId: string, pulled: SpecComment[]): void {
    if (!SAFE_ID.test(specId)) throw new Error(`Invalid spec id: ${specId}`);
    const byId = new Map(this.comments(specId).map((c) => [c.id, c]));
    for (const comment of pulled) byId.set(comment.id, comment);
    const merged = [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
    if (JSON.stringify(merged) === JSON.stringify(this.comments(specId))) return;
    this.commentMap.set(specId, merged);
    writeAtomic(join(this.dir, 'comments', `${specId}.json`), JSON.stringify(merged, null, 2) + '\n');
    this.emit('change', 'specs');
  }

  // Runs

  /** Every run, the oldest first. */
  runs(): RunRecord[] {
    return [...this.runMap.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  /** The runs, the newest start time first; at most `limit` of them. */
  latestRuns(limit = Infinity): RunRecord[] {
    return this.runs().reverse().slice(0, limit);
  }

  getRun(id: string): RunRecord | undefined {
    return this.runMap.get(id);
  }

  /** The ids of the run files, also of runs another process saved since this store was loaded. */
  runIds(): string[] {
    const dir = join(this.dir, 'runs');
    return existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -5)) : [];
  }

  /** A run as its file holds it now, which may be newer than `getRun`'s when another process runs it. */
  readRun(id: string): RunRecord | undefined {
    if (!SAFE_ID.test(id)) return undefined;
    const run = readJson(join(this.dir, 'runs', `${id}.json`)) as RunRecord | undefined;
    return run && typeof run.id === 'string' && SAFE_ID.test(run.id) && Array.isArray(run.steps) && Array.isArray(run.specs) ? run : undefined;
  }

  /** The open run issues of runs this workspace has no record of. */
  remoteRuns(): RemoteRuns['runs'] {
    return this.remoteRunsValue.runs.filter((run) => !this.runMap.has(run.id));
  }

  saveRemoteRuns(next: RemoteRuns): void {
    if (JSON.stringify(next.runs) === JSON.stringify(this.remoteRunsValue.runs)) return;
    this.remoteRunsValue = next;
    writeAtomic(join(this.dir, REMOTE_RUNS_FILE), JSON.stringify(next) + '\n');
    this.emit('change', 'runs');
  }

  saveRun(run: RunRecord): void {
    if (!SAFE_ID.test(run.id)) throw new Error(`Invalid run id: ${run.id}`);
    this.runMap.set(run.id, run);
    writeAtomic(join(this.dir, 'runs', `${run.id}.json`), JSON.stringify(run, null, 2) + '\n');
    this.emit('change', 'runs');
  }

  setRunning(specId: string, running: boolean): void {
    if (running) this.running.add(specId);
    else this.running.delete(specId);
    this.emit('change', 'specs');
  }

  // Progress: what the agent of a running spec is doing now, in memory only. Listeners hear of it through the
  // `progress` event (with the spec id), at most once a second per spec, never through `change`: nothing is saved.

  /** Reports the phase and detail of a spec's agent. `since` stays while the phase stays, and starts again with a new one. */
  setProgress(specId: string, agent: string, phase?: string, detail?: string): void {
    const at = Date.now();
    const before = this.progressMap.get(specId);
    const since = before && before.agent === agent && before.phase === phase ? before.since : at;
    this.progressMap.set(specId, { agent, ...(phase ? { phase } : {}), ...(detail ? { detail } : {}), since, updated: at });
    this.notifyProgress(specId);
  }

  progressOf(specId: string): Progress | undefined {
    const progress = this.progressMap.get(specId);
    return progress ? { ...progress } : undefined;
  }

  /** Forgets a spec's progress when its step ends; a report still waiting is dropped, and listeners hear of it once. */
  clearProgress(specId: string): void {
    const open = this.progressWindows.get(specId);
    if (open) clearTimeout(open.timer);
    this.progressWindows.delete(specId);
    if (this.progressMap.delete(specId)) this.emit('progress', specId);
  }

  /** The first report of an interval is sent at once; the later ones become one send at the end of the interval, with the latest state. */
  private notifyProgress(specId: string): void {
    const open = this.progressWindows.get(specId);
    if (open) {
      open.waiting = true;
      return;
    }
    const timer = setTimeout(() => {
      const ended = this.progressWindows.get(specId);
      this.progressWindows.delete(specId);
      if (ended?.waiting) this.notifyProgress(specId);
    }, PROGRESS_INTERVAL_MS);
    // A waiting report never keeps the process alive.
    (timer as { unref?: () => void }).unref?.();
    this.progressWindows.set(specId, { timer, waiting: false });
    this.emit('progress', specId);
  }

  // Agents

  agents(): AgentDef[] {
    return [...this.agentMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The external agent of a column, whose cards wait for a harness session; undefined for every other column, and for a switched-off column or agent. */
  externalAgent(columnId: string): AgentDef | undefined {
    if (switchedOffRefusal(this.flow, columnId)) return undefined;
    const column = this.flow.columns.find((c) => c.id === columnId);
    const agent = column?.agent && !column.closes ? this.getAgent(column.agent) : undefined;
    return agent?.external && agent.active !== false ? agent : undefined;
  }

  /** Whether a session does the work of the column, so that agent-mut starts no agent in it (`isSessionColumn`). */
  sessionColumn(columnId: string): boolean {
    return isSessionColumn(this.flow, columnId, (name) => this.getAgent(name));
  }

  getAgent(name: string): AgentDef | undefined {
    return this.agentMap.get(name);
  }

  saveAgent(agent: AgentDef): void {
    if (!AGENT_NAME.test(agent.name)) {
      throw new Error('An agent name is 2 to 40 lowercase letters, digits or hyphens, starting with a letter.');
    }
    this.agentMap.set(agent.name, agent);
    const { name: _name, instructions, ...meta } = agent;
    writeAtomic(join(this.dir, 'agents', `${agent.name}.md`), encodeDoc(meta, instructions));
    this.emit('change', 'agents');
  }

  deleteAgent(name: string): void {
    const agent = this.agentMap.get(name);
    if (!agent) return;
    this.agentMap.delete(name);
    rmSync(join(this.dir, 'agents', `${name}.md`), { force: true });
    if (agent.issue !== undefined) {
      this.meta.closeIssues.push(agent.issue);
      this.writeMeta();
    }
    this.emit('change', 'agents');
  }

  /** What sync recorded when it refused the issue of an agent: the refused version and the local content then. */
  refusedAgent(name: string): string | undefined {
    return this.meta.refusedAgents[name];
  }

  setRefusedAgent(name: string, stamp: string | undefined): void {
    if (this.meta.refusedAgents[name] === stamp) return;
    if (stamp === undefined) delete this.meta.refusedAgents[name];
    else this.meta.refusedAgents[name] = stamp;
    this.writeMeta();
  }

  /** Issues waiting to be closed, left as they are. */
  closingIssues(): number[] {
    return [...this.meta.closeIssues];
  }

  /** Issues waiting to be closed; the list is emptied once they are taken. */
  takeIssuesToClose(): number[] {
    const issues = this.meta.closeIssues;
    this.meta.closeIssues = [];
    this.writeMeta();
    return issues;
  }

  // Sync

  /** Whether nothing here is linked to GitHub yet: the next sync is the workspace's first one. */
  neverSynced(): boolean {
    return this.meta.flowIssue === undefined && this.allSpecs().every((spec) => spec.issue === undefined) && this.agents().every((agent) => agent.issue === undefined);
  }

  /** Whether a sync that recreates this workspace from GitHub has begun and none has got through since. */
  get recreating(): boolean {
    return this.meta.recreating === true;
  }

  setRecreating(on: boolean): void {
    if (this.recreating === on) return;
    this.meta.recreating = on ? true : undefined;
    this.writeMeta();
  }

  /**
   * Removes the default agents of a new workspace that were never shared or changed, except those `keep` names: a
   * workspace recreated from GitHub has the agents of GitHub, and does not share a default one that is not there.
   */
  dropSeedAgents(keep: (name: string) => boolean): void {
    for (const seed of SEED_AGENTS) {
      const agent = this.agentMap.get(seed.name);
      if (agent && !keep(seed.name) && this.isSeedAgent(agent)) this.deleteAgent(seed.name);
    }
  }

  /** Whether an agent is a default one that was never shared or changed: nothing of it is lost with this workspace. */
  isSeedAgent(agent: AgentDef): boolean {
    const seed = SEED_AGENTS.find((one) => one.name === agent.name);
    if (!seed || agent.issue !== undefined || agent.dirty) return false;
    const untouched = agent.description === seed.description && agent.instructions === seed.instructions && agent.tools.length === 0;
    return untouched && !agent.role && !agent.harness && !agent.fallbacks && !agent.model && !agent.interface;
  }

  get autoSync(): boolean {
    return this.meta.autoSync;
  }

  setAutoSync(on: boolean): void {
    this.meta.autoSync = on;
    this.writeMeta();
    this.emit('change', 'settings');
  }

  // The provider of the Ask box

  assistantSetting(): AssistantSetting {
    return { ...this.meta.assistant };
  }

  /** Saves the choice; an empty model means the provider's default. */
  setAssistant(setting: { harness: AssistantHarness; model?: string }): void {
    this.meta.assistant = readAssistant(setting);
    this.writeMeta();
    this.emit('change', 'assistant');
  }

  // Iteration

  get iteration(): OpenIteration | undefined {
    return this.meta.iteration;
  }

  /** Remembers the open iteration; `undefined` clears it. The Board tab's iteration row hears of it as a `settings` change. */
  setIteration(iteration: OpenIteration | undefined): void {
    this.meta.iteration = iteration;
    this.writeMeta();
    this.emit('change', 'settings');
  }

  // Chat: conversations of this machine, in `.agent-mut/chats/`; sync never reads them

  get currentChat(): string | undefined {
    return this.meta.currentChat;
  }

  /** The messages of the current conversation, oldest first; empty when there is none. */
  chatMessages(): ChatMessage[] {
    return [...this.chatLog];
  }

  /** Adds a message to the current conversation, starting one when there is none, and writes its file. */
  addChatMessage(message: ChatMessage): void {
    if (!this.meta.currentChat) this.startChat(new Date());
    this.chatLog.push(chatMessageOf(message));
    this.writeChat();
    this.emit('change', 'chat');
  }

  /** Sets the state of a proposal of the current conversation (with the card of an added one) and writes its file. */
  setChatProposal(message: number, proposal: number, state: ChatProposal['state'], card?: string, applied?: Pick<ChatProposal, 'result' | 'link'>): void {
    const found = this.chatLog[message];
    const proposals = found?.proposals;
    if (!found || !proposals?.[proposal]) throw new Refusal('That proposal does not exist.');
    const changed = proposals.map((p, index) =>
      index === proposal ? { title: p.title, body: p.body, state, ...(p.operation ? { operation: p.operation } : {}), ...(card ? { card } : {}), ...(applied ?? {}) } : p,
    );
    this.chatLog[message] = { ...found, proposals: changed };
    this.writeChat();
    this.emit('change', 'chat');
  }

  /** Starts an empty conversation and makes it current; the file of the old one is kept. Returns the new id. */
  newChat(now = new Date()): string {
    const id = this.startChat(now);
    this.emit('change', 'chat');
    return id;
  }

  /** The stored conversations that hold a message, newest first, each with its first message and when it was written. */
  chatList(): ChatSummary[] {
    const dir = join(this.dir, 'chats');
    const files = existsSync(dir) ? readdirSync(dir) : [];
    const list: ChatSummary[] = [];
    for (const file of files) {
      const id = file.slice(0, -'.json'.length);
      if (!file.endsWith('.json') || !SAFE_ID.test(id)) continue;
      const first = (id === this.meta.currentChat ? this.chatLog : readChat(readJson(join(dir, file))))[0];
      if (first) list.push({ id, first: first.text, time: first.time });
    }
    return list.sort((a, b) => b.time.localeCompare(a.time) || b.id.localeCompare(a.id));
  }

  /** Makes a stored conversation the current one, so that it can be continued. The file of the old one is kept. */
  openChat(id: string): void {
    const path = join(this.dir, 'chats', `${id}.json`);
    if (!SAFE_ID.test(id) || !existsSync(path)) throw new Refusal('That conversation no longer exists.');
    this.meta.currentChat = id;
    this.chatLog = readChat(readJson(path));
    this.writeMeta();
    this.emit('change', 'chat');
  }

  /** Deletes a stored conversation's file; when it is the current one, the chat is empty and the next message starts a new one. */
  deleteChat(id: string): void {
    const path = join(this.dir, 'chats', `${id}.json`);
    if (!SAFE_ID.test(id) || !existsSync(path)) throw new Refusal('That conversation no longer exists.');
    rmSync(path);
    if (id === this.meta.currentChat) {
      delete this.meta.currentChat;
      this.chatLog = [];
      this.writeMeta();
    }
    this.emit('change', 'chat');
  }

  get chatBusy(): boolean {
    return this.chatBusyValue;
  }

  setChatBusy(busy: boolean): void {
    if (busy === this.chatBusyValue) return;
    this.chatBusyValue = busy;
    this.emit('change', 'chat');
  }

  get chatRun(): ChatRun | undefined {
    return this.chatRunValue;
  }

  /** Starts an answer to `text`: running at `step`, with a controller of its own. Returns its signal. */
  startChatRun(text: string, step: string): AbortSignal {
    this.chatController = new AbortController();
    this.chatRunValue = { state: 'running', step, text };
    this.emit('change', 'chat');
    return this.chatController.signal;
  }

  /** Names the step the running answer is at. */
  setChatStep(step: string): void {
    const run = this.chatRunValue;
    if (run?.state !== 'running' || run.step === step) return;
    this.chatRunValue = { ...run, step };
    this.emit('change', 'chat');
  }

  /** Stops the running answer: its request is aborted and the run is `stopped`. False when none is running. */
  stopChatRun(): boolean {
    const run = this.chatRunValue;
    if (run?.state !== 'running') return false;
    this.chatController?.abort();
    this.chatRunValue = { state: 'stopped', text: run.text };
    this.emit('change', 'chat');
    return true;
  }

  /** Marks a running answer failed with a one-line reason. A stopped answer stays stopped. */
  failChatRun(reason: string): void {
    const run = this.chatRunValue;
    if (run?.state !== 'running') return;
    this.chatRunValue = { state: 'failed', reason, text: run.text };
    this.emit('change', 'chat');
  }

  /** Ends the answer's state: a running one is cleared, and `all` clears a stopped or failed one too. */
  endChatRun(all = false): void {
    const run = this.chatRunValue;
    if (!run || (run.state !== 'running' && !all)) return;
    this.chatRunValue = undefined;
    this.emit('change', 'chat');
  }

  /** The messages that wait for the answer being written, oldest first (not persisted, like `chatBusy`). */
  get chatQueue(): readonly string[] {
    return this.chatQueueValue.map((waiting) => waiting.text);
  }

  /** `carried` is kept with the message and given back with it; the store does not read it. */
  queueChatMessage(text: string, carried?: unknown): void {
    this.chatQueueValue.push({ text, carried });
    this.emit('change', 'chat');
  }

  /** Takes the oldest waiting message off the queue. */
  takeQueuedChatMessage(): { text: string; carried?: unknown } | undefined {
    const next = this.chatQueueValue.shift();
    if (next !== undefined) this.emit('change', 'chat');
    return next;
  }

  /** The id is the UTC start time; `-2`, `-3`, … are added when that file already exists. */
  private startChat(now: Date): string {
    const base = chatIdOf(now);
    let id = base;
    for (let n = 2; existsSync(join(this.dir, 'chats', `${id}.json`)); n++) id = `${base}-${n}`;
    this.meta.currentChat = id;
    this.chatLog = [];
    this.writeChat();
    this.writeMeta();
    return id;
  }

  private writeChat(): void {
    writeAtomic(join(this.dir, 'chats', `${this.meta.currentChat}.json`), JSON.stringify(this.chatLog, null, 2) + '\n');
  }

  /** Describes everything that GitHub does not have yet; empty when all is shared. */
  unshared(): string {
    const parts: string[] = [];
    if (this.meta.flowDirty) parts.push(`flow:${JSON.stringify(this.flowValue)}`);
    if (this.meta.flowsDirty) parts.push(`flows:${JSON.stringify(this.flows())}`);
    if (this.meta.closeIssues.length > 0) parts.push(`close:${this.meta.closeIssues.join(',')}`);
    for (const agent of this.agents()) {
      if (agent.dirty || agent.issue === undefined) parts.push(`agent:${JSON.stringify([agent.name, agent.description, agent.instructions, harnessSetting(agent), agent.model, agent.tools, agent.role, agent.interface])}`);
    }
    for (const spec of this.specMap.values()) {
      if (spec.dirty) parts.push(`spec:${spec.id}:${spec.updatedAt}:${spec.pendingComments.length}`);
    }
    return parts.join('\n');
  }

  // Activity log

  /** Runs `fn`; every line the log gets meanwhile carries `origin`. Used for one action of the command line or MCP at a time. */
  async withOrigin<T>(origin: Origin | undefined, fn: () => Promise<T>): Promise<T> {
    // Kept for the chain of this call only, so that two requests that overlap never see each other's origin. It ends
    // with the action: an agent that the action started and that works on afterwards writes its lines without one.
    const scope = { origin, open: true };
    try {
      return await this.origins.run(scope, fn);
    } finally {
      scope.open = false;
    }
  }

  /** The origin of the action being run now, for a line that is written after the action has returned. */
  get origin(): Origin | undefined {
    const scope = this.origins.getStore();
    return scope?.open ? scope.origin : undefined;
  }

  /** `origin` is given by a caller that writes its line later than the action it belongs to; otherwise the current one is used. */
  log(agent: string, message: string, traceId?: string, origin: Origin | undefined = this.origin): void {
    const entry: LogEntry = { time: new Date().toISOString(), agent, message, ...(traceId ? { traceId } : {}), ...(origin ? { origin } : {}) };
    this.logEntries.push(entry);
    if (this.logEntries.length > MAX_LOG) this.logEntries = this.logEntries.slice(-MAX_LOG);
    // A read may note a refused file: a read-only store does not write it.
    if (!this.readOnly) writeAtomic(join(this.dir, 'activity.jsonl'), this.logEntries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    this.emit('change', 'log');
  }

  activity(): LogEntry[] {
    return this.logEntries;
  }

  // Step ledger: `.agent-mut/steps.jsonl`, of this machine; sync posts its flagged step records as comments and reads
  // those of every workspace into `.agent-mut/steps-remote.json`.

  /**
   * Every step and call that is known: the ledger in the order it was appended, then the steps of other workspaces,
   * each record once. What the views count.
   */
  steps(): LedgerEntry[] {
    return this.records().filter((entry): entry is LedgerEntry => entry.kind !== 'usage');
  }

  /** `steps()` with the usage records. */
  private records(): Recorded[] {
    const remote = Object.values(this.remote.records);
    if (remote.length === 0) return [...this.ledger];
    this.ledgerIds ??= recordIds(this.ledger);
    const cards = new Map(this.allSpecs().flatMap((spec) => (spec.issue === undefined ? [] : [[spec.issue, spec.id] as const])));
    return mergeSteps(this.ledger, this.ledgerIds, remote, { issueOf: (card) => this.specMap.get(card)?.issue, cardOf: (issue) => cards.get(issue) });
  }

  /** The entries of this machine's ledger alone, in the order they were appended: what the outbox posts from. */
  localSteps(): LedgerEntry[] {
    return this.ledger.filter((entry): entry is LedgerEntry => entry.kind !== 'usage');
  }

  /** The whole local ledger, usage records included. */
  localRecords(): Recorded[] {
    return [...this.ledger];
  }

  /** The cache of the records read from GitHub. */
  remoteSteps(): RemoteSteps {
    return this.remote;
  }

  saveRemoteSteps(next: RemoteSteps): void {
    const changed = JSON.stringify(next.records) !== JSON.stringify(this.remote.records);
    this.remote = next;
    writeAtomic(join(this.dir, REMOTE_FILE), JSON.stringify(next) + '\n');
    if (changed) this.emit('change', 'steps');
  }

  /** Records an entry. Never throws: a failed write is noted once in the activity log, and the work goes on. */
  appendStep(entry: Recorded): void {
    // The line replaces the file of the running step.
    if (entry.kind === 'step' && entry.id !== undefined && SAFE_ID.test(entry.id)) rmSync(join(this.dir, OPEN_DIR, `${entry.id}.json`), { force: true });
    this.ledger.push(entry);
    this.ledgerIds = undefined;
    try {
      appendLedgerLine(join(this.dir, LEDGER_FILE), entry);
    } catch (error) {
      if (!this.ledgerFailed) {
        this.ledgerFailed = true;
        try {
          this.log('ledger', `could not write ${LEDGER_FILE}: ${error instanceof Error ? error.message : String(error)}`);
        } catch {
          // The activity log cannot be written either: the step still goes on.
        }
      }
    }
    this.emit('change', 'steps');
  }

  private writeFlow(): void {
    writeAtomic(join(this.dir, 'flow.json'), JSON.stringify(this.flowValue, null, 2) + '\n');
  }

  private writeMeta(): void {
    writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta, null, 2) + '\n');
  }
}
