// The coordination layer on GitHub: peers, messages, claims of specs, leases of files and tasks (see `tasks.ts`). All shared data is comments with a marker (see
// `marker.ts`), on the bus issue or, for a claim, a lease, a task or a message about a spec, on that spec's issue. Expiry and order use GitHub's times; the local
// clock only spaces out the requests. `.agent-mut/bus/` holds a cache of the comments and what was read.

import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { SPEC_LABEL } from '../core/flow.ts';
import { PlainRefusal, UnsettledRefusal } from '../core/refusal.ts';
import { AGENT_NAME } from '../core/store.ts';
import { GitHubNotFoundError } from '../github/gh.ts';
import type { GitHub, IssueComment, RepoComment } from '../github/gh.ts';
import { clearBaseline, judgeBaseline, readBaseline, startBaseline } from './baseline.ts';
import type { RecordContext, StepBaseline } from './baseline.ts';
import { endHandIn, openHandIns, renewHandIn, startHandIn } from './hand-in.ts';
import type { HandInRecord } from './hand-in.ts';
import { BUS_LABEL, TASK_LABEL, encodeComment, markersOf, parseComment, writerCheck } from './marker.ts';
import type { Marker } from './marker.ts';
import { globsOverlap, repoPath } from './paths.ts';
import { TASK_KEY, committedSplits, splitTasks, taskIssues, taskLines } from './tasks.ts';
import type { SplitTask, TaskState } from './tasks.ts';

export const HEARTBEAT_MS = 2 * 60_000;
export const GONE_MS = 10 * 60_000;
export const POLL_MS = 10_000;
export const MAX_WAIT_MS = 60_000;
export const MAX_BODY = 8000;
/** The longest topic and `reply_to` of a message. */
export const MAX_SHORT = 200;
/** The time limit of a file lease, in minutes: by default and at most. A session's claim of a spec has the default. */
export const LEASE_MINUTES = 30;
export const MAX_LEASE_MINUTES = 4 * 60;
/** A poll asks again for this much before the newest comment seen, for comments that GitHub lists late. */
const OVERLAP_MS = 30_000;
const PEER_ID = /^p-[a-z0-9-]{1,38}$/;
/** The id that `delegate` makes. A marker with any other is ignored: the id names the checkout of its task. */
const DELEGATION_ID = /^d-[0-9a-f]{12}$/;

export interface Peer {
  id: string;
  harness: string;
  host: string;
  agent?: string;
  /** Goes up when a peer returns after it was gone. */
  epoch: number;
  registeredAt: string;
  lastSeen: string;
  gone: boolean;
}

export interface Message {
  id: string;
  from: string;
  fromAgent?: string;
  /** A peer id, an agent name, `all` or `#N`. */
  to: string;
  topic?: string;
  replyTo?: string;
  body: string;
  createdAt: string;
}

export interface BusOptions {
  github: GitHub;
  /** The workspace directory, `.agent-mut/`. */
  dir: string;
  id: string;
  harness: string;
  agent?: string;
  host?: string;
  /** The specs this peer holds, whose messages it reads. */
  held?: () => Promise<number[]>;
  /** Whether the workspace has an agent of this name. */
  isAgent?: (name: string) => boolean;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** A spec that another session holds, or that is assigned to somebody without a claim. */
export class HeldError extends PlainRefusal {}

interface Claim {
  comment: IssueComment;
  marker: Marker;
}

/** A lease of files, stored with the claim of its spec. */
export interface Lease extends Claim {
  issue: number;
}

/** Files that another peer has leased. */
export class LeaseError extends HeldError {}

/** A lease that lapsed or lost its claim: it is not renewed. */
export class LeaseLostError extends PlainRefusal {}

/** How a claim ended: its work was handed in, it was given up, or it never took effect. */
export type Released = 'handed_in' | 'gave_up' | 'lost';

/** Who works on a spec that is taken with a claim of its own time limit. */
export interface Worker {
  harness: string;
  peer: string;
  host: string;
}

/** What a session's claim says about its work. */
export interface ClaimMode {
  /** The session does all the work of the step, its critics and reviews included. */
  inSession?: boolean;
  /** For a review: the head commit of the pull request that the session got. */
  reviewed?: string;
  /** For a review: why the base merge of the take stopped. Such a pull request is not merged. */
  blocked?: string;
}

/** The newest record of a chain of claims. */
export interface ClaimRecord extends Worker, ClaimMode {
  /** The id of the first claim of the chain: the one that its holder keeps. */
  id: string;
  issue: number;
  /** When its time limit ends, in GitHub's time. */
  until: number;
  /** Not released and within its time. */
  live: boolean;
  released?: Released;
  /** Set for a claim that lapsed: another peer claimed the spec after it, or it is claimed now. */
  takenSince?: true;
}

/** A piece of work asked of an agent or of a session of a harness: a comment on the bus issue. */
export interface Delegation {
  id: string;
  /** The asker: its peer, and its agent name. The result is a message to it. */
  from: string;
  fromAgent?: string;
  toAgent?: string;
  toHarness?: string;
  /** The issue of the linked spec. */
  spec?: number;
  text: string;
  /** Its result was sent. */
  done: boolean;
  /** Who claimed it and did not release it; `live` while the time limit runs, else the task may be taken again. */
  holder?: { peer: string; live: boolean };
}

/** An end of a claim or lease that is not done yet, saved in `.agent-mut/bus/` until it is. */
interface End {
  repo: string;
  issue: number;
  comment: number;
  author: string;
  marker: Marker;
}

/** What a claim holds: a spec, or a delegated task (whose claims are on the bus issue). */
const claimed = (issue: number, delegated: Marker['delegated']): string => (delegated ? `task ${delegated}` : `#${issue}`);
const claimBody = (issue: number, marker: Marker): string =>
  encodeComment(String(marker.agent ?? marker.peer), `${marker.ended ? 'ended the claim' : 'claim'} of ${claimed(issue, marker.delegated)}`, marker);
const leaseBody = (issue: number, marker: Marker): string => encodeComment(String(marker.agent ?? marker.peer), `${marker.ended ? 'ended the lease' : 'lease'} of files for #${issue}`, marker);

const taskBody = (_issue: number, marker: Marker): string => encodeComment(String(marker.agent ?? marker.peer), `${marker.ended ? 'ended the claim' : 'claim'} of task ${marker.task}`, marker);
const BODIES: Record<string, typeof claimBody> = { claim: claimBody, lease: leaseBody, task: taskBody };

/** A task of a spec with its state, and who claimed or finished it. */
export interface Task extends SplitTask {
  state: TaskState;
  by?: string;
}

/**
 * The state of a task from the markers of its spec: the first final one, else the claim of the earliest claimer that is
 * alive in the epoch it claimed, else open.
 */
function stateOf(markers: Claim[], key: string, peers: Peer[], ending: Set<number>): { state: TaskState; marker?: Marker } {
  const own = markers
    .filter(({ comment, marker }) => marker.task === key && !marker.ended && !ending.has(comment.id))
    .sort((a, b) => a.comment.id - b.comment.id);
  const final = own.find(({ marker }) => marker.type === 'message' && (marker.state === 'done' || marker.state === 'failed'));
  if (final) return { state: final.marker.state as TaskState, marker: final.marker };
  const claim = own.find(({ marker }) => marker.type === 'task' && peers.some((peer) => peer.id === marker.peer && !peer.gone && peer.epoch === marker.epoch));
  return claim ? { state: 'claimed', marker: claim.marker } : { state: 'open' };
}

/** The session that wrote a claim or lease, for a refusal. */
const holderOf = (marker: Marker): string => `${marker.agent ? `${marker.agent}, ` : ''}${marker.peer} (${marker.harness} on ${marker.host})`;

/** When a lease ends: its time limit after GitHub's time of its last write. */
const expiry = ({ comment, marker }: Claim): number => Date.parse(comment.updatedAt) + Math.min(Number(marker.minutes) || 0, MAX_LEASE_MINUTES) * 60_000;

const earlier = (a: IssueComment, b: IssueComment): boolean => a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id);

