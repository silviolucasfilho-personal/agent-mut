// Sharing through GitHub issues.
//   spec   <-> an issue labelled `spec`; its column is the label `flow:<column id>`
//   flow   <-> one issue labelled `agent-mut:flow` with the definition in a JSON block
//   agent  <-> an issue labelled `agent-mut:agent` with the definition in a JSON block
// A local change that has not been shared yet (dirty) wins over the remote copy.
// The tools of an agent are not shared: each person grants them on their own machine.
// Its harness and model are shared.

import { FLOW_LABEL_PREFIX, HUMAN_LABEL, ITERATION_LABEL, SPEC_LABEL, columnLabel, fallbackColumn, normalizeFlow } from '../core/flow.ts';
import type { Flow } from '../core/flow.ts';
import { DEFAULT_HARNESS, TOOL_HARNESSES, harnessById } from '../agents/harness.ts';
import { AGENT_NAME } from '../core/store.ts';
import type { AgentDef, Spec, Store } from '../core/store.ts';
import type { GitHub, Issue, IssueComment } from './gh.ts';
import { refreshStanding, roleOfPermission } from './roles.ts';

export const FLOW_ISSUE_LABEL = 'agent-mut:flow';
export const AGENT_ISSUE_LABEL = 'agent-mut:agent';

export interface SyncReport {
  pulled: number;
  pushed: number;
  comments: number;
  notes: string[];
}

