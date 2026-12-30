// Sharing through GitHub issues.
//   spec   <-> an issue labelled `spec`; its column is the label `flow:<column id>`
//   flow   <-> one issue labelled `agent-mut:flow` with the definition in a JSON block
//   flows  <-> one issue labelled `agent-mut:flows` with `flows.json` in a JSON block, once that file exists
//   agent  <-> an issue labelled `agent-mut:agent` with the whole agent (see `agent-issue.ts`)
// Saved screens are not synced: an issue labelled `agent-mut:views` is never read or written.
// A local change that has not been shared yet (dirty) wins over the remote copy, except for a spec's title and body:
// those are compared with what was last seen of each side, and an edit of both is a conflict (see `core/conflict.ts`).
// An agent's tools, role and interface are shared too, and like the rest only an admin's edit of them is applied.
// The rest of what a spec shares is in a hidden block at the end of its issue's body (see `spec-block.ts`), compared
// field by field (see `block-merge.ts`); the text that a spec holds is the body without it.
// Each spec a sync pulled or pushed and changed, or failed to share, is one `sync-spec` trace, through the recorder
// its caller passes (nothing of Langfuse is imported here).

import { createHash } from 'node:crypto';
import { BUS_LABEL, TASK_LABEL, parseStepComment } from '../bus/marker.ts';
import { flushOutbox, outboxProblem } from './outbox.ts';
import { refreshSteps } from './step-cache.ts';
import { RUN_LABEL, refreshRuns } from './run-issue.ts';
import { compare, judge, mark, pulledOver, pushedAs, sameAsStamp, seenAs, stamp, textHash } from '../core/conflict.ts';
import { encodeJson, keepLocal, stripLocalPaths } from '../core/local-paths.ts';
import { PlainRefusal, Refusal, UnsettledRefusal } from '../core/refusal.ts';
import { sentence, syncText } from './failure.ts';
import { isGitHubError, lacksProjectScope } from './gh.ts';
import type { Mark, Text, Verdict } from '../core/conflict.ts';
import { MARKED_ON_GITHUB, applyFields, emptyFields, localFields, mergeBlock, sameField, sameFields, withField, writtenBase } from './block-merge.ts';
import { joinDamagedBody, joinIssueBody, splitIssueBody } from './spec-block.ts';
import type { Block, BlockFields } from './spec-block.ts';
import { DEFAULT_BUDGETS, DEFAULT_FLOW_ID, FLOW_LABEL_PREFIX, HUMAN_LABEL, ITERATION_LABEL, SPEC_LABEL, columnLabel, definitionOf, fallbackColumn, normalizeFlow, readFlows } from '../core/flow.ts';
import type { Flow, Flows } from '../core/flow.ts';
import { DEFAULT_HARNESS, TOOL_HARNESSES, harnessById, harnessChoice, harnessList, harnessSetting, toolUnavailable } from '../agents/harness.ts';
import type { HarnessChoice } from '../agents/harness.ts';
import { AGENT_NAME, normalizeTools } from '../core/store.ts';
import type { AgentDef, Spec, SpecComment, Store, Tool } from '../core/store.ts';
import { AGENT_MARKER, parseAgentIssue, renderAgentIssue, withCopiedHash } from './agent-issue.ts';
import type { StepRecorder } from '../agents/step-trace.ts';
import type { GitHub, Issue, IssueComment } from './gh.ts';
import { HUMAN_NEEDED_LABEL, unlabelHumanNeeded } from './labels.ts';
import { alignOptions, ensureHumanNeeded, humanNeededProblem, projectProblem, scopeProblem, syncHumanNeeded, syncProject } from './project.ts';
import type { ProjectSyncOptions } from './project.ts';
import { refreshStanding, requireAdmin, roleOfLogin, roleOfPermission } from './roles.ts';
import { budgetsInput, limitsOf, mergeLimits } from '../core/budget.ts';
import type { Limits } from '../core/budget.ts';

export const FLOW_ISSUE_LABEL = 'agent-mut:flow';
export const FLOWS_ISSUE_LABEL = 'agent-mut:flows';
export const AGENT_ISSUE_LABEL = 'agent-mut:agent';
/** The label of the views issue that earlier versions wrote. It stays as it is on GitHub, and is never a spec. */
const VIEWS_LABEL = 'agent-mut:views';

export interface SyncReport {
  pulled: number;
  pushed: number;
  comments: number;
  notes: string[];
  /** Why the GitHub Project was not, or not fully, synced. Apart from `notes`: it does not make the sync fail. */
  project?: string;
}

export function jsonBlock(value: unknown): string {
  return '```json\n' + encodeJson(value, 2) + '\n```';
}

export function extractJsonBlock(body: string): unknown {
  const match = /```json[ \t]*\r?\n([\s\S]*?)\r?\n```/.exec(body);
  if (!match) return undefined;
  try {
    return JSON.parse(match[1]!);
  } catch {
    return undefined;
  }
}

const normalizeText = (text: string): string => text.replace(/\r\n/g, '\n');

/** What a sync can change of a spec, in the order the `changed` metadata of its `sync-spec` trace lists them. */
export const SYNC_FIELDS = ['title', 'body', 'labels', 'column', 'comments', 'state'] as const;
export type SyncField = (typeof SYNC_FIELDS)[number];

/** A spec, or its issue, as a sync compares it before and after a pull or a push. A field left out counts as empty. */
export type SyncedState = Partial<{ title: string; body: string; labels: readonly string[]; column: string; comments: readonly string[]; state: string }>;

/** The status message of a failed `sync-spec` under the content mode `metadata`, where the real reason may name the spec. */
export const SYNC_FAILED = 'The sync failed on this spec; the reason is in the activity log.';

/**
 * A field in a form where a difference of form is no change: line endings and trailing space, the order of labels and
 * comments, and local paths, which GitHub holds replaced.
 */
function comparable(state: SyncedState, field: SyncField): string {
  const value = state[field];
  if (value === undefined) return field === 'labels' || field === 'comments' ? '[]' : '';
  if (typeof value === 'string') return stripLocalPaths(field === 'body' ? normalizeText(value).trimEnd() : value.trim());
  return JSON.stringify([...new Set(value)].sort());
}

/** The fields that differ between `before` and `after`, in the order of `SYNC_FIELDS`; empty when nothing changed. */
export function changedFields(before: SyncedState, after: SyncedState): SyncField[] {
  return SYNC_FIELDS.filter((field) => comparable(before, field) !== comparable(after, field));
}

/** The state of an issue: `open`, `closed`, or `not planned` for an archived spec. */
const issueState = (closed: boolean, archived: boolean): string => (archived ? 'not planned' : closed ? 'closed' : 'open');
/** The labels without the column label `flow:<column id>`: the column is a field of its own. */
const withoutColumn = (labels: readonly string[]): string[] => labels.filter((l) => !l.startsWith(FLOW_LABEL_PREFIX));
/** A stored comment, whole, so that an edit of it is a change. */
const commentKey = (comment: SpecComment): string => JSON.stringify(comment);

/** A local spec as a pull compares it; its labels are those agent-mut sets for it. */
function specState(spec: Pick<Spec, 'title' | 'body' | 'column' | 'humanNeeded' | 'archived'>, flow: Flow): SyncedState {
  const closes = flow.columns.find((column) => column.id === spec.column)?.closes === true;
  return {
    title: spec.title,
    body: spec.body,
    labels: [SPEC_LABEL, ...(spec.humanNeeded === undefined ? [] : [HUMAN_LABEL])],
    column: spec.column,
    state: issueState(closes, spec.archived === true),
  };
}

/** An issue as a push compares it: its column is its `flow:` label. */
function issueSyncState(issue: Issue): SyncedState {
  const closed = issue.state === 'closed';
  return {
    title: issue.title,
    body: splitIssueBody(issue.body).text,
    labels: withoutColumn(issue.labels),
    column: issue.labels.find((l) => l.startsWith(FLOW_LABEL_PREFIX))?.slice(FLOW_LABEL_PREFIX.length) ?? '',
    state: issueState(closed, closed && issue.stateReason === 'not_planned'),
  };
}

/** What a sync changed of each spec, and why it failed on one; recorded at its end as one `sync-spec` trace per spec. */
class SpecChanges {
  private readonly specs = new Map<string, { fields: Set<SyncField>; failure?: string }>();
  /** The specs whose issue this sync has written to. */
  readonly written = new Set<string>();
  /** The specs whose issue a failed call of this sync may have written to. */
  readonly unsettled = new Set<string>();

  private entry(specId: string): { fields: Set<SyncField>; failure?: string } {
    let entry = this.specs.get(specId);
    if (!entry) {
      entry = { fields: new Set() };
      this.specs.set(specId, entry);
    }
    return entry;
  }

  note(specId: string, fields: readonly SyncField[]): void {
    if (fields.length === 0) return;
    const entry = this.entry(specId);
    for (const field of fields) entry.fields.add(field);
  }

  fail(specId: string, reason: string): void {
    this.entry(specId).failure = reason;
  }

  /** One trace per spec that changed or failed, with the spec as it is now (a new issue gives it its session). Never throws. */
  record(store: Store, recorder: StepRecorder): void {
    for (const [id, { fields, failure }] of this.specs) {
      const changed = SYNC_FIELDS.filter((field) => fields.has(field));
      if (changed.length === 0 && failure === undefined) continue;
      try {
        const spec = store.getSpec(id);
        if (!spec) continue;
        const comments = fields.has('comments') ? { comments: store.comments(id).map((c) => c.body) } : {};
        recorder(spec, 'sync-spec', {
          outcome: failure === undefined ? 'done' : 'failed',
          reason: failure,
          redactedReason: SYNC_FAILED,
          actor: 'sync',
          metadata: { changed: changed.join(',') },
          input: { title: spec.title, text: spec.body, ...comments },
          log: { agent: 'sync', message: failure === undefined ? `synced "${spec.title}": ${changed.join(', ')}` : `could not sync "${spec.title}": ${failure}` },
        });
      } catch {
        // Recording never fails the sync.
      }
    }
  }
}