/** The first of `paths` that overlaps a path of the lease. */
function overlap(paths: string[], { marker }: Claim): { mine: string; theirs: string } | undefined {
  for (const theirs of Array.isArray(marker.paths) ? marker.paths : []) {
    const mine = paths.find((path) => globsOverlap(path, String(theirs)));
    if (mine !== undefined) return { mine, theirs: String(theirs) };
  }
  return undefined;
}

interface Cache {
  repo: string;
  since?: string;
  etag?: string;
  /** Local time of the last successful poll. */
  polledAt: number;
  comments: Record<string, RepoComment>;
}

/** Whether a session may go by this agent name. */
export const isAgentName = (name: string): boolean => AGENT_NAME.test(name) && name !== 'all';

export const newPeerId = (): string => `p-${randomBytes(4).toString('hex')}`;

function writeJson(path: string, value: unknown): void {
  // A name of its own, as two processes of one workspace may write the same record.
  const temporary = `${path}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`);
  renameSync(temporary, path);
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** The peer id of the command line: `AGENT_MUT_PEER`, else the one saved in the workspace, made on first use. */
export function cliPeerId(dir: string, env: Record<string, string | undefined>): string {
  const given = env.AGENT_MUT_PEER?.trim();
  if (given) {
    if (!PEER_ID.test(given)) throw new PlainRefusal('AGENT_MUT_PEER must be "p-" followed by lower-case letters, digits or "-".');
    return given;
  }
  const path = join(dir, 'bus', 'cli-peer');
  mkdirSync(join(dir, 'bus'), { recursive: true });
  const saved = (): string | undefined => {
    try {
      const id = readFileSync(path, 'utf8').trim();
      return PEER_ID.test(id) ? id : undefined;
    } catch {
      return undefined;
    }
  };
  const first = saved();
  if (first) return first;
  // Written whole to a file of its own, then put in place: no reader sees it empty. A link fails when another command
  // was first, and its id is used; a file that holds no peer id (a crash of an older version) is replaced.
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(temporary, newPeerId());
  try {
    linkSync(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!saved()) renameSync(temporary, path);
  }
  rmSync(temporary, { force: true });
  const id = saved();
  if (!id) throw new PlainRefusal(`${path} does not hold a peer id; delete it and try again.`);
  return id;
}

export class Bus {
  readonly id: string;
  private readonly options: BusOptions;
  private readonly agent: string | undefined;
  private readonly clock: () => number;
  private readonly isWriter: (login: string) => Promise<boolean>;
  private issue: number | undefined;
  private login: string | undefined;
  private peerComments: { issue?: number; etag?: string; comments: RepoComment[] } = { comments: [] };
  private self: { peer: Peer; at: number } | undefined;
  private refreshing: Promise<unknown> = Promise.resolve();
  /** Set when a refresh failed: the next call refreshes again, and the next inbox polls at once. */
  private failed = false;
  /** The claims this process made or reused: a release then needs no read to know what to end. */
  private readonly claimed = new Map<number, Claim>();
  /** The claims that the end of a step releases: those a step made, or a move that started one. Any other stays. */
  private readonly stepClaims = new Set<number>();
  /** Aborted when this process is about to end: a waiting inbox then answers at once. */
  private readonly closing = new AbortController();

  constructor(options: BusOptions) {
    this.options = options;
    this.id = options.id;
    this.agent = options.agent && isAgentName(options.agent) ? options.agent : undefined;
    this.clock = options.clock ?? Date.now;
    this.isWriter = writerCheck(options.github, this.clock);
  }

  /** The harness of this peer, as it registers. */
  get harness(): string {
    return this.options.harness;
  }

  /** The open bus issue with the lowest number, made when there is none. */
  private async findIssue(): Promise<number> {
    const { github } = this.options;
    const open = async (): Promise<number[]> => (await github.listIssues(BUS_LABEL, 'open')).map((issue) => issue.number);
    let numbers = await open();
    if (numbers.length === 0) {
      await github.ensureLabels([{ name: BUS_LABEL, color: '5319e7', description: 'Peers and messages of agent-mut' }]);
      const body = 'agent-mut keeps its peers and messages in the comments of this issue. Leave it open; it is not a spec.';
      const created = await github.createIssue({ title: 'agent-mut bus', body, labels: [BUS_LABEL] });
      // Somebody else may have made one at the same moment.
      numbers = [created.number, ...(await open())];
    }
    return (this.issue = Math.min(...numbers));
  }

  /** The peers as the bus issue has them now, read from GitHub. */
  private async readPeers(): Promise<{ now: number; peers: Array<Peer & { commentId: number }> }> {
    const issue = this.issue ?? (await this.findIssue());
    const etag = this.peerComments.issue === issue ? this.peerComments.etag : undefined;
    const read = await this.options.github.readComments({ issue, etag });
    if (!read.notModified) this.peerComments = { issue, etag: read.etag, comments: read.comments };
    const now = Date.parse(read.now);
    const peers = new Map<string, Peer & { commentId: number }>();
    for (const { comment, marker } of await markersOf(this.peerComments.comments, this.isWriter)) {
      if (marker.type !== 'peer' || marker.ended) continue;
      const known = peers.get(marker.id);
      if (known && known.lastSeen >= comment.updatedAt) continue;
      peers.set(marker.id, {
        id: marker.id,
        harness: String(marker.harness ?? 'unknown'),
        host: String(marker.host ?? 'unknown'),
        ...(typeof marker.agent === 'string' ? { agent: marker.agent } : {}),
        epoch: Number(marker.epoch) || 1,
        registeredAt: comment.createdAt,
        lastSeen: comment.updatedAt,
        gone: now - Date.parse(comment.updatedAt) > GONE_MS,
        commentId: comment.id,
      });
    }
    return { now, peers: [...peers.values()] };
  }

  /** Registers this peer, or shows that it is alive: one comment that is edited. Calls run one after the other. */
  refresh(): Promise<Peer> {
    const done = this.refreshing.then(() => this.beat());
    this.refreshing = done.then(
      () => (this.failed = false),
      () => (this.failed = true),
    );
    return done;
  }

