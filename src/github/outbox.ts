// The outbox of the step ledger and the runs: a step or usage record flagged `outbox` is posted once as a comment on its
// spec's issue, or on its run's issue when the spec has none; a flagged run record is posted as an issue (see `run-issue.ts`).
// A step stays unposted until GitHub confirms it: the posted ids are appended to `.agent-mut/steps-posted.jsonl` (the
// ledger's lines are never rewritten), and the issue is searched for the id before a post, so that a lost reply posts
// nothing twice. A lock file keeps two processes of this machine from both checking and then both posting.

import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeStepComment, stepsOf, writerCheck } from '../bus/marker.ts';
import { changedBy, logDetail, unfinishedWork } from '../core/failures.ts';
import { recordIds } from '../core/ledger.ts';
import type { StepEntry, UsageEntry } from '../core/ledger.ts';
import type { Store } from '../core/store.ts';
import { syncText } from './failure.ts';
import { GitHubRateLimitError, GitHubUnreachableError, isGitHubError } from './gh.ts';
import type { GitHub } from './gh.ts';
import { closeDeadRuns, pendingRuns, postRuns, postedRuns } from './run-issue.ts';

export const POSTED_FILE = 'steps-posted.jsonl';
export const LOCK_FILE = 'outbox.lock';
/** A lock this old is taken over even when a process with its number lives: the number was given to another one. */
const STALE_MS = 10 * 60_000;
const WAIT_MS = 30_000;
const RETRY_MS = 25;
/** The `problem` of a flush that left the records to the process that holds the lock. */
export const OUTBOX_BUSY = 'another process is posting steps';

export interface FlushResult {
  /** Records that GitHub now has, posted by this flush or found there. */
  posted: number;
  /** Why records stay unposted. */
  problem?: string;
  /** What was thrown, behind `problem`; absent when nothing was, as for `OUTBOX_BUSY`. */
  error?: unknown;
  /** With the `history` option: what of the old records was posted now, and how many have no issue to go on. */
  history?: { runs: number; steps: number; skipped: number };
}

/**
 * The text to show for the `problem` of a flush, as `agent`; undefined when everything was posted. The raw text of what
 * was thrown, of GitHub or not, goes to the server log only.
 */
export function outboxProblem(agent: string, { posted, problem, error }: FlushResult): string | undefined {
  if (error === undefined) return problem;
  const written = posted > 0 ? ['posted some of the steps'] : [];
  if (isGitHubError(error)) return syncText(error, written, agent);
  logDetail(agent, error);
  return unfinishedWork('The steps could not be posted.', written.length > 0 ? changedBy(written) : { outcome: 'unknown' }, error, undefined, true).text;
}

function postedIds(path: string): Set<string> {
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    // Nothing was posted yet.
  }
  const ids = new Set<string>();
  for (const line of text.split('\n')) {
    try {
      const { id } = JSON.parse(line) as { id?: unknown };
      if (typeof id === 'string') ids.add(id);
    } catch {
      // An empty line, or one cut off while it was written: that record is looked up on the issue again.
    }
  }
  return ids;
}

type Posted = (StepEntry | UsageEntry) & { id: string; reason?: string };

interface Unposted {
  entry: Posted;
  /** A record without the flag: old history. */
  old: boolean;
  /** The issue to post on; absent when there is none. */
  target?: number;
  /** The spec's issue, absent for a record that goes on its run's issue. */
  issue?: number;
}

/** The flagged records that are not posted, and with `history` the old ones too. Reads only. */
export function unposted(store: Store, history: boolean): Unposted[] {
  const posted = postedIds(join(store.dir, POSTED_FILE));
  const runs = postedRuns(store);
  const records = store.localRecords();
  const ids = history ? recordIds(records) : [];
  const uncounted = store.uncounted();
  return records.flatMap((entry, i) => {
    if (entry.kind === 'call' || (!entry.outbox && !history)) return [];
    const old = !entry.outbox;
    const id = old ? ids[i] : entry.id;
    if (id === undefined || posted.has(id)) return [];
    // A spec that was shared after the step ran has its issue by now.
    const issue = entry.issue ?? store.getSpec(entry.spec)?.issue;
    const run = entry.run !== undefined ? runs.get(entry.run)?.issue : undefined;
    // What the budgets here count no more must count nothing on the other workspaces either.
    const used = old && uncounted.has(id) ? { used: { modelRuns: 0, attempts: 0, seconds: 0 } } : {};
    // A delegated task without a spec goes on the issue that holds the task.
    const postOn = 'postOn' in entry ? entry.postOn : undefined;
    return [{ entry: { ...entry, ...used, id }, old, target: issue ?? postOn ?? run, issue }];
  });
}

/** The records that are to be posted and have an issue to go on. */
const pending = (store: Store, history = false): Array<Unposted & { target: number }> =>
  unposted(store, history).filter((record): record is Unposted & { target: number } => record.target !== undefined);