function flowIssueBody(flow: Flow): string {
  return [
    'This issue shares the **agent-mut flow**: the board columns and the agent that works in each one.',
    'It is written by agent-mut. Change the flow in agent-mut and sync, or edit the JSON below and sync to pull it.',
    '',
    jsonBlock(flow),
  ].join('\n');
}

/** The refused harnesses already logged, so that each one is logged once. */
const refusedHarness = new WeakMap<Store, Set<string>>();

/**
 * The harness an agent issue names. An unknown id is ignored with a note, and an unavailable one is
 * refused with a note in the activity log; in both the agent keeps its local harness.
 */
function sharedHarness(store: Store, report: SyncReport, name: string, shared: unknown, local: HarnessChoice): HarnessChoice {
  if (shared === undefined || shared === null || shared === DEFAULT_HARNESS) return {};
  const entries: unknown[] = Array.isArray(shared) && shared.length > 0 ? shared : [shared];
  for (const entry of entries) {
    const harness = typeof entry === 'string' ? harnessById(entry) : undefined;
    if (!harness) {
      report.notes.push(`The agent "${name}" names an unknown harness (${JSON.stringify(entry)}); it was ignored and the agent keeps its local harness.`);
      return local;
    }
    if (harness.unavailable) {
      const seen = refusedHarness.get(store) ?? new Set<string>();
      refusedHarness.set(store, seen);
      if (!seen.has(`${name}:${harness.id}`)) {
        seen.add(`${name}:${harness.id}`);
        store.log('sync', `the agent "${name}" names ${harness.name}, which is ${harness.unavailable}; it keeps its local harness`);
      }
      return local;
    }
  }
  return harnessChoice(entries as string[]);
}

/** What a pull compares of an agent. Settings it does not have count as none, however they are written. */
function agentValues(agent: AgentDef): unknown[] {
  const screen = agent.interface && agent.interface.length > 0 ? agent.interface : undefined;
  // `external` and the switch only when set: the text of every other agent stays as versions that were refused before
  // have it stored.
  return [agent.description, agent.instructions, agent.issue, harnessSetting(agent), agent.model, normalizeTools(agent.tools), agent.role, screen, ...(agent.external ? [true] : []), ...(agent.active === false ? ['off'] : [])];
}

const comparableAgent = (agent: AgentDef): string => encodeJson(agentValues(agent));

/** Whether `stored` is this version of the issue with the agent as it is; one stored before holds the unreplaced text. */
const refusedAs = (stored: string | undefined, version: string, agent: AgentDef): boolean =>
  stored === `${version}|${comparableAgent(agent)}` || stored === `${version}|${JSON.stringify(agentValues(agent))}`;

/** Writes a line of the agent builder to the activity log once for each `key`. */
function logOnce(store: Store, key: string, text: string): void {
  const seen = noted.get(store) ?? new Set<string>();
  noted.set(store, seen);
  if (seen.has(key)) return;
  seen.add(key);
  store.log('agent', text);
}

/** The column an issue belongs to, from its state and `flow:` label. */
export function columnOfIssue(issue: Issue, flow: Flow): string {
  const closing = flow.columns.find((column) => column.closes);
  if (issue.state === 'closed' && closing) return closing.id;
  const labelled = flow.columns.find((column) => issue.labels.includes(columnLabel(column.id)));
  if (labelled && !(labelled.closes && issue.state === 'open')) return labelled.id;
  return fallbackColumn(flow);
}

/** The edits of the flow issue that were already noted, so that each one is noted once. */
const noted = new WeakMap<Store, Set<string>>();

/**
 * Whether an admin made the last edit of the flow issue. A refused edit gets one note in the activity log. `failed` is
 * called when the editor could not be checked.
 */
async function editedByAdmin(store: Store, github: GitHub, issue: Issue, kind: 'flow' | 'agent' = 'flow', failed?: () => void): Promise<boolean> {
  return (await editRefusal(store, github, issue, kind, failed)) === undefined;
}

/** Why the last edit of an issue is not taken, noted once in the activity log; undefined when an admin made it. */
async function editRefusal(store: Store, github: GitHub, issue: Issue, kind: 'flow' | 'agent', failed?: () => void): Promise<string | undefined> {
  let editor: string | undefined;
  let problem: string | undefined;
  try {
    editor = await github.lastEditor(issue.number);
    if (editor !== undefined && roleOfPermission(await github.permissionOf(editor)) === 'admin') return undefined;
  } catch (error) {
    problem = syncText(error);
    failed?.();
  }
  // A public message is whole sentences, so it follows as its own.
  const why = problem ? `its editor could not be checked. ${problem}` : `${editor ?? 'its editor'} is not an admin`;
  const key = `${issue.number}@${issue.updatedAt}`;
  const seen = noted.get(store) ?? new Set<string>();
  noted.set(store, seen);
  if (!seen.has(key)) {
    seen.add(key);
    store.log(kind, `ignored an edit of the ${kind} issue #${issue.number}: ${why}`);
  }
  return why;
}

/** The limits in effect: every limit, with the default where `limits` names none. */
const inEffect = (limits: Limits): Limits => ({ ...limitsOf(DEFAULT_BUDGETS), ...limits });

/**
 * Shares `flow.json` through the flow issue. An action is not queued behind a sync, so either flow file can change
 * during any wait: then nothing is written over it, the dirty marks stay for the next sync, and undefined is returned.
 */
async function syncFlow(store: Store, github: GitHub, report: SyncReport): Promise<FlowSynced | undefined> {
  const remote = (await github.listIssues(FLOW_ISSUE_LABEL, 'open')).sort((a, b) => a.number - b.number)[0];
  let read = store.flowFiles();
  const changed = (): boolean => store.flowFiles() !== read;
  const local = store.flowDirty;
  const before = encodeJson(definitionOf(store.flow));
  const synced = (): FlowSynced => ({ local: store.flowPushed, taken: !local && encodeJson(definitionOf(store.flow)) !== before });
  if (!remote) {
    const sent = store.flow;
    const created = await github.createIssue({ title: 'agent-mut flow', body: flowIssueBody(sent), labels: [FLOW_ISSUE_LABEL] });
    store.setBudgetBase(inEffect(limitsOf(sent.budgets)));
    report.pushed++;
    if (changed()) {
      store.setFlowIssue(created.number);
      return;
    }
    if (local) store.setFlowPushed(true);
    store.setFlow(sent, { dirty: false, issue: created.number });
    return synced();
  }
  const raw = extractJsonBlock(remote.body) as { budgets?: unknown } | undefined;
  // The budget limits are merged one by one; the rest of the flow is taken whole from one side.
  // The three sides are compared as the limits in effect: a limit that a side does not name is the default there. A
  // flow always has every limit once it names one, so a limit removed on GitHub would otherwise come back as a local
  // addition at the next sync.
  const base = store.budgetBase && inEffect(store.budgetBase);
  const mine = inEffect(limitsOf(store.flow.budgets));
  const named = raw ? limitsOf(raw.budgets, base) : undefined;
  // A body without a readable block says nothing about the limits: it removes none.
  let theirs = named ? inEffect(named) : (base ?? inEffect({}));
  const own = JSON.stringify(mine) !== JSON.stringify(inEffect({}));
  const neverStored = base === undefined && Object.keys(named ?? {}).length === 0;
  // What the merge has to say goes to Activity only once its result is applied.
  const notes: string[] = [];
  const say = (): void => notes.splice(0).forEach((note) => store.log('flow', note));
  const merge = (): Limits => {
    if (base === undefined) {
      if (neverStored) return mine;
      if (own && JSON.stringify(mine) !== JSON.stringify(theirs)) {
        notes.push(`the budget limits of this workspace (${JSON.stringify(mine)}) were replaced by those on GitHub (${JSON.stringify(theirs)})`);
      }
      return theirs;
    }
    const { merged, conflicts } = mergeLimits(base, mine, theirs);
    for (const name of conflicts) notes.push(`the budget limit ${name} was changed here and on GitHub: GitHub's value (${theirs[name] ?? 'removed'}) wins over ${mine[name] ?? 'removed'}`);
    return merged;
  };
  if (store.flowDirty) {
    // A change of the limits on GitHub counts only when an admin made it.
    if (base !== undefined && JSON.stringify(theirs) !== JSON.stringify(base) && !(await editedByAdmin(store, github, remote))) theirs = base;
    if (changed()) return;
    const flow = normalizeFlow({ ...store.flow, budgets: budgetsInput(merge()) });
    say();
    await github.editIssue(remote.number, { body: flowIssueBody(flow) });
    report.pushed++;
    const sent = inEffect(limitsOf(flow.budgets));
    if (changed()) {
      // The base moves only when nothing was merged in from GitHub, which `flow.json` would not hold yet.
      if (JSON.stringify(sent) === JSON.stringify(mine)) store.setBudgetBase(sent);
      return;
    }
    // Kept before the dirty mark goes: the flows issue may be reconciled only by a later sync.
    store.setFlowPushed(true);
    store.setFlow(flow, { dirty: false, issue: remote.number });
    store.setBudgetBase(sent);
    return synced();
  }
  const taken: string[] = [];
  try {
    const remoteFlow = normalizeFlow(raw);
    const merged = merge();
    // A shared flow that names no limits, merged to nothing but the defaults, still names none.
    const defaults = raw?.budgets === undefined && JSON.stringify(merged) === JSON.stringify(inEffect({}));
    const next = defaults ? remoteFlow : normalizeFlow({ ...remoteFlow, budgets: budgetsInput(merged) });
    if (encodeJson(next) !== encodeJson(store.flow)) {
      const admin = await editedByAdmin(store, github, remote);
      if (changed()) return;
      if (!admin) return synced();
      store.setFlow(keepLocal(store.flow, next), { dirty: false, issue: remote.number });
      // `flow.json` no longer holds what was pushed from here, so the local active flow no longer wins.
      if (encodeJson(definitionOf(store.flow)) !== before) store.setFlowPushed(false);
      read = store.flowFiles();
      report.pulled++;
      taken.push('took the flow from GitHub');
    }
    say();
    // The first push of limits that only this workspace has; an edit of anybody but an admin would be refused.
    if (neverStored && own) {
      const role = await roleOfLogin(github, await github.currentLogin());
      if (changed()) return;
      if (role !== 'admin') return synced();
      await github.editIssue(remote.number, { body: flowIssueBody(next) });
      report.pushed++;
    }
    // Default limits that nobody stored stay "never stored", so that limits added on GitHub later are simply taken.
    if (!neverStored || own) store.setBudgetBase(merged);
  } catch (error) {
    report.notes.push(`The flow in issue #${remote.number} was ignored: ${syncText(error, taken)}`);
  }
  return changed() ? undefined : synced();
}

