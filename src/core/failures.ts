// The one builder of failure messages; the standard it follows is docs/errors.md. A message has four parts: what
// happened, why, what was or was not changed, and what to do next. No constructor puts an error or its text in a
// message (`modelFailure` only reads its kind and time limit): raw detail goes to `reportFailure`, which writes it to
// the server log only. The one exception is a sentence of agent-mut's own, told by the type of its error (`ownReason`).

import { HarnessError, NoHarnessError } from '../agents/harness.ts';
import type { FailureMark } from '../agents/harness.ts';
import { BudgetStop } from './budget.ts';
import { PlainRefusal, Refusal } from './refusal.ts';
import type { Store } from './store.ts';

/** A failure message: its four parts, and `text`, the four joined by spaces. */
export interface Failure {
  what: string;
  why: string;
  changed: string;
  next: string;
  text: string;
}

/** What was changed. A proposal that leaves changes out says how many. */
export type Changed =
  | { outcome: 'nothing' }
  /** The request failed after these changes, each said in words a person can read; at least one. */
  | { outcome: 'done'; changes: readonly string[] }
  /** Changes of the workspace that the chat proposes: nothing is changed until Apply. */
  | { outcome: 'proposed'; leftOut: number }
  | { outcome: 'unknown' };

/** What was changed, for a caller that keeps the list of what it saved. */
export const changedBy = (changes: readonly string[]): Changed => (changes.length > 0 ? { outcome: 'done', changes } : { outcome: 'nothing' });

const leftOutWords =(count: number): string => `${count} ${count === 1 ? 'change was' : 'changes were'} left out`;

const changedSentence = (changed: Changed): string => {
  switch (changed.outcome) {
    case 'nothing':
      return 'Nothing was changed.';
    case 'done':
      return `${changed.changes.length === 1 ? 'This change was made' : 'These changes were made'}: ${changed.changes.join('; ')}.`;
    case 'proposed':
      return `The other changes are proposed and wait for Apply, and ${leftOutWords(changed.leftOut)}.`;
    case 'unknown':
      return 'It is not known whether anything changed.';
  }
};

/** Not exported: a caller cannot put the text of an error into a message through it. */
const failure = (what: string, why: string, changed: Changed, next: string): Failure => {
  const sentence = changedSentence(changed);
  return { what, why, changed: sentence, next, text: [what, why, sentence, next].join(' ') };
};

/** The same failure with another "what was changed" part, for a caller that learns it only later. */
export const withChanged = ({ what, why, next }: Failure, changed: Changed): Failure => failure(what, why, changed, next);

/**
 * An error that carries its public message, which is also its own message: whoever catches it shows that text, and
 * `detail` goes to the server log only.
 */
export class FailureError extends Error {
  readonly failure: Failure;
  readonly detail: string | undefined;

  constructor(failure: Failure, detail?: string) {
    super(failure.text);
    this.failure = failure;
    this.detail = detail;
  }
}

/** `reason` is a sentence of agent-mut's own with no ids or raw detail. */
export function refusedRequest(changed: Changed, { reason, unknownAction }: { reason?: string; unknownAction?: boolean } = {}): Failure {
  const why = unknownAction ? 'The app does not know this action.' : (reason ?? 'The app does not accept the request as it was sent.');
  return failure('The request was refused.', why, changed, 'Check what you asked for and try again.');
}

/** A *Create* of the web app's Agents tab under a name that an agent has: the save action would update that agent. */
export function agentNameTaken(): Failure {
  return failure('The request was refused.', 'An agent with this name already exists.', { outcome: 'nothing' }, 'Pick another name, or open that agent to edit it.');
}

/** What the old `/a2ui/` paths answer: whoever requests them was started before this version of the app. */
export function olderClient(): Failure {
  return failure(
    'The request was refused.',
    'It comes from an earlier version of agent-mut than the running app.',
    { outcome: 'nothing' },
    'Restart the command or the harness session, or reload the page in a browser, then try again.',
  );
}

/**
 * The error that carries the public message of a refusal: a missing item, or a refused request with the refusal's
 * sentence as its reason. The plain message goes to the server log when the public one leaves something out.
 */
export function refusalError(refusal: Refusal, changed: Changed = { outcome: 'nothing' }): FailureError {
  const { message, reason, missing } = refusal;
  const failed = missing ? missingItem(changed, missing.item, missing.name) : refusedRequest(changed, { reason: reason ?? message });
  return new FailureError(failed, reason !== undefined || missing !== undefined ? message : undefined);
}

