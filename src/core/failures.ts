// The one builder of failure messages; the standard it follows is docs/errors.md. A message has four parts: what
// happened, why, what was or was not changed, and what to do next. No constructor puts an error or its text in a
// message (`modelFailure` only reads its kind and time limit): raw detail goes to `reportFailure`, which writes it to
// the server log only. The one exception is a sentence of agent-mut's own, told by the type of its error (`ownReason`).

import { DATA_TOO_LARGE, SOURCE_TOO_LARGE } from '../../web/html-frame.js';
import { HarnessError, NoHarnessError } from '../agents/harness.ts';
import type { FailureMark } from '../agents/harness.ts';
import { BudgetStop } from './budget.ts';
import { MAX_LIMIT, MAX_SORT_FIELDS } from './dataview.ts';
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

/** What was changed. A partial failure says how many changes were left out. */
export type Changed =
  | { outcome: 'nothing' }
  | { outcome: 'applied' }
  /** The request failed after these changes, each said in words a person can read; at least one. */
  | { outcome: 'done'; changes: readonly string[] }
  | { outcome: 'partial'; leftOut: number }
  /** A preview that holds some of the changes: nothing is saved yet. */
  | { outcome: 'previewed'; leftOut: number }
  /** Changes of the workspace that the chat proposes: nothing is changed until Apply. */
  | { outcome: 'proposed'; leftOut: number }
  /** A stored customization: all of it, or part of it, is not on the screen. */
  | { outcome: 'not shown' }
  | { outcome: 'rest shown' }
  | { outcome: 'unknown' };

/** What was changed, for a caller that keeps the list of what it saved. */
export const changedBy = (changes: readonly string[]): Changed => (changes.length > 0 ? { outcome: 'done', changes } : { outcome: 'nothing' });

const leftOutWords =(count: number): string => `${count} ${count === 1 ? 'change was' : 'changes were'} left out`;