function flowsIssueBody(flows: Flows): string {
  return [
    'This issue shares the **agent-mut flows**: which flow is active, and the stored ones.',
    'It is written by agent-mut.',
    '',
    jsonBlock(flows),
  ].join('\n');
}

/** What `syncFlow` did with `flow.json` in this sync. */
interface FlowSynced {
  /**
   * It held a local change, which was pushed in this sync or in an earlier one that did not get through the flows
   * issue: its columns are those of the local active flow.
   */
  local: boolean;
  /** Its title, columns or rules were replaced by those on GitHub. */
  taken: boolean;
}

/**
 * The local flows and those of the issue as one. The active id is the one whose columns `flow.json` holds. A workspace
 * that switched since the last sync keeps its stored flows; any other takes those of the issue. No stored flow is removed.
 */
function mergeFlows(store: Store, shared: Flows, flow: FlowSynced): Flows {
  const mine = store.flows();
  const theirs = keepLocal(mine, shared);
  const switched = mine.active !== (store.flowsBase ?? DEFAULT_FLOW_ID);
  const active = flow.local || (switched && !flow.taken) ? mine.active : theirs.active;
  return { active, flows: { ...theirs.flows, ...mine.flows, ...(switched ? {} : theirs.flows) } };
}

/**
 * As `syncFlow`, for `flows.json`: a local change is merged with the issue and pushed, otherwise an admin's change on
 * GitHub is taken. A change of either flow file during a wait is left to the next sync.
 */
async function syncFlows(store: Store, github: GitHub, report: SyncReport, flow: FlowSynced): Promise<void> {
  let read = store.flowFiles();
  const changed = (): boolean => store.flowFiles() !== read;
  const remote = (await github.listIssues(FLOWS_ISSUE_LABEL, 'open')).sort((a, b) => a.number - b.number)[0];
  if (changed()) return;
  const local = store.sharedFlows();
  /** The issue holds, or was read with, the active flow `active`. */
  const reconciled = (active: string): void => {
    store.setFlowsBase(active);
    if (active === store.activeFlowId()) store.setFlowPushed(false);
  };
  if (!remote) {
    // No flows are shared here or there: nothing to reconcile.
    if (!local) return store.setFlowPushed(false);
    await github.ensureLabels([{ name: FLOWS_ISSUE_LABEL, color: '5319e7', description: 'The agent-mut stored flows' }]);
    if (changed()) return;
    await github.createIssue({ title: 'agent-mut flows', body: flowsIssueBody(local), labels: [FLOWS_ISSUE_LABEL] });
    // What the issue holds now, whatever happened meanwhile.
    reconciled(local.active);
    if (!changed()) store.setFlowsDirty(false);
    report.pushed++;
    return;
  }
  const raw = extractJsonBlock(remote.body) as { flows?: unknown } | undefined;
  const shared = typeof raw?.flows === 'object' ? readFlows(raw) : undefined;
  // A pushed change of `flow.json` alone, while the issue names another active flow, is pushed here too.
  const pushedOver = flow.local && shared !== undefined && shared.active !== store.activeFlowId();
  // An editor that could not be checked: nothing is pushed, or entries that only the issue has would be dropped.
  let unchecked = false;
  const admin = (): Promise<boolean> => editedByAdmin(store, github, remote, 'flow', () => (unchecked = true));
  let push = Boolean(local && store.flowsDirty);
  if (!push && pushedOver) {
    push = await admin();
    if (changed() || unchecked) return;
  }
  if (push) {
    if (shared && encodeJson(mergeFlows(store, shared, flow)) !== encodeJson(store.flows())) {
      const theirs = await admin();
      if (changed() || unchecked) return;
      if (theirs) {
        store.writeFlows(mergeFlows(store, shared, flow));
        read = store.flowFiles();
      }
    }
    const sent = store.flows();
    await github.editIssue(remote.number, { body: flowsIssueBody(sent) });
    reconciled(sent.active);
    if (!changed()) store.setFlowsDirty(false);
    report.pushed++;
    return;
  }
  if (!shared) {
    report.notes.push(`The flows in issue #${remote.number} were ignored: it holds no readable block.`);
    return;
  }
  if (shared.active === store.activeFlowId()) store.setFlowPushed(false);
  if (local && encodeJson(shared) === encodeJson(local)) {
    store.setFlowsBase(local.active);
    return;
  }
  if (!(await editedByAdmin(store, github, remote)) || changed()) return;
  store.writeFlows(keepLocal(local, shared));
  store.setFlowsBase(shared.active);
  report.pulled++;
}