/** `name` is a name a person chose, never an internal id. A column without a name is "that column". */
export function missingItem(changed: Changed, item: 'flow column' | 'agent' | 'run' | 'spec', name?: string): Failure {
  const unnamed = item === 'flow column' ? 'That column' : `The ${item}`;
  const what = name ? `The ${item} "${name}" was not found.` : `${unnamed} was not found.`;
  return failure(what, 'It may have been removed or renamed, or it was never there.', changed, 'Look at what is there now and try again.');
}

/** A whole number of minutes is said in minutes, any other limit in seconds, never below one. */
const duration = (ms: number): string => {
  const minutes = ms >= 60_000 && ms % 60_000 === 0;
  const count = minutes ? ms / 60_000 : Math.max(1, Math.round(ms / 1000));
  return `${count} ${minutes ? 'minute' : 'second'}${count === 1 ? '' : 's'}`;
};

/** `limitMs` is the configured time limit, when the caller knows it. */
export function modelTimeout(changed: Changed, limitMs?: number): Failure {
  const why = limitMs === undefined ? 'The request took too long.' : `The request took longer than ${duration(limitMs)}.`;
  return failure('The model did not answer in time.', why, changed, 'Try again, or ask for less at once.');
}

/** `reason` is agent-mut's own plain sentence on why no model could be asked, when it has one. */
export function modelUnavailable(changed: Changed, reason = 'The model was not available or did not accept the request.'): Failure {
  return failure('The model request failed.', reason, changed, 'Run agent-mut doctor to check that the model is set up, then try again.');
}

/** Langfuse refused a read for its rate limit: nothing is wrong with what was asked, so the only next step is to wait. */
export function langfuseRateLimited(changed: Changed, seconds: number): Failure {
  return failure('Langfuse could not be read.', 'Langfuse is limiting reads (30 per minute for this key).', changed, `Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`);
}

/** A read of Langfuse that gave nothing: nothing was refused. `reason` is the sentence of the read, `next` the one step. */
export function langfuseUnreadable(changed: Changed, reason: string, next = 'Check that Langfuse is set up and reachable, then try again.'): Failure {
  return failure('Langfuse could not be read.', reason, changed, next);
}

/** A write that Langfuse did not answer or take; `reasons` are the sentences that say which. */
export function langfuseUnreachable(changed: Changed, reasons: string): Failure {
  return failure('Langfuse could not be reached.', reasons, changed, 'Check your network connection and try again.');
}

/** The client of the agent steps failed; it is reported once, and the steps go on. */
export function langfuseFailed(): Failure {
  return failure(
    'Langfuse failed.',
    'The error is in the server log.',
    { outcome: 'unknown' },
    'Agents go on with their local instructions and without traces, and this is reported once; check that Langfuse is set up and reachable.',
  );
}

/** The MCP server that gives a harness CLI the trace tools did not start or was not reached: the step fails. */
export function traceServerFailed(changed: Changed): Failure {
  return failure('The trace server did not work.', 'The harness could not use the tools that read Langfuse traces.', changed, 'Try again, and check the server log if it happens again.');
}

/** The same failure with one more sentence of agent-mut's own after its reason. */
export function alsoBecause({ what, why, changed, next }: Failure, sentence: string): Failure {
  const reasons = `${why} ${sentence}`;
  return { what, why: reasons, changed, next, text: [what, reasons, changed, next].join(' ') };
}

export function unreadableAnswer(changed: Changed): Failure {
  return failure('The model gave no usable answer.', 'Its answer was empty or could not be read.', changed, 'Try again, or ask in other words.');
}

export function noPermission(changed: Changed): Failure {
  return failure('The action was not allowed.', 'The app does not permit you to do this.', changed, 'Ask an admin of the project to do it.');
}

export function githubUnreachable(changed: Changed): Failure {
  return failure('GitHub could not be reached.', 'The connection failed or GitHub did not respond.', changed, 'Check your network connection and try again.');
}

/** The part of publishing a branch that failed. */
export type PublishStage = 'push' | 'pull request';

/** A cause of a refused push that agent-mut can tell from what git printed. */
export type PushCause = 'behind' | 'protected path' | 'no permission';

const PUSH_CAUSES: Record<PushCause, { why: string; next: string }> = {
  behind: {
    why: 'The branch on GitHub has commits that the local branch lacks.',
    next: 'Bring those commits into the local branch, then run the step again.',
  },
  'protected path': {
    why: 'The change touches a protected path that GitHub does not let this push change.',
    next: 'Push the local branch yourself, or take that path out of its commits and run the step again.',
  },
  'no permission': {
    why: 'There is no permission to push to the repository.',
    next: 'Get permission to push to the repository, then run the step again.',
  },
};