  private async beat(): Promise<Peer> {
    const { github, harness, host = hostname() } = this.options;
    const issue = await this.findIssue();
    // Without write access the marker would not count, and every beat would add a comment.
    this.login ??= await github.currentLogin();
    if (!(await this.isWriter(this.login))) throw new PlainRefusal(`The bus needs write access to ${github.repo}; ${this.login} does not have it.`);
    const { now, peers } = await this.readPeers();
    const mine = peers.find((peer) => peer.id === this.id);
    const epoch = mine ? mine.epoch + (mine.gone ? 1 : 0) : 1;
    const agent = this.agent ? { agent: this.agent } : {};
    // `beat` makes every refresh a change, so that GitHub moves the comment's time.
    const body = encodeComment(this.agent ?? this.id, `${harness} on ${host.replace(/\n/g, ' ')}`, { v: 1, type: 'peer', id: this.id, harness, host, ...agent, epoch, beat: now });
    let comment;
    if (mine) {
      comment = await github.editComment(mine.commentId, body).catch((error: unknown) => {
        if (error instanceof GitHubNotFoundError) return undefined;
        throw error;
      });
    }
    comment ??= await github.createComment(issue, body);
    const peer: Peer = { id: this.id, harness, host, ...agent, epoch, registeredAt: mine?.registeredAt ?? comment.createdAt, lastSeen: comment.updatedAt, gone: false };
    this.self = { peer, at: this.clock() };
    // A failed end stays saved; it does not fail the beat.
    await this.retryEnds().catch(() => {});
    return peer;
  }

  /** This peer, refreshed unless that was done less than a heartbeat ago. Ends that failed are tried again first. */
  private async ensure(): Promise<Peer> {
    if (!this.self || this.failed || this.clock() - this.self.at >= HEARTBEAT_MS) return this.refresh();
    await this.retryEnds().catch(() => {});
    return this.self.peer;
  }

  private pendingEnds(): End[] {
    const directory = join(this.options.dir, 'bus');
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch {
      return [];
    }
    return names
      .filter((name) => /^end-\d+\.json$/.test(name))
      .map((name) => readJson(join(directory, name)) as End | undefined)
      .filter((end): end is End => end?.repo === this.options.github.repo);
  }

  private async retryEnds(): Promise<void> {
    for (const end of this.pendingEnds()) await this.finishEnd(end);
  }

  /**
   * The claims on a spec, read from GitHub: whether it has a claim marker at all, those not ended, and the holder, which
   * is the live claim with the lowest comment id. A claim with `minutes` is live within that time after its last write;
   * any other is live while its peer is, in the epoch it was made: the heartbeat renews it.
   */
  private async claimsOn(issue: number, delegated?: Marker['delegated']) {
    const read = await this.options.github.readComments({ issue });
    const markers = await markersOf(read.comments, this.isWriter);
    const claims = markers.filter(({ marker }) => marker.type === 'claim' && marker.delegated === delegated);
    const ending = new Set(this.pendingEnds().map((end) => end.comment));
    const open = claims.filter(({ comment, marker }) => !marker.ended && !ending.has(comment.id));
    const now = Date.parse(read.now);
    const peers = open.some(({ marker }) => marker.minutes === undefined) ? (await this.readPeers()).peers : [];
    const live = open
      .filter((claim) =>
        claim.marker.minutes === undefined ? peers.some((peer) => peer.id === claim.marker.peer && !peer.gone && peer.epoch === claim.marker.epoch) : now < expiry(claim),
      )
      .sort((a, b) => a.comment.id - b.comment.id);
    return { marked: claims.length > 0, open, live, markers, ending, now };
  }

  /** The leases of a spec that count: those of the claim that holds it, not ended and within their time. */
  private liveLeases({ live, markers, ending, now }: Awaited<ReturnType<Bus['claimsOn']>>): Claim[] {
    const claim = live[0];
    if (!claim) return [];
    return markers.filter(
      (lease) =>
        lease.marker.type === 'lease' &&
        !lease.marker.ended &&
        !ending.has(lease.comment.id) &&
        lease.marker.claim === claim.marker.id &&
        lease.marker.peer === claim.marker.peer &&
        now < expiry(lease),
    );
  }

  /** Ends one claim or lease. It is saved first, so that a failure is retried; the comment is edited, never deleted. */
  private async end(issue: number, { comment, marker }: Claim, released?: Released): Promise<void> {
    const end: End = { repo: this.options.github.repo, issue, comment: comment.id, author: comment.author, marker: { ...marker, ended: true, ...(released ? { released } : {}) } };
    writeJson(this.path(`end-${comment.id}.json`), end);
    await this.finishEnd(end);
  }

  private async finishEnd(end: End): Promise<void> {
    const { github } = this.options;
    await github.editComment(end.comment, BODIES[end.marker.type]!(end.issue, end.marker)).catch((error: unknown) => {
      if (!(error instanceof GitHubNotFoundError)) throw error;
    });
    // A delegated task has no assignee.
    if (end.marker.type === 'claim' && !end.marker.delegated) {
      // The assignee stays while another claim of the same login is live.
      const { live } = await this.claimsOn(end.issue);
      if (!live.some(({ comment }) => comment.author === end.author)) await github.unassign(end.issue, end.author);
    }
    rmSync(this.path(`end-${end.comment}.json`), { force: true });
  }

  /** The issue of a spec named as `#N` or `N`. */
  async specIssue(ref: string): Promise<number> {
    const number = /^#?([1-9]\d*)$/.exec(ref.trim())?.[1];
    const issue = number ? await this.options.github.getIssue(Number(number)) : undefined;
    if (!issue?.labels.includes(SPEC_LABEL) || issue.labels.includes(TASK_LABEL)) throw new PlainRefusal(`${ref} is not a spec.`);
    return issue.number;
  }

  /** Whether the spec has claim markers: they decide who holds it, and an assignee without a live claim does not. */
  async marked(issue: number): Promise<boolean> {
    return (await this.claimsOn(issue)).marked;
  }

  /** Who is assigned to a spec that has no claim marker, besides the signed-in user. */
  async assignedOnly(issue: number): Promise<string[]> {
    if (await this.marked(issue)) return [];
    this.login ??= await this.options.github.currentLogin();
    return (await this.options.github.getIssue(issue)).assignees.filter((login) => login !== this.login);
  }

  /** Whether this peer still holds the spec, read from GitHub. */
  async holds(issue: number): Promise<boolean> {
    return (await this.claimsOn(issue)).live[0]?.marker.peer === this.id;
  }

  /** Why `take` would refuse the spec for its claims: any live claim, also one of this peer. Nothing is written. */
  async heldClaim(issue: number): Promise<HeldError | undefined> {
    const claim = (await this.claimsOn(issue)).live[0];
    return claim && this.heldBy(issue, claim);
  }

  /** A claim with a time limit (a session took the spec) holds off also the peer that made it, for a step or a run. */
  private holdsOff({ marker }: Claim): boolean {
    return marker.peer !== this.id || marker.minutes !== undefined;
  }

  private heldBy(issue: number, { marker }: Claim): HeldError {
    // Our own claim without a time limit does not end by itself while this process lives. One with a time limit is a
    // session's, which `give_up` ends.
    const tool = marker.minutes === undefined ? 'call agent_mut_release for it first' : 'call agent_mut_give_up with the claim id from agent_mut_take to release it';
    const release = marker.peer === this.id ? ` That claim is yours: ${tool}.` : '';
    const what = marker.delegated ? `Task ${marker.delegated}` : `#${issue}`;
    return new HeldError(`${what} is held by ${holderOf(marker)}.${release}`);
  }

