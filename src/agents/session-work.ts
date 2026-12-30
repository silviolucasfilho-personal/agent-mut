// Work by a harness session: what it may take, taking one spec, handing its work in and giving it up. A session is
// filtered by the same rules as a run (`boardEligibility`) and holds a spec with a claim of its own time limit. The MCP
// tools only parse the arguments and format the answers.

import { hasSpecHash, specHash } from '../bus/baseline.ts';
import type { Bus, ClaimRecord, Message, Worker } from '../bus/bus.ts';
import { writerCheck } from '../bus/marker.ts';
import { NO_BUS } from '../bus/ops.ts';
import { CRITIC_COMMENT_MARK } from '../core/critic.ts';
import type { Critique } from '../core/critic.ts';
import { FailureError, refusedRequest, reportFailure } from '../core/failures.ts';
import { FLOW_LABEL_PREFIX, HUMAN_LABEL, checkMove, columnLabel, isActiveColumn } from '../core/flow.ts';
import { cutText } from '../core/local-paths.ts';
import type { Column } from '../core/flow.ts';
import { Refusal } from '../core/refusal.ts';
import { eligibility } from '../core/select.ts';
import type { Block } from '../core/select.ts';
import type { AgentDef, Spec, Store } from '../core/store.ts';
import type { GitHub, Issue, PullRequest } from '../github/gh.ts';
import { splitIssueBody } from '../github/spec-block.ts';
import { agentActor } from '../trace-step.ts';
import { boardEligibility, leaseOn } from './eligibility.ts';
import { moveCard } from './pipeline.ts';
import { Checkout, branchName } from './repo.ts';
import { problemMessage } from './problems.ts';
import type { Context } from './runtime.ts';
import { activeCritics } from './steps/column.ts';
import { mergeBaseIntoBranch, reviewNote } from './steps/review.ts';

/** What a session hands in: the whole rewritten spec, commits on the spec's branch, or a review of its pull request. */
export type HandIn = 'spec' | 'commits' | 'review';

/**
 * With `inSession` the session does all the work of a card: it may also take a column whose agent reviews, and it runs
 * the column's critics itself, so that agent-mut calls no model.
 */
export interface Mode {
  inSession?: boolean;
}

/** The pull request that a session reviews. */
export interface ReviewTarget {
  pullRequest: { number: number; url: string; title: string; body: string };
  base: string;
  head: string;
  /** The head commit that is to be reviewed. */
  commit: string;
  /** For `git diff` in the checkout. */
  diffRange: string;
  /** Why the base branch could not be merged into the branch; an approval then does not merge. */
  note?: string;
}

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
  /** With `inSession`: the column's critics, which the session runs before it hands in. */
  critics?: Array<{ name: string; description: string; instructions: string }>;
  /** Set when `handIn` is `review`. */
  review?: ReviewTarget;
}

const FREE = 'nobody holds it, it waits for nothing and its budget has room';

/**
 * The column and agent of a spec that a session can work for: the step ends in a rewritten spec or in commits, and with
 * `inSession` also in a review. A column whose agent is a critic is not offered.
 */
function sessionStep(store: Store, spec: Spec, inSession?: boolean): { column: Column; agent: AgentDef; handIn: HandIn } | undefined {
  const column = store.flow.columns.find((c) => c.id === spec.column);
  const agent = column?.agent ? store.getAgent(column.agent) : undefined;
  if (!column || column.closes || !agent || agent.role === 'critic') return undefined;
  if (agent.tools.includes('review')) return inSession && !agent.tools.includes('edit') ? { column, agent, handIn: 'review' } : undefined;
  return { column, agent, handIn: agent.tools.includes('edit') ? 'commits' : 'spec' };
}

/**
 * The step that a new take may start: none in a switched-off column, and none of a switched-off agent. A hand-in does not
 * ask this, so work that was taken before the switch is still accepted.
 */
function newStep(store: Store, spec: Spec, inSession?: boolean): ReturnType<typeof sessionStep> {
  const step = sessionStep(store, spec, inSession);
  return step && isActiveColumn(store.flow, step.column) && step.agent.active !== false ? step : undefined;
}

