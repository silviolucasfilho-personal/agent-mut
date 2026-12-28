// The agent runtime: every user action from the interface is routed to the agent
// that owns it. Action names are `<agent>.<verb>`.

import { shapeRefusal } from './action-registry.ts';
import type { JsonObject, PanelView, UserAction } from '../a2ui/protocol.ts';
import type { Surfaces } from '../a2ui/surfaces.ts';
import type { Bus } from '../bus/bus.ts';
import type { DoctorDeps } from '../cli/doctor.ts';
import type { Git } from '../core/iteration.ts';
import { UsageSum, roundSeconds } from '../core/ledger.ts';
import { FailureError, refusalError, refusedRequest, reportFailure, unexpectedFailure, unreadableAnswer, missingItem, modelFailure, langfuseFailed } from '../core/failures.ts';
import type { Changed, Failure } from '../core/failures.ts';
import { githubFailure, githubRefused } from '../github/failure.ts';
import { isGitHubError } from '../github/gh.ts';
import { cutText } from '../core/local-paths.ts';
import { Refusal } from '../core/refusal.ts';
import type { Store } from '../core/store.ts';
import type { AutoSync } from '../github/autosync.ts';
import type { GitHub } from '../github/gh.ts';
import { CUSTOMIZE_ACTIONS, SAVE_SCREEN_ACTION, SCREEN_ACTIONS, screenRefused } from './actions/screen.ts';
import type { ChecksOptions } from './checks.ts';
import type { Dashboard } from './dashboard.ts';
import { assistantRequest } from './assistant-setting.ts';
import { DEFAULT_HARNESS } from './harness.ts';
import type { ProgramLookup } from './harness.ts';
import { guarded, noopLangfuse } from '../langfuse.ts';
import type { Langfuse, TraceRecorder } from '../langfuse.ts';
import type { StepPhase } from '../trace-step.ts';
import type { LangfuseReader } from '../langfuse-read.ts';
import type { Llm, LlmMeta, LlmRequest } from './llm.ts';

export interface Context {
  /** The browser window that sent the action being run, by the id it made for itself; absent for other callers. */
  windowId?: string;
  /**
   * Set when the panel host of a browser window sent the action: it names its spec, run or trace itself, so the
   * server's selected spec is neither consulted nor needed (see docs/panel-host.md).
   */
  host?: boolean;
  /** Says which panel the sender opens or closes once the action is applied; the last call counts. */
  show?: (view: PanelView) => void;
  /**
   * Set when the sender of the action being run waits for a result: whether it was applied. The first call counts. A
   * handler calls it to say `false` when it refuses without throwing, or `true` once it has accepted input before
   * work that takes long; otherwise the runtime answers when the handler ends (`true`) or throws (`false`).
   */
  answer?: (applied: boolean, failure?: string, line?: string) => void;
  /**
   * Set for a spec action of the panel host, and its Apply or Dismiss of a chat proposal, that waits for a result: its
   * refusal goes to that window with the answer, and not to the status line, which every window shows.
   */
  refusalToSender?: boolean;
  /**
   * The changes that the action being run has made so far, in words a person can read. `Runtime.run` starts it empty;
   * whoever changes the workspace adds to it, so that a failure that comes later names what was changed.
   */
  changes?: string[];
  /** Langfuse, built by the entry point; without it nothing is traced. Read it through `langfuseOf`. */
  langfuse?: Langfuse;
  /** Reads traces back from Langfuse for the tools of an agent granted `traces`; undefined when Langfuse is off. */
  reader?: LangfuseReader;
  /** The trace of the column agent's step in progress, set only inside that step: its parts outside the model go below it. */
  trace?: TraceRecorder;
  /** The trace id of that step, set with `trace` when the step is traced: the agent's log lines end with it. */
  traceId?: string;
  /** Reports the part of the column agent's step that runs now (the name of its trace observation) to the board; set only inside that step. */
  progress?: (phase: StepPhase, detail?: string) => void;
  /** The peer of this process on the bus, which claims specs; undefined without GitHub. */
  bus?: Bus;
  /** Throws when the claim of the spec was lost; set only inside a column agent's step that holds one. */
  holding?: () => Promise<void>;
  /** Whether `holding` found the claim lost: then nothing more is written for the spec, not even a mark. Set with it. */
  lost?: () => boolean;
  /** The unread messages for the column's agent as a part of its prompt; read once, set only inside its step, with a bus. */
  mail?: () => Promise<string>;
  store: Store;
  surfaces: Surfaces;
  dashboard: Dashboard;
  llm: Llm;
  /** Undefined when the project has no GitHub repository that `gh` can reach. */
  github: GitHub | undefined;
  /** Set by a workspace that has a GitHub repository. */
  autoSync?: AutoSync;
  /** Finds a harness's program on the PATH. Tests set a fake one; the default looks at the real PATH. */
  lookup?: ProgramLookup;
  /** Replaces how the checks run (the program lookup, the executor); tests set it so that no real sandbox is needed. */
  checks?: ChecksOptions;
  /** Whether ANTHROPIC_API_KEY was set: then the Ask box, agent drafts and agent screens default to the API. */
  apiKeySet?: boolean;
  /** Replaces what an iteration reads from git; tests set a fake one. The default runs git in the project (`gitIn`). */
  git?: Git;
  /** Replaces what the checks of the Health panel inspect; tests set fakes. The default reads this workspace (`workspaceDoctorDeps`). */
  doctorDeps?: (context: Context) => DoctorDeps;
}