  /**
   * Appends a claim and reads all claims back: unless it is the live one with the lowest id, it is ended as `lost` and
   * the winner is named in the refusal.
   */
  private async append(issue: number, marker: Marker): Promise<Claim> {
    const mine: Claim = { comment: await this.options.github.createComment(issue, claimBody(issue, marker)), marker };
    try {
      const winner = (await this.claimsOn(issue, marker.delegated)).live[0];
      if (!winner) throw new UnsettledRefusal(`The claim of #${issue} could not be read back; try again.`);
      if (winner.comment.id !== mine.comment.id) throw this.heldBy(issue, winner);
    } catch (error) {
      await this.end(issue, mine, 'lost').catch(() => {});
      throw error;
    }
    return mine;
  }

  /**
   * Claims a spec with a claim that has a time limit of its own, for a session that works on it. It never uses a live
   * claim again, also not one of this peer. `continues` is the id of an expired claim that this one succeeds.
   * With `delegated`, the claim is of that task and `issue` is the bus issue.
   */
  async take(issue: number, continues?: string, delegated?: string, mode: ClaimMode = {}): Promise<ClaimRecord> {
    const peer = await this.refresh();
    const current = (await this.claimsOn(issue, delegated)).live[0];
    if (current) throw this.heldBy(issue, current);
    const others = delegated ? [] : await this.assignedOnly(issue);
    if (others.length > 0) throw new HeldError(`#${issue} is assigned to ${others.join(', ')}.`);
    const marker: Marker = {
      v: 1,
      type: 'claim',
      id: `c-${randomBytes(6).toString('hex')}`,
      peer: this.id,
      ...(this.agent ? { agent: this.agent } : {}),
      harness: peer.harness || 'unknown',
      host: peer.host,
      epoch: peer.epoch,
      minutes: LEASE_MINUTES,
      ...(continues ? { continues } : {}),
      ...(delegated ? { delegated } : {}),
      ...(mode.inSession ? { inSession: true } : {}),
      ...(mode.reviewed ? { reviewed: mode.reviewed } : {}),
      ...(mode.blocked ? { blocked: mode.blocked } : {}),
    };
    const mine = await this.append(issue, marker);
    try {
      if (!delegated) await this.options.github.assign(issue, this.login!);
    } catch (error) {
      await this.end(issue, mine, 'lost').catch(() => {});
      throw error;
    }
    return (await this.claimRecord(issue, continues ?? marker.id, delegated))!;
  }

  /**
   * The record that claim `id` stands for now: of its chain, the one that holds the spec, else the newest. `lost`
   * records are no part of a chain. An end that is not written yet counts already.
   */
  private async chain(issue: number, id: string, delegated?: string): Promise<{ newest: Claim; now: number; live: boolean; takenSince: boolean } | undefined> {
    const { markers, live, now } = await this.claimsOn(issue, delegated);
    const pending = new Map(this.pendingEnds().map((end) => [end.comment, end.marker]));
    const claims = markers
      .map((claim) => ({ ...claim, marker: pending.get(claim.comment.id) ?? claim.marker }))
      .filter(({ marker }) => marker.type === 'claim' && marker.delegated === delegated && marker.released !== 'lost')
      .sort((a, b) => b.comment.id - a.comment.id);
    const records = claims.filter(({ marker }) => marker.id === id || marker.continues === id);
    const held = records.find(({ comment }) => comment.id === live[0]?.comment.id);
    const newest = held ?? records[0];
    if (!newest) return undefined;
    const takenSince =
      !held && claims.some(({ comment, marker }) => comment.id > newest.comment.id && (marker.peer !== newest.marker.peer || comment.id === live[0]?.comment.id));
    return { newest, now, live: held !== undefined, takenSince };
  }

  /** What GitHub says of a claim that `take` returned; undefined for an id that is none. */
  async claimRecord(issue: number, id: string, delegated?: string): Promise<ClaimRecord | undefined> {
    const found = await this.chain(issue, id, delegated);
    if (!found || found.newest.marker.minutes === undefined) return undefined;
    const { marker } = found.newest;
    const released = marker.released as Released | undefined;
    return {
      id,
      issue,
      harness: String(marker.harness ?? 'unknown'),
      peer: String(marker.peer),
      host: String(marker.host ?? 'unknown'),
      until: expiry(found.newest),
      live: found.live,
      ...(released ? { released } : {}),
      ...(found.takenSince ? { takenSince: true as const } : {}),
      ...(marker.inSession === true ? { inSession: true } : {}),
      ...(typeof marker.reviewed === 'string' ? { reviewed: marker.reviewed } : {}),
      ...(typeof marker.blocked === 'string' ? { blocked: marker.blocked } : {}),
    };
  }

  /**
   * Starts the time limit of a claim again by editing its record, which keeps its place. An expired or released one is
   * not renewed: `take` appends a successor instead.
   */
  async renewClaim(issue: number, id: string, delegated?: string, noted: Pick<ClaimMode, 'reviewed' | 'blocked'> = {}): Promise<void> {
    const lost = new LeaseLostError(`the claim of ${claimed(issue, delegated)} was lost: it lapsed or was released`);
    const found = await this.chain(issue, id, delegated);
    if (!found?.live || found.newest.marker.minutes === undefined) throw lost;
    const { newest, now } = found;
    // `beat` makes every renewal a change, so that GitHub moves the comment's time.
    const marker: Marker = { ...newest.marker, ...(noted.reviewed ? { reviewed: noted.reviewed } : {}), ...(noted.blocked ? { blocked: noted.blocked } : {}), beat: now };
    const comment = await this.options.github.editComment(newest.comment.id, claimBody(issue, marker));
    // The edit arrived after the claim had lapsed: another worker may hold the spec by now. It is ended without a cause,
    // as an expired claim.
    if (Date.parse(comment.updatedAt) > expiry(newest)) {
      await this.end(issue, { comment, marker }).catch(() => {});
      throw lost;
    }
  }

  /** Releases a claim that `take` returned; false when it was released already or is unknown. */
  async releaseClaim(issue: number, id: string, released: Released, delegated?: string): Promise<boolean> {
    const found = await this.chain(issue, id, delegated);
    if (!found || found.newest.marker.minutes === undefined || found.newest.marker.ended) return false;
    await this.end(issue, found.newest, released);
    return true;
  }

  private records(): RecordContext {
    return { github: this.options.github, isWriter: this.isWriter, sender: this.agent ?? this.id };
  }

  /** The delegated tasks, the oldest first, with the bus issue that holds them and their claims. */
  async delegations(): Promise<{ issue: number; tasks: Delegation[] }> {
    await this.ensure();
    const issue = this.issue ?? (await this.findIssue());
    return { issue, tasks: await this.tasksOn(issue) };
  }

  /** The delegated tasks as `delegations` reads them, but nothing is written: without a bus issue there are none. */
  async delegationsSeen(): Promise<Delegation[]> {
    const issue = this.issue ?? (await this.options.github.listIssues(BUS_LABEL, 'open')).map((found) => found.number).sort((a, b) => a - b)[0];
    return issue === undefined ? [] : this.tasksOn(issue);
  }