/** Whether the column has an agent that is started: an inactive column or agent counts as no agent. */
const runsAgent = (store: Store, column: Column): boolean => isActiveColumn(store.flow, column) && column.agent !== undefined && store.getAgent(column.agent)?.active !== false;

export function connected(context: Context): { bus: Bus; github: GitHub } {
  const { bus, github } = context;
  if (!bus || !github) throw new Refusal(NO_BUS);
  return { bus, github };
}

/**
 * Where a take in-session moves a card whose column has no agent and does not close: the next column that has an agent.
 * A column that closes the issue is not passed. A switched-off column, and a column whose agent is switched off, count
 * as columns without an agent.
 */
function startColumn(store: Store, spec: Spec): Column | undefined {
  const { columns } = store.flow;
  const index = columns.findIndex((c) => c.id === spec.column);
  const from = columns[index];
  if (!from || from.closes || runsAgent(store, from)) return undefined;
  const target = columns.slice(index + 1).find((c) => c.closes || runsAgent(store, c));
  return target?.closes ? undefined : target;
}

/**
 * Why a free card may not be moved to `target` and taken there: the rules of the flow, the WIP limits and the leases of
 * files. Nothing is written.
 */
async function startRefusal(context: Context, spec: Spec, target: Column): Promise<string | undefined> {
  const { store, bus } = context;
  const check = checkMove(store.flow, spec, spec.column, target.id);
  if (!check.allowed) return check.message.replace(/\.$/, '');
  if (target.wipLimit && store.specs().filter((s) => s.column === target.id).length >= target.wipLimit) {
    return `"${target.title}" already holds its limit of ${target.wipLimit} specs`;
  }
  const moved = { ...spec, column: target.id };
  const specs = store.specs().map((s) => (s.id === spec.id ? moved : s));
  const blocked = eligibility({ flow: store.flow, specs }).find((entry) => entry.spec.id === spec.id)?.blocked;
  if (blocked) return `${BLOCKED[blocked.why]}${blocked.detail ? ` (${blocked.detail})` : ''}`;
  const leased = bus && (await leaseOn(store, bus, moved));
  return leased ? `${BLOCKED.leased} (${leased.message.replace(/\.$/, '')})` : undefined;
}