const changedSentence = (changed: Changed): string => {
  switch (changed.outcome) {
    case 'nothing':
      return 'Nothing was changed.';
    case 'applied':
      return 'The changes were made.';
    case 'done':
      return `${changed.changes.length === 1 ? 'This change was made' : 'These changes were made'}: ${changed.changes.join('; ')}.`;
    case 'partial':
      return `Some changes were made and ${leftOutWords(changed.leftOut)}.`;
    case 'previewed':
      return `The other changes are previewed and not saved, and ${leftOutWords(changed.leftOut)}.`;
    case 'proposed':
      return `The other changes are proposed and wait for Apply, and ${leftOutWords(changed.leftOut)}.`;
    case 'not shown':
      return 'Nothing was changed, and the screen is shown without its customization.';
    case 'rest shown':
      return 'The rest of the customization is shown.';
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

/** `reason` is a sentence of `translateReason`, or one of agent-mut's own with no ids or raw detail. */
export function refusedRequest(changed: Changed, { reason, unknownAction }: { reason?: string; unknownAction?: boolean } = {}): Failure {
  const why = unknownAction ? 'The app does not know this action.' : (reason ?? 'The app does not accept the request as it was sent.');
  return failure('The request was refused.', why, changed, 'Check what you asked for and try again.');
}

/** A *Create* of the web app's Agents tab under a name that an agent has: the save action would update that agent. */
export function agentNameTaken(): Failure {
  return failure('The request was refused.', 'An agent with this name already exists.', { outcome: 'nothing' }, 'Pick another name, or open that agent to edit it.');
}

/** A request typed in the chat to customize a tab that the web app draws without customizations; `title` is the tab's. */
export function tabNotCustomizable(title: string): Failure {
  const tab = title === 'Board' ? 'The Board' : `The ${title} tab`;
  return failure('The request was refused.', `${tab} can no longer be customized.`, { outcome: 'nothing' }, 'Customize is being removed with A2UI (#449).');
}

/** A request typed in the chat to customize a panel that the web app draws without customizations. */
export function panelNotCustomizable(title: string): Failure {
  return failure('The request was refused.', `The ${title} panel can no longer be customized.`, { outcome: 'nothing' }, 'Customize is being removed with A2UI (#449).');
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

/** `name` is the name a person gave the screen, `reason` a sentence of `translateReason`. */
export function invalidScreen(changed: Changed, { name, reason }: { name?: string; reason?: string } = {}): Failure {
  const what = name ? `The screen "${name}" could not be built.` : 'The screen could not be built.';
  return failure(what, reason ?? 'The screen did not pass the checks.', changed, 'Try again, or ask for the screen in other words.');
}

/** `name` is a name a person chose, never an internal id. A column without a name is "that column". */
export function missingItem(changed: Changed, item: 'screen' | 'flow column' | 'preview' | 'agent' | 'run' | 'spec', name?: string): Failure {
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

/**
 * The part of a Customize request that changes the workspace (`areas`, in words) could not be told apart from the rest,
 * so the chat got nothing. `others` are the sentences on the changes that the same request left out besides.
 */
export function unsentHandOff(changed: Changed, areas: string, others?: string): Failure {
  const unsent = `Part of the request changes ${areas}, but it could not be told apart from the rest, so nothing was sent to the chat.`;
  return partialRequest(changed, others === undefined ? unsent : `${others} ${unsent}`);
}

/** The sentences of Customize's hand-off to the chat that are not failures; a hand-off that fails is a `Failure`. */
export const HAND_OFF = {
  /** `sent` is the part that was handed over, when the request also changed the screen. */
  changes: (areas: string, sent?: string): string => `${sent === undefined ? 'This' : `"${sent}"`} changes ${areas}, not the screen`,
  asked: 'I asked the chat to propose it: see the chat.',
  proposal: (message: number): string => `The proposal is in chat message ${message}.`,
  noProposal: (message: number): string => `The chat answered in message ${message}, which holds no proposal.`,
  /** After the failure of an answer: `message` is the request's, when it is in the conversation. */
  unanswered: (message?: number): string => `${message === undefined ? 'The request' : `The request is chat message ${message}`}; there is no proposal.`,
};

/** An input of the Insights tab that names none of its periods; the reason of a refusal. */
export const pickPeriod = (periods: readonly string[]): string => `Pick a period: ${periods.join(', ')}.`;

/** A stored customization that cannot be applied at all: `message` says what and why, as on the other paths. */
export function storedFailure({ what, why }: Failure): Failure {
  return failure(what, why, { outcome: 'not shown' }, 'Correct or delete the file of the customization, then open the screen again.');
}

/** The parts of a stored customization that found nothing to change (`missing`) or could not be applied (`failed`). */
export function unappliedCustomization(missing: number, failed: number, names: string[] = []): Failure {
  // `names` are those of the missing parts that have one; at most 5 are listed.
  const listed = names.slice(0, 5);
  const why = [
    ...(missing === 0 ? [] : [`${missing} customized ${missing === 1 ? 'part is' : 'parts are'} not on the screen right now.`]),
    ...(listed.length === 0 ? [] : [`Not found${listed.length < missing ? ', among others' : ''}: ${listed.join(', ')}.`]),
    ...(failed === 0 ? [] : [`${failed} ${failed === 1 ? 'change' : 'changes'} could not be applied.`]),
  ].join(' ');
  return failure('Part of the customization of this screen was not applied.', why, { outcome: 'rest shown' }, 'Open the screen again once it has what is missing, or reset it to the default.');
}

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

/** What an unrecognised validator reason reads. */
export const GENERAL_REASON = 'The request did not pass the checks.';

// The reasons of `a2ui/catalog.ts`, `core/screen-check.ts`, `agents/actions/screen.ts`, `core/dataview.ts` and
// `core/customize.ts`. The ids in them are matched and left out of the sentence.
const REASONS: Array<[RegExp, string]> = [
  [/^components must be a non-empty array$/, 'The screen has no parts.'],
  [/^every component needs a string /, 'A part of the screen lacks a name or a type.'],
  [/^invalid id "/, 'A part of the screen has a name that is not allowed.'],
  [/^duplicate id "/, 'Two parts of the screen share one name.'],
  [/^"[\s\S]*": a view works on /, 'Only a list of specs can be filtered or sorted on this screen.'],
  [/^"[\s\S]*": unknown component "/, 'The screen uses a kind of part that does not exist.'],
  // A saved screen's file that holds nothing to check (`core/views.ts`).
  [/^the file is not valid JSON$/, 'Its file could not be read.'],
  [/^the file holds no screen$/, 'Its file holds no screen.'],
  [/^"[\s\S]*": \S+ requires `/, 'A part of the screen lacks a setting it needs.'],
  [/^"[\s\S]*": \S+ has no property `/, 'A part of the screen has a setting it cannot have.'],
  [/^"[\s\S]*": \S+ must be one of /, 'A part of the screen has a value that is not allowed.'],
  [/^"[\s\S]*" refers to missing component "/, 'A part of the screen points to a part that does not exist.'],
  [/^one component must have the id "root"$/, 'The screen has no starting part.'],
  [/^too large$/, 'The screen is too large.'],
  [/^"[\s\S]*": the source of the free HTML page is larger than /, SOURCE_TOO_LARGE],
  [/^"[\s\S]*": the data of the free HTML page is larger than /, DATA_TOO_LARGE],
  [/^"[\s\S]*": the source of a free HTML page must be literal text$/, 'A free HTML page takes its HTML as literal text, not from data.'],
  [/^"[\s\S]*": the height of a free HTML page must be /, 'The height of a free HTML page must be a number of pixels above 0.'],
  [/^"[\s\S]*" uses an id that is reserved /, "A part of the screen uses a name that is kept for agent-mut's own controls."],
  [/^"[\s\S]*" sets `hiddenText`/, 'A part of the screen has a setting that only agent-mut may set.'],
  [/^"[\s\S]*" sends the action "/, 'A part of the screen does something that a screen is not allowed to do.'],
  [/^"[\s\S]*" binds to "/, 'A part of the screen shows information that the screen does not have.'],
  [/^view must be an object$/, 'The way to show the list could not be read.'],
  [/^view has an unknown part "/, 'The way to show the list asks for something that is not supported.'],
  [/^limit must be a whole number /, `The limit of a list must be a whole number from 0 to ${MAX_LIMIT}.`],
  [/^withNeighbors must be true or false$/, 'The choice to include neighbouring items must be yes or no.'],
  [/^sort must be a list of at most /, `A list can be sorted by at most ${MAX_SORT_FIELDS} values.`],
  [/^each sort needs a field$/, 'Each sort needs a value to sort by.'],
  [/^a sort direction must be asc or desc$/, 'A sort must be either ascending or descending.'],
  [/^unknown field "/, 'The list has no value of that name to filter or sort by.'],
  [/^a filter must be an object$/, 'A filter could not be read.'],
  [/^the filter is nested deeper than /, 'The filter has too many levels of conditions.'],
  [/^"(all|any)" must be a non-empty list of conditions$/, 'A group of filter conditions is empty or could not be read.'],
  [/^"not" takes one condition$/, 'A reversed filter must have exactly one condition.'],
  [/^the filter has more than \d+ conditions$/, 'The filter has too many conditions.'],
  [/^unknown operator "/, 'The filter uses a comparison that does not exist.'],
  [/^a condition needs a field$/, 'A filter condition does not say which value to check.'],
  [/^"contains" works on text fields/, 'Searching for a part of a text works only on text.'],
  [/^"(gt|gte|lt|lte)" works on number and date fields/, 'Comparing by size works only on numbers and dates.'],
  [/^"in" on [\s\S]* needs a list of /, 'A filter that matches several values needs a list of suitable values.'],
  [/^the value for [\s\S]* must be a \S+ value$/, 'A filter compares with a value of the wrong type.'],
  [/^the changes must be a list$/, 'The changes could not be read.'],
  [/^there are more than \d+ changes$/, 'There are too many changes at once.'],
  [/^the operation must be one of /, 'A change asks for something that is not supported.'],
  [/^(target|parent) must be a component id$/, 'A change does not say which part of the screen it is for.'],
  [/^the controls "[\s\S]*" cannot be changed$/, 'The controls of agent-mut cannot be changed.'],
  [/^index must be a whole number/, 'A change does not say a valid position.'],
  [/^a component cannot be moved into itself$/, 'A part cannot be moved into itself.'],
  [/^props must say what to set$/, 'A change does not say what to set.'],
  [/^"[\s\S]*" cannot be set \(/, 'Only texts, labels and style can be set.'],
  [/^"[\s\S]*" must be plain text, /, 'A new value must be plain text, a number, or yes or no.'],
  [/^the added component "[\s\S]*" must have an id starting with /, 'An added part has a name that is not allowed.'],
  [/^"[\s\S]*" shows its data through "/, 'A change to how a list is shown names the wrong part of that list.'],
  [/^"[\s\S]*" cannot show a data view /, 'That part of the screen cannot be filtered or sorted.'],
  [/^the moves of "[\s\S]*" make a cycle$/, 'The moves would put parts of the screen inside each other.'],
];

/** A validator reason in plain words. An unrecognised one gives the general sentence, and itself as `raw` for the server log. */
export function translateReason(reason: string): { sentence: string; raw?: string } {
  // `change 2: ` of the customizations and `"list": view: ` of a component's view only say where the problem is.
  const problem = reason.replace(/^change \d+: /, '').replace(/^"[\s\S]*?": view: /, '');
  const found = REASONS.find(([pattern]) => pattern.test(problem));
  return found ? { sentence: found[1] } : { sentence: GENERAL_REASON, raw: reason };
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
