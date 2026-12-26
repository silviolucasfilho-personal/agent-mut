// Work by a harness session: what it may take, taking one spec, handing its work in and giving it up. A session is
// filtered by the same rules as a run (`boardEligibility`) and holds a spec with a claim of its own time limit. The MCP
// tools only parse the arguments and format the answers.

import { hasSpecHash, specHash } from '../bus/baseline.ts';
import type { Bus, ClaimRecord, Message, Worker } from '../bus/bus.ts';
import { writerCheck } from '../bus/marker.ts';
import { NO_BUS } from '../bus/ops.ts';
import { CRITIC_COMMENT_MARK } from '../core/critic.ts';
import { reportFailure } from '../core/failures.ts';
import { FLOW_LABEL_PREFIX, HUMAN_LABEL, columnLabel } from '../core/flow.ts';
import type { Column } from '../core/flow.ts';
import type { Block } from '../core/select.ts';
import type { AgentDef, Spec, Store } from '../core/store.ts';
import type { GitHub, Issue } from '../github/gh.ts';
import { splitIssueBody } from '../github/spec-block.ts';
import { boardEligibility } from './eligibility.ts';
import { Checkout, branchName } from './repo.ts';
import { problemMessage } from './problems.ts';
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

export function connected(context: Context): { bus: Bus; github: GitHub } {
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
async function upToDate(github: GitHub, spec: Spec, issue: number): Promise<Issue> {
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
  return remote;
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
    // Not marked read: a message that came after this take would be marked unseen.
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

/** The work of one hand-in, as the judge gets it: a rewritten spec, or the commits up to `head`. */
export type Submission = { spec: Spec; column: Column; agent: AgentDef; worker: Worker } & (
  | { handIn: 'spec'; text: string }
  | { handIn: 'commits'; head: string; checkout: { path: string; branch: string } }
);

/** What the judge did with a submission. */
export interface Judgement {
  /** The card moved, a person is needed, the work was taken but the card stays, or the worker is to change its work. */
  kind: 'moved' | 'human' | 'stays' | 'changes';
  /** With `changes`, the number of rounds used by now. */
  rounds?: number;
  /** Said to the session: the findings of `changes`, else what happened. */
  message: string;
  /** The text that agent-mut wrote as the spec in this round, when it did. */
  written?: string;
}

/** `keep` renews the claim and the record of the hand-in; a judge calls it before each long part of its work. */
export type Judge = (submission: Submission, keep: () => Promise<void>) => Promise<Judgement>;

export const IN_PROGRESS = 'A hand-in with this claim is in progress; wait for its answer.';

/** How often a hand-in that is being judged renews its claim and its record. */
const RENEW_MS = 10 * 60_000;

/**
 * Everything a hand-in must pass before it is judged, only read; throws why it is refused. `text` is the rewritten spec,
 * or undefined for committed work. `first` is the check before the hand-in record, which also refuses one in progress.
 */
async function checkHandIn(context: Context, ref: string, claim: string, text: string | undefined, first: boolean): Promise<{ issue: number; record: ClaimRecord; submission: Submission }> {
  const { bus, github } = connected(context);
  const { store } = context;
  const spec = store.specByRef(ref);
  if (spec?.issue === undefined) throw new Error(`There is no shared spec "${ref}".`);
  const issue = spec.issue;
  const record = await bus.claimRecord(issue, claim);
  if (!record || record.peer !== bus.id) throw new Error(`${claim} is not a claim of yours on #${issue}.`);
  if (record.released) throw new Error(`The claim ${claim} of #${issue} was released by ${record.released === 'handed_in' ? 'hand_in' : 'give_up'}.`);
  if (record.takenSince) throw new Error(`The claim ${claim} of #${issue} lapsed and the spec was claimed again since.`);
  if (first && (await bus.handingIn(issue, claim))) throw new Error(IN_PROGRESS);
  if (spec.archived || spec.humanNeeded !== undefined || spec.theirs) {
    throw new Error(`#${issue} cannot be handed in: it is archived, marked "human needed" or in conflict with its issue.`);
  }
  const step = sessionStep(store, spec);
  const remote = await upToDate(github, spec, issue);
  const known = step && (await bus.stepBaseline(issue, step.column.id));
  if (!step || !known?.head) throw new Error(`#${issue} is not in the column you took it in; give it up and take it again.`);
  const { column, agent, handIn } = step;
  const worker: Worker = { harness: record.harness, peer: record.peer, host: record.host };
  if (handIn === 'spec') {
    if (!text?.trim()) throw new Error(`Hand in the whole rewritten spec of #${issue}.`);
    if (!hasSpecHash(splitIssueBody(remote.body).text, known.specHash)) {
      throw new Error(`The text of #${issue} changed on GitHub since your take; give it up, take it again and rewrite the new text.`);
    }
    if (hasSpecHash(text, known.judged)) throw new Error(`This text of #${issue} was judged already; change it before you hand it in again.`);
    // The brief holds GitHub's text, so the session never saw an edit that is only here: the rewrite must not replace it.
    const edited = spec.dirty && (!spec.seen || specHash(spec.body) !== specHash(spec.seen.local.body));
    if (edited && ![known.specHash, known.judged, known.written].some((hash) => hasSpecHash(spec.body, hash))) {
      throw new Error(`#${issue} has a local edit of its text that is not shared yet; give it up, sync (agent_mut_sync) and take it again.`);
    }
    return { issue, record, submission: { spec, column, agent, worker, handIn, text } };
  }
  if (text !== undefined) throw new Error(`#${issue} takes committed work: commit it on the branch and hand in without a spec text.`);
  const branch = branchName(spec);
  const { path, head, clean, added } = await Checkout.sessionState(store.projectDir, spec.id, branch, known.head);
  if (!clean) throw new Error(`The checkout ${path} has uncommitted changes; commit or remove them.`);
  if (!added) throw new Error(`The branch ${branch} has no commit for this step that was not judged already; commit your work first.`);
  return { issue, record, submission: { spec, column, agent, worker, handIn, head, checkout: { path, branch } } };
}

/**
 * Takes the work of the holder of a claim and has `judge` judge it. A refused hand-in changes nothing. On `changes` the
 * claim is kept and the step record moves on to what was judged; on `stays` it is kept too; on a move or "human needed"
 * it is released. A lapsed claim that nobody else followed is claimed again, and keeps its id.
 */
export async function handInWork(context: Context, ref: string, claim: string, text: string | undefined, judge: Judge): Promise<Judgement> {
  const { bus } = connected(context);
  const { issue } = await checkHandIn(context, ref, claim, text, true);
  const problem = (what: string, retried = false) => (error: unknown): void => reportFailure(context.store, 'spec', problemMessage(what, error, { retried }), error);
  const started = await bus.startHandIn(issue, claim);
  if (!started) throw new Error(IN_PROGRESS);
  // One renewal at a time, and none after the record is ended: a late edit would open it again.
  let renewing: Promise<void> = Promise.resolve();
  const keep = (): Promise<void> => {
    const done = renewing.then(async () => {
      await bus.renewClaim(issue, claim);
      await bus.renewHandIn(started);
    });
    renewing = done.catch(() => {});
    return done;
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    // Checked again: a hand-in that ended since the first check may have moved what the work is compared with.
    const { record, submission } = await checkHandIn(context, ref, claim, text, false);
    if (record.live) await bus.renewClaim(issue, claim);
    else await bus.take(issue, claim);
    timer = setInterval(() => void keep().catch(problem(`The claim of #${issue} could not be renewed.`)), RENEW_MS);
    timer.unref?.();
    const judgement = await judge(submission, keep);
    // What was judged stands, also when GitHub cannot record it.
    if (judgement.kind === 'changes' || judgement.kind === 'stays') {
      // Work that only could not move on is not marked as judged: the same work may be handed in once there is room.
      const judged = judgement.kind === 'stays' ? {} : submission.handIn === 'spec' ? { judged: specHash(submission.text) } : { head: submission.head, judged: submission.head };
      const written = judgement.written === undefined ? {} : { specHash: specHash(judgement.written) };
      const rounds = judgement.rounds === undefined ? {} : { rounds: judgement.rounds };
      await bus.judgeStep(issue, submission.column.id, { ...judged, ...written, ...rounds }).catch(problem(`The step record of #${issue} could not be updated.`));
    } else {
      await bus.releaseClaim(issue, claim, 'handed_in').catch(problem(`The claim of #${issue} could not be released.`, true));
    }
    return judgement;
  } finally {
    clearInterval(timer);
    await renewing;
    await bus.endHandIn(started).catch(problem(`The hand-in record of #${issue} could not be ended; it lapses.`));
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
