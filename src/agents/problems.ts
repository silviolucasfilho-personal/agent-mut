// The messages for errors of work that a run or a session does on the side: a failure of GitHub is worded by
// `src/github/failure.ts`, everything else by `src/core/failures.ts`. The raw error is for the server log only.

import { delegatedFailure, unfinishedWork } from '../core/failures.ts';
import type { Changed, DelegatedPart, Failure } from '../core/failures.ts';
import { githubFailure, githubRefused } from '../github/failure.ts';
import { isGitHubError } from '../github/gh.ts';

/** An error as the server log holds it. */
export const rawDetail = (error: unknown): string => (error instanceof Error ? (error.stack ?? error.message) : String(error));

/** Nothing was recorded here: only a refusal of GitHub says that nothing was changed. */
const wordingOf = (error: unknown): { changed: Changed; github?: Failure } => {
  if (!isGitHubError(error)) return { changed: { outcome: 'unknown' } };
  const changed: Changed = { outcome: githubRefused(error) ? 'nothing' : 'unknown' };
  return { changed, github: githubFailure(error, changed) };
};

export function delegatedMessage(part: DelegatedPart, error: unknown): Failure {
  const { changed, github } = wordingOf(error);
  return delegatedFailure(part, changed, error, github);
}

/** `what` is a sentence of agent-mut's own that says what failed. */
export function problemMessage(what: string, error: unknown): Failure {
  const { changed, github } = wordingOf(error);
  return unfinishedWork(what, changed, error, github);
}