/** The specs a session may take, the furthest along the flow first. */
export async function nextWork(context: Context, { inSession }: Mode = {}): Promise<Offer[]> {
  connected(context);
  const { store } = context;
  const position = (spec: Spec): number => store.flow.columns.findIndex((c) => c.id === spec.column);
  const free = (await boardEligibility(context)).flatMap(({ spec, blocked }) => (blocked ? [] : [spec])).sort((a, b) => position(b) - position(a));
  const offers: Offer[] = [];
  for (const spec of free) {
    // A card in a session column is offered as with `inSession`.
    const own = inSession || store.sessionColumn(spec.column);
    const target = own ? startColumn(store, spec) : undefined;
    const step = newStep(store, target ? { ...spec, column: target.id } : spec, own);
    if (!step || spec.issue === undefined || (target && (await startRefusal(context, spec, target)))) continue;
    const column = target ? store.flow.columns[position(spec)]!.title : step.column.title;
    const why = target ? `${FREE}; the take moves it to ${target.title}` : FREE;
    offers.push({ id: spec.id, issue: spec.issue, title: spec.title, column, agent: step.agent.name, handIn: step.handIn, why });
  }
  return offers;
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
  if (remote.state !== 'open') throw new Refusal(`#${issue} is closed on GitHub.`);
  // The column, archived state and mark as last synced (see `seenRest`); unknown, a dirty spec counts as changed here.
  const seen = spec.seenRest === undefined ? undefined : (JSON.parse(spec.seenRest) as [string, boolean, boolean]);
  const movedHere = spec.dirty && (!seen || seen[0] !== spec.column);
  const markedHere = spec.dirty && (!seen || seen[2] !== (spec.humanNeeded !== undefined));
  const moved = !movedHere && remote.labels.some((label) => label.startsWith(FLOW_LABEL_PREFIX)) && !remote.labels.includes(columnLabel(spec.column));
  if (moved || (!markedHere && remote.labels.includes(HUMAN_LABEL))) {
    throw new Refusal(`#${issue} changed on GitHub (its column or the label "${HUMAN_LABEL}"); call agent_mut_sync and try again.`);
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

/** The one open pull request of this repository that closes the spec's issue. */
async function pullRequestOf(github: GitHub, issue: number): Promise<PullRequest> {
  const own = (await github.pullRequestsClosing(issue)).filter((pullRequest) => !pullRequest.fork);
  if (own.length !== 1) throw new Refusal(`#${issue} needs one open pull request of this repository that says "Closes #${issue}" to be reviewed; it has ${own.length}.`);
  return own[0]!;
}

/**
 * Prepares a review as the reviewing agent's step does: the base is merged into the branch and pushed, without a
 * conflict being resolved, and the head that results is what the session reviews.
 */
async function reviewTarget(context: Context, spec: Spec, column: Column, agent: AgentDef): Promise<ReviewTarget> {
  const { store, github } = context;
  const pullRequest = await pullRequestOf(github!, spec.issue!);
  const { stop } = await mergeBaseIntoBranch(context, spec, column, pullRequest, {}, (note) => reviewNote(context, spec, agent, note), false);
  const { checkout, oid } = await Checkout.openRemote(store.projectDir, `${spec.id}-review`, pullRequest.head, pullRequest.base);
  await checkout.close();
  const { number, url, title, body, base, head } = pullRequest;
  return { pullRequest: { number, url, title, body }, base, head, commit: oid, diffRange: `origin/${base}...${oid}`, ...(stop ? { note: stop } : {}) };
}

/**
 * Claims one spec for a session and returns its brief. The filters of `nextWork` apply. With `inSession`, a card in a
 * column without an agent is moved on once the claim is won, without starting an agent, and `share` shares that move.
 * The step record, with the hash of the text of this brief, is written only after the claim is won; a claim whose brief
 * cannot be made is ended.
 */
export async function takeSpec(context: Context, ref: string, { inSession: asked, share }: Mode & { share?: () => Promise<unknown> } = {}): Promise<Brief> {
  const { bus, github } = connected(context);
  const { store } = context;
  const found = store.specByRef(ref);
  if (!found) throw new Refusal(`There is no spec "${ref}"; agent_mut_next_work lists what you may take.`);
  if (found.issue === undefined) throw new Refusal(`${found.id} has no issue yet; call agent_mut_sync first.`);
  const issue = found.issue;
  if (found.archived) throw new Refusal(`#${issue} cannot be taken: it is archived.`);
  const entry = (await boardEligibility(context)).find((candidate) => candidate.spec.id === found.id);
  // A spec that the board does not list was not checked, so it does not count as free.
  if (!entry) throw new Refusal(`#${issue} cannot be taken: it is not on the board.`);
  const { blocked } = entry;
  if (blocked) {
    const detail = blocked.detail ?? blocked.waitsFor?.join(', ');
    throw new Refusal(`#${issue} cannot be taken: ${BLOCKED[blocked.why]}${detail ? ` (${detail})` : ''}.`);
  }
  // A card in a session column is taken as with `inSession`, and so is handed in.
  const inSession = asked || store.sessionColumn(found.column);
  const target = inSession ? startColumn(store, found) : undefined;
  const step = newStep(store, target ? { ...found, column: target.id } : found, inSession);
  if (!step) throw new Refusal(`#${issue} cannot be taken: its column has no agent that rewrites the spec or commits.`);
  const { column, agent, handIn } = step;
  const refusal = target && (await startRefusal(context, found, target));
  if (refusal) throw new Refusal(`#${issue} cannot be taken: ${refusal}.`);
  await upToDate(github, found, issue);
  const claim = await bus.take(issue, undefined, undefined, { inSession });
  try {
    if (target) {
      const refused = moveCard(context, found.id, found.column, target, { actor: agentActor(agent.name) });
      if (refused) throw new Refusal(`#${issue} cannot be taken: it ${refused.message.replace(/\.$/, '')}.`);
      // Before the text is read, so that the brief holds what GitHub has after it. The move stands when this fails.
      await share?.().then(
        (told) => {
          if (typeof told === 'string') store.log('spec', `shared the move of #${issue}: ${told}`);
        },
        (error: unknown) => reportFailure(store, 'spec', problemMessage(`The move of #${issue} could not be shared.`, error, { retried: true }), error),
      );
    }
    const spec = store.getSpec(found.id)!;
    const text = splitIssueBody((await github.getIssue(issue)).body).text;
    const review = handIn === 'review' ? await reviewTarget(context, spec, column, agent) : undefined;
    const branch = review?.head ?? branchName(spec);
    const known = await bus.stepBaseline(issue, column.id);
    const start = await Checkout.fetchBranch(store.projectDir, await github.defaultBranch());
    // An empty branch restarts at the current code only before the first take: later, its head would look like work.
    const checkout = await Checkout.session(store.projectDir, found.id, branch, start, !known?.head && !review);
    const findings = await lastFindings(github, spec, issue, column, handIn);
    // Not marked read: a message that came after this take would be marked unseen.
    const { messages } = await bus.agentMail(agent.name, issue);
    await bus.startStep(issue, column.id, { head: review?.commit ?? checkout.head, specHash: specHash(text) });
    if (review) await bus.renewClaim(issue, claim.id, undefined, { reviewed: review.commit, ...(review.note ? { blocked: cutText(review.note, 500) } : {}) });
    const critics = inSession
      ? activeCritics(store, column).flatMap((name) => {
          const critic = store.getAgent(name);
          return critic ? [{ name, description: critic.description, instructions: critic.instructions }] : [];
        })
      : [];
    return {
      ...(critics.length > 0 ? { critics } : {}),
      ...(review ? { review } : {}),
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
 * The work of one hand-in, as the judge gets it: a rewritten spec, the commits up to `head`, or a review of the pull
 * request at `head`. `verdicts` is set, also when empty, when the session ran the critics itself.
 */
export type Submission = { spec: Spec; column: Column; agent: AgentDef; worker: Worker; verdicts?: ReadonlyMap<string, Critique> } & (
  | { handIn: 'spec'; text: string }
  | { handIn: 'commits'; head: string; checkout: { path: string; branch: string } }
  | { handIn: 'review'; verdict: 'approve' | 'changes'; text: string; head: string; pullRequest: PullRequest; blocked?: string }
);

/** What a hand-in carries besides the claim and the summary. */
export interface Handed extends Mode {
  /** For a review: `approve` or `changes`. */
  verdict?: string;
  /** With `inSession`: a list of `{critic, verdict, text}`, one per critic of the column. */
  critics?: unknown;
}

/**
 * The session's verdict for every critic of the column; throws when one is missing or does not fit. The verdict of a
 * critic that was switched off since the take is accepted and not counted; none is asked for it.
 */
function criticVerdicts(store: Store, column: Column, given: unknown = []): Map<string, Critique> {
  const names = column.critics ?? [];
  const shape = 'The verdicts of the critics are a list of {"critic", "verdict": "pass" or "changes", "text"}';
  if (!Array.isArray(given)) throw new Refusal(`${shape}.`);
  const verdicts = new Map<string, Critique>();
  for (const item of given) {
    const { critic, verdict, text } = (item !== null && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    if (typeof critic !== 'string' || typeof text !== 'string' || !text.trim() || (verdict !== 'pass' && verdict !== 'changes')) throw new Refusal(`${shape}, each with all three.`);
    if (!names.includes(critic)) throw new Refusal(`"${critic}" is not a critic of ${column.title}.`);
    if (verdicts.has(critic)) throw new Refusal(`The critic "${critic}" has two verdicts.`);
    verdicts.set(critic, { verdict, findings: [], summary: text.trim() });
  }
  const missing = activeCritics(store, column).filter((name) => !verdicts.has(name));
  if (missing.length > 0) throw new Refusal(`The hand-in lacks the verdict of ${missing.map((name) => `the critic "${name}"`).join(' and ')}.`);
  return verdicts;
}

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
 * Everything a hand-in must pass before it is judged, only read; throws why it is refused. `text` is the rewritten spec
 * or the review, or undefined for committed work. `first` is the check before the hand-in record, which also refuses one
 * in progress.
 */
async function checkHandIn(context: Context, ref: string, claim: string, text: string | undefined, handed: Handed, first: boolean): Promise<{ issue: number; record: ClaimRecord; submission: Submission }> {
  const { bus, github } = connected(context);
  const { store } = context;
  const spec = store.specByRef(ref);
  if (spec?.issue === undefined) throw new Refusal(`There is no shared spec "${ref}".`);
  const issue = spec.issue;
  const record = await bus.claimRecord(issue, claim);
  if (!record || record.peer !== bus.id) throw new Refusal(`${claim} is not a claim of yours on #${issue}.`);
  if (record.released) throw new Refusal(`The claim ${claim} of #${issue} was released by ${record.released === 'handed_in' ? 'hand_in' : 'give_up'}.`);
  if (record.takenSince) throw new Refusal(`The claim ${claim} of #${issue} lapsed and the spec was claimed again since.`);
  const inSession = handed.inSession === true;
  // The mode of the take is the mode of the work.
  if (inSession !== (record.inSession === true)) {
    const reason = record.inSession
      ? `#${issue} was taken in-session, so hand it in with --in-session (inSession: true).`
      : `#${issue} was taken without --in-session, so hand it in without it.`;
    throw new FailureError(refusedRequest({ outcome: 'nothing' }, { reason }));
  }
  if (!inSession && (handed.verdict !== undefined || handed.critics !== undefined)) throw new Refusal('A verdict is handed in only with --in-session.');
  if (first && (await bus.handingIn(issue, claim))) throw new Refusal(IN_PROGRESS);
  if (spec.archived || spec.humanNeeded !== undefined || spec.theirs) {
    throw new Refusal(`#${issue} cannot be handed in: it is archived, marked "human needed" or in conflict with its issue.`);
  }
  const step = sessionStep(store, spec, inSession);
  const remote = await upToDate(github, spec, issue);
  const known = step && (await bus.stepBaseline(issue, step.column.id));
  if (!step || !known?.head) throw new Refusal(`#${issue} is not in the column you took it in; give it up and take it again.`);
  const { column, agent, handIn } = step;
  const worker: Worker = { harness: record.harness, peer: record.peer, host: record.host };
  const { verdict } = handed;
  if (handIn !== 'review' && verdict !== undefined) throw new Refusal(`#${issue} is not in a column that reviews: hand it in without a verdict.`);
  const ran = inSession ? { verdicts: criticVerdicts(store, column, handed.critics) } : {};
  if (handIn === 'review') {
    if (verdict !== 'approve' && verdict !== 'changes') throw new Refusal(`Hand in the review of #${issue} with a verdict, "approve" or "changes".`);
    if (!text?.trim()) throw new Refusal(`Hand in the text of your review of #${issue}.`);
    const pullRequest = await pullRequestOf(github, issue);
    if (!record.reviewed || (verdict === 'approve' && pullRequest.headOid !== record.reviewed)) {
      throw new Refusal(`The pull request of #${issue} changed since your take; give it up, take it again and review the new head.`);
    }
    const blocked = record.blocked ? { blocked: record.blocked } : {};
    return { issue, record, submission: { spec, column, agent, worker, ...ran, handIn, verdict, text: text.trim(), head: record.reviewed, pullRequest, ...blocked } };
  }
  if (handIn === 'spec') {
    if (!text?.trim()) throw new Refusal(`Hand in the whole rewritten spec of #${issue}.`);
    if (!hasSpecHash(splitIssueBody(remote.body).text, known.specHash)) {
      throw new Refusal(`The text of #${issue} changed on GitHub since your take; give it up, take it again and rewrite the new text.`);
    }
    if (hasSpecHash(text, known.judged)) throw new Refusal(`This text of #${issue} was judged already; change it before you hand it in again.`);
    // The brief holds GitHub's text, so the session never saw an edit that is only here: the rewrite must not replace it.
    const edited = spec.dirty && (!spec.seen || specHash(spec.body) !== specHash(spec.seen.local.body));
    if (edited && ![known.specHash, known.judged, known.written].some((hash) => hasSpecHash(spec.body, hash))) {
      throw new Refusal(`#${issue} has a local edit of its text that is not shared yet; give it up, sync (agent_mut_sync) and take it again.`);
    }
    return { issue, record, submission: { spec, column, agent, worker, ...ran, handIn, text } };
  }
  if (text !== undefined) throw new Refusal(`#${issue} takes committed work: commit it on the branch and hand in without a spec text.`);
  const branch = branchName(spec);
  const { path, head, clean, added } = await Checkout.sessionState(store.projectDir, spec.id, branch, known.head);
  if (!clean) throw new Refusal(`The checkout ${path} has uncommitted changes; commit or remove them.`);
  if (!added) throw new Refusal(`The branch ${branch} has no commit for this step that was not judged already; commit your work first.`);
  return { issue, record, submission: { spec, column, agent, worker, ...ran, handIn, head, checkout: { path, branch } } };
}

/**
 * Takes the work of the holder of a claim and has `judge` judge it. A refused hand-in changes nothing. On `changes` the
 * claim is kept and the step record moves on to what was judged; on `stays` it is kept too; on a move or "human needed"
 * it is released. A lapsed claim that nobody else followed is claimed again, and keeps its id.
 */
export async function handInWork(context: Context, ref: string, claim: string, text: string | undefined, judge: Judge, handed: Handed = {}): Promise<Judgement> {
  const { bus } = connected(context);
  const { issue } = await checkHandIn(context, ref, claim, text, handed, true);
  const problem = (what: string, retried = false) => (error: unknown): void => reportFailure(context.store, 'spec', problemMessage(what, error, { retried }), error);
  const started = await bus.startHandIn(issue, claim);
  if (!started) throw new Refusal(IN_PROGRESS);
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
    const { record, submission } = await checkHandIn(context, ref, claim, text, handed, false);
    if (record.live) await bus.renewClaim(issue, claim);
    else await bus.take(issue, claim, undefined, { inSession: record.inSession, reviewed: record.reviewed, blocked: record.blocked });
    timer = setInterval(() => void keep().catch(problem(`The claim of #${issue} could not be renewed.`)), RENEW_MS);
    timer.unref?.();
    const judgement = await judge(submission, keep);
    // What was judged stands, also when GitHub cannot record it.
    if (judgement.kind === 'changes' || judgement.kind === 'stays') {
      // Work that only could not move on is not marked as judged: the same work may be handed in once there is room.
      // A review hands in no new work, so nothing of it is compared later.
      const judged =
        judgement.kind === 'stays' || submission.handIn === 'review' ? {} : submission.handIn === 'spec' ? { judged: specHash(submission.text) } : { head: submission.head, judged: submission.head };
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
  if (spec?.issue === undefined) throw new Refusal(`There is no shared spec "${ref}".`);
  const issue = spec.issue;
  const record = await bus.claimRecord(issue, claim);
  if (!record || record.peer !== bus.id) throw new Refusal(`${claim} is not a claim of yours on #${issue}.`);
  if (record.released || !(await bus.releaseClaim(issue, claim, 'gave_up'))) {
    throw new Refusal(`The claim ${claim} of #${issue} was released already${record.released ? ` (${record.released})` : ''}.`);
  }
  store.log('spec', `gave up "${spec.title}": ${reason}`);
  return { issue };
}
