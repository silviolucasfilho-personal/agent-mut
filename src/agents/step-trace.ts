// The traces of the steps of a spec that make no model call: creating, editing, moving and archiving a card,
// answering or clearing a mark, claiming and releasing the issue, what a sync changed of it (`sync-spec`, through a
// `StepRecorder` that the sync's callers build), and the refusals of those steps. Each one is a
// short trace of its own in the spec's session, with a trace id that its seed gives (see `trace-step.ts`).
// A refusal for want of the admin role that is about no spec is a trace in the workspace session instead.
// Recording never fails a step and never makes it wait: without Langfuse nothing happens, and an error is swallowed.

import { basename } from 'node:path';
import type { Spec } from '../core/store.ts';
import type { GitHub } from '../github/gh.ts';
import { requireAdmin } from '../github/roles.ts';
import { outcomeLevel, seedTraceId, stepMetadata, stepTrace, traceTags, workspaceSession } from '../trace-step.ts';
import type { CardStep, Outcome } from '../trace-step.ts';
import { langfuseOf } from './runtime.ts';
import type { Context } from './runtime.ts';

/** An agent's name, for an agent step that was refused before it started. */
type AgentName = string;

/** What recording a step needs of a `Context`: the store, GitHub and the Langfuse client. A command without a workspace has them too. */
export type TraceContext = Pick<Context, 'store' | 'github' | 'langfuse'>;

const logins = new WeakMap<GitHub, Promise<string | undefined>>();
/** The logins already answered, so that a step does not wait for a question that was asked before. */
const answered = new WeakMap<GitHub, string | undefined>();

/** The signed-in GitHub login when it is known, asked once. */
export function signedInLogin(context: Pick<Context, 'github'>): Promise<string | undefined> {
  const { github } = context;
  if (!github) return Promise.resolve(undefined);
  let login = logins.get(github);
  if (!login) {
    login = github.currentLogin().catch(() => undefined);
    void login.then((value) => answered.set(github, value));
    logins.set(github, login);
  }
  return login;
}

/** The repository the sessions are named after: `<owner>/<repo>`, or the project's name without GitHub. */
export const traceRepo = (context: Pick<Context, 'store' | 'github'>): string => context.github?.repo ?? context.store.repo ?? basename(context.store.projectDir);

/**
 * Writes an activity log line of a step: with ` · trace <id>` at its end and the id kept on the entry when the step
 * is traced, as it is otherwise. A column agent's lines pass `context.traceId`, the id of its step in progress.
 */
export function logStep(context: Pick<Context, 'store'>, agent: string, message: string, traceId: string | undefined, origin = context.store.origin): void {
  if (traceId) context.store.log(agent, `${message} · trace ${traceId}`, traceId, origin);
  else context.store.log(agent, message, undefined, origin);
}

export interface StepRecord {
  outcome: Outcome;
  /** Why the step was blocked or failed: its status message. */
  reason?: string;
  /**
   * The status message instead of `reason` under the content mode `metadata`: a fixed sentence, for a step whose
   * reason may carry spec text (a sync's failure names the spec). Left out, the reason is sent in both modes.
   */
  redactedReason?: string;
  /** Who made the step: `user` when left out, `run` for a run, `agent:<name>` for an agent. */
  actor?: string;
  /** The autonomous run that made the step: the trace gets the `run` metadata and the tag `autonomous`. */
  run?: string;
  /** More metadata, such as `to_column`; every value becomes a string, missing ones are left out. */
  metadata?: Record<string, string | number | undefined>;
  /** Content: left out under the content mode `metadata`. */
  input?: unknown;
  output?: unknown;
  /** The activity log line of the step: written with ` · trace <id>` at its end, or as it is when nothing is traced. */
  log?: { agent: string; message: string };
}

const originNow = (context: Pick<Context, 'store'>) => context.store.origin;

/**
 * Records one step of `spec` (as it was when the step started) as a trace of its own: a `span` root named `name`,
 * with the outcome, its level and the reason as the status message. The spec's counter `n` is counted at once,
 * before anything waits, so that two steps never share a trace id. Resolves to the trace id, or undefined when
 * nothing was traced. Never throws.
 */