/**
 * A change that could not be published. `refused` says that GitHub answered and refused; otherwise it was not reachable.
 * "What was changed" says what is kept. A later run opens no pull request without a new commit, so after the push a
 * person is asked to open it.
 */
export function publishFailure(stage: PublishStage, { refused, cause }: { refused: boolean; cause?: PushCause }): Failure {
  const push = stage === 'push';
  const reached = push ? 'The push of the branch failed: GitHub could not be reached.' : 'The pull request could not be opened: GitHub could not be reached.';
  const what = !refused ? reached : push ? 'The push of the branch was refused.' : 'The request to open the pull request was refused.';
  const known = cause === undefined ? undefined : PUSH_CAUSES[cause];
  const why = known?.why ?? (refused ? 'GitHub did not accept the request.' : 'The connection failed or GitHub did not respond.');
  const changed = push ? 'The commit is kept on the local branch and is published at the next attempt.' : 'The branch is on GitHub and the pull request is not.';
  const look = refused ? 'Read the server log for what GitHub answered' : 'Check your network connection and the server log';
  const next = known?.next ?? `${look}, then ${push ? 'run the step again' : 'open the pull request for the branch on GitHub'}.`;
  return { what, why, changed, next, text: [what, why, changed, next].join(' ') };
}

export function unexpectedFailure(changed: Changed, { cause }: { cause?: 'lost connection' } = {}): Failure {
  const why = cause === 'lost connection' ? 'The connection to the app was lost.' : 'An unexpected error occurred.';
  return failure('Something went wrong.', why, changed, 'Try again, and check the server log if it happens again.');
}

/** A request that made some changes and left others out; `reasons` are the sentences that say why. */
export function partialRequest(changed: Changed, reasons: string): Failure {
  return failure('Part of the request was not made.', reasons, changed, 'Ask again for the rest.');
}

/** An input of the Insights tab that names none of its periods; the reason of a refusal. */
export const pickPeriod = (periods: readonly string[]): string => `Pick a period: ${periods.join(', ')}.`;

const asSentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1).replace(/\.?$/, '.')}`;

/**
 * The reason that agent-mut worded itself, told by the type of the error; undefined for any other error, whose text is
 * raw. The id of a delegated task, which a refusal of the bus names, is left out.
 */
const ownReason = (error: unknown): string | undefined => {
  if (error instanceof NoHarnessError) return error.reason;
  if (error instanceof Refusal) return asSentence(error.reason ?? error.message);
  if (error instanceof PlainRefusal) return asSentence(error.message.replace(/\b([Tt])ask d-[0-9a-f]{12}\b/g, (_found, t: string) => `${t === 'T' ? 'The' : 'the'} task`));
  if (error instanceof BudgetStop) return asSentence(error.message);
  return undefined;
};

/**
 * Work that failed; `what` is a sentence of agent-mut's own with no ids. `github` is the message of `githubFailure`
 * when the error is one of GitHub: its wording then says why and what to do. Work that agent-mut tries again by itself
 * (`retried`) asks nobody to try again.
 */
export function unfinishedWork(what: string, changed: Changed, error: unknown, github?: Failure, retried = false): Failure {
  if (error instanceof FailureError) return error.failure;
  const why = github ? `${github.what} ${github.why}` : (ownReason(error) ?? 'An unexpected error occurred, and its details are in the server log.');
  const next = retried ? 'It is tried again on its own; check the server log if it keeps failing.' : (github?.next ?? 'Try again, and check the server log if it happens again.');
  return failure(what, why, changed, next);
}

/** What can fail of a delegated task that a run does; `step` is the work of its agent. */
export type DelegatedPart = 'claim' | 'renewal' | 'release' | 'record' | 'send' | 'step';

const DELEGATED: Record<DelegatedPart, string> = {
  claim: 'A delegated task could not be claimed.',
  renewal: 'The claim of a delegated task could not be renewed.',
  release: 'The claim of a delegated task could not be released.',
  record: 'The step of a delegated task could not be recorded.',
  send: 'The result of a delegated task could not be sent.',
  step: 'A delegated task failed.',
};

export function delegatedFailure(part: DelegatedPart, changed: Changed, error: unknown, github?: Failure): Failure {
  // A failure of the model keeps the one wording of its kind (docs/errors.md).
  if (part === 'step' && !github) {
    if (error instanceof NoHarnessError) return modelUnavailable(changed, error.reason);
    if (ownReason(error) === undefined && !(error instanceof FailureError) && classifyModelError(error) !== 'unexpected') return modelFailure(changed, error);
  }
  return unfinishedWork(DELEGATED[part], changed, error, github, part === 'release');
}

/** The step of a delegated task whose run was stopped. */
export function delegatedStopped(): Failure {
  return failure('The delegated task was not finished.', 'The run was stopped.', { outcome: 'unknown' }, 'The task can be taken again.');
}

/** The time limit that the error of a model call names, in milliseconds. */
const timeLimitOf = (error: unknown): number | undefined => {
  const message = error instanceof Error ? error.message : '';
  const ms = /after (\d+) ms/.exec(message)?.[1];
  if (ms !== undefined) return Number(ms);
  const minutes = /longer than (\d+) minutes/.exec(message)?.[1];
  return minutes === undefined ? undefined : Number(minutes) * 60_000;
};

/** The message for the error that a model call threw, by its kind. */
export function modelFailure(changed: Changed, error: unknown): Failure {
  switch (classifyModelError(error)) {
    case 'model-timeout':
      return modelTimeout(changed, timeLimitOf(error));
    case 'model-unavailable':
      return modelUnavailable(changed);
    case 'unreadable-answer':
      return unreadableAnswer(changed);
    case 'unexpected':
      return unexpectedFailure(changed);
  }
}

/** The kinds that the error of a model call can be. */
export type ModelFailureKind = 'model-timeout' | 'model-unavailable' | 'unreadable-answer' | 'unexpected';

// The messages of `llm.ts`, `anthropic-api.ts`, `chat.ts`, `harness.ts` and `run` (`github/gh.ts`).
const TIMEOUT = [
  /^(The language model is not available: )?(claude|pi|agy) was stopped \(SIG[A-Z0-9]+\) after \d+ ms$/,
  /^The step took longer than \d+ minutes and was stopped\.$/,
];
const UNREADABLE = [
  /^The language model gave no readable answer:/,
  /^The language model failed: no structured answer$/,
  /^(The language model failed: )?Pi gave (no answer|no JSON answer|an answer that is not valid JSON)\./,
  /^The model gave (no reply|an answer that is not valid JSON)\.$/,
  /^The model stopped without an answer \(/,
  /^The answer was cut off because /,
  /^The model asked for tools but made no call\.$/,
  /^The Anthropic API returned invalid JSON for /,
];
const UNAVAILABLE = [
  /^The language model (failed|is not available):/,
  /^(The )?Anthropic API /,
  /^The model declined:/,
  /^Pi failed:/,
  /^No harness of the list can run\./,
  / is not installed: the `/,
];

const MARKED: Record<FailureMark, ModelFailureKind> = {
  'unusable-answer': 'unreadable-answer',
  'request-failed': 'model-unavailable',
  timeout: 'model-timeout',
};

/** The kind of the error that a model call threw: by its mark when it has one, else by its text. */
export function classifyModelError(error: unknown): ModelFailureKind {
  if (!(error instanceof Error)) return 'unexpected';
  if (error instanceof HarnessError && error.mark) return MARKED[error.mark];
  const { message } = error;
  const any = (patterns: RegExp[]): boolean => patterns.some((pattern) => pattern.test(message));
  if (any(TIMEOUT)) return 'model-timeout';
  // Not installed, not signed in or out of credit, whatever else the text says.
  if (error instanceof HarnessError && error.kind !== 'other') return 'model-unavailable';
  if (any(UNREADABLE)) return 'unreadable-answer';
  return any(UNAVAILABLE) ? 'model-unavailable' : 'unexpected';
}

let writeServerLog = (line: string): void => void process.stderr.write(`${line}\n`);

/** Replaces where the server log goes: a command without a workspace holds it back (`src/cli/report.ts`). */
export function setServerLog(write: (line: string) => void): void {
  writeServerLog = write;
}

/** Writes the raw detail (an error or a text) of `agent` to the server log only, which is the process's stderr. */
export function logDetail(agent: string, detail: unknown, serverLog: (line: string) => void = writeServerLog): void {
  serverLog(`agent-mut: ${agent}: ${detail instanceof Error ? (detail.stack ?? detail.message) : String(detail)}`);
}

/** Writes the public text to the Activity log, as `agent`, and the raw detail to the server log only. */
export function reportFailure(
  store: Pick<Store, 'log'>,
  agent: string,
  message: Failure,
  detail?: unknown,
  serverLog?: (line: string) => void,
): void {
  store.log(agent, message.text);
  if (detail !== undefined) logDetail(agent, detail, serverLog);
}