export type Handler = (input: JsonObject, context: Context) => Promise<void> | void;

export interface Agent {
  name: string;
  description: string;
  actions: Record<string, Handler>;
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Reports a failure of the action being run: one Activity line, the status line and the answer, all with the same
 * text (without the status line for a refusal with `refusalToSender`). `applied` says that some changes were made
 * before it; `detail` goes to the server log only. Nothing is to be written to the status line after it.
 */
export function failAction(context: Context, agent: string, failure: Failure, { applied = false, detail }: { applied?: boolean; detail?: unknown } = {}): void {
  context.answer?.(applied, failure.text);
  if (applied || !context.refusalToSender) context.dashboard.status(`⚠ ${failure.text}`);
  reportFailure(context.store, agent, failure, detail);
}

const guards = new WeakMap<Langfuse, Langfuse>();

/** The workspace's Langfuse client, made safe: a failure is logged once and never reaches an agent step. */
export function langfuseOf(context: Pick<Context, 'langfuse' | 'store'>): Langfuse {
  const raw = context.langfuse ?? noopLangfuse;
  let safe = guards.get(raw);
  if (!safe) {
    safe = guarded(raw, (detail) => reportFailure(context.store, 'langfuse', langfuseFailed(), detail));
    guards.set(raw, safe);
  }
  return safe;
}

/** The two messages of a request, as the model gets them. */
export const messagesOf = (request: Pick<LlmRequest, 'system' | 'prompt'>): Array<{ role: string; content: string }> => [
  { role: 'system', content: request.system },
  { role: 'user', content: request.prompt },
];

/**
 * Runs a model call outside a column agent's step as one trace: a single root generation with a fixed name, with its harness and model.
 * With Langfuse on or off, the call is one `call` line in the step ledger: its name, harness, model, time, outcome, tokens and cost.
 * `metadata` is added to the trace's own: names and numbers only, never content.
 */
export async function tracedGeneration<T>(
  context: Context,
  name: string,
  request: LlmRequest,
  call: (request: LlmRequest) => Promise<T>,
  answerOf: (result: T) => unknown = (result) => result,
  metadata: Record<string, string> = {},
): Promise<T> {
  const langfuse = langfuseOf(context);
  const started = Date.now();
  let meta: LlmMeta = {};
  let outcome: 'done' | 'failed' = 'failed';
  const sent: LlmRequest = { ...request, onMeta: (reported) => (meta = reported) };
  try {
    const result = langfuse.enabled ? await tracedCall(langfuse, name, request, () => call(sent), () => meta, answerOf, metadata) : await call(sent);
    outcome = 'done';
    return result;
  } finally {
    const usage = new UsageSum();
    usage.add(meta);
    const { modelCalls: _calls, ...sums } = usage.result();
    const model = request.model ?? meta.model;
    context.store.appendStep({
      kind: 'call',
      time: new Date(started).toISOString(),
      seconds: roundSeconds(Date.now() - started),
      name,
      harness: request.harness ?? DEFAULT_HARNESS,
      ...(model ? { model } : {}),
      outcome,
      ...sums,
    });
  }
}

/** The trace of one model call: a root generation, ended with the answer or the error. */
function tracedCall<T>(
  langfuse: Langfuse,
  name: string,
  request: LlmRequest,
  call: () => Promise<T>,
  metaOf: () => LlmMeta,
  answerOf: (result: T) => unknown,
  extra: Record<string, string>,
): Promise<T> {
  const input = messagesOf(request);
  const metadata = { ...extra, step: name, actor: 'user', harness: request.harness ?? DEFAULT_HARNESS, model: request.model ?? 'default' };
  return langfuse.trace({ name, type: 'generation', input, metadata }, async (recorder) => {
    const generation = recorder.generation({ input, model: request.model });
    try {
      const result = await call();
      const meta = metaOf();
      generation.end({ output: answerOf(result), ...meta, model: meta.model ?? request.model });
      recorder.end({ output: answerOf(result), outcome: 'done' });
      return result;
    } catch (error) {
      generation.end({ error: errorMessage(error) });
      recorder.end({ output: errorMessage(error), outcome: 'failed', error: errorMessage(error) });
      throw error;
    }
  });
}

/** A trimmed string from untrusted action context; anything else is ''. */
export function textOf(input: JsonObject, key: string, max = 20_000): string {
  const value = input[key];
  return typeof value === 'string' ? cutText(value.trim(), max) : '';
}

export class Runtime {
  private readonly handlers = new Map<string, { agent: Agent; handler: Handler }>();
  private readonly agentListeners = new Set<(agent: string, action: Pick<UserAction, 'name' | 'context'>) => void>();
  readonly context: Context;