/** Whether the process that wrote the lock is gone, or the lock is too old to be at work. */
function abandoned(path: string, owner: string): boolean {
  const pid = Number(owner.split(' ')[0]);
  if (Date.now() - statSync(path).mtimeMs > STALE_MS) return true;
  // A lock that is being written has no number yet.
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM: the process is there, and belongs to somebody else.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Takes the lock, waiting for a live owner; undefined when it stayed busy. */
async function lock(path: string, waitMs: number): Promise<string | undefined> {
  const token = `${process.pid} ${randomUUID()}`;
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(path, token, { flag: 'wx' });
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    try {
      if (abandoned(path, readFileSync(path, 'utf8'))) {
        unlinkSync(path);
        continue;
      }
    } catch (error) {
      // Released meanwhile: try again at once.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      continue;
    }
    if (Date.now() >= until) return undefined;
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

/** Whether the lock is still ours; if so, it is marked as fresh. */
function holds(path: string, token: string): boolean {
  try {
    if (readFileSync(path, 'utf8') !== token) return false;
    utimesSync(path, new Date(), new Date());
    return true;
  } catch {
    return false;
  }
}

/**
 * Posts every unposted run and record, under the lock. Never throws: what could not be posted stays for the next time.
 * With `closeDead` (at the start of a run), the run issues that dead processes of this host left are closed afterwards.
 * With `history` (`rebuild --push-history`), the old records without the flag are posted too.
 */
export async function flushOutbox(store: Store, github: GitHub, options: { waitMs?: number; closeDead?: boolean; history?: boolean } = {}): Promise<FlushResult> {
  const history = options.history ? { runs: 0, steps: 0, skipped: 0 } : undefined;
  const result: FlushResult = { posted: 0, ...(history ? { history } : {}) };
  const path = join(store.dir, LOCK_FILE);
  let token: string | undefined;
  const failed = (error: unknown): void => {
    result.error = error;
    result.problem = error instanceof Error ? error.message : String(error);
  };
  try {
    if (!options.closeDead && !history && pending(store).length === 0 && pendingRuns(store).length === 0) return result;
    mkdirSync(store.dir, { recursive: true });
    token = await lock(path, options.waitMs ?? WAIT_MS);
    if (token === undefined) return { ...result, problem: OUTBOX_BUSY };
    const isWriter = writerCheck(github, Date.now);
    // A comment of the signed-in user counts for the check also without write access: it is our own post.
    let me: string | undefined;
    const trusted = async (login: string): Promise<boolean> => login === (me ??= await github.currentLogin()) || (await isWriter(login));
    const held = token;
    // Runs first: a step of a spec with no issue goes on the issue of its run.
    const unsent = await postRuns(store, github, () => holds(path, held), history);
    if (unsent !== undefined) failed(unsent);
    if (options.closeDead) {
      const unclosed = await closeDeadRuns(store, github, () => holds(path, held));
      // The first problem is the one that is kept.
      if (unclosed !== undefined && unsent === undefined) failed(unclosed);
    }
    const byIssue = new Map<number, Unposted[]>();
    // Read again under the lock: the holder before us may have posted some.
    for (const record of pending(store, options.history)) byIssue.set(record.target, [...(byIssue.get(record.target) ?? []), record]);
    // After the runs: a step of a spec with no issue can go on the issue its old run has now.
    if (history) history.skipped = unposted(store, true).filter((record) => record.old && record.target === undefined).length;
    const confirm = (id: string): void => {
      appendFileSync(join(store.dir, POSTED_FILE), `${JSON.stringify({ id })}\n`);
      result.posted++;
    };
    for (const [target, entries] of byIssue) {
      try {
        const there = new Set((await stepsOf((await github.readComments({ issue: target })).comments, trusted)).map((record) => record.id));
        for (const { entry: record, old, issue } of entries) {
          // The free text of a failure stays on this machine: it can hold error output with local paths, and anyone who
          // can read the issue can read the hidden record.
          const { outbox: _outbox, reason: _reason, ...entry } = record;
          if (there.has(entry.id)) {
            confirm(entry.id);
            continue;
          }
          if (!holds(path, token)) return result;
          // On a run issue the record names no issue: the spec has none.
          await github.createComment(target, encodeStepComment({ v: 1, ...entry, ...(issue === undefined ? {} : { issue }) }));
          confirm(entry.id);
          if (old && history) history.steps++;
        }
      } catch (error) {
        failed(error);
        // The other issues would fail the same way; any other failure is that of this issue alone.
        if (error instanceof GitHubUnreachableError || error instanceof GitHubRateLimitError) break;
      }
    }
  } catch (error) {
    failed(error);
  } finally {
    if (token !== undefined && holds(path, token)) {
      try {
        unlinkSync(path);
      } catch {
        // Gone already.
      }
    }
  }
  return result;
}