export function jsonBlock(value: unknown): string {
  return '```json\n' + JSON.stringify(value, null, 2) + '\n```';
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

const MARKED_ON_GITHUB = 'marked "human needed" on GitHub';
const normalizeText = (text: string): string => text.replace(/\r\n/g, '\n');
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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
function sharedHarness(store: Store, report: SyncReport, name: string, shared: unknown, local: string | undefined): string | undefined {
  if (shared === undefined || shared === null || shared === DEFAULT_HARNESS) return undefined;
  const harness = typeof shared === 'string' ? harnessById(shared) : undefined;
  if (!harness) {
    report.notes.push(`The agent "${name}" names an unknown harness (${JSON.stringify(shared)}); it was ignored and the agent keeps its local harness.`);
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
  return harness.id;
}

function agentIssueBody(agent: AgentDef): string {
  const definition = {
    name: agent.name,
    description: agent.description,
    instructions: agent.instructions,
    ...(agent.harness && agent.harness !== DEFAULT_HARNESS ? { harness: agent.harness } : {}),
    ...(agent.model ? { model: agent.model } : {}),
  };
  return [`This issue shares the agent-mut agent **${agent.name}**: ${agent.description}`, '', jsonBlock(definition)].join('\n');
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

/** Whether an admin made the last edit of the flow issue. A refused edit gets one note in the activity log. */
async function editedByAdmin(store: Store, github: GitHub, issue: Issue, kind: 'flow' | 'agent' = 'flow'): Promise<boolean> {
  let editor: string | undefined;
  let problem: string | undefined;
  try {
    editor = await github.lastEditor(issue.number);
    if (editor !== undefined && roleOfPermission(await github.permissionOf(editor)) === 'admin') return true;
  } catch (error) {
    problem = message(error);
  }
  const key = `${issue.number}@${issue.updatedAt}`;
  const seen = noted.get(store) ?? new Set<string>();
  noted.set(store, seen);
  if (!seen.has(key)) {
    seen.add(key);
    const why = problem ? `its editor could not be checked (${problem})` : `${editor ?? 'its editor'} is not an admin`;
    store.log(kind, `ignored an edit of the ${kind} issue #${issue.number}: ${why}`);
  }
  return false;
}

async function syncFlow(store: Store, github: GitHub, report: SyncReport): Promise<void> {
  const remote = (await github.listIssues(FLOW_ISSUE_LABEL, 'open')).sort((a, b) => a.number - b.number)[0];
  if (!remote) {
    const created = await github.createIssue({ title: 'agent-mut flow', body: flowIssueBody(store.flow), labels: [FLOW_ISSUE_LABEL] });
    store.setFlow(store.flow, { dirty: false, issue: created.number });
    report.pushed++;
    return;
  }
  if (store.flowDirty) {
    await github.editIssue(remote.number, { body: flowIssueBody(store.flow) });
    store.setFlow(store.flow, { dirty: false, issue: remote.number });
    report.pushed++;
    return;
  }
  try {
    const remoteFlow = normalizeFlow(extractJsonBlock(remote.body));
    if (JSON.stringify(remoteFlow) !== JSON.stringify(store.flow)) {
      if (!(await editedByAdmin(store, github, remote))) return;
      store.setFlow(remoteFlow, { dirty: false, issue: remote.number });
      report.pulled++;
    }
  } catch (error) {
    report.notes.push(`The flow in issue #${remote.number} was ignored: ${message(error)}`);
  }
}

async function syncAgents(store: Store, github: GitHub, report: SyncReport): Promise<void> {
  for (const issue of store.takeIssuesToClose()) {
    try {
      await github.setState(issue, 'closed');
    } catch (error) {
      report.notes.push(`Could not close agent issue #${issue}: ${message(error)}`);
    }
  }

  const remoteByName = new Map<string, Issue>();
  for (const issue of await github.listIssues(AGENT_ISSUE_LABEL, 'open')) {
    const definition = extractJsonBlock(issue.body) as Record<string, unknown> | undefined;
    const name = definition?.name;
    if (typeof name !== 'string' || !AGENT_NAME.test(name) || typeof definition?.instructions !== 'string') {
      report.notes.push(`Agent issue #${issue.number} has no valid definition and was ignored.`);
      continue;
    }
    if (remoteByName.has(name)) continue;
    remoteByName.set(name, issue);
    const local = store.getAgent(name);
    if (local?.dirty) continue;
    const description = typeof definition.description === 'string' ? definition.description : '';
    const instructions = normalizeText(definition.instructions);
    const harness = sharedHarness(store, report, name, definition.harness, local?.harness);
    const model = typeof definition.model === 'string' && definition.model.trim() ? definition.model.trim() : undefined;
    if (!local || local.description !== description || local.instructions !== instructions || local.issue !== issue.number || local.harness !== harness || local.model !== model) {
      // Only an admin's edit changes an agent; otherwise the local agent stays and a new one is not created.
      if (!(await editedByAdmin(store, github, issue, 'agent'))) continue;
      // Tools are granted locally. Instructions that changed elsewhere must be read before they act on the repository again.
      // Only Claude Code and Anthropic API agents have tools.
      const hasTools = TOOL_HARNESSES.includes(harness ?? DEFAULT_HARNESS);
      const keepTools = local !== undefined && local.instructions === instructions && hasTools;
      if (local && local.tools.length > 0 && !keepTools) {
        report.notes.push(
          !hasTools && local.instructions === instructions
            ? `The agent "${name}" now runs on ${harnessById(harness!)!.name}, which has no tools, so its tools were dropped.`
            : `The instructions of "${name}" changed on GitHub, so its tools were switched off. Review it and enable them again.`,
        );
      }
      store.saveAgent({ name, description, instructions, tools: keepTools ? local.tools : [], harness, model, interface: local?.interface, langfuseInstructions: local?.langfuseInstructions, langfuseVersion: local?.langfuseVersion, issue: issue.number, dirty: false });
      report.pulled++;
    }
  }

  for (const agent of store.agents()) {
    if (!agent.dirty && agent.issue !== undefined) continue;
    try {
      const existing = agent.issue ?? remoteByName.get(agent.name)?.number;
      let issue = existing;
      if (existing === undefined) {
        issue = (await github.createIssue({ title: `agent: ${agent.name}`, body: agentIssueBody(agent), labels: [AGENT_ISSUE_LABEL] })).number;
      } else {
        await github.editIssue(existing, { title: `agent: ${agent.name}`, body: agentIssueBody(agent) });
      }
      store.saveAgent({ ...agent, issue, dirty: false });
      report.pushed++;
    } catch (error) {
      report.notes.push(`Agent ${agent.name} was not shared: ${message(error)}`);
    }
  }
}

async function pushSpec(store: Store, github: GitHub, spec: Spec, remote: Issue | undefined, report: SyncReport): Promise<void> {
  const column = store.flow.columns.find((c) => c.id === spec.column) ?? store.flow.columns[0]!;
  const label = columnLabel(column.id);
  const archived = spec.archived === true;
  const state = column.closes || archived ? 'closed' : 'open';
  let issue = spec.issue;
  let url = spec.url;

  if (issue === undefined) {
    const created = await github.createIssue({ title: spec.title, body: spec.body, labels: [SPEC_LABEL, label, ...(spec.humanNeeded === undefined ? [] : [HUMAN_LABEL])] });
    issue = created.number;
    url = created.url;
    // Record the issue at once, so a failure below cannot lead to a second issue.
    store.saveSpec({ ...spec, issue, url });
    if (state === 'closed') await github.setState(issue, 'closed', { notPlanned: archived });
  } else {
    const current = remote?.labels ?? [];
    await github.editIssue(issue, {
      title: spec.title,
      body: spec.body,
      addLabels: [SPEC_LABEL, label, ...(spec.humanNeeded === undefined ? [] : [HUMAN_LABEL])].filter((l) => !current.includes(l)),
      removeLabels: current.filter((l) => (l.startsWith(FLOW_LABEL_PREFIX) && l !== label) || (l === HUMAN_LABEL && spec.humanNeeded === undefined)),
    });
    if (archived && remote?.state === 'closed' && remote.stateReason !== 'not_planned') {
      // Closed as completed: reopen, then close again with the right reason.
      await github.setState(issue, 'open');
      await github.setState(issue, 'closed', { notPlanned: true });
    } else if (remote?.state !== state) {
      await github.setState(issue, state, { notPlanned: archived });
    }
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
    report.comments++;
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
    pendingComments: latest.pendingComments.slice(spec.pendingComments.length),
  });
  report.pushed++;
}

async function syncSpecs(store: Store, github: GitHub, report: SyncReport, keep: (specId: string) => boolean): Promise<void> {
  const flow = store.flow;
  const hasClosingColumn = flow.columns.some((column) => column.closes);
  const remotes = new Map<number, Issue>();

  for (const remote of await github.listIssues(SPEC_LABEL, 'all')) {
    remotes.set(remote.number, remote);
    const local = store.specByIssue(remote.number);
    const column = columnOfIssue(remote, flow);
    const title = remote.title;
    const body = normalizeText(remote.body);
    // An issue whose labels do not say this column is relabelled on the push below.
    const relabel = remote.state === 'open' && !remote.labels.includes(columnLabel(column));
    // An issue closed as "not planned" is an archived spec.
    const archived = remote.state === 'closed' && remote.stateReason === 'not_planned' ? true : undefined;

    if (!local) {
      if (remote.state === 'closed' && !hasClosingColumn && !archived) continue;
      const created = store.createSpec({ title, body, column, issue: remote.number });
      const humanNeeded = remote.labels.includes(HUMAN_LABEL) ? MARKED_ON_GITHUB : undefined;
      store.saveSpec({ ...created, url: remote.url, dirty: relabel, remoteUpdatedAt: remote.updatedAt, humanNeeded, archived, assignees: remote.assignees.length > 0 ? remote.assignees : undefined });
      report.pulled++;
    } else if (!local.dirty && local.remoteUpdatedAt !== remote.updatedAt && !keep(local.id)) {
      // The label is the mark: added on GitHub it marks the spec, removed there it clears the mark.
      const humanNeeded = remote.labels.includes(HUMAN_LABEL) ? (local.humanNeeded ?? MARKED_ON_GITHUB) : undefined;
      const changed =
        local.title !== title || local.body !== body || local.column !== column || local.humanNeeded !== humanNeeded || local.archived !== archived;
      store.saveSpec({
        ...local,
        title,
        body,
        column,
        archived,
        humanNeeded,
        humanQuestions: humanNeeded === undefined ? undefined : local.humanQuestions,
        url: remote.url,
        dirty: relabel,
        remoteUpdatedAt: remote.updatedAt,
        updatedAt: changed ? new Date().toISOString() : local.updatedAt,
      });
      if (changed) report.pulled++;
    }
    // Who claimed the spec is read from GitHub even when the local text is kept.
    const current = store.specByIssue(remote.number);
    const assignees = remote.assignees.length > 0 ? remote.assignees : undefined;
    if (current && JSON.stringify(current.assignees) !== JSON.stringify(assignees)) store.saveSpec({ ...current, assignees });
  }

  for (const spec of store.allSpecs()) {
    if (!spec.dirty) continue;
    try {
      await pushSpec(store, github, spec, spec.issue === undefined ? undefined : remotes.get(spec.issue), report);
    } catch (error) {
      report.notes.push(`Spec "${spec.title}" was not shared: ${message(error)}`);
    }
  }
}

// agent-mut posts its agents' comments through the user's own account, so they are told apart by what they begin with.
const AGENT_COMMENT = /^\*\*[^*\n]+\*\* \(agent-mut agent\):|^\*\*agent-mut run /;

/** Whether a comment was written by an agent: a bot account, or a comment that agent-mut posted for an agent. */
export function isAgentComment(comment: Pick<IssueComment, 'bot' | 'body'>): boolean {
  return comment.bot || AGENT_COMMENT.test(comment.body);
}

/** Pulls the comments of every shared spec. A failure for one spec is noted and does not stop the sync. */
async function syncComments(store: Store, github: GitHub, report: SyncReport): Promise<void> {
  for (const spec of store.specs()) {
    if (spec.issue === undefined) continue;
    try {
      const pulled = await github.listComments(spec.issue);
      store.saveComments(
        spec.id,
        pulled.map((c) => ({ id: c.id, author: c.author, agent: isAgentComment(c), body: normalizeText(c.body), createdAt: c.createdAt, updatedAt: c.updatedAt })),
      );
    } catch (error) {
      report.notes.push(`Comments of issue #${spec.issue} were not pulled: ${message(error)}`);
    }
  }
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
      store.saveSpec({ ...latest, pullRequests });
    } catch (error) {
      report.notes.push(`Pull requests of issue #${spec.issue} were not pulled: ${message(error)}`);
    }
  }
}