/** `recreate`: the first sync of a workspace with a GitHub that agent-mut already shares through, or a retry of it. */
async function syncAgents(store: Store, github: GitHub, report: SyncReport, recreate: boolean): Promise<void> {
  for (const issue of store.takeIssuesToClose()) {
    try {
      await github.setState(issue, 'closed');
    } catch (error) {
      report.notes.push(`Could not close agent issue #${issue}: ${syncText(error)}`);
    }
  }

  const remoteByName = new Map<string, Issue>();
  // Agents whose remote version was refused: their issue is written only after a local edit.
  const refused = new Set<string>();
  // Agents whose remote version failed a validity check, with that version (`number@updatedAt`).
  const held = new Map<string, string>();
  // Agents whose issue has the old format and does not carry the settings they have here.
  const migrate = new Set<string>();
  // Linked issues claim their name first, then issues that pass every check, then refused ones: a refused issue
  // that no local agent is linked to never hides a valid or linked one, whatever the order GitHub lists them in.
  const listed = await github.listIssues(AGENT_ISSUE_LABEL, 'open');
  const rank = (issue: Issue): number => {
    if (store.agents().some((agent) => agent.issue === issue.number)) return 0;
    const parsed = parseAgentIssue(issue.body);
    if (parsed.kind === 'invalid') return 2;
    if (parsed.kind === 'old') return 1;
    const { id, name: written, harness, tools } = parsed.agent;
    if (id !== undefined && id !== written && store.getAgent(id)) return 2;
    // Any tool goes with any harness of an external agent.
    if (parsed.agent.external) return 1;
    const runsOn = harnessList(harness === undefined ? (store.getAgent(id ?? written) ?? {}) : { harness, fallbacks: parsed.agent.fallbacks });
    return tools.some((tool) => runsOn.some((on) => !TOOL_HARNESSES.includes(on) || toolUnavailable(on, tool) !== undefined)) ? 2 : 1;
  };
  for (const issue of [0, 1, 2].flatMap((wanted) => listed.filter((i) => rank(i) === wanted))) {
    const parsed = parseAgentIssue(issue.body);
    const linked = store.agents().find((agent) => agent.issue === issue.number);
    let name: string | undefined;
    let definition: Record<string, unknown> = {};
    let problem: string | undefined;
    if (parsed.kind === 'old') {
      definition = (extractJsonBlock(issue.body) ?? {}) as Record<string, unknown>;
      if (typeof definition.name !== 'string' || !AGENT_NAME.test(definition.name) || typeof definition.instructions !== 'string') {
        report.notes.push(`Agent issue #${issue.number} has no valid definition and was ignored.`);
        continue;
      }
      name = definition.name;
    } else if (parsed.kind === 'valid') {
      const { id, name: written } = parsed.agent;
      name = linked?.name ?? id ?? written;
      const other = id === undefined || id === (linked?.name ?? written) ? undefined : store.getAgent(id);
      if (other) {
        problem = `the id "${id}" belongs to another agent`;
        name = linked?.name ?? written;
      }
    } else {
      const titled = issue.title.replace(/^agent: /, '');
      name = linked?.name ?? parsed.name ?? (AGENT_NAME.test(titled) ? titled : undefined);
      problem = parsed.reason;
    }
    if (name !== undefined) {
      if (remoteByName.has(name)) continue;
      remoteByName.set(name, issue);
    }
    let local = name === undefined ? undefined : store.getAgent(name);
    // The hash of the copy in Langfuse is a record, not a setting. The issue's is taken when it changed since it was
    // last seen here and an admin edited the issue last; a dirty agent keeps a copy that the issue does not have yet.
    const copied = problem === undefined && parsed.kind === 'valid' ? parsed.agent.langfuseHash : undefined;
    if (local && copied !== undefined && local.langfuseShared !== copied) {
      const unshared = local.langfuseHash !== undefined && local.langfuseHash !== local.langfuseShared;
      if (local.langfuseHash === copied || (await editedByAdmin(store, github, issue, 'agent'))) {
        local = { ...local, langfuseHash: local.dirty && unshared ? local.langfuseHash : copied, langfuseShared: copied };
        store.saveAgent(local);
      }
    }

    let next: AgentDef | undefined;
    let dropped: string | undefined;
    if (name !== undefined && problem === undefined) {
      const shared = parsed.kind === 'valid' ? parsed.agent : undefined;
      // A block that says nothing about the harness or the model keeps the local one.
      // The old format says nothing about `external`: the local one stays.
      const external = shared ? shared.external : local?.external;
      // An agent that is external no longer does not keep a harness that agent-mut does not start.
      const startable = external || !harnessList(local ?? {}).some((on) => harnessById(on)?.unavailable);
      const own: HarnessChoice = startable ? { harness: local?.harness, fallbacks: local?.fallbacks } : {};
      const { harness, fallbacks }: HarnessChoice = shared
        ? shared.harness === undefined
          ? own
          : harnessChoice([shared.harness, ...(shared.fallbacks ?? [])])
        : sharedHarness(store, report, name, definition.harness, own);
      // Every harness of the list has to take the tools.
      const runsOn = harnessList({ harness, fallbacks });
      const toolless = external ? undefined : runsOn.find((on) => !TOOL_HARNESSES.includes(on));
      const refusing = (tool: Tool): string | undefined => (external ? undefined : runsOn.find((on) => !TOOL_HARNESSES.includes(on) || toolUnavailable(on, tool) !== undefined));
      const model = shared ? (shared.model ?? local?.model) : typeof definition.model === 'string' && definition.model.trim() ? definition.model.trim() : undefined;
      // Only Claude Code, Google Antigravity and Anthropic API agents have tools.
      const hasTools = toolless === undefined;
      // The old format says nothing about tools, role and interface: the local ones stay.
      const impossible = (tool: Tool): boolean => refusing(tool) !== undefined;
      const kept = hasTools ? (local?.tools ?? []) : [];
      // An old-format issue keeps the local tools that its harness can have; the others would be refused once migrated.
      const tools = shared ? shared.tools : kept.filter((tool) => !impossible(tool));
      if (shared) {
        const unfit = tools.find(impossible);
        if (unfit) problem = `the tool "${unfit}" is not possible on ${harnessById(refusing(unfit)!)!.name}`;
      } else if (!hasTools && local && local.tools.length > 0) {
        dropped = `The agent "${name}" now runs on ${harnessById(toolless!)!.name}, which has no tools, so its tools were dropped.`;
      } else if (tools.length < kept.length) {
        const gone = kept.filter(impossible);
        dropped = `The agent "${name}" now runs on ${harnessById(refusing(gone[0]!)!)!.name}, which cannot have ${gone.map((tool) => `"${tool}"`).join(', ')}, so it was dropped.`;
      }
      const role = shared ? shared.role : local?.role;
      // A block without the switch means active; the old format says nothing about it, so the local one stays.
      const switchedOff = (shared ? shared.active : local?.active) === false;
      next = {
        name,
        description: keepLocal(local?.description, shared ? shared.description : typeof definition.description === 'string' ? definition.description : ''),
        instructions: keepLocal(local?.instructions, shared ? shared.instructions : normalizeText(definition.instructions as string)),
        tools,
        ...(role ? { role } : {}),
        ...(external ? { external } : {}),
        ...(switchedOff ? { active: false as const } : {}),
        harness,
        ...(fallbacks ? { fallbacks } : {}),
        model,
        interface: shared ? keepLocal(local?.interface, shared.interface) : local?.interface,
        ...(local ? { langfuseHash: local.langfuseHash, langfuseShared: local.langfuseShared } : { langfuseHash: copied, langfuseShared: copied }),
        ...(local?.langfusePrompt ? { langfusePrompt: local.langfusePrompt } : {}),
        issue: issue.number,
        dirty: false,
      };
    }
    if (problem !== undefined || !next) {
      if (name !== undefined) {
        refused.add(name);
        // Remember the refused version with the local content now: the issue is written only after a later local edit.
        // The body, not `updatedAt`: a comment on the issue is not a new version.
        const version = `${issue.number}@${createHash('sha256').update(issue.body).digest('hex').slice(0, 16)}`;
        held.set(name, version);
        if (local && !store.refusedAgent(name)?.startsWith(`${version}|`)) store.setRefusedAgent(name, `${version}|${comparableAgent(local)}`);
      }
      logOnce(store, `${issue.number}@${issue.updatedAt}:${problem}`, `refused the agent issue #${issue.number}: ${problem}`);
      continue;
    }
    // An unshared local edit wins over a valid remote version.
    if (local?.dirty) continue;
    if (!local || comparableAgent(local) !== comparableAgent(next)) {
      // Only an admin's edit changes an agent; otherwise the local agent stays and a new one is not created.
      if (!(await editedByAdmin(store, github, issue, 'agent'))) {
        refused.add(next.name);
        continue;
      }
      if (dropped) report.notes.push(dropped);
      store.saveAgent(next);
      report.pulled++;
    }
    // Taken now: an earlier refusal of this issue says nothing any more.
    store.setRefusedAgent(next.name, undefined);
    const kept = store.getAgent(next.name)!;
    // An old-format issue that names a harness agent-mut refuses is not rewritten over that value.
    const named = definition.harness;
    const rejectedHarness = parsed.kind === 'old' && [named].flat().some((id) => typeof id === 'string' && id !== DEFAULT_HARNESS && (!harnessById(id) || harnessById(id)!.unavailable !== undefined));
    if (parsed.kind === 'old' && !rejectedHarness && (kept.tools.length > 0 || kept.role !== undefined || kept.external || kept.active === false || (kept.interface?.length ?? 0) > 0)) migrate.add(kept.name);
  }

  if (recreate && listed.length > 0) store.dropSeedAgents((name) => remoteByName.has(name) || refused.has(name));

  for (const agent of store.agents()) {
    if (!agent.dirty && agent.issue !== undefined && !migrate.has(agent.name)) continue;
    if (!agent.dirty && refused.has(agent.name)) continue;
    const version = held.get(agent.name);
    // Not edited since its issue was refused: the refused version stays on GitHub.
    if (version !== undefined && refusedAs(store.refusedAgent(agent.name), version, agent)) continue;
    const body = renderAgentIssue(agent);
    if (body.split(AGENT_MARKER).length > 2) {
      logOnce(store, `marker:${agent.name}`, `did not share the agent "${agent.name}": its text contains the marker ${AGENT_MARKER}, which only the settings block may have`);
      continue;
    }
    try {
      const existing = agent.issue ?? remoteByName.get(agent.name)?.number;
      let issue = existing;
      if (existing === undefined) {
        issue = (await github.createIssue({ title: `agent: ${agent.name}`, body, labels: [AGENT_ISSUE_LABEL] })).number;
      } else {
        await github.editIssue(existing, { title: `agent: ${agent.name}`, body });
      }
      store.saveAgent({ ...agent, issue, dirty: false, langfuseShared: agent.langfuseHash });
      store.setRefusedAgent(agent.name, undefined);
      report.pushed++;
    } catch (error) {
      report.notes.push(`Agent ${agent.name} was not shared: ${syncText(error)}`);
    }
  }
}

/**
 * Copies changed instructions to Langfuse and keeps the hash of the copy in the agent's issue. Only an admin's
 * workspace writes, and only for an issue that says what the agent says here and that an admin edited last: writing the
 * hash makes this user its last editor, which must not make somebody else's edit count.
 */
async function copyAgentInstructions(store: Store, github: GitHub, report: SyncReport, copy: InstructionsCopy): Promise<void> {
  let listed: Issue[];
  try {
    listed = await github.listIssues(AGENT_ISSUE_LABEL, 'open');
  } catch (error) {
    report.notes.push(`Instructions were not copied to Langfuse: ${syncText(error)}`);
    return;
  }
  for (const agent of store.agents()) {
    const issue = listed.find((i) => i.number === agent.issue);
    if (!issue) continue;
    const parsed = parseAgentIssue(issue.body);
    const same = (text: unknown): boolean => typeof text === 'string' && stripLocalPaths(normalizeText(text).trim()) === stripLocalPaths(normalizeText(agent.instructions).trim());
    const shared = !agent.dirty && parsed.kind === 'valid' && same(parsed.agent.instructions) ? parsed.agent : undefined;
    // An old-format issue has no block to keep a hash in, so it only gets a missing prompt: without a shared hash, a
    // differing prompt may be a manual edit.
    const old = !agent.dirty && parsed.kind === 'old' && same((extractJsonBlock(issue.body) as { instructions?: unknown } | undefined)?.instructions);
    let allowed: Promise<boolean> | undefined;
    const mayWrite = async (missing = false): Promise<boolean> =>
      (shared !== undefined || (old && missing)) &&
      (allowed ??= (async () => {
        if ((await roleOfLogin(github, await github.currentLogin())) !== 'admin') return false;
        const editor = await github.lastEditor(issue.number);
        return editor !== undefined && roleOfPermission(await github.permissionOf(editor)) === 'admin';
      })());
    const copied: string[] = [];
    try {
      const hash = await copy(agent.name, mayWrite);
      if (hash === undefined) continue;
      copied.push(`copied the instructions of ${agent.name} to Langfuse`);
      // Remembered here first: after a failed write to the issue, its older hash must not cause another copy.
      // The copy went over the network: the agent may have been deleted meanwhile, and is not written back.
      const now = store.getAgent(agent.name);
      if (!now) continue;
      store.saveAgent({ ...now, langfuseHash: hash });
      if (!shared || shared.langfuseHash === hash || !(await mayWrite())) continue;
      await github.editIssue(issue.number, { body: withCopiedHash(issue.body, hash) });
      const after = store.getAgent(agent.name);
      if (after) store.saveAgent({ ...after, langfuseShared: hash });
    } catch (error) {
      report.notes.push(`The instructions of ${agent.name} were not recorded as copied to Langfuse: ${syncText(error, copied)}`);
    }
  }
}