  private async tasksOn(issue: number): Promise<Delegation[]> {
    const read = await this.options.github.readComments({ issue });
    const markers = (await markersOf(read.comments, this.isWriter)).sort((a, b) => a.comment.id - b.comment.id);
    const ending = new Set(this.pendingEnds().map((end) => end.comment));
    const now = Date.parse(read.now);
    const text = (value: Marker[string]): string | undefined => (typeof value === 'string' ? value : undefined);
    const tasks = markers
      .filter(({ marker }) => marker.type === 'delegation' && !marker.ended && DELEGATION_ID.test(marker.id))
      .map(({ marker, text: request }): Delegation => {
        const claims = markers.filter(({ marker: m }) => m.type === 'claim' && m.delegated === marker.id && m.released !== 'lost');
        const open = claims.filter(({ comment, marker: m }) => !m.ended && !ending.has(comment.id));
        const live = open.find((claim) => now < expiry(claim));
        // A lapsed claim that was not released and that nobody followed still has its holder.
        const holder = live ?? open.find((claim) => claim === claims.at(-1));
        const [fromAgent, toAgent, toHarness] = [text(marker.agent), text(marker.toAgent), text(marker.toHarness)];
        return {
          id: marker.id,
          from: String(marker.from),
          ...(fromAgent ? { fromAgent } : {}),
          ...(toAgent ? { toAgent } : {}),
          ...(toHarness ? { toHarness } : {}),
          ...(typeof marker.spec === 'number' ? { spec: marker.spec } : {}),
          text: request,
          done: markers.some(({ marker: m }) => m.type === 'message' && m.delegated === marker.id),
          ...(holder ? { holder: { peer: String(holder.marker.peer), live: holder === live } } : {}),
        };
      });
    return tasks;
  }

  /** Writes a delegated task: one comment on the bus issue. */
  async delegate(task: { text: string; spec?: number; toAgent?: string; toHarness?: string }): Promise<{ id: string }> {
    const text = task.text.replace(/\r\n/g, '\n');
    if (!text.trim()) throw new PlainRefusal('The request is empty.');
    if (text.length > MAX_BODY) throw new PlainRefusal(`The request has ${text.length} characters; at most ${MAX_BODY} are allowed.`);
    await this.ensure();
    const id = `d-${randomBytes(6).toString('hex')}`;
    const { spec, toAgent, toHarness } = task;
    const marker: Marker = {
      v: 1,
      type: 'delegation',
      id,
      from: this.id,
      ...(this.agent ? { agent: this.agent } : {}),
      ...(toAgent ? { toAgent } : {}),
      ...(toHarness ? { toHarness } : {}),
      ...(spec === undefined ? {} : { spec }),
    };
    await this.options.github.createComment(this.issue!, encodeComment(this.agent ?? this.id, `delegated task ${id} to ${toAgent ?? toHarness}`, marker, text));
    return { id };
  }

  /** Finishes a delegated task: the message to the asker is also what says that it is done, so both are one write. */
  async finishDelegation(issue: number, task: Delegation, text: string): Promise<{ to: string }> {
    const to = task.fromAgent ?? task.from;
    const marker: Marker = { v: 1, type: 'message', id: `m-${randomBytes(6).toString('hex')}`, from: this.id, ...(this.agent ? { agent: this.agent } : {}), to, topic: 'delegated', delegated: task.id };
    await this.options.github.createComment(issue, encodeComment(this.agent ?? this.id, `message to ${to}`, marker, text));
    return { to };
  }

  /** Whether a hand-in of a claim is in progress; see `hand-in.ts`. */
  async handingIn(issue: number, claim: string): Promise<boolean> {
    return (await openHandIns(this.records(), issue, claim)).length > 0;
  }

  /** Starts a hand-in of a claim; undefined when another one is in progress. */
  startHandIn(issue: number, claim: string): Promise<HandInRecord | undefined> {
    return startHandIn(this.records(), issue, claim, LEASE_MINUTES);
  }

  renewHandIn(record: HandInRecord): Promise<void> {
    return renewHandIn(this.records(), record);
  }

  endHandIn(record: HandInRecord): Promise<void> {
    return endHandIn(this.records(), record);
  }

  /** The step record of a spec in a column; see `baseline.ts`. */
  stepBaseline(issue: number, column: string): Promise<StepBaseline | undefined> {
    return readBaseline(this.records(), issue, column);
  }

  /** Writes the step record for a taker that holds the spec. */
  startStep(issue: number, column: string, taken: { head?: string; specHash: string }): Promise<StepBaseline> {
    return startBaseline(this.records(), issue, column, taken);
  }

  /** Moves the step record on after a judged round. */
  judgeStep(issue: number, column: string, judged: StepBaseline): Promise<void> {
    return judgeBaseline(this.records(), issue, column, judged);
  }

  clearStep(issue: number, column: string): Promise<void> {
    return clearBaseline(this.records(), issue, column);
  }

  /**
   * Claims a spec: writes the marker, reads back, and ends it again if an earlier live claim exists. The marker is the
   * claim; the issue is assigned after winning. `created` is false when this peer's live claim was used again.
   */
  async claim(issue: number): Promise<{ created: boolean }> {
    const peer = await this.refresh();
    const { github } = this.options;
    const login = this.login!;
    // Typed as `Claim`: a claim written below comes without the `issue` that a comment read from a list has.
    let mine: Claim | undefined = (await this.claimsOn(issue)).live[0];
    if (mine && this.holdsOff(mine)) throw this.heldBy(issue, mine);
    const others = mine ? [] : await this.assignedOnly(issue);
    if (others.length > 0) throw new HeldError(`#${issue} is assigned to ${others.join(', ')}.`);
    const created = !mine;
    if (!mine) {
      const marker: Marker = {
        v: 1,
        type: 'claim',
        id: `c-${randomBytes(6).toString('hex')}`,
        peer: this.id,
        ...(this.agent ? { agent: this.agent } : {}),
        harness: peer.harness,
        host: peer.host,
        epoch: peer.epoch,
      };
      mine = await this.append(issue, marker);
    }
    try {
      await github.assign(issue, login);
    } catch (error) {
      if (created) await this.end(issue, mine, 'lost').catch(() => {});
      throw error;
    }
    this.claimed.set(issue, mine);
    return { created };
  }

  /** Ends this peer's claim of a spec and removes the assignee; false when it had none. A failure is retried later. */
  async release(issue: number, released: Released = 'handed_in'): Promise<boolean> {
    let claims = [this.claimed.get(issue)].filter((claim): claim is Claim => claim !== undefined);
    if (claims.length === 0) {
      await this.ensure();
      claims = (await this.claimsOn(issue)).open.filter(({ marker }) => marker.peer === this.id);
    }
    // Forgotten at once: a claim with a pending end is never used again.
    this.claimed.delete(issue);
    this.stepClaims.delete(issue);
    for (const claim of claims) await this.end(issue, claim, released);
    return claims.length > 0;
  }

  /** Whether this process claimed the spec and did not release it; no read, so another may hold it by now. */
  claimedHere(issue: number): boolean {
    return this.claimed.has(issue);
  }