export interface SyncOptions {
  /**
   * Says whether a spec's local text is kept even when the issue changed (it is pulled
   * by a later sync). Asked at the moment the spec would be replaced, not when the sync
   * starts: the answer can change while the sync waits for GitHub.
   */
  keep?: (specId: string) => boolean;
}

const active = new WeakMap<Store, Promise<SyncReport>>();

/** Syncs unless a sync of this store is already running; then it waits for that one and returns its report. */
export function syncOnce(store: Store, github: GitHub, options: SyncOptions = {}): Promise<SyncReport> {
  const current = active.get(store);
  if (current) return current;
  const next = syncAll(store, github, options).finally(() => active.delete(store));
  active.set(store, next);
  return next;
}

export async function syncAll(store: Store, github: GitHub, options: SyncOptions = {}): Promise<SyncReport> {
  const report: SyncReport = { pulled: 0, pushed: 0, comments: 0, notes: [] };
  await github.ensureLabels([
    { name: SPEC_LABEL, color: '1d76db', description: 'A spec managed with agent-mut' },
    { name: FLOW_ISSUE_LABEL, color: '5319e7', description: 'The agent-mut flow definition' },
    { name: AGENT_ISSUE_LABEL, color: '5319e7', description: 'An agent-mut agent definition' },
    { name: HUMAN_LABEL, color: 'd93f0b', description: 'The spec waits for a person; agent-mut runs leave it alone' },
    { name: ITERATION_LABEL, color: 'fbca04', description: 'Work done outside the board, tracked by agent-mut iteration' },
  ]);
  const standing = await refreshStanding(github);
  if (standing.problem) report.notes.push(standing.problem);
  await syncFlow(store, github, report);
  await github.ensureLabels(
    store.flow.columns.map((column) => ({ name: columnLabel(column.id), color: 'c5def5', description: `agent-mut column: ${column.title}` })),
  );
  await syncAgents(store, github, report);
  await syncSpecs(store, github, report, options.keep ?? (() => false));
  await syncComments(store, github, report);
  await syncPullRequests(store, github, report);
  return report;
}

export function describeReport(report: SyncReport): string {
  const parts = [`${report.pushed} shared`, `${report.pulled} pulled`];
  if (report.comments > 0) parts.push(`${report.comments} comments posted`);
  const summary = `Sync finished: ${parts.join(', ')}.`;
  return report.notes.length > 0 ? `${summary} ${report.notes.join(' ')}` : summary;
}