async function pushSpec(store: Store, github: GitHub, spec: Spec, remote: Issue | undefined, report: SyncReport, changes: SpecChanges): Promise<void> {
  const column = store.flow.columns.find((c) => c.id === spec.column) ?? store.flow.columns[0]!;
  const label = columnLabel(column.id);
  const archived = spec.archived === true;
  const state = column.closes || archived ? 'closed' : 'open';
  let labels = [SPEC_LABEL, label, ...(spec.humanNeeded === undefined ? [] : [HUMAN_LABEL])];
  // The title and body go out only when they are a local change: with a "last seen", the comparison decides.
  let text: Text | undefined = { title: spec.title, body: spec.body };
  if (spec.issue !== undefined) {
    remote ??= await github.getIssue(spec.issue);
    if (spec.seen && judge(store, spec.id, textOfIssue(remote)) !== 'push') text = undefined;
    // While in conflict no title or body is written, also for a conflict of block fields only.
    if (store.getSpec(spec.id)!.theirs) text = undefined;
    // While the reason is in conflict the mark is not decided: the label stays as the issue has it.
    if (reasonHeld(store.getSpec(spec.id)!)) labels = [SPEC_LABEL, label, ...(remote.labels.includes(HUMAN_LABEL) ? [HUMAN_LABEL] : [])];
  }
  // What the issue is after the push, compared with what it was; each part is noted once GitHub has it.
  const sent = text ?? (remote && textOfIssue(remote));
  const pushed: SyncedState = { title: sent?.title, body: sent?.body, column: column.id, state: issueState(state === 'closed', archived) };
  const note = (fields: readonly SyncField[]): void => changes.note(spec.id, fields);
  let issue = spec.issue;
  let url = spec.url;

  if (issue === undefined) {
    const fields = localFields(spec);
    const created = await github.createIssue({ title: spec.title, body: joinIssueBody(spec.body, fields, false), labels });
    issue = created.number;
    url = created.url;
    changes.written.add(spec.id);
    // Record the issue at once, so a failure below cannot lead to a second issue.
    store.saveSpec({ ...store.getSpec(spec.id)!, issue, url, seen: pushedAs(spec, textOfIssue(created)), seenBlock: { fields } });
    note(changedFields({}, { ...pushed, labels: withoutColumn(labels) }));
    if (state === 'closed') await github.setState(issue, 'closed', { notPlanned: archived });
  } else {
    const current = remote?.labels ?? [];
    const addLabels = labels.filter((l) => !current.includes(l));
    const removeLabels = current.filter((l) => (l.startsWith(FLOW_LABEL_PREFIX) && l !== label) || (l === HUMAN_LABEL && !labels.includes(HUMAN_LABEL)));
    const changed = changedFields(remote ? issueSyncState(remote) : {}, {
      ...pushed,
      labels: withoutColumn([...current, ...addLabels].filter((l) => !removeLabels.includes(l))),
    });
    const out = bodyToWrite(store.getSpec(spec.id)!, spec, remote!, text);
    if (text || out || addLabels.length > 0 || removeLabels.length > 0) {
      const stored = await github.editIssue(issue, { title: text?.title, body: out?.body, addLabels, removeLabels }).catch((error: unknown) => {
        // The labels are written first, on their own: they can be on the issue although the title or body was refused.
        if (addLabels.length > 0 || removeLabels.length > 0) changes.unsettled.add(spec.id);
        throw error;
      });
      changes.written.add(spec.id);
      // Recorded at once: a failure below must not lose what GitHub now holds.
      const latest = store.getSpec(spec.id)!;
      store.saveSpec({
        ...latest,
        ...(text ? { seen: pushedAs(text, stored ? textOfIssue(stored) : text) } : {}),
        ...(out?.fields ? { seenBlock: writtenBase(latest.seenBlock, localFields(spec), out.fields) } : {}),
        ...(out?.replaced ? { damaged: undefined, replaceBlock: undefined } : {}),
      });
    }
    note(changed.filter((field) => field !== 'state'));
    if (archived && remote?.state === 'closed' && remote.stateReason !== 'not_planned') {
      // Closed as completed: reopen, then close again with the right reason.
      await github.setState(issue, 'open');
      changes.written.add(spec.id);
      await github.setState(issue, 'closed', { notPlanned: true });
    } else if (remote?.state !== state) {
      await github.setState(issue, state, { notPlanned: archived });
      changes.written.add(spec.id);
    }
    note(changed.filter((field) => field === 'state'));
  }

  const comments = [...spec.pendingComments];
  while (comments.length > 0) {
    try {
      await github.comment(issue, comments[0]!);
    } catch (error) {
      // Keep what was not posted for the next sync.
      store.saveSpec({ ...store.getSpec(spec.id)!, issue, url, pendingComments: comments });
      throw error;
    }
    comments.shift();
    changes.written.add(spec.id);
    report.comments++;
    note(['comments']);
  }

  // A change made while the push was running stays dirty.
  const latest = store.getSpec(spec.id)!;
  const unchanged = latest.updatedAt === spec.updatedAt;
  store.saveSpec({
    ...latest,
    issue,
    url,
    dirty: !unchanged,
    remoteUpdatedAt: undefined,
    // The mark as the issue now has it: while the reason is in conflict the label was left alone.
    seenRest: restOf(column.id, archived, labels.includes(HUMAN_LABEL)),
    pendingComments: latest.pendingComments.slice(spec.pendingComments.length),
  });
  report.pushed++;
}

/** Notes a push that failed, with one text for the report and the trace. */
function notShared(spec: Spec, error: unknown, report: SyncReport, changes: SpecChanges): void {
  const named = changes.written.has(spec.id) && !changes.unsettled.has(spec.id);
  const why = syncText(error, named ? [`updated the issue of "${spec.title}"`] : []);
  report.notes.push(`Spec "${spec.title}" was not shared: ${why}`);
  changes.fail(spec.id, why);
}

/** An issue's title and body as a spec holds them: the body without its hidden block. */
const textOfIssue = (issue: { title: string; body: string }): Text => ({ title: issue.title, body: splitIssueBody(issue.body).text });

/**
 * The body a push writes to an existing issue, when the text or the block has something new for it: the text to send,
 * or else the issue's own, with the block. `fields` is what the block then holds; a damaged block that stays has none.
 * Nothing while the spec is in conflict.
 */
function bodyToWrite(latest: Spec, spec: Spec, remote: Issue, text: Text | undefined): { body: string; fields?: BlockFields; replaced?: boolean } | undefined {
  if (latest.theirs) return undefined;
  const { text: theirs, block } = splitIssueBody(remote.body);
  const body = text?.body ?? theirs;
  const local = localFields(spec);
  if (block.state === 'damaged') {
    if (spec.replaceBlock) return { body: joinIssueBody(body, local, true), fields: local, replaced: true };
    return text && { body: joinDamagedBody(body, block.raw) };
  }
  if (block.state === 'absent') {
    return text || !emptyFields(local) ? { body: joinIssueBody(body, local, false), fields: local } : undefined;
  }
  const { merged, conflicts } = mergeBlock(latest.seenBlock, local, block.fields);
  const fields = conflicts.reduce((next, field) => withField(next, field, block.fields), merged);
  return text || !sameFields(fields, block.fields) ? { body: joinIssueBody(body, fields, true), fields } : undefined;
}

/** Whether the human-needed reason of a spec is marked as in conflict: until a side is chosen, neither the label nor the mark moves. */
const reasonHeld = (spec: Spec): boolean => spec.theirs?.fields?.includes('humanNeeded') === true;

/** Whether this pull would find the reason changed on both sides, so that the label must not decide the mark first. */
function reasonConflicts(spec: Spec, remote: Issue, before: BlockFields): boolean {
  if (reasonHeld(spec)) return true;
  const { block } = splitIssueBody(remote.body);
  return block.state === 'valid' && mergeBlock(spec.seenBlock, before, block.fields).conflicts.includes('humanNeeded');
}

/** The mark "damaged block", with one line in the Activity log for each damaged content. */
function markDamaged(store: Store, spec: Spec, raw: string): void {
  const damaged = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  if (spec.damaged === damaged) return;
  store.saveSpec({ ...spec, damaged });
  store.log('sync', `the hidden block of issue #${spec.issue} ("${spec.title}") is damaged or of an unknown version: the local fields were kept. Choose Keep mine to replace it.`);
}

/**
 * Brings the block fields of an issue into its spec. `before` are the spec's own fields as they were before this pull,
 * so that what the pull itself changed (the mark, the completion time of a move) is not taken for a local edit.
 */
