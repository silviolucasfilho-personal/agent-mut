// The messages for errors of work that a run or a session does on the side: a failure of GitHub is worded by
// `src/github/failure.ts`, everything else by `src/core/failures.ts`. The raw error is for the server log only.

import { delegatedFailure, unfinishedWork } from '../core/failures.ts';
import type { Changed, DelegatedPart, Failure } from '../core/failures.ts';
import { githubFailure } from '../github/failure.ts';
import { isGitHubError } from '../github/gh.ts';

/** An error as the server log holds it. */
export const rawDetail = (error: unknown): string => (error instanceof Error ? (error.stack ?? error.message) : String(error));

/**
 * No write is tracked here, and one can have happened before a refused call (a peer's heartbeat, the comment of a claim
 * before its assignee): as `syncText`, it never says that nothing was changed.
 */
const wordingOf = (error: unknown): { changed: Changed; github?: Failure } => {
  const changed: Changed = { outcome: 'unknown' };
  return { changed, github: isGitHubError(error) ? githubFailure(error, changed) : undefined };
};

export function delegatedMessage(part: DelegatedPart, error: unknown): Failure {
  const { changed, github } = wordingOf(error);
  return delegatedFailure(part, changed, error, github);
}

/** `what` is a sentence of agent-mut's own that says what failed; `retried` when agent-mut tries it again by itself. */
export function problemMessage(what: string, error: unknown, { retried = false }: { retried?: boolean } = {}): Failure {
  const { changed, github } = wordingOf(error);
  return unfinishedWork(what, changed, error, github, retried);
}
