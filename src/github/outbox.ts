// The outbox of the step ledger and the runs: a step record flagged `outbox` is posted once as a comment on its spec's
// issue, or on its run's issue when the spec has none; a flagged run record is posted as an issue (see `run-issue.ts`).
// A step stays unposted until GitHub confirms it: the posted ids are appended to `.agent-mut/steps-posted.jsonl` (the
// ledger's lines are never rewritten), and the issue is searched for the id before a post, so that a lost reply posts
// nothing twice. A lock file keeps two processes of this machine from both checking and then both posting.

import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeStepComment, stepsOf, writerCheck } from '../bus/marker.ts';
import type { StepEntry, UsageEntry } from '../core/ledger.ts';
import type { Store } from '../core/store.ts';
import { GitHubRateLimitError, GitHubUnreachableError } from './gh.ts';
import type { GitHub } from './gh.ts';
import { closeDeadRuns, pendingRuns, postRuns, postedRuns } from './run-issue.ts';

export const POSTED_FILE = 'steps-posted.jsonl';
export const LOCK_FILE = 'outbox.lock';
/** A lock this old is taken over even when a process with its number lives: the number was given to another one. */
const STALE_MS = 10 * 60_000;
const WAIT_MS = 30_000;
const RETRY_MS = 25;

export interface FlushResult {
  /** Records that GitHub now has, posted by this flush or found there. */
  posted: number;
  /** Why records stay unposted. */
  problem?: string;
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

/**
 * The flagged records that are not posted and have an issue to go on: `target`. `issue` is the spec's, and is absent for
 * a record that goes on its run's issue.
 */
function pending(store: Store): Array<{ entry: Posted; target: number; issue?: number }> {
  const posted = postedIds(join(store.dir, POSTED_FILE));
  const runs = postedRuns(store);
  return store.localRecords().flatMap((entry) => {
    if (entry.kind === 'call' || !entry.outbox || entry.id === undefined || posted.has(entry.id)) return [];
    // A spec that was shared after the step ran has its issue by now.
    const issue = entry.issue ?? store.getSpec(entry.spec)?.issue;
    const run = entry.kind === 'step' && entry.run !== undefined ? runs.get(entry.run)?.issue : undefined;
    const target = issue ?? run;
    return target === undefined ? [] : [{ entry: { ...entry, id: entry.id }, target, issue }];
  });
}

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
 */
export async function flushOutbox(store: Store, github: GitHub, options: { waitMs?: number; closeDead?: boolean } = {}): Promise<FlushResult> {
  const result: FlushResult = { posted: 0 };
  const path = join(store.dir, LOCK_FILE);
  let token: string | undefined;
  try {
    if (!options.closeDead && pending(store).length === 0 && pendingRuns(store).length === 0) return result;
    mkdirSync(store.dir, { recursive: true });
    token = await lock(path, options.waitMs ?? WAIT_MS);
    if (token === undefined) return { ...result, problem: 'another process is posting steps' };
    const isWriter = writerCheck(github, Date.now);
    // A comment of the signed-in user counts for the check also without write access: it is our own post.
    let me: string | undefined;
    const trusted = async (login: string): Promise<boolean> => login === (me ??= await github.currentLogin()) || (await isWriter(login));
    const held = token;
    // Runs first: a step of a spec with no issue goes on the issue of its run.
    result.problem = await postRuns(store, github, () => holds(path, held));
    if (options.closeDead) {
      const problem = await closeDeadRuns(store, github, () => holds(path, held));
      result.problem ??= problem;
    }
    const byIssue = new Map<number, Array<{ entry: Posted; issue?: number }>>();
    // Read again under the lock: the holder before us may have posted some.
    for (const { entry, target, issue } of pending(store)) byIssue.set(target, [...(byIssue.get(target) ?? []), { entry, issue }]);
    const confirm = (id: string): void => {
      appendFileSync(join(store.dir, POSTED_FILE), `${JSON.stringify({ id })}\n`);
      result.posted++;
    };
    for (const [target, entries] of byIssue) {
      try {
        const there = new Set((await stepsOf((await github.readComments({ issue: target })).comments, trusted)).map((record) => record.id));
        for (const { entry: record, issue } of entries) {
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
        }
      } catch (error) {
        result.problem = error instanceof Error ? error.message : String(error);
        // The other issues would fail the same way; any other failure is that of this issue alone.
        if (error instanceof GitHubUnreachableError || error instanceof GitHubRateLimitError) break;
      }
    }
  } catch (error) {
    result.problem = error instanceof Error ? error.message : String(error);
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
