// Work by a harness session: what it may take, taking one spec and giving it up. A session is filtered by the same
// rules as a run (`boardEligibility`) and holds a spec with a claim of its own time limit. The MCP tools only parse the
// arguments and format the answers.

import { specHash } from '../bus/baseline.ts';
import type { Bus, Message } from '../bus/bus.ts';
import { writerCheck } from '../bus/marker.ts';
import { NO_BUS } from '../bus/ops.ts';
import { CRITIC_COMMENT_MARK } from '../core/critic.ts';
import { FLOW_LABEL_PREFIX, HUMAN_LABEL, columnLabel } from '../core/flow.ts';
import type { Column } from '../core/flow.ts';
import type { Block } from '../core/select.ts';
import type { AgentDef, Spec, Store } from '../core/store.ts';
import type { GitHub } from '../github/gh.ts';
import { splitIssueBody } from '../github/spec-block.ts';
import { boardEligibility } from './eligibility.ts';
import { Checkout, branchName } from './repo.ts';
import type { Context } from './runtime.ts';

/** What a session hands in: the whole rewritten spec, or commits on the spec's branch. */
export type HandIn = 'spec' | 'commits';

/** A spec that a session may take. */
export interface Offer {
  id: string;
  issue: number;
  title: string;
  column: string;
  agent: string;
  handIn: HandIn;
  why: string;
}

/** What a session gets when it takes a spec. */
export interface Brief {
  claim: string;
  /** When the claim ends, ISO 8601 UTC. */
  until: string;
  spec: { id: string; issue: number; title: string; text: string };
  column: string;
  agent: { name: string; description: string; instructions: string };
  /** The comment of the last critic or review that asked for changes; undefined when the last one did not. */
  findings?: string;
  messages: Message[];
  checkout: { path: string; branch: string };
  handIn: HandIn;
}

const FREE = 'nobody holds it, it waits for nothing and its budget has room';

/**
 * The column and agent of a spec that a session can work for: the step ends in a rewritten spec or in commits. A column
 * whose agent only gives a verdict (a reviewer or a critic) is not offered.
 */
function sessionStep(store: Store, spec: Spec): { column: Column; agent: AgentDef; handIn: HandIn } | undefined {
  const column = store.flow.columns.find((c) => c.id === spec.column);
  const agent = column?.agent ? store.getAgent(column.agent) : undefined;
  if (!column || column.closes || !agent || agent.role === 'critic' || agent.tools.includes('review')) return undefined;
  return { column, agent, handIn: agent.tools.includes('edit') ? 'commits' : 'spec' };
}

function connected(context: Context): { bus: Bus; github: GitHub } {
  const { bus, github } = context;
  if (!bus || !github) throw new Error(NO_BUS);
  return { bus, github };
}

/** The specs a session may take, the furthest along the flow first. */
export async function nextWork(context: Context): Promise<Offer[]> {
  connected(context);
  const { store } = context;
  const position = (spec: Spec): number => store.flow.columns.findIndex((c) => c.id === spec.column);
  const free = (await boardEligibility(context)).flatMap(({ spec, blocked }) => (blocked ? [] : [spec])).sort((a, b) => position(b) - position(a));
  return free.flatMap((spec) => {
    const step = sessionStep(store, spec);
    if (!step || spec.issue === undefined) return [];
    return [{ id: spec.id, issue: spec.issue, title: spec.title, column: step.column.title, agent: step.agent.name, handIn: step.handIn, why: FREE }];
  });
}

const BLOCKED: Record<Block['why'], string> = {
  done: 'it is done',
  marked: 'it is marked "human needed"',
  conflict: 'it is in conflict with its issue',
  skipped: 'an agent is working on it',
  claimed: 'it is claimed',
  dependency: 'it waits for a dependency',
  wip: 'the next column is full',
  leased: 'files of its plan are leased',
  budget: 'its budget is reached',
};

/**
 * Refuses a spec that GitHub knows to be further than this workspace does. A column or mark that was changed here and is
 * not shared yet wins over GitHub; other unshared changes (the text, a comment) do not.
 */
async function upToDate(github: GitHub, spec: Spec, issue: number): Promise<void> {
  const remote = await github.getIssue(issue);
  if (remote.state !== 'open') throw new Error(`#${issue} is closed on GitHub.`);
  // The column, archived state and mark as last synced (see `seenRest`); unknown, a dirty spec counts as changed here.
  const seen = spec.seenRest === undefined ? undefined : (JSON.parse(spec.seenRest) as [string, boolean, boolean]);
  const movedHere = spec.dirty && (!seen || seen[0] !== spec.column);
  const markedHere = spec.dirty && (!seen || seen[2] !== (spec.humanNeeded !== undefined));
  const moved = !movedHere && remote.labels.some((label) => label.startsWith(FLOW_LABEL_PREFIX)) && !remote.labels.includes(columnLabel(spec.column));
  if (moved || (!markedHere && remote.labels.includes(HUMAN_LABEL))) {
    throw new Error(`#${issue} changed on GitHub (its column or the label "${HUMAN_LABEL}"); call agent_mut_sync and try again.`);
  }
}

