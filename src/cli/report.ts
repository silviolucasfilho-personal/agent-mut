// The one way a command says that it failed (docs/errors.md): the public text of `src/core/failures.ts` on stderr, then
// what may follow it (usage help), and exit code 1. The raw detail stays back and is printed after the message only
// when AGENT_MUT_DEBUG is 1.

import { FailureError, logDetail, refusalError, refusedRequest, setServerLog, unexpectedFailure } from '../core/failures.ts';
import type { Changed, Failure } from '../core/failures.ts';
import { Refusal } from '../core/refusal.ts';
import { githubFailure } from '../github/failure.ts';
import { isGitHubError } from '../github/gh.ts';
import type { ActionReport } from '../server.ts';

export type Write = (text: string) => void;

const stderr: Write = (text) => void process.stderr.write(text);

/** The lines of the server log that this command holds back. */
const held: string[] = [];

/** For a command that is not a server: what would go to the server log is kept until `showDetail`. */
export function holdDetail(): void {
  setServerLog((line) => void held.push(line));
}

/** Prints the held detail when AGENT_MUT_DEBUG is 1, and forgets it either way. */
export function showDetail(err: Write = stderr): void {
  const lines = held.splice(0);
  if (process.env.AGENT_MUT_DEBUG === '1') for (const line of lines) err(`${line}\n`);
}

/** Prints a failure, then `help`; returns the exit code. */
export function fail(failure: Failure, { help, err = stderr }: { help?: string; err?: Write } = {}): number {
  err(`${failure.text}\n`);
  if (help) err(help.endsWith('\n') ? help : `${help}\n`);
  showDetail(err);
  return 1;
}

/**
 * A refused request: wrong arguments, or something the command cannot do as asked. `reason` is a plain sentence; a
 * final period is added when it has none, so that it does not run into the next one.
 */
export function refuse(reason?: string, { help, err, changed = { outcome: 'nothing' } }: { help?: string; err?: Write; changed?: Changed } = {}): number {
  const why = reason === undefined || /[.!?]$/.test(reason) ? reason : `${reason}.`;
  return fail(refusedRequest(changed, why === undefined ? {} : { reason: why }), { help, err });
}

/** The failure for an error that a command caught or did not catch. */
export function failError(error: unknown, { changed = { outcome: 'unknown' }, err }: { changed?: Changed; err?: Write } = {}): number {
  const known = error instanceof Refusal ? refusalError(error) : error;
  if (known instanceof FailureError) {
    if (known.detail !== undefined) logDetail('cli', known.detail);
    return fail(known.failure, { err });
  }
  logDetail('cli', error);
  return fail(isGitHubError(error) ? githubFailure(error, changed) : unexpectedFailure(changed), { err });
}

/**
 * The lines of `inputRefusal`, also as `config set` words them, as the reason of a refused request, which names the
 * action and its fields. Any other text is returned as it is.
 */
export function inputReason(refusal: string): string {
  const [head = '', ...lines] = refusal.split('\n');
  const name = /^(config set \S+|\S+) was refused(?: \(\S+\))?:$/.exec(head)?.[1];
  return name ? `The input of ${name} is not accepted: ${lines.join('. ')}.` : refusal;
}

/** A status line that is a failure, without its mark; undefined for any other. */
export const failedStatus = (status: string | null | undefined): string | undefined => (status?.startsWith('⚠') ? status.replace(/^⚠\s*/, '') : undefined);

/**
 * Prints what an action reported: a failure (its message, or a `⚠ …` status line, already the public text) on stderr,
 * anything else on stdout. A partial failure (a message and something applied) exits 0, any other failure 1.
 */
export function printStatus({ status, failure, applied }: Pick<ActionReport, 'status' | 'failure' | 'applied'>): number {
  const failed = failure ?? failedStatus(status);
  if (failed === undefined) {
    process.stdout.write(`${status ?? 'Done.'}\n`);
    return 0;
  }
  const partial = failure !== undefined && applied === true;
  process.stderr.write(`${failed}\n`);
  // What was done is still a result, unless the status line is itself a failure.
  if (partial && status && failedStatus(status) === undefined) process.stdout.write(`${status}\n`);
  showDetail();
  return partial ? 0 : 1;
}