  constructor(context: Context, agents: Agent[]) {
    this.context = context;
    for (const agent of agents) {
      for (const [verb, handler] of Object.entries(agent.actions)) {
        this.handlers.set(`${agent.name}.${verb}`, { agent, handler });
      }
    }
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  /** Listens to the actions that users trigger on the interface of a user-built agent. */
  onAgentAction(listener: (agent: string, action: Pick<UserAction, 'name' | 'context'>) => void): void {
    this.agentListeners.add(listener);
  }

  /**
   * Runs the model with the owning agent's instructions and the action as input. No other agent runs.
   * The provider is the Ask box setting, not the agent's own harness: that one is for its column steps.
   */
  private async runOwner(owner: string, action: Pick<UserAction, 'name' | 'context'>, context: Context): Promise<boolean> {
    const { store, llm } = context;
    // The owner of a surface changes nothing by its answer: only a panel closed before it was asked is a change.
    const applied = (context.changes?.length ?? 0) > 0;
    const changed: Changed = applied ? { outcome: 'done', changes: context.changes! } : { outcome: 'nothing' };
    const agent = store.getAgent(owner);
    if (!agent) {
      failAction(context, 'runtime', missingItem(changed, 'agent', owner), { applied });
      return false;
    }
    try {
      const answer = await tracedGeneration(
        context,
        'agent-action',
        assistantRequest(context, {
          system: agent.instructions,
          prompt: `The user triggered the action "${action.name.slice(0, 80)}" on your interface.\nContext (JSON): ${JSON.stringify(action.context).slice(0, 20_000)}`,
          schema: { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'] },
        }),
        (request) => llm.json(request),
      );
      const reply = (answer as { reply?: unknown } | null)?.reply;
      if (typeof reply !== 'string' || !reply.trim()) {
        failAction(context, owner, unreadableAnswer(changed), { applied, detail: `the answer has no reply: ${JSON.stringify(answer)?.slice(0, 500)}` });
        return false;
      }
      store.log(owner, reply.trim().slice(0, 500));
      return true;
    } catch (error) {
      const known = error instanceof Refusal ? refusalError(error, changed) : error;
      if (known instanceof FailureError) failAction(context, owner, known.failure, { applied, detail: known.detail });
      else failAction(context, owner, modelFailure(changed, error), { applied, detail: error });
      return false;
    }
  }

  /**
   * Runs an action. Failures are reported in the interface and the activity log, never thrown.
   * An action from a surface that a user-built agent declared goes to that agent only: the
   * owner is the one recorded when the surface was registered, and the action name is not used, but for
   * `surface.close` naming that surface itself: the panel is closed first, and then the owner is told.
   * An action from a generated screen without an owner (the Ask box's or the chat's) runs only when it is in
   * `SCREEN_ACTIONS`; any other is refused, logged and named in the status line.
   * The action shows in the app's `/pendingActions` until it has finished, so the renderer can show the slow ones.
   */
  dispatch(
    action: Pick<UserAction, 'name' | 'context'> & { surfaceId?: string; sourceComponentId?: string; windowId?: string; host?: boolean },
    onResult?: (applied: boolean, failure?: string, line?: string, view?: PanelView) => void,
    onLateView?: (view: PanelView) => void,
  ): Promise<void> {
    let answered = false;
    let accepted = false;
    let view: PanelView | undefined;
    // A view that comes after the answer (the chat accepts a message before it answers it) goes on its own.
    const show = (shown: PanelView): void => {
      if (!answered) view = shown;
      else if (accepted) onLateView?.(shown);
    };
    const answer = onResult
      ? (applied: boolean, failure?: string, line?: string): void => {
          if (answered) return;
          answered = true;
          accepted = applied;
          // Nothing opens or closes for an action that was not applied.
          if (applied && view) onResult(applied, failure, line, view);
          else if (line === undefined) onResult(applied, failure);
          else onResult(applied, failure, line);
        }
      : undefined;
    return this.context.dashboard.trackAction(action.name.slice(0, 80), async () => {
      // Run first: `answer?.(await …)` would skip the run itself when nobody waits for a result.
      const applied = await this.run(action, answer, show);
      answer?.(applied);
    });
  }

  /** Whether the action was applied: false for a refused, failed or unknown one. */
  private async run(
    action: Pick<UserAction, 'name' | 'context'> & { surfaceId?: string; sourceComponentId?: string; windowId?: string; host?: boolean },
    answer: Context['answer'],
    show: Context['show'],
  ): Promise<boolean> {
    const { store, dashboard, surfaces } = this.context;
    const request: Context & { changes: string[] } = { ...this.context, ...(action.windowId ? { windowId: action.windowId } : {}), ...(action.host ? { host: true } : {}), ...(answer ? { answer } : {}), show, changes: [] };
    const owner = action.surfaceId === undefined ? undefined : surfaces.ownerOf(action.surfaceId);
    if (owner !== undefined) {
      try {
        const target = action.name === 'surface.close' ? textOf(action.context ?? {}, 'surfaceId', 80) : undefined;
        // Only the screen's own panel: a close that names another one goes to the owner alone.
        if (target !== undefined && target === action.surfaceId) {
          const open = surfaces.has(target);
          await this.handlers.get(action.name)?.handler(action.context ?? {}, request);
          // Still there: it cannot be closed, and the handler has said so.
          if (surfaces.has(target)) return false;
          if (open) request.changes.push('closed the panel');
        }
        store.log(owner, `received the action \`${action.name.slice(0, 80)}\` from its interface`);
        const received = { name: action.name, context: action.context ?? {} };
        for (const listener of this.agentListeners) listener(owner, received);
        return await this.runOwner(owner, received, request);
      } catch (error) {
        failAction(request, owner, unexpectedFailure({ outcome: 'nothing' }), { detail: error });
        return false;
      }
    }
    // A generated screen without an owner (the Ask box's or the chat's) may only send the actions its rules name, and
    // its Save screen button `screens.save`: agent-mut adds that button under the screen, with an id the model cannot use.
    const saveButton = action.name === SAVE_SCREEN_ACTION && action.surfaceId !== undefined && dashboard.isSaveControl(action.surfaceId, action.sourceComponentId);
    const customizeControl = CUSTOMIZE_ACTIONS.includes(action.name) && action.surfaceId !== undefined && dashboard.isCustomizeControl(action.surfaceId, action.sourceComponentId);
    if (action.surfaceId !== undefined && dashboard.isGeneratedSurface(action.surfaceId) && !SCREEN_ACTIONS.includes(action.name) && !saveButton && !customizeControl) {
      failAction(request, 'runtime', refusedRequest({ outcome: 'nothing' }, { reason: screenRefused(action.name.slice(0, 80)) }), {
        detail: `refused the action \`${action.name.slice(0, 80)}\` from the generated screen ${action.surfaceId.slice(0, 80)}`,
      });
      return false;
    }
    const entry = this.handlers.get(action.name);
    // The actions whose refusal the web app shows beside the pressed control, in the window that asked.
    const explainedBeside = entry?.agent.name === 'spec' || action.name === 'chat.accept' || action.name === 'chat.dismiss';
    if (action.host && answer && explainedBeside) request.refusalToSender = true;
    if (!entry) {
      failAction(request, 'runtime', refusedRequest({ outcome: 'nothing' }, { unknownAction: true }), { detail: `unknown action \`${action.name.slice(0, 80)}\`` });
      return false;
    }
    try {
      // One definition checks and documents the input: the registry that `agent-mut actions` prints. An input of the
      // wrong shape never reaches the handler; the handler keeps its own messages for values (an empty text, an unknown option).
      const refusal = shapeRefusal(action.name, action.context ?? {});
      if (refusal) throw new Error(refusal);
      await entry.handler(action.context ?? {}, request);
      return true;
    } catch (error) {
      // After a change, or with an error that says nothing, the unexpected failure names what was changed.
      const applied = request.changes.length > 0;
      const known = error instanceof Refusal ? refusalError(error) : error;
      if (!applied && known instanceof FailureError) {
        dashboard.redrawBoard();
        failAction(request, entry.agent.name, known.failure, { detail: known.detail });
        return false;
      }
      if (isGitHubError(error)) {
        dashboard.redrawBoard();
        // With no recorded change, nothing is known when GitHub did not answer: a write may have arrived and only its
        // reply been lost. A sync writes as it goes and keeps no list of it, so for it that holds after a refusal too.
        const unknown = !githubRefused(error) || action.name === 'sync.run';
        const changed: Changed = applied ? { outcome: 'done', changes: request.changes } : { outcome: unknown ? 'unknown' : 'nothing' };
        failAction(request, entry.agent.name, githubFailure(error, changed), { applied, detail: error });
        return applied;
      }
      if (applied || !errorMessage(error)) {
        dashboard.redrawBoard();
        failAction(request, entry.agent.name, unexpectedFailure(applied ? { outcome: 'done', changes: request.changes } : { outcome: 'nothing' }), { applied, detail: error });
        return applied;
      }
      answer?.(false, undefined, errorMessage(error));
      if (!request.refusalToSender) dashboard.status(`⚠ ${errorMessage(error)}`);
      dashboard.redrawBoard();
      store.log(entry.agent.name, `failed: ${errorMessage(error)}`);
      return false;
    }
  }
}