/**
 * The comment of the newest critic of this column, or review for a column that changes files, when it asked for changes.
 * Only comments of people who may write to the repository count, and those not posted yet.
 */
async function lastFindings(github: GitHub, spec: Spec, issue: number, column: Column, handIn: HandIn): Promise<string | undefined> {
  const isWriter = writerCheck(github, Date.now);
  const bodies = [...(await github.listComments(issue)).map(({ author, body }) => ({ author, body })), ...spec.pendingComments.map((body) => ({ author: undefined, body }))];
  for (const { author, body } of bodies.reverse()) {
    const line = body.split('\n')[0]!;
    const critic = line.startsWith('**') && line.includes(`** ${CRITIC_COMMENT_MARK}: round `) && line.includes(` in ${column.title}. `);
    const review = handIn === 'commits' ? /^\*\*[^*]+\*\* \(agent-mut agent\): (Approved|Changes requested) at `/.exec(line)?.[1] : undefined;
    if ((!critic && !review) || (author !== undefined && !(await isWriter(author)))) continue;
    const changes = critic ? line.includes(`, asked for changes in ${column.title}. `) : review === 'Changes requested';
    return changes ? body : undefined;
  }
  return undefined;
}

/**
 * Claims one spec for a session and returns its brief. The filters of `nextWork` apply. The step record, with the hash of
 * the text of this brief, is written only after the claim is won; a claim whose brief cannot be made is ended.
 */
export async function takeSpec(context: Context, ref: string): Promise<Brief> {
  const { bus, github } = connected(context);
  const { store } = context;
  const found = store.specByRef(ref);
  if (!found) throw new Error(`There is no spec "${ref}"; agent_mut_next_work lists what you may take.`);
  if (found.issue === undefined) throw new Error(`${found.id} has no issue yet; call agent_mut_sync first.`);
  const issue = found.issue;
  if (found.archived) throw new Error(`#${issue} cannot be taken: it is archived.`);
  const entry = (await boardEligibility(context)).find((candidate) => candidate.spec.id === found.id);
  // A spec that the board does not list was not checked, so it does not count as free.
  if (!entry) throw new Error(`#${issue} cannot be taken: it is not on the board.`);
  const { blocked } = entry;
  if (blocked) {
    const detail = blocked.detail ?? blocked.waitsFor?.join(', ');
    throw new Error(`#${issue} cannot be taken: ${BLOCKED[blocked.why]}${detail ? ` (${detail})` : ''}.`);
  }
  const step = sessionStep(store, found);
  if (!step) throw new Error(`#${issue} cannot be taken: its column has no agent that rewrites the spec or commits.`);
  const { column, agent, handIn } = step;
  await upToDate(github, found, issue);
  const claim = await bus.take(issue);
  try {
    const text = splitIssueBody((await github.getIssue(issue)).body).text;
    const branch = branchName(found);
    const known = await bus.stepBaseline(issue, column.id);
    const start = await Checkout.fetchBranch(store.projectDir, await github.defaultBranch());
    // An empty branch restarts at the current code only before the first take: later, its head would look like work.
    const checkout = await Checkout.session(store.projectDir, found.id, branch, start, !known?.head);
    const findings = await lastFindings(github, found, issue, column, handIn);
    // Not marked read: that is for the hand-in that succeeds.
    const { messages } = await bus.agentMail(agent.name, issue);
    await bus.startStep(issue, column.id, { head: checkout.head, specHash: specHash(text) });
    return {
      claim: claim.id,
      until: new Date(claim.until).toISOString(),
      spec: { id: found.id, issue, title: found.title, text },
      column: column.title,
      agent: { name: agent.name, description: agent.description, instructions: agent.instructions },
      ...(findings ? { findings } : {}),
      messages,
      checkout: { path: checkout.path, branch },
      handIn,
    };
  } catch (error) {
    await bus.releaseClaim(issue, claim.id, 'lost').catch(() => {});
    throw error;
  }
}

/**
 * Releases the claim that `takeSpec` returned. The reason goes to the activity log of this machine only; the checkout
 * and its commits are kept.
 */
export async function giveUp(context: Context, ref: string, claim: string, reason: string): Promise<{ issue: number }> {
  const { bus } = connected(context);
  const { store } = context;
  const spec = store.specByRef(ref);
  if (spec?.issue === undefined) throw new Error(`There is no shared spec "${ref}".`);
  const issue = spec.issue;
  const record = await bus.claimRecord(issue, claim);
  if (!record || record.peer !== bus.id) throw new Error(`${claim} is not a claim of yours on #${issue}.`);
  if (record.released || !(await bus.releaseClaim(issue, claim, 'gave_up'))) {
    throw new Error(`The claim ${claim} of #${issue} was released already${record.released ? ` (${record.released})` : ''}.`);
  }
  store.log('spec', `gave up "${spec.title}": ${reason}`);
  return { issue };
}