  /** Says whether the end of a step releases the claim of the spec (a step's claim) or not (a move by hand). */
  setStepClaim(issue: number, step: boolean): void {
    if (step) this.stepClaims.add(issue);
    else this.stepClaims.delete(issue);
  }

  isStepClaim(issue: number): boolean {
    return this.stepClaims.has(issue);
  }

  /**
   * Why `paths` cannot be leased: the live lease of another peer that overlaps one of them; with `before`, only one
   * written before that comment. The repository's comments are listed, and the issue of every lease that would block is
   * read again, so that a lease that was ended or deleted does not block.
   */
  async leasedBy(paths: string[], before?: IssueComment): Promise<LeaseError | undefined> {
    const now = await this.poll();
    const markers = await markersOf(Object.values(this.loadCache().comments), this.isWriter);
    const over = new Set(markers.filter(({ marker }) => marker.type === 'claim' && marker.ended).map(({ marker }) => marker.id));
    const blocks = (lease: Claim): boolean => lease.marker.peer !== this.id && (!before || earlier(lease.comment, before)) && overlap(paths, lease) !== undefined;
    const suspects = markers.filter(
      (lease) => lease.marker.type === 'lease' && !lease.marker.ended && !over.has(String(lease.marker.claim)) && now < expiry(lease) && blocks(lease),
    );
    for (const issue of new Set(suspects.map(({ comment }) => comment.issue))) {
      const read = await this.claimsOn(issue);
      const found = this.liveLeases(read).find(blocks);
      if (found) {
        const { mine, theirs } = overlap(paths, found)!;
        const left = Math.ceil((expiry(found) - read.now) / 60_000);
        return new LeaseError(`\`${mine}\` is leased by ${holderOf(found.marker)} for #${issue} as \`${theirs}\`, ${left} minute${left === 1 ? '' : 's'} left.`);
      }
      // A deleted comment is not reported by a list: it is dropped from the cache.
      const present = new Set(read.markers.map(({ comment }) => comment.id));
      const cache = this.loadCache();
      for (const { comment } of suspects) if (comment.issue === issue && !present.has(comment.id)) delete cache.comments[comment.id];
      writeJson(this.path('cache.json'), cache);
    }
    return undefined;
  }

