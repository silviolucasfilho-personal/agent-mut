// The traces of the steps of a spec that make no model call: creating, editing, moving and archiving a card,
// answering or clearing a mark, claiming and releasing the issue, and the refusals of those steps. Each one is a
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

const logins = new WeakMap<GitHub, Promise<string | undefined>>();
/** The logins already answered, so that a step does not wait for a question that was asked before. */
const answered = new WeakMap<GitHub, string | undefined>();

/** The signed-in GitHub login when it is known, asked once. */
export function signedInLogin(context: Context): Promise<string | undefined> {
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
export const traceRepo = (context: Context): string => context.github?.repo ?? context.store.repo ?? basename(context.store.projectDir);

/**
 * Writes an activity log line of a step: with ` · trace <id>` at its end and the id kept on the entry when the step
 * is traced, as it is otherwise. A column agent's lines pass `context.traceId`, the id of its step in progress.
 */
export function logStep(context: Context, agent: string, message: string, traceId: string | undefined): void {
  if (traceId) context.store.log(agent, `${message} · trace ${traceId}`, traceId);
  else context.store.log(agent, message);
}

export interface StepRecord {
  outcome: Outcome;
  /** Why the step was blocked or failed: its status message. */
  reason?: string;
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

/**
 * Records one step of `spec` (as it was when the step started) as a trace of its own: a `span` root named `name`,
 * with the outcome, its level and the reason as the status message. The spec's counter `n` is counted at once,
 * before anything waits, so that two steps never share a trace id. Resolves to the trace id, or undefined when
 * nothing was traced. Never throws.
 */
export function recordStep(context: Context, spec: Spec, name: CardStep | AdminStep | AgentName, step: StepRecord): Promise<string | undefined> {
  const write = (traceId?: string): void => {
    if (!step.log) return;
    try {
      logStep(context, step.log.agent, step.log.message, traceId);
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
      const { level, statusMessage } = outcomeLevel(step.outcome, step.reason);
      const options = { name, type: 'span' as const, traceId, sessionId: trace.sessionId, userId: trace.userId, tags: trace.tags, input: step.input, metadata: { ...trace.metadata, outcome: step.outcome }, level, statusMessage };
      void langfuseOf(context)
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
function withLogin<T>(context: Context, send: (login: string | undefined) => T): Promise<T> {
  const { github } = context;
  if (!github) return Promise.resolve(send(undefined));
  if (answered.has(github)) return Promise.resolve(send(answered.get(github)));
  return signedInLogin(context).then(send);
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
export type AdminStep = 'change-columns' | 'change-budgets' | 'change-rules' | 'change-guardrails' | 'change-checks' | 'start-run' | 'save-agent' | 'delete-agent';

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