export function recordStep(context: TraceContext, spec: Spec, name: CardStep | AdminStep | AgentName, step: StepRecord): Promise<string | undefined> {
  // The line may be written after the action has returned (the login is asked first): its origin is the one of now.
  let origin: ReturnType<typeof originNow>;
  try {
    origin = originNow(context);
  } catch {
    origin = undefined;
  }
  const write = (traceId?: string): void => {
    if (!step.log) return;
    try {
      logStep(context, step.log.agent, step.log.message, traceId, origin);
    } catch {
      // The log line is not the step: a failure to write it does not fail the step.
    }
  };
  let n = 0;
  try {
    if (!langfuseOf(context).enabled) {
      write();
      return Promise.resolve(undefined);
    }
    n = context.store.countTrace(spec.id);
  } catch {
    write();
    return Promise.resolve(undefined);
  }
  const send = (login: string | undefined): string | undefined => {
    let traceId: string | undefined;
    try {
      const trace = stepTrace(name, spec, { repo: traceRepo(context), login, actor: step.actor ?? 'user', run: step.run }, n, step.metadata);
      traceId = seedTraceId(trace.seed);
      const langfuse = langfuseOf(context);
      const reason = step.redactedReason !== undefined && langfuse.content === 'metadata' ? step.redactedReason : step.reason;
      const { level, statusMessage } = outcomeLevel(step.outcome, reason);
      const options = { name, type: 'span' as const, traceId, sessionId: trace.sessionId, userId: trace.userId, tags: trace.tags, input: step.input, metadata: { ...trace.metadata, outcome: step.outcome }, level, statusMessage };
      void langfuse
        .trace(options, async (recorder) => recorder.end({ output: step.output, outcome: step.outcome, ...(level ? { level, error: statusMessage } : {}) }))
        .catch(() => {});
    } catch {
      traceId = undefined;
    }
    write(traceId);
    return traceId;
  };
  return withLogin(context, send);
}

/** Calls `send` with the signed-in login; once the login is known it is used at once, so that a log line keeps its place. */
function withLogin<T>(context: Pick<Context, 'github'>, send: (login: string | undefined) => T): Promise<T> {
  const { github } = context;
  if (!github) return Promise.resolve(send(undefined));
  if (answered.has(github)) return Promise.resolve(send(answered.get(github)));
  return signedInLogin(context).then(send);
}

/**
 * `recordStep` bound to a workspace's store, GitHub and Langfuse client, for code that has no `Context`, such as the
 * sync (`sync.ts` imports only this type). It never waits and never throws. Not the `StepRecorder` of `langfuse.ts`,
 * which records a child observation.
 */
export type StepRecorder = (spec: Spec, name: CardStep, step: StepRecord) => void;

/** The recorder of a workspace without Langfuse: it records nothing and writes no log line. */
export const noopStepRecorder: StepRecorder = () => {};

/** The recorder of `context`: `recordStep` without waiting for it, or the no-op when Langfuse is off. */
export function stepRecorder(context: TraceContext): StepRecorder {
  try {
    if (!langfuseOf(context).enabled) return noopStepRecorder;
  } catch {
    return noopStepRecorder;
  }
  return (spec, name, step) => {
    try {
      void recordStep(context, spec, name, step).catch(() => {});
    } catch {
      // Recording never fails the caller.
    }
  };
}

/**
 * Records one step that is not about a spec (the flow, the budgets, the rules, the agents) as a short `span` trace in
 * the workspace session `<owner>/<repo>:workspace`. No spec counts it, so it has no seed: Langfuse gives its trace id.
 * Never throws, and does nothing without Langfuse.
 */
export function recordWorkspaceStep(context: Context, name: AdminStep, step: StepRecord): Promise<void> {
  try {
    if (!langfuseOf(context).enabled) return Promise.resolve();
  } catch {
    return Promise.resolve();
  }
  return withLogin(context, (login) => {
    try {
      const { level, statusMessage } = outcomeLevel(step.outcome, step.reason);
      const metadata = stepMetadata({ step: name, actor: step.actor ?? 'user', run: step.run, ...step.metadata, outcome: step.outcome });
      const options = { name, type: 'span' as const, sessionId: workspaceSession(traceRepo(context)), userId: login, tags: traceTags(step.run), input: step.input, metadata, level, statusMessage };
      void langfuseOf(context)
        .trace(options, async (recorder) => recorder.end({ output: step.output, outcome: step.outcome, ...(level ? { level, error: statusMessage } : {}) }))
        .catch(() => {});
    } catch {
      // Recording never fails the step.
    }
  });
}

/** The steps only an admin may take, each with its fixed name: a member's refusal of one is a `blocked` trace. */
export type AdminStep = 'change-columns' | 'change-budgets' | 'change-rules' | 'change-guardrails' | 'change-checks' | 'start-run' | 'save-agent' | 'delete-agent' | 'push-prompts';

/**
 * `requireAdmin` that records its refusal first, once, as a `blocked` trace named `name` (actor `user`, the refusal
 * as the status message): in the spec's session, counted in its `n`, when the step is about `spec`; in the workspace
 * session, uncounted, otherwise. Then it throws the refusal as `requireAdmin` does.
 */
export async function requireAdminStep(context: Context, name: AdminStep, what: string, spec?: Spec): Promise<void> {
  try {
    await requireAdmin(context.github, what);
  } catch (error) {
    const step: StepRecord = { outcome: 'blocked', reason: error instanceof Error ? error.message : String(error), actor: 'user' };
    void (spec ? recordStep(context, spec, name, step) : recordWorkspaceStep(context, name, step));
    throw error;
  }
}
