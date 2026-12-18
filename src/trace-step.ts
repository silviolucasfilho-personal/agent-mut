// The shared rules of a traced step: its fixed names, the outcome vocabulary and its levels, the
// string-only metadata, the session and the tags. Evaluators, dashboards and saved filters in
// Langfuse refer to these names, so they are fixed: verb first, lower case, never an issue number,
// branch or title (those go in metadata or input).

import { createHash } from 'node:crypto';
import { TRACE_TAG, noopStep } from './langfuse.ts';
import type { ObservationEnd, ObservationStart, StepRecorder, TraceLevel } from './langfuse.ts';
import type { CheckStep, Step } from './agents/checks.ts';

/** The steps of a spec that make no model call: each one is a trace of its own, with a short `span` root. `sync-spec` is what a sync changed of a spec. */
export type CardStep = 'create-spec' | 'edit-spec' | 'move-card' | 'archive-spec' | 'answer-questions' | 'clear-human-needed' | 'claim-spec' | 'release-spec' | 'sync-spec';

/** The trace of an autonomous run, and the decisions recorded as events below it. */
export const RUN_STEP = 'autonomous-run';
export type RunDecision = 'pick-spec' | 'skip-spec' | 'stop-run';

/** Who asks for a step: the repository, the signed-in login, the `actor` (`user`, `agent:<name>`, `run`, `sync`) and the run, if any. */
export interface StepCaller {
  /** `<owner>/<repo>`, or the repository's name when the owner is not known. */
  repo: string;
  login?: string;
  actor: string;
  run?: string;
}

/** What every trace of a step carries besides its name and content. */
export interface StepTrace {
  sessionId: string;
  userId?: string;
  tags: string[];
  metadata: Record<string, string>;
  /** The seed of the trace id: see `seedTraceId`. */
  seed: string;
}

/** The login part of a seed when nobody is signed in to GitHub. */
const NO_LOGIN = 'local';

/**
 * The session, user, tags, metadata and trace-id seed of one step of a spec. `n` is the number of the traced step
 * of this spec on this machine, kept in the spec's file. The seed is `<session>:<login>:<n>`, so
 * `<owner>/<repo>#<issue>:<login>:<n>`, or `<repo>:<card id>:<login>:<n>` while the spec has no issue.
 */
export function stepTrace(
  name: string,
  spec: { id: string; issue?: number; column?: string },
  caller: StepCaller,
  n: number,
  fields: Record<string, string | number | undefined> = {},
): StepTrace {
  const sessionId = traceSession(caller.repo, spec);
  return {
    sessionId,
    userId: caller.login,
    tags: traceTags(caller.run),
    metadata: stepMetadata({ step: name, card: spec.id, issue: spec.issue, column: spec.column, actor: caller.actor, run: caller.run, ...fields }),
    seed: `${sessionId}:${caller.login ?? NO_LOGIN}:${n}`,
  };
}

/** The same for the trace of an autonomous run: session and seed `run:<run id>`, actor `run`. */
export function runTrace(run: string, login: string | undefined): StepTrace {
  return {
    sessionId: `run:${run}`,
    userId: login,
    tags: traceTags(run),
    metadata: stepMetadata({ step: RUN_STEP, actor: 'run', run }),
    seed: `run:${run}`,
  };
}

/**
 * The trace id of a seed: what `createTraceId(seed)` of `@langfuse/tracing` returns (the first 32 hex digits of the
 * SHA-256 of the seed), computed here so that nothing imports the SDK and the activity log line can carry it at once.
 */
export const seedTraceId = (seed: string): string => createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 32);

/** The parts of a `builder` step outside the model, as child observations of type `tool`. */
export type BuildPart = 'checkout-branch' | 'run-install' | 'run-checks' | 'commit-change' | 'publish-branch' | 'open-pull-request';
/** The parts of a `reviewer` step outside the model, as child observations of type `tool`. */
export type ReviewPart = 'fetch-pull-request' | 'post-review' | 'merge-pull-request' | 'retarget-stacked-pull-requests';
/** The calls of the Langfuse tools of an agent granted `traces`, as child observations of type `tool`. */
export type TracePart = 'list-traces' | 'get-trace';
/** What the board shows of a running step: the part outside the model that runs now, or `call-model` while the model works. */
export type StepPhase = BuildPart | ReviewPart | 'call-model';
/** Every child name; `run-command` is one command below `run-install` or `run-checks`. */
export type StepPart = BuildPart | ReviewPart | TracePart | 'run-command';

/** The one vocabulary of the `outcome` metadata. */
export type Outcome = 'done' | 'approved' | 'rejected' | 'merged' | 'blocked' | 'human-needed' | 'budget-stopped' | 'failed';

/** The last 4 KB (in characters) of a command's output go into its observation, under full content only. */
export const COMMAND_OUTPUT_TAIL = 4096;