  /**
   * Leases paths or globs of the repository for a spec this peer holds: refused when they overlap the live lease of
   * another peer. It is written and read back; of two written at the same moment the earlier one wins.
   */
  async lease(issue: number, paths: string[], minutes = LEASE_MINUTES): Promise<Lease> {
    const entries = [...new Set(paths.map(repoPath))];
    if (entries.length === 0) throw new PlainRefusal('Name at least one path to lease.');
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_LEASE_MINUTES) throw new PlainRefusal(`A lease lasts 1 to ${MAX_LEASE_MINUTES} minutes.`);
    await this.refresh();
    const claim = (await this.claimsOn(issue)).live[0];
    if (!claim) throw new PlainRefusal(`You hold no claim of #${issue}; claim it before you lease files for it.`);
    if (claim.marker.peer !== this.id) throw this.heldBy(issue, claim);
    const held = await this.leasedBy(entries);
    if (held) throw held;
    const { peer, agent, harness, host } = claim.marker;
    const marker: Marker = { v: 1, type: 'lease', id: `l-${randomBytes(6).toString('hex')}`, claim: claim.marker.id, peer, ...(agent ? { agent } : {}), harness, host, paths: entries, minutes };
    const lease: Lease = { issue, comment: await this.options.github.createComment(issue, leaseBody(issue, marker)), marker };
    try {
      const first = await this.leasedBy(entries, lease.comment);
      if (first) throw first;
    } catch (error) {
      await this.end(issue, lease).catch(() => {});
      throw error;
    }
    return lease;
  }

  /** Whether the lease still counts, read from GitHub. */
  async holdsLease(lease: Lease): Promise<boolean> {
    const read = await this.claimsOn(lease.issue);
    return read.live[0]?.marker.peer === this.id && this.liveLeases(read).some(({ comment }) => comment.id === lease.comment.id);
  }

  /** Starts the time limit of a lease again by editing its comment. A lapsed lease, or one whose claim ended, is not renewed. */
  async renewLease(lease: Lease): Promise<void> {
    const lost = new LeaseLostError(`the lease of files for #${lease.issue} was lost: it lapsed or its claim ended`);
    const read = await this.claimsOn(lease.issue);
    const current = this.liveLeases(read).find(({ comment }) => comment.id === lease.comment.id);
    if (!current || current.marker.peer !== this.id) throw lost;
    // `beat` makes every renewal a change, so that GitHub moves the comment's time.
    const marker: Marker = { ...current.marker, beat: read.now };
    const comment = await this.options.github.editComment(current.comment.id, leaseBody(lease.issue, marker)).catch((error: unknown) => {
      if (error instanceof GitHubNotFoundError) throw lost;
      throw error;
    });
    // The edit arrived after the lease had lapsed: another peer may have the files by now.
    if (Date.parse(comment.updatedAt) > expiry(current)) {
      await this.end(lease.issue, { comment, marker }).catch(() => {});
      throw lost;
    }
    Object.assign(lease, { comment, marker });
  }

  /** Ends one lease; a failure is retried later. */
  async endLease(lease: Lease): Promise<void> {
    await this.end(lease.issue, lease);
  }

  /** Ends this peer's leases for a spec; false when it had none. A failure is retried later. */
  async unlease(issue: number): Promise<boolean> {
    await this.ensure();
    const own = (await this.claimsOn(issue)).markers.filter(({ marker }) => marker.type === 'lease' && !marker.ended && marker.peer === this.id);
    for (const lease of own) await this.end(issue, lease);
    return own.length > 0;
  }

  /** Splits a spec into tasks; see `splitTasks`. */
  async split(issue: number, titles: string[], requestId?: string): Promise<{ batch: string; tasks: SplitTask[] }> {
    await this.ensure();
    return splitTasks({ github: this.options.github, isWriter: this.isWriter, from: this.id, agent: this.agent }, issue, titles, requestId);
  }

  /** The markers of a spec's comments, and then the peers as they are now: what a task's state is read from. */
  private async readTasks(issue: number) {
    const read = await this.options.github.readComments({ issue });
    const markers = await markersOf(read.comments, this.isWriter);
    const ending = new Set(this.pendingEnds().map((end) => end.comment));
    const peers = markers.some(({ marker }) => marker.type === 'task') ? (await this.readPeers()).peers : [];
    return { markers, ending, peers };
  }

  /** The tasks of the committed batches of a spec. */
  async tasks(issue: number): Promise<Task[]> {
    await this.ensure();
    const { markers, ending, peers } = await this.readTasks(issue);
    const all = committedSplits(markers).flatMap((split) => split.tasks);
    const { github } = this.options;
    const issues = all.some((task) => task.issue !== undefined) ? [...(await taskIssues({ github, isWriter: this.isWriter })).values()] : [];
    const lines = all.some((task) => task.issue === undefined) ? taskLines((await github.getIssue(issue)).body) : undefined;
    return all.map(({ key, issue: number }) => {
      const { state, marker } = stateOf(markers, key, peers, ending);
      const title = (number === undefined ? lines?.get(key)?.title : issues.find((task) => task.number === number)?.title) ?? '(removed)';
      const by = marker && String(marker.peer ?? marker.from);
      return { id: key, title, ...(number === undefined ? {} : { issue: number }), state, ...(by ? { by } : {}) };
    });
  }

  /**
   * Claims a task, or finishes one that this peer claimed. A claim is written and read back, and the earliest of a live
   * peer wins. A final state does not change; its marker is also the message to who split, so both are one write.
   * `changed` is false when the task was in that state already.
   */
  async updateTask(key: string, state: 'claimed' | 'done' | 'failed', note?: string): Promise<{ changed: boolean }> {
    const spec = TASK_KEY.exec(key)?.[1];
    if (!spec) throw new PlainRefusal(`"${key}" is not a task id; agent_mut_tasks lists them.`);
    const issue = await this.specIssue(spec);
    // A claim records the epoch of a refresh made now.
    const peer = state === 'claimed' ? await this.refresh() : await this.ensure();
    const read = await this.readTasks(issue);
    const split = committedSplits(read.markers).find(({ tasks }) => tasks.some((task) => task.key === key));
    if (!split) throw new PlainRefusal(`There is no task ${key}.`);
    const now = stateOf(read.markers, key, read.peers, read.ending);
    if (now.state === 'done' || now.state === 'failed') {
      if (now.state === state && now.marker!.from === this.id) return { changed: false };
      throw new PlainRefusal(`Task ${key} is ${now.state}; a final state does not change.`);
    }
    if (now.marker && now.marker.peer !== this.id) throw new HeldError(`Task ${key} is claimed by ${holderOf(now.marker)}.`);
    const agent = this.agent ? { agent: this.agent } : {};
    if (state === 'claimed') {
      if (now.state === 'claimed') return { changed: false };
      const marker: Marker = { v: 1, type: 'task', id: `t-${randomBytes(6).toString('hex')}`, task: key, state, peer: this.id, ...agent, harness: peer.harness, host: peer.host, epoch: peer.epoch };
      const mine: Claim = { comment: await this.options.github.createComment(issue, taskBody(issue, marker)), marker };
      try {
        const back = await this.readTasks(issue);
        const { state: found, marker: winner } = stateOf(back.markers, key, back.peers, back.ending);
        // A final marker is a message: it names no holder.
        if (found === 'done' || found === 'failed') throw new PlainRefusal(`Task ${key} is ${found}; a final state does not change.`);
        if (!winner) throw new UnsettledRefusal(`The claim of task ${key} could not be read back; try again.`);
        if (winner.id !== marker.id) throw new HeldError(`Task ${key} is claimed by ${holderOf(winner)}.`);
      } catch (error) {
        await this.end(issue, mine, 'lost').catch(() => {});
        throw error;
      }
    } else {
      if (now.state !== 'claimed') throw new PlainRefusal(`Claim task ${key} before you mark it ${state}.`);
      const to = split.agent ?? split.from;
      const text = `Task \`${key}\` of #${issue} is ${state}.${note ? `\n\n${note.replace(/\r\n/g, '\n')}` : ''}`;
      if (text.length > MAX_BODY) throw new PlainRefusal(`The note is too long: the message has ${text.length} characters; at most ${MAX_BODY} are allowed.`);
      const marker: Marker = { v: 1, type: 'message', id: `m-${randomBytes(6).toString('hex')}`, from: this.id, ...agent, to, topic: 'task', task: key, state };
      await this.options.github.createComment(issue, encodeComment(this.agent ?? this.id, `message to ${to}`, marker, text));
    }
    return { changed: true };
  }

  async peers(): Promise<Peer[]> {
    await this.ensure();
    const { peers } = await this.readPeers();
    return peers.map(({ commentId: _commentId, ...peer }) => peer).sort((a, b) => a.registeredAt.localeCompare(b.registeredAt));
  }

  /** Where a message to `to` goes: the target as written in the marker, and the issue of its comment. */
  private async target(to: string): Promise<{ to: string; issue?: number }> {
    if (to === 'all') return { to };
    const spec = /^#([1-9]\d*)$/.exec(to);
    if (spec) {
      const issue = await this.options.github.getIssue(Number(spec[1]));
      if (!issue.labels.includes(SPEC_LABEL)) throw new PlainRefusal(`${to} is not a spec.`);
      return { to, issue: issue.number };
    }
    if (to.startsWith('p-')) {
      if ((await this.readPeers()).peers.some((peer) => peer.id === to)) return { to };
      if (!this.options.isAgent?.(to)) throw new PlainRefusal(`There is no peer "${to}"; agent_mut_peers lists them.`);
    }
    if (!AGENT_NAME.test(to)) throw new PlainRefusal(`"${to}" is not a peer id, an agent name, "all" or a spec "#N".`);
    return { to };
  }

  /** Sends one message: a single comment, so it is there whole or not at all. */
  async send(input: { to: string; body: string; topic?: string; replyTo?: string }): Promise<{ id: string; to: string }> {
    const text = input.body.replace(/\r\n/g, '\n');
    if (!text.trim()) throw new PlainRefusal('The message is empty.');
    if (text.length > MAX_BODY) throw new PlainRefusal(`The message has ${text.length} characters; at most ${MAX_BODY} are allowed.`);
    for (const [name, value] of [['topic', input.topic], ['reply_to', input.replyTo]] as const) {
      if ((value?.length ?? 0) > MAX_SHORT) throw new PlainRefusal(`The ${name} has ${value!.length} characters; at most ${MAX_SHORT} are allowed.`);
    }
    await this.ensure();
    const { to, issue } = await this.target(input.to.trim());
    const id = `m-${randomBytes(6).toString('hex')}`;
    const marker = {
      v: 1 as const,
      type: 'message',
      id,
      from: this.id,
      ...(this.agent ? { agent: this.agent } : {}),
      to,
      ...(input.topic ? { topic: input.topic } : {}),
      ...(input.replyTo ? { reply_to: input.replyTo } : {}),
    };
    await this.options.github.createComment(issue ?? this.issue!, encodeComment(this.agent ?? this.id, `message to ${to}`, marker, text));
    return { id, to };
  }

  private path(name: string): string {
    mkdirSync(join(this.options.dir, 'bus'), { recursive: true });
    return join(this.options.dir, 'bus', name);
  }

  private loadCache(): Cache {
    const saved = readJson(this.path('cache.json')) as Cache | undefined;
    return saved?.repo === this.options.github.repo && saved.comments ? saved : { repo: this.options.github.repo, polledAt: 0, comments: {} };
  }

  /** One list call for the whole repository, merged into the cache by comment id. Returns GitHub's time of the answer. */
  private async poll(): Promise<number> {
    const { since, etag } = this.loadCache();
    const read = await this.options.github.readComments({ since, etag });
    // Read again: another process of this workspace may have written in between.
    const cache = this.loadCache();
    cache.polledAt = this.clock();
    if (!read.notModified) {
      let newest = '';
      for (const comment of read.comments) {
        if (parseComment(comment.body)) cache.comments[comment.id] = comment;
        else delete cache.comments[comment.id];
        if (comment.updatedAt > newest) newest = comment.updatedAt;
      }
      const next = newest ? new Date(Date.parse(newest) - OVERLAP_MS).toISOString() : '';
      // The ETag belongs to the query it answered: a new `since` is a new query.
      if (next > (since ?? '')) Object.assign(cache, { since: next, etag: undefined });
      else Object.assign(cache, { since, etag: read.etag });
    }
    writeJson(this.path('cache.json'), cache);
    return Date.parse(read.now);
  }

  /** The record of what was read for a message to `to`: per agent name for those that wait, else per peer. */
  private readRecord(to: string): string {
    const shared = to !== 'all' && to !== this.id && this.agent;
    return `read-${shared ? `agent-${this.agent}` : `peer-${this.id}`}.json`;
  }

  private readIds(record: string): string[] {
    const saved = readJson(this.path(record));
    return Array.isArray(saved) ? (saved as string[]) : [];
  }

  private cachedMarkers() {
    return markersOf(Object.values(this.loadCache().comments).sort((a, b) => a.id - b.id), this.isWriter);
  }

  /**
   * The messages among `markers` that are unread. `recordOf` names the read record of a message for the reader, or
   * nothing when the message is not for it.
   */
  private collect(
    markers: Awaited<ReturnType<Bus['cachedMarkers']>>,
    busIssue: number | undefined,
    recordOf: (to: string, spec: number | undefined, from: string, createdAt: string) => string | undefined,
  ): Message[] {
    const read = new Map<string, Set<string>>();
    const found: Message[] = [];
    for (const { comment, marker, text } of markers) {
      const { type, id, from, to, topic, agent, reply_to: replyTo, ended } = marker;
      if (type !== 'message' || ended || typeof from !== 'string' || typeof to !== 'string') continue;
      const spec = /^#(\d+)$/.exec(to);
      // A message counts only on the issue it belongs to; that of a finished task, on the issue of its spec.
      const about = typeof marker.task === 'string' ? Number(TASK_KEY.exec(marker.task)?.[1]) : spec ? Number(spec[1]) : busIssue;
      if (comment.issue !== about) continue;
      // The result of a delegated task reaches its asker also when its own process did the task, as a run that it started.
      const record = recordOf(to, spec ? Number(spec[1]) : undefined, typeof marker.delegated === 'string' ? '' : from, comment.createdAt);
      if (record === undefined) continue;
      if (!read.has(record)) read.set(record, new Set(this.readIds(record)));
      if (read.get(record)!.has(id)) continue;
      found.push({
        id,
        from,
        ...(typeof agent === 'string' ? { fromAgent: agent } : {}),
        to,
        ...(typeof topic === 'string' ? { topic } : {}),
        ...(typeof replyTo === 'string' ? { replyTo } : {}),
        body: text,
        createdAt: comment.createdAt,
      });
    }
    return found;
  }

  /** The unread messages of this peer. */
  private async unread(peer: Peer): Promise<Message[]> {
    const markers = await this.cachedMarkers();
    const claimed = (): number[] => markers.filter(({ marker: m }) => m.type === 'claim' && !m.delegated && !m.ended && m.peer === this.id && m.epoch === peer.epoch).map(({ comment }) => comment.issue);
    const held = new Set((await this.options.held?.()) ?? claimed());
    return this.collect(markers, this.issue, (to, spec, from, createdAt) => {
      const mine = spec !== undefined ? held.has(spec) : to === 'all' || to === this.id || to === this.agent;
      if (!mine || from === this.id || (to === 'all' && createdAt < peer.registeredAt)) return undefined;
      return this.readRecord(to);
    });
  }

  private addRead(record: string, ids: string[]): void {
    writeJson(this.path(record), [...new Set([...this.readIds(record), ...ids])]);
  }

  private markRead(messages: Message[]): void {
    for (const record of new Set(messages.map((message) => this.readRecord(message.to)))) {
      this.addRead(record, messages.filter((message) => this.readRecord(message.to) === record).map((message) => message.id));
    }
  }

  /**
   * The unread messages for the agent of a column: those to its name and those about its spec, whoever sent them (the
   * agent is not the sender's session). Nothing is marked: `markRead` does that, once the step succeeded. They are read
   * per agent name, as a session of that name reads them.
   */
  async agentMail(agent: string, issue: number): Promise<{ messages: Message[]; markRead(): void }> {
    // Looked up, never made: without a bus issue there is no message to an agent name.
    const busIssue = this.issue ?? Math.min(...(await this.options.github.listIssues(BUS_LABEL, 'open')).map((found) => found.number));
    await this.poll();
    const record = `read-agent-${agent}.json`;
    const messages = this.collect(await this.cachedMarkers(), busIssue, (to) => (to === `#${issue}` || (to === agent && to !== 'all') ? record : undefined));
    return {
      messages,
      markRead: () => {
        if (messages.length > 0) this.addRead(record, messages.map((message) => message.id));
      },
    };
  }

  /** Ends the waits of the inbox, those in progress and later ones. */
  stopWaiting(): void {
    this.closing.abort();
  }

  /** Sleeps `ms`, or until `stopWaiting`. */
  private pause(ms: number): Promise<void> {
    const { signal } = this.closing;
    const { sleep } = this.options;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      signal.addEventListener('abort', done);
      if (sleep) sleep(ms).then(done, reject);
      else timer = setTimeout(done, ms);
    });
  }

  /** The unread messages of this peer, which are then read. Waits up to `waitMs` for one. A failure marks nothing. */
  async inbox(waitMs = 0): Promise<Message[]> {
    const deadline = this.clock() + Math.min(Math.max(waitMs, 0), MAX_WAIT_MS);
    // Whether this call read GitHub: "no messages" is never answered from the cache alone, which an unreachable
    // GitHub would leave looking fresh.
    let polled = false;
    const started = this.clock();
    for (;;) {
      const peer = await this.ensure();
      const age = this.clock() - this.loadCache().polledAt;
      if (this.failed || age >= POLL_MS || age < 0) {
        await this.poll();
        polled = true;
      }
      const found = await this.unread(peer);
      // Another call of this process may have read some while this one waited. No `await` until they are marked.
      const messages = found.filter((message) => !this.readIds(this.readRecord(message.to)).includes(message.id));
      if (messages.length > 0) {
        this.markRead(messages);
        return messages;
      }
      if (!polled) {
        // Too soon for another poll: wait for it rather than poll more often than every 10 seconds.
        await this.pause(Math.max(POLL_MS - age, 1));
        // The process is ending: it reads GitHub now rather than answer from the cache.
        if (this.closing.signal.aborted) {
          await this.poll();
          polled = true;
          continue;
        }
        // Another process of this workspace read GitHub meanwhile: that read counts, so the wait has an end.
        polled = this.loadCache().polledAt > started;
        continue;
      }
      const left = deadline - this.clock();
      if (left <= 0 || this.closing.signal.aborted) return [];
      await this.pause(Math.min(left, Math.max(POLL_MS - (this.clock() - this.loadCache().polledAt), 1)));
    }
  }
}

/** Registers the peer now and refreshes it on a timer until the returned function is called. */
export function startHeartbeat(bus: Bus, onError: (error: unknown) => void = () => {}): () => void {
  const beat = (): void => void bus.refresh().catch(onError);
  beat();
  const timer = setInterval(beat, HEARTBEAT_MS);
  // The timer alone keeps no process alive.
  timer.unref?.();
  return () => clearInterval(timer);
}