function pullBlock(store: Store, id: string, remote: Issue, before: BlockFields): void {
  const { text, block } = splitIssueBody(remote.body);
  const spec = store.getSpec(id)!;
  if (block.state === 'damaged') return markDamaged(store, spec, block.raw);
  let next: Spec = { ...spec, damaged: undefined, replaceBlock: undefined, seenBlock: { fields: {} } };
  let conflicts: Mark['fields'] = [];
  if (block.state === 'valid') {
    const result = mergeBlock(spec.seenBlock, before, block.fields);
    conflicts = result.conflicts;
    next = { ...applyFields(next, before, result.merged, remote.labels.includes(HUMAN_LABEL)), seenBlock: result.base };
  }
  const theirs = { title: remote.title, body: text };
  const textConflict = spec.seen !== undefined && compare(spec.seen, spec, theirs) === 'conflict';
  if (conflicts.length === 0 && next.theirs?.fields) next.theirs = textConflict ? stamp(next.theirs) : undefined;
  if (JSON.stringify(localFields(spec)) !== JSON.stringify(localFields(next)) || spec.humanNeeded !== next.humanNeeded) next.updatedAt = new Date().toISOString();
  if (JSON.stringify(next) !== JSON.stringify(spec)) store.saveSpec(next);
  if (conflicts.length > 0) mark(store, store.getSpec(id)!, { ...stamp(theirs), fields: conflicts, block: block.state === 'valid' ? block.fields : {} });
}

/** Marks a spec dirty when its issue's block lacks what it holds: a local change, a converted dependency, no block yet. */
function queueBlock(store: Store, id: string, remote: Issue): void {
  const spec = store.getSpec(id)!;
  if (spec.dirty || spec.theirs) return;
  const { block } = splitIssueBody(remote.body);
  const local = localFields(spec);
  const lacks = block.state === 'damaged' ? spec.replaceBlock === true : block.state === 'absent' ? !emptyFields(local) : !sameFields(local, block.fields);
  if (lacks) store.saveSpec({ ...spec, dirty: true });
}

/** The part of a spec that is not its text: the column, whether it is archived, and the human-needed mark. */
const restOf = (column: string, archived: boolean, humanNeeded: boolean): string => JSON.stringify([column, archived, humanNeeded]);
const restOfSpec = (spec: Spec): string => restOf(spec.column, spec.archived === true, spec.humanNeeded !== undefined);

async function syncSpecs(store: Store, github: GitHub, report: SyncReport, keep: (specId: string) => boolean, changes: SpecChanges): Promise<void> {
  const flow = store.flow;
  const hasClosingColumn = flow.columns.some((column) => column.closes);
  const remotes = new Map<number, Issue>();

  for (const remote of await github.listIssues(SPEC_LABEL, 'all')) {
    // The bus issue, a task of a spec, a run, the flows and the views are never specs, also when somebody gives them the label.
    if ([BUS_LABEL, TASK_LABEL, RUN_LABEL, VIEWS_LABEL, FLOWS_ISSUE_LABEL].some((label) => remote.labels.includes(label))) continue;
    remotes.set(remote.number, remote);
    const local = store.specByIssue(remote.number);
    const column = columnOfIssue(remote, flow);
    const title = remote.title;
    const { body } = textOfIssue(remote);
    // An issue whose labels do not say this column is relabelled on the push below.
    const relabel = remote.state === 'open' && !remote.labels.includes(columnLabel(column));
    // An issue closed as "not planned" is an archived spec.
    const archived = remote.state === 'closed' && remote.stateReason === 'not_planned' ? true : undefined;

    if (!local) {
      if (remote.state === 'closed' && !hasClosingColumn && !archived) continue;
      // The column is the one the issue has, also when it is switched off here: the card stays visible and can be moved out.
      const created = store.createSpec({ title, body, column, issue: remote.number }, { arrived: true });
      const humanNeeded = remote.labels.includes(HUMAN_LABEL) ? MARKED_ON_GITHUB : undefined;
      const saved: Spec = { ...created, url: remote.url, dirty: relabel, remoteUpdatedAt: remote.updatedAt, humanNeeded, archived, assignees: remote.assignees.length > 0 ? remote.assignees : undefined, seen: seenAs({ title, body }), seenRest: restOf(column, archived === true, humanNeeded !== undefined) };
      store.saveSpec(saved);
      pullBlock(store, saved.id, remote, {});
      queueBlock(store, saved.id, remote);
      changes.note(saved.id, changedFields({}, specState(store.getSpec(saved.id)!, flow)));
      report.pulled++;
    } else {
      const before = localFields(local);
      let pulled = false;
      // With a "last seen" the comparison says what happens to the title and body; without one, today's rule does.
      const theirs = { title, body };
      let verdict: Verdict | undefined;
      if (local.seen) verdict = judge(store, local.id, theirs);
      else if (textHash(local) === textHash(theirs)) store.saveSpec({ ...local, seen: seenAs(theirs) });
      let current = store.getSpec(local.id)!;
      if (verdict === 'push' && !current.dirty) store.saveSpec((current = { ...current, dirty: true }));
      // Column, labels and state: pulled unless a local change of them waits to be shared. A spec that is dirty only
      // for its text or comments has not changed them, so a move made on GitHub is still pulled.
      const remoteRest = restOf(column, archived === true, remote.labels.includes(HUMAN_LABEL));
      const movedThere = current.seenRest !== undefined && remoteRest !== current.seenRest && restOfSpec(current) === current.seenRest;
      const pullRest = !keep(local.id) && (movedThere || (!current.dirty && current.remoteUpdatedAt !== remote.updatedAt));
      // Without a "last seen" today's rule holds: unshared text is never pulled over, also when a move there is pulled.
      const pullText = local.seen ? verdict === 'pull' && !keep(local.id) : pullRest && !current.dirty;
      if (pullRest || pullText) {
        // The label is the mark: added on GitHub it marks the spec, removed there it clears the mark.
        const held = reasonConflicts(current, remote, before);
        const humanNeeded = held ? current.humanNeeded : remote.labels.includes(HUMAN_LABEL) ? (current.humanNeeded ?? MARKED_ON_GITHUB) : undefined;
        const next: Spec = {
          ...current,
          ...(pullText ? pulledOver(current, theirs) : {}),
          ...(pullRest
            ? { column, archived, humanNeeded, humanQuestions: humanNeeded === undefined ? undefined : current.humanQuestions, url: remote.url, dirty: current.dirty || relabel, remoteUpdatedAt: remote.updatedAt, seenRest: remoteRest }
            : {}),
        };
        const changed =
          current.title !== next.title || current.body !== next.body || current.column !== next.column || current.humanNeeded !== next.humanNeeded || current.archived !== next.archived;
        if (changed) next.updatedAt = new Date().toISOString();
        store.saveSpec(next, { arrived: true });
        changes.note(local.id, changedFields(specState(current, flow), specState(next, flow)));
        if (changed) report.pulled++;
        pulled = changed;
      } else if (!current.seen && !current.dirty) {
        // Held back: what is here is what was seen, so the next sync pulls, or reports a conflict after an edit.
        store.saveSpec({ ...current, seen: seenAs(current) });
      }
      // A spec that is kept now gets the block fields at a later sync.
      if (!keep(local.id)) {
        const held = store.getSpec(local.id)!.updatedAt;
        pullBlock(store, local.id, remote, before);
        if (!pulled && store.getSpec(local.id)!.updatedAt !== held) report.pulled++;
        queueBlock(store, local.id, remote);
      }
      // In step with the issue: this is what was seen of the column, the archived state and the mark.
      const settled = store.getSpec(local.id)!;
      if (settled.seenRest !== remoteRest && restOfSpec(settled) === remoteRest) store.saveSpec({ ...settled, seenRest: remoteRest });
    }
    // Who claimed the spec is read from GitHub even when the local text is kept.
    const current = store.specByIssue(remote.number);
    const assignees = remote.assignees.length > 0 ? remote.assignees : undefined;
    if (current && JSON.stringify(current.assignees) !== JSON.stringify(assignees)) store.saveSpec({ ...current, assignees });
  }

  for (const spec of store.allSpecs()) {
    if (!spec.dirty) continue;
    try {
      await pushSpec(store, github, spec, spec.issue === undefined ? undefined : remotes.get(spec.issue), report, changes);
    } catch (error) {
      notShared(spec, error, report, changes);
      // A first push that failed: the issue's text is what was seen, so the local text is pushed next time.
      const latest = store.getSpec(spec.id);
      const remote = latest?.issue === undefined ? undefined : remotes.get(latest.issue);
      if (latest && remote && !latest.seen) store.saveSpec({ ...latest, seen: seenAs(textOfIssue(remote)) });
    }
  }
  // A spec shared just now has an issue number, which the dependencies on it name from here on.
  store.shareDependencies();
}

// agent-mut posts its agents' comments through the user's own account, so they are told apart by what they begin with.
const AGENT_COMMENT = /^(?:<!-- agent-mut:(?:bus|step) [^\n]*\n)?\*\*[^*\n]+\*\* \(agent-mut agent\):|^\*\*agent-mut run /;

/** Whether a comment was written by an agent: a bot account, or a comment that agent-mut posted for an agent. */
export function isAgentComment(comment: Pick<IssueComment, 'bot' | 'body'>): boolean {
  return comment.bot || AGENT_COMMENT.test(comment.body);
}