/** `failed` is an ERROR and `blocked` a WARNING, both with the reason as the status message; other outcomes keep the default level. */
export function outcomeLevel(outcome: Outcome, reason?: string): { level?: TraceLevel; statusMessage?: string } {
  if (outcome === 'failed') return { level: 'ERROR', statusMessage: reason || 'failed' };
  if (outcome === 'blocked') return { level: 'WARNING', statusMessage: reason || 'blocked' };
  return {};
}

/** The metadata of a trace or an observation: every value a string, so that each one is a Langfuse filter. Missing and empty values are left out. */
export function stepMetadata(fields: Record<string, string | number | undefined>): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === '') continue;
    metadata[key] = String(value);
  }
  return metadata;
}

/** All traces of a spec share a session: `<owner>/<repo>#<issue>`, or `<repo>:<card id>` while it has no issue. */
export function traceSession(repo: string, spec: { id: string; issue?: number }): string {
  return spec.issue === undefined ? `${repo.split('/').pop()}:${spec.id}` : `${repo}#${spec.issue}`;
}

/** The session of the steps that are about no spec, such as a refused change of the flow: `<owner>/<repo>:workspace`. */
export const workspaceSession = (repo: string): string => `${repo}:workspace`;

/** The tags of a trace: `agent-mut` always, and `autonomous` for one made during a run. */
export const traceTags = (run: string | undefined): string[] => (run ? [TRACE_TAG, 'autonomous'] : [TRACE_TAG]);

/** The `actor` of an agent's step. */
export const agentActor = (agent: string): string => `agent:${agent}`;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Runs one part of a step as a child observation of type `tool` below `parent` (nothing is recorded without one).
 * It ends with outcome `done`, or what `endOf` says; a part that throws ends with outcome `failed`, level ERROR and the reason.
 */
export async function tracedPart<T>(
  parent: Pick<StepRecorder, 'step'> | undefined,
  name: StepPart,
  start: Omit<ObservationStart, 'type'>,
  work: (part: StepRecorder) => Promise<T>,
  endOf: (result: T) => ObservationEnd = () => ({}),
): Promise<T> {
  const part = parent ? parent.step(name, { type: 'tool', ...start }) : noopStep;
  let result: T;
  try {
    result = await work(part);
  } catch (error) {
    part.end({ metadata: { outcome: 'failed' }, ...outcomeLevel('failed', messageOf(error).slice(0, 300)) });
    throw error;
  }
  const end = endOf(result);
  part.end({ ...end, metadata: { outcome: 'done', ...end.metadata } });
  return result;
}

/**
 * Records the commands of the checks as they run: the install commands below `run-install`, the check
 * commands below `run-checks`, one `run-command` each with its exit code and duration, and the end of its output.
 * `command` is given to `runChecks`; `close` ends the open group once the checks are over, and with a `failure`
 * (the checks threw) it ends the group and a command still running as failed, with that reason.
 */
export function checksObserver(parent: Pick<StepRecorder, 'step'> | undefined): {
  command: (step: Step, command: string[]) => (result: CheckStep) => void;
  close: (failure?: string) => void;
} {
  let group: { step: Step; recorder: StepRecorder; failed: boolean; running?: StepRecorder } | undefined;
  const close = (failure?: string): void => {
    if (!group) return;
    const running = group.running;
    group.running = undefined;
    running?.end({ metadata: { outcome: 'failed' }, ...outcomeLevel('failed', failure || 'the checks stopped') });
    const outcome: Outcome = group.failed || running || failure ? 'failed' : 'done';
    group.recorder.end({ metadata: { outcome }, ...outcomeLevel(outcome, failure || 'a command failed') });
    group = undefined;
  };
  return {
    command: (step, command) => {
      if (!parent) return () => {};
      if (!group || group.step !== step) {
        close();
        group = { step, recorder: parent.step(step === 'install' ? 'run-install' : 'run-checks', { type: 'tool' }), failed: false };
      }
      const current = group;
      const child = current.recorder.step('run-command', { type: 'tool', input: { command } });
      current.running = child;
      const started = Date.now();
      return (result) => {
        // A command that `close` already ended as failed is not ended again.
        if (current.running !== child) return;
        current.running = undefined;
        const outcome: Outcome = result.status === 'passed' ? 'done' : 'failed';
        if (outcome === 'failed') current.failed = true;
        child.end({
          output: result.output.slice(-COMMAND_OUTPUT_TAIL),
          metadata: stepMetadata({ exit_code: result.exitCode, duration_ms: Date.now() - started, status: result.status, outcome }),
          ...outcomeLevel(outcome, result.exitCode === undefined ? `the command ended with ${result.status}` : `exit code ${result.exitCode}`),
        });
      };
    },
    close,
  };
}
