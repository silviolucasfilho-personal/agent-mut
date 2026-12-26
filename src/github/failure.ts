// The public message of a failure of GitHub, as docs/errors.md words it. The thrown error keeps its own text, which the
// command line and the sync's notes read; an action shows this message and sends the error to the server log.

import { githubUnreachable, refusedRequest } from '../core/failures.ts';
import type { Changed, Failure } from '../core/failures.ts';
import { GitHubNotFoundError, GitHubRateLimitError, GitHubUnreachableError } from './gh.ts';

// What gh and git print when GitHub answered and refused. 401 is left out: gh is then not signed in.
const REFUSED = /HTTP 4(?!01)\d\d|could not resolve to an? |INSUFFICIENT_SCOPES|already (exists|been taken)|\[(remote )?rejected\]/i;

/** Whether GitHub answered and refused; otherwise it counts as not reachable, and a write may still have arrived. */
export function githubRefused(error: unknown): boolean {
  if (error instanceof GitHubUnreachableError) return false;
  return error instanceof GitHubRateLimitError || error instanceof GitHubNotFoundError || (error instanceof Error && REFUSED.test(error.message));
}

/** A refused request when GitHub answered and refused; GitHub not reachable for everything else. */
export function githubFailure(error: unknown, changed: Changed): Failure {
  return githubRefused(error) ? refusedRequest(changed, { reason: 'GitHub did not accept the request.' }) : githubUnreachable(changed);
}