/** Pulls the comments of every shared spec. A failure for one spec is noted and does not stop the sync. */
async function syncComments(store: Store, github: GitHub, report: SyncReport, changes: SpecChanges): Promise<void> {
  for (const spec of store.specs()) {
    if (spec.issue === undefined) continue;
    try {
      // A step comment is a record, not discussion: the History section and the Steps tab show the steps.
      const pulled = (await github.listComments(spec.issue)).filter((c) => !parseStepComment(c.body));
      const before = store.comments(spec.id).map(commentKey);
      store.saveComments(
        spec.id,
        pulled.map((c) => ({ id: c.id, author: c.author, agent: isAgentComment(c), body: normalizeText(c.body), createdAt: c.createdAt, updatedAt: c.updatedAt })),
      );
      changes.note(spec.id, changedFields({ comments: before }, { comments: store.comments(spec.id).map(commentKey) }));
    } catch (error) {
      report.notes.push(`Comments of issue #${spec.issue} were not pulled: ${syncText(error)}`);
    }
  }
}

/**
 * A pull request that left the open list of a spec is asked for its state: merged or closed, it loses the label
 * "human needed"; still open (its description no longer closes the issue), it keeps it. Never throws; a failure is logged once.
 */
async function unlabelFinished(store: Store, github: GitHub, number: number): Promise<void> {
  let state: 'open' | 'merged' | 'closed';
  try {
    state = await github.pullRequestState(number);
  } catch (error) {
    store.log('sync', `could not read the state of pull request #${number}, so its label "${HUMAN_NEEDED_LABEL}" stays: ${syncText(error)}`);
    return;
  }
  if (state === 'open') return;
  await unlabelHumanNeeded(github, number, (text) => store.log('sync', text));
}

/** Pulls the open pull requests that close each shared spec's issue, for the board. Linking is not changed. */
async function syncPullRequests(store: Store, github: GitHub, report: SyncReport): Promise<void> {
  for (const spec of store.specs()) {
    if (spec.issue === undefined) continue;
    try {
      const found = await github.pullRequestsClosing(spec.issue);
      const pullRequests = found.map((pr) => ({ number: pr.number, url: pr.url, open: true })).sort((a, b) => a.number - b.number);
      const latest = store.getSpec(spec.id);
      if (!latest || JSON.stringify(latest.pullRequests ?? []) === JSON.stringify(pullRequests)) continue;
      for (const gone of (latest.pullRequests ?? []).filter((pr) => pr.open && !pullRequests.some((open) => open.number === pr.number))) {
        await unlabelFinished(store, github, gone.number);
      }
      // Read again: the spec may have changed while GitHub was asked.
      const current = store.getSpec(spec.id);
      if (current) store.saveSpec({ ...current, pullRequests });
    } catch (error) {
      report.notes.push(`Pull requests of issue #${spec.issue} were not pulled: ${syncText(error)}`);
    }
  }
}

/**
 * Brings the connected GitHub Project and the board in step, after the issues. A card that the project moved, and the
 * comment about an undone move, are pushed to the issue at once. A project that cannot be used is reported only.
 */
async function syncBoard(store: Store, github: GitHub, report: SyncReport, options: SyncOptions, changes: SpecChanges): Promise<void> {
  const number = store.flow.project?.number;
  if (number === undefined) return;
  let result;
  try {
    result = await syncProject(store, github, number, options);
  } catch (error) {
    const why = lacksProjectScope(error) ? scopeProblem(error) : isGitHubError(error) ? syncText(error) : projectProblem(error);
    report.project = `The GitHub Project #${number} was not synced: ${sentence(why)}`;
    return;
  }
  report.pulled += result.moved.length;
  for (const id of result.moved) changes.note(id, ['column']);
  for (const id of result.changed) {
    const spec = store.getSpec(id)!;
    try {
      if (spec.dirty) await pushSpec(store, github, spec, undefined, report, changes);
    } catch (error) {
      notShared(spec, error, report, changes);
    }
  }
  // After the pushes above: a moved card may have lost its "human needed" label.
  const problems = [...result.problems, ...(await syncHumanNeeded(github, result.projectId, result.items))];
  if (problems.length > 0) report.project = `The GitHub Project #${number} was not fully synced: ${sentence(problems.join('; '))}`;
  if (result.waiting.length > 0) {
    const waits = `Moved on the GitHub Project and waiting: ${result.waiting.join(', ')}.`;
    report.project = report.project ? `${report.project} ${waits}` : waits;
  }
}

/**
 * `agent-mut project connect [number]`: links the project with that number, or keeps the connected one, or creates one
 * named after the repository; brings its Status options in line with the columns; creates its "Human needed" field;
 * stores the link in the flow issue. It writes the Status of no item: only sync does. Returns what to tell the user.
 */
export function connectProject(store: Store, github: GitHub, number?: number): Promise<string> {
  return inTurn(store, async () => {
    await refreshStanding(github);
    await requireAdmin(github, 'connect a GitHub Project');
    // Before anything is written: a token without the scope to write projects changes nothing.
    try {
      await github.projectAccess(true);
    } catch (error) {
      const message = `The GitHub Project cannot be connected: ${projectProblem(error)}.`;
      if (lacksProjectScope(error)) throw new PlainRefusal(message);
      // A failure of GitHub keeps its own class, so that it is worded as one; any other is not a refusal.
      throw isGitHubError(error) ? error : new Error(message);
    }
    const report: SyncReport = { pulled: 0, pushed: 0, comments: 0, notes: [] };
    await github.ensureLabels([{ name: FLOW_ISSUE_LABEL, color: '5319e7', description: 'The agent-mut flow definition' }]);
    // The link another machine stored is used, and the new one is written onto the shared flow.
    await syncFlow(store, github, report);
    let target = number ?? store.flow.project?.number;
    if (target === undefined) {
      target = await github.createProject(github.repo.split('/')[1]!);
      // Kept at once: a failure below must not make a rerun create a second project.
      store.setFlow({ ...store.flow, project: { number: target } }, { dirty: true });
    }
    // The label and the flow are written by now: a refusal of the project cannot say that nothing changed.
    const project = await github.getProject(target).catch((error: unknown) => {
      throw error instanceof PlainRefusal ? new UnsettledRefusal(`GitHub Project #${target} cannot be used: ${error.message}.`) : error;
    });
    await github.linkProject(target);
    const { extras } = await alignOptions(store, github, target, project, await github.listProjectItems(project.id));
    if (store.flow.project?.number !== target) store.setFlow({ ...store.flow, project: { number: target } }, { dirty: true });
    if (store.flowDirty) await syncFlow(store, github, report);
    // A problem with the field does not undo the link: the next sync tries again.
    let field = '';
    try {
      await ensureHumanNeeded(github, project.id);
    } catch (error) {
      field = ` Not set up, ${sentence(humanNeededProblem(error))}`;
    }
    const kept = extras.length > 0 ? ` Kept the Status options that items use and no column has (${extras.join(', ')}); the next sync moves those items.` : '';
    store.log('sync', `connected the GitHub Project #${target} "${project.title}"`);
    return `Connected the GitHub Project #${target} "${project.title}".${kept}${field} Run \`agent-mut sync\` to put the specs on it.`;
  });
}

/** `copyInstructions` of `agents/instructions.ts`, bound to a store and its Langfuse client. */
export type InstructionsCopy = (agent: string, mayWrite: (missing: boolean) => Promise<boolean>) => Promise<string | undefined>;

export interface SyncOptions {
  /** Copies an agent's changed instructions to Langfuse; left out when Langfuse is off. */
  instructions?: InstructionsCopy;
  /** Moves a card that was moved on the GitHub Project, as a move by hand does; left out, the column's agent is not started. */
  move?: ProjectSyncOptions['move'];
  /**
   * Says whether a spec's local text is kept even when the issue changed (it is pulled
   * by a later sync). Asked at the moment the spec would be replaced, not when the sync
   * starts: the answer can change while the sync waits for GitHub.
   */
  keep?: (specId: string) => boolean;
  /**
   * Records the `sync-spec` step of each spec the sync pulled or pushed and changed, or failed to share. Built by the
   * caller from its workspace (`stepRecorder` of `step-trace.ts`); left out, nothing is recorded.
   */
  record?: StepRecorder;
  /** `agent-mut rebuild`: also restores the records of ended runs, as the first sync of a workspace does. */
  restore?: boolean;
}

const active = new WeakMap<Store, Promise<SyncReport>>();

/** The last sync or conflict choice of each store that has not ended yet. */
const turns = new WeakMap<Store, Promise<unknown>>();

/** Runs `fn` after the syncs and conflict choices of the store that are under way, so that none reads an old issue. */
function inTurn<T>(store: Store, fn: () => Promise<T>): Promise<T> {
  const before = turns.get(store);
  const next = before ? before.then(fn) : fn();
  const settled: Promise<void> = next.then(
    () => {},
    () => {},
  ).then(() => {
    if (turns.get(store) === settled) turns.delete(store);
  });
  turns.set(store, settled);
  return next;
}

/** Syncs unless a sync of this store is already running; then it waits for that one and returns its report. */
export function syncOnce(store: Store, github: GitHub, options: SyncOptions = {}): Promise<SyncReport> {
  const current = active.get(store);
  if (current) return current;
  const next = inTurn(store, () => syncAll(store, github, options)).finally(() => active.delete(store));
  active.set(store, next);
  return next;
}

/** A spec with something to choose: marked "conflict", or, for "Keep mine", "damaged block". Anything else is refused. */
function marked(store: Store, id: string, damagedToo: boolean): Spec & { issue: number } {
  const spec = store.getSpec(id);
  if (!spec) throw new Refusal('That spec no longer exists.');
  if (!(spec.theirs || (damagedToo && spec.damaged)) || spec.issue === undefined) throw new Refusal(`"${spec.title}" has no conflict to resolve.`);
  return spec as Spec & { issue: number };
}

