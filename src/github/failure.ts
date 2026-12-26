// The public message of a failure of GitHub, as docs/errors.md words it. The thrown error keeps its own text, which the
// command line and the sync's notes read; an action shows this message and sends the error to the server log.

import { changedBy, githubUnreachable, logDetail, refusedRequest } from '../core/failures.ts';
import type { Changed, Failure, PublishStage, PushCause } from '../core/failures.ts';
import { GitHubNotFoundError, GitHubRateLimitError, GitHubUnreachableError, isGitHubError } from './gh.ts';

// What gh and git print when GitHub answered and refused. 401 is left out: gh is then not signed in. A `GraphQL:` error
// is an answer of GitHub, except its "Something went wrong", which is a server error.
const REFUSED =
  /HTTP 4(?!01)\d\d|GraphQL: (?!Something went wrong)|Resource not accessible by |does not have the correct permissions|could not resolve to an? |INSUFFICIENT_SCOPES|already (exists|been taken)|\[(remote )?rejected\]/i;

/** Whether GitHub answered and refused; otherwise it counts as not reachable, and a write may still have arrived. */
export function githubRefused(error: unknown): boolean {
  if (error instanceof GitHubUnreachableError) return false;
  return error instanceof GitHubRateLimitError || error instanceof GitHubNotFoundError || (error instanceof Error && REFUSED.test(error.message));
}

// What git and GitHub print for a push that they refuse for a cause agent-mut names. A rejection that matches none of
// these has no named cause.
const PUSH_REFUSALS: Array<[PushCause, RegExp]> = [
  ['behind', /\[rejected\][^\n]*\((fetch first|non-fast-forward)\)/],
  ['protected path', /refusing to allow .+ to create or update workflow|GH013:[\s\S]*file ?paths?\b[^\n]*restricted/i],
  ['no permission', /Permission to \S+ denied|Write access to repository not granted|key you are authenticating with has been marked as read.only/i],
];

/** What can be told about a failed publish from its error, in fixed values only: none of its text is returned. */
export function publishProblem(error: unknown, stage: PublishStage): { refused: boolean; cause?: PushCause } {
  const printed = error instanceof Error ? error.message : String(error);
  const cause = stage === 'push' ? PUSH_REFUSALS.find(([, pattern]) => pattern.test(printed))?.[0] : undefined;
  return cause === undefined ? { refused: githubRefused(error) } : { refused: true, cause };
}

/** A refused request when GitHub answered and refused; GitHub not reachable for everything else. */
export function githubFailure(error: unknown, changed: Changed): Failure {
  return githubRefused(error) ? refusedRequest(changed, { reason: 'GitHub did not accept the request.' }) : githubUnreachable(changed);
}

/**
 * The text to show for a caught error: the public message for a failure of GitHub, whose own text goes to the server
 * log only, as `agent`; any other error keeps its text. Without `changed`, nothing was recorded.
 */
export function githubText(agent: string, error: unknown, changed?: Changed): string {
  if (!isGitHubError(error)) return error instanceof Error ? error.message : String(error);
  logDetail(agent, error);
  return githubFailure(error, changed ?? { outcome: githubRefused(error) ? 'nothing' : 'unknown' }).text;
}

/**
 * `githubText` for what a sync reports, the outbox, the GitHub Project and the labels included. These write as they go,
 * so it never says that nothing was changed: it names the tracked writes of `written`, else the outcome is not known.
 */
export const syncText = (error: unknown, written: readonly string[] = [], agent = 'sync'): string =>
  githubText(agent, error, written.length > 0 ? changedBy(written) : { outcome: 'unknown' });

/** `text` as the end of a sentence: a public message has its full stop already. */
export const sentence = (text: string): string => (text.endsWith('.') ? text : `${text}.`);
