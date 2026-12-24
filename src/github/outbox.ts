// The outbox of the step ledger: a step record flagged `outbox` is posted once as a comment on its spec's issue.
// It stays unposted until GitHub confirms it: the posted ids are appended to `.agent-mut/steps-posted.jsonl` (the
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

/** The flagged records that are not posted and have an issue, with that issue. */
function pending(store: Store): Array<{ entry: Posted; issue: number }> {
  const posted = postedIds(join(store.dir, POSTED_FILE));
  return store.localRecords().flatMap((entry) => {
    if (entry.kind === 'call' || !entry.outbox || entry.id === undefined || posted.has(entry.id)) return [];
    // A spec that was shared after the step ran has its issue by now.
    const issue = entry.issue ?? store.getSpec(entry.spec)?.issue;
    return issue === undefined ? [] : [{ entry: { ...entry, id: entry.id }, issue }];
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

/** Posts every unposted record, under the lock. Never throws: what could not be posted stays for the next time. */
export async function flushOutbox(store: Store, github: GitHub, options: { waitMs?: number } = {}): Promise<FlushResult> {
  const result: FlushResult = { posted: 0 };
  const path = join(store.dir, LOCK_FILE);
  let token: string | undefined;
  try {
    if (pending(store).length === 0) return result;
    mkdirSync(store.dir, { recursive: true });
    token = await lock(path, options.waitMs ?? WAIT_MS);
    if (token === undefined) return { ...result, problem: 'another process is posting steps' };
    const isWriter = writerCheck(github, Date.now);
    // A comment of the signed-in user counts for the check also without write access: it is our own post.
    let me: string | undefined;
    const trusted = async (login: string): Promise<boolean> => login === (me ??= await github.currentLogin()) || (await isWriter(login));
    const byIssue = new Map<number, Posted[]>();
    // Read again under the lock: the holder before us may have posted some.
    for (const { entry, issue } of pending(store)) byIssue.set(issue, [...(byIssue.get(issue) ?? []), entry]);
    const confirm = (id: string): void => {
      appendFileSync(join(store.dir, POSTED_FILE), `${JSON.stringify({ id })}\n`);
      result.posted++;
    };
    for (const [issue, entries] of byIssue) {
      try {
        const there = new Set((await stepsOf((await github.readComments({ issue })).comments, trusted)).map((record) => record.id));
        // The free text of a failure stays on this machine: it can hold error output with local paths, and anyone who
        // can read the issue can read the hidden record.
        for (const { outbox: _outbox, reason: _reason, ...entry } of entries) {
          if (there.has(entry.id)) {
            confirm(entry.id);
            continue;
          }
          if (!holds(path, token)) return result;
          await github.createComment(issue, encodeStepComment({ v: 1, ...entry, issue }));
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