/** Reads the issue again. A choice made against an older "theirs" writes nothing: the newer one is recorded instead. */
async function reread(store: Store, github: GitHub, id: string, damagedToo = false): Promise<{ spec: Spec & { issue: number }; remote: Issue; theirs: Text; block: Block }> {
  const remote = await github.getIssue(marked(store, id, damagedToo).issue);
  const spec = marked(store, id, damagedToo);
  const { block } = splitIssueBody(remote.body);
  const theirs = textOfIssue(remote);
  const again = (what: string): Refusal => new Refusal(`The issue of "${spec.title}" changed again. Nothing was written: look at its new ${what} and choose again.`);
  if (!spec.theirs) {
    if (block.state !== 'damaged') {
      store.saveSpec({ ...spec, damaged: undefined, replaceBlock: undefined });
      throw again('block, after a sync,');
    }
    return { spec, remote, theirs, block };
  }
  const { fields, block: seen = {} } = spec.theirs;
  // A field that came into conflict since the mark was shown: the person has not seen it, so nothing is chosen for it.
  const unseen = block.state === 'valid' ? mergeBlock(spec.seenBlock, localFields(spec), block.fields).conflicts.filter((field) => !fields?.includes(field)) : [];
  const moved = (block.state === 'valid' && fields?.some((field) => !sameField(field, block.fields, seen)) === true) || unseen.length > 0;
  if (!sameAsStamp(theirs, spec.theirs) || moved) {
    const listed = [...(fields ?? []), ...unseen];
    store.saveSpec({ ...spec, theirs: { ...stamp(theirs), ...(listed.length > 0 ? { fields: listed, block: block.state === 'valid' ? block.fields : seen } : {}) } });
    throw again(moved ? 'fields' : 'text');
  }
  return { spec, remote, theirs, block };
}

/**
 * "Keep mine": writes the local title and body, and the local values of the block fields in conflict, to the issue and
 * clears the marks. A damaged block is replaced by a fresh one. `who` chose it.
 */
export function keepMine(store: Store, github: GitHub, id: string, who: string): Promise<string> {
  return inTurn(store, async () => {
    const { spec, remote, theirs, block } = await reread(store, github, id, true);
    const local = localFields(spec);
    const fields = block.state === 'valid' ? mergeBlock(spec.seenBlock, local, block.fields).merged : local;
    // A conflict of block fields only, with a text that changed on the issue alone: that text is no part of the choice.
    const theirsOnly = spec.theirs?.fields !== undefined && spec.seen !== undefined && compare(spec.seen, spec, theirs) === 'pull';
    // Without a text of mine to write, only the block is written, around the issue's own text.
    const mineText = spec.theirs !== undefined && !theirsOnly;
    const sent = mineText ? { title: spec.title, body: spec.body } : theirs;
    const body = joinIssueBody(sent.body, fields, block.state !== 'absent');
    const stored = await github.editIssue(spec.issue, { ...(mineText ? { title: sent.title } : {}), body });
    // What changed only on the issue's side comes here too.
    const held = reasonHeld(spec);
    const latest = applyFields(store.getSpec(id)!, local, fields, held ? spec.humanNeeded !== undefined : remote.labels.includes(HUMAN_LABEL));
    const unsent = mineText && textHash(latest) !== textHash(sent);
    store.saveSpec({
      ...latest,
      ...(theirsOnly ? pulledOver(latest, theirs) : {}),
      theirs: undefined,
      damaged: undefined,
      replaceBlock: undefined,
      seenBlock: { fields },
      ...(mineText ? { seen: pushedAs(sent, stored ? textOfIssue(stored) : sent) } : {}),
      // An edit made while the text was on its way stays dirty; the next sync pushes it, and the label of a mark.
      dirty: latest.dirty || unsent || spec.theirs?.fields?.includes('humanNeeded') === true,
      // What is stored changed (a field or the text came from the issue): an open panel reloads (`updatedAt`) and keeps
      // a title or text typed since it loaded (`taken`).
      ...(theirsOnly || !sameFields(local, fields) ? { updatedAt: new Date().toISOString(), taken: (latest.taken ?? 0) + 1 } : {}),
    });
    const wrote = mineText ? 'the local title and text were written' : theirsOnly ? 'the local fields were written; the text of the issue was taken' : 'a fresh hidden block was written';
    store.log('spec', `${who} chose "Keep mine" for "${latest.title}": ${wrote} to issue #${spec.issue}`);
    return latest.title;
  });
}

/**
 * "Take theirs": replaces the local title and body, and the block fields in conflict, with the issue's and clears the
 * mark. A damaged block has no fields to take: the local ones and its mark stay. `who` chose it.
 */
export function takeTheirs(store: Store, github: GitHub, id: string, who: string): Promise<string> {
  return inTurn(store, async () => {
    const { spec, remote, theirs, block } = await reread(store, github, id);
    // A conflict of block fields only: a local text edit that the issue did not change is no part of it, and stays to be pushed.
    const mineOnly = spec.theirs?.fields !== undefined && spec.seen !== undefined && compare(spec.seen, spec, theirs) === 'push';
    let next: Spec = { ...spec, ...(mineOnly ? { dirty: true } : pulledOver(spec, theirs)), theirs: undefined, taken: (spec.taken ?? 0) + 1, updatedAt: new Date().toISOString() };
    if (block.state === 'valid') {
      const local = localFields(spec);
      const { merged, conflicts } = mergeBlock(spec.seenBlock, local, block.fields);
      const fields = conflicts.reduce((all, field) => withField(all, field, block.fields), merged);
      next = { ...applyFields(next, local, fields, remote.labels.includes(HUMAN_LABEL)), seenBlock: { fields: block.fields } };
      // The reason of the issue with its label gone is no mark: the label is the mark.
      if (reasonHeld(spec) && !remote.labels.includes(HUMAN_LABEL)) next = { ...next, humanNeeded: undefined, humanQuestions: undefined };
    }
    store.saveSpec(next);
    const took = mineOnly ? `the fields of issue #${spec.issue} replaced the local ones; the local text stays` : `the title and text of issue #${spec.issue} replaced the local ones`;
    store.log('spec', `${who} chose "Take theirs" for "${theirs.title}": ${took}`);
    return theirs.title;
  });
}

export async function syncAll(store: Store, github: GitHub, options: SyncOptions = {}): Promise<SyncReport> {
  const report: SyncReport = { pulled: 0, pushed: 0, comments: 0, notes: [] };
  const changes = new SpecChanges();
  // Asked before anything is pulled.
  const first = store.neverSynced();
  try {
    await github.ensureLabels([
      { name: SPEC_LABEL, color: '1d76db', description: 'A spec managed with agent-mut' },
      { name: FLOW_ISSUE_LABEL, color: '5319e7', description: 'The agent-mut flow definition' },
      { name: AGENT_ISSUE_LABEL, color: '5319e7', description: 'An agent-mut agent definition' },
      { name: HUMAN_LABEL, color: 'd93f0b', description: 'The spec waits for a person; agent-mut runs leave it alone' },
      { name: ITERATION_LABEL, color: 'fbca04', description: 'Work done outside the board, tracked by agent-mut iteration' },
    ]);
    const standing = await refreshStanding(github);
    if (standing.problem) report.notes.push(standing.problem);
    // Remembered before anything is pulled: after a sync that fails partway the workspace no longer looks new.
    const recreate = store.recreating || (first && (await github.listIssues(FLOW_ISSUE_LABEL, 'open')).length > 0);
    store.setRecreating(recreate);
    const flow = await syncFlow(store, github, report);
    // A flow changed while it was synced: both issues wait for the next sync.
    if (flow) await syncFlows(store, github, report, flow);
    await github.ensureLabels(
      store.flow.columns.map((column) => ({ name: columnLabel(column.id), color: 'c5def5', description: `agent-mut column: ${column.title}` })),
    );
    await syncAgents(store, github, report, recreate);
    if (options.instructions) await copyAgentInstructions(store, github, report, options.instructions);
    await syncSpecs(store, github, report, options.keep ?? (() => false), changes);
    // After the specs: a step of a spec shared just now has its issue.
    const outbox = await flushOutbox(store, github);
    const unposted = outboxProblem('sync', outbox);
    if (unposted) report.notes.push(`Steps or runs were not posted: ${unposted}`);
    const steps = await refreshSteps(store, github);
    if (steps.problem) report.notes.push(`Steps of other workspaces were not read: ${syncText(steps.error)}`);
    const runs = await refreshRuns(store, github, { restore: options.restore === true || first || recreate });
    if (runs.problem) report.notes.push(`Runs of other workspaces were not read: ${syncText(runs.error)}`);
    await syncBoard(store, github, report, options, changes);
    await syncComments(store, github, report, changes);
    await syncPullRequests(store, github, report);
    // Runs that could not be read are still to be restored.
    if (!runs.problem) store.setRecreating(false);
    return report;
  } finally {
    // One trace per spec the sync changed, also when it stopped half way. Recording never waits for the network.
    if (options.record) changes.record(store, options.record);
  }
}

export function describeReport(report: SyncReport): string {
  const parts = [`${report.pushed} shared`, `${report.pulled} pulled`];
  if (report.comments > 0) parts.push(`${report.comments} comments posted`);
  const summary = `Sync finished: ${parts.join(', ')}.`;
  return [summary, ...report.notes, ...(report.project ? [report.project] : [])].join(' ');
}
