// The column step: hands a spec to the agent of its column, picks the kind of work from the agent's tools,
// counts it against the budgets and records the outcome in the step's trace and in the step ledger.

import { BudgetStop, runLimitReached, specLimitReached } from '../../core/budget.ts';
import { effectiveBudgets } from '../../core/flow.ts';
import { UsageSum, cutReason, roundSeconds } from '../../core/ledger.ts';
import type { AgentDef, Spec, Store } from '../../core/store.ts';
import type { Llm, LlmMeta, LlmRequest } from '../llm.ts';
import { describeSource, resolveInstructions } from '../../langfuse.ts';
import type { ResolvedInstructions, TraceRecorder } from '../../langfuse.ts';
import { agentActor, outcomeLevel, seedTraceId, stepTrace } from '../../trace-step.ts';
import type { Outcome, StepPhase } from '../../trace-step.ts';
import { logStep, recordStep, signedInLogin, traceRepo } from '../step-trace.ts';
import { branchName } from '../repo.ts';
import { DEFAULT_HARNESS, ensureInstalled, toolUnavailable } from '../harness.ts';
import { createTraceTools } from '../trace-tools.ts';
import type { AgentOutcome, AgentRun } from '../run.ts';
import { errorMessage, langfuseOf, messagesOf } from '../runtime.ts';
import type { Context } from '../runtime.ts';
import { failed, now } from './shared.ts';
import { rewriteSpec } from './rewrite.ts';
import { changeRepository } from './build.ts';
import { reviewPullRequest } from './review.ts';

/**
 * Hands a spec to the agent of its column and tells what came of it. A spec marked
 * "human needed" is left alone. Failures are logged and returned, never thrown.
 */
export async function runColumnAgentOutcome(context: Context, specId: string, run: AgentRun = {}): Promise<AgentOutcome> {
  const { store } = context;
  const spec = store.getSpec(specId);
  const column = store.flow.columns.find((c) => c.id === spec?.column);
  const agent = column?.agent ? store.getAgent(column.agent) : undefined;
  if (!spec || !column || !agent) return failed('there is no agent for the column of the spec');
  if (spec.humanNeeded !== undefined) return failed('the spec is marked "human needed"');
  if (store.running.has(specId)) return failed('an agent is already working on the spec');

  // The spec budget is checked before an attempt starts, and the attempt is counted at once.
  const budget = effectiveBudgets(store.flow).spec;
  const reached = specLimitReached(store.usage(specId), budget, 'attempt');
  if (reached) {
    // The step is refused before it starts: still a trace of the agent's step, blocked, with the limit as the reason.
    void recordStep(context, { ...spec, column: column.id }, agent.name, { outcome: 'blocked', reason: `budget reached, ${reached}`, actor: agentActor(agent.name), run: run.runId });
    // In the ledger too: it never ran, so it took no time and made no model call.
    const at = Date.now();
    ledgerStep(context, { spec, column: column.id, agent, run, attempt: store.usage(specId).attempts, started: at, ended: at, outcome: 'blocked', reason: `budget reached, ${reached}` });
    return stopSpec(context, spec, reached);
  }
  const attemptNumber = store.addUsage(specId, { attempts: 1 }).attempts;

  store.setRunning(specId, true);
  // The board shows the agent at once; the step names its phases as they begin. Cleared in the `finally` below.
  store.setProgress(specId, agent.name);
  const progress = (phase: StepPhase, detail?: string): void => store.setProgress(specId, agent.name, phase, detail);
  const started = Date.now();
  const began = new Date(started).toISOString();
  store.log(agent.name, `started on "${spec.title}"`);
  const langfuse = langfuseOf(context);
  // The instructions come from Langfuse when it has a prompt for the agent; the code's own lines are added after this.
  let resolved: ResolvedInstructions = { text: agent.instructions, source: 'local' };
  try {
    resolved = await resolveInstructions(langfuse, agent.name, agent.instructions, { text: agent.langfuseInstructions, version: agent.langfuseVersion });
  } catch (error) {
    store.log(agent.name, `could not read its Langfuse prompt: ${errorMessage(error)}`);
  }
  noteInstructions(context, agent, resolved);
  const working: AgentDef = { ...agent, instructions: resolved.text };
  // The attempt has its own signal, so that the time budget can end it as well as a person's stop.
  const stop = new AbortController();
  const forward = (): void => stop.abort();
  if (run.signal?.aborted) forward();
  else run.signal?.addEventListener('abort', forward);
  let timeStop: string | undefined;
  let counted = Date.now();
  const spend = (): { modelRuns: number; attempts: number; seconds: number } => {
    const seconds = Math.floor((Date.now() - counted) / 1000);
    counted += seconds * 1000;
    return store.addUsage(specId, { seconds });
  };
  // `spend` changes the spec's usage every second, so the board and the Spec panel are built again: the minutes of the progress line move without a new report.
  const timer = setInterval(() => {
    const usage = spend();
    timeStop ??= specLimitReached({ ...usage, modelRuns: 0, attempts: 0 }, budget, 'modelRun');
    if (timeStop) stop.abort();
  }, 1000);
  const inner = { ...run, signal: stop.signal };
  // What the harness reports about each model call of the step, summed for the ledger whether or not Langfuse is on.
  const usage = new UsageSum();
  const attempt = async (recorder: TraceRecorder, traceId: string | undefined): Promise<AgentOutcome> => {
    // The lines the agent writes in the activity log during its step end with the step's trace id.
    const metered = { ...context, llm: meteredLlm(context, specId, run.runId, agent, usage, { recorder, prompt: resolved.handle }, progress), trace: recorder, traceId, progress };
    try {
      // Once per run; nothing deeper checks again.
      ensureInstalled(agent.harness ?? DEFAULT_HARNESS, context.lookup);
      let outcome: AgentOutcome;
      if (agent.tools.includes('edit')) outcome = await changeRepository(metered, spec, column, working, inner);
      else if (agent.tools.includes('review')) outcome = await reviewPullRequest(metered, spec, column, working, inner);
      else outcome = await rewriteSpec(metered, spec, column, working, inner);
      if (timeStop) return stopSpec(context, spec, timeStop);
      // A clean run ends the streak of failed attempts.
      if (outcome.ok && outcome.denied.length === 0) store.addUsage(specId, {}, { attempts: 0 });
      return outcome;
    } catch (error) {
      if (timeStop) return stopSpec(context, spec, timeStop);
      if (error instanceof BudgetStop) {
        if (error.scope === 'spec') return stopSpec(context, spec, error.limit);
        logStep(context, agent.name, `stopped on "${spec.title}": ${error.message}`, traceId);
        return { ...failed(error.message), budget: { scope: 'run', limit: error.limit } };
      }
      logStep(context, agent.name, `failed on "${spec.title}": ${errorMessage(error)}`, traceId);
      context.dashboard.status(`⚠ ${agent.name} failed: ${errorMessage(error)}`);
      return failed(`${agent.name} failed: ${errorMessage(error)}`);
    }
  };
  // What the ledger records when the step ends, however it ends.
  let result: AgentOutcome = failed('the step ended without an outcome');
  let stepTraceId: string | undefined;
  try {
    // The step's number is counted synchronously, before the login is awaited, so that two steps of the spec never share a trace id.
    const n = langfuse.enabled ? store.countTrace(specId) : 0;
    const userId = langfuse.enabled ? await signedInLogin(context) : undefined;
    const step = stepTrace(agent.name, { ...spec, column: column.id }, { repo: traceRepo(context), login: userId, actor: agentActor(agent.name), run: run.runId }, n, {
      // The older key, kept so that existing filters go on working.
      spec: spec.id,
      attempt: store.usage(specId).attempts,
      agent: agent.name,
      harness: agent.harness ?? DEFAULT_HARNESS,
      model: agent.model,
      tools: agent.tools.join(',') || 'none',
      branch: agent.tools.includes('edit') ? branchName(spec) : undefined,
    });
    // Without Langfuse nothing is traced, and the log lines stay as they are.
    const traceId = langfuse.enabled ? seedTraceId(step.seed) : undefined;
    stepTraceId = traceId;
    result = await langfuse.trace(
      {
        name: agent.name,
        type: 'agent',
        traceId,
        sessionId: step.sessionId,
        userId,
        tags: step.tags,
        input: { title: spec.title, text: spec.body },
        metadata: step.metadata,
      },
      async (recorder) => {
        const outcome = await attempt(recorder, traceId);
        const { outcome: label, reason } = describeOutcome(outcome);
        const { level, statusMessage } = outcomeLevel(label, reason);
        // The one line the agent left in the activity log is the output, without its trace id; the label stays in the metadata.
        const said = [...store.activity()].reverse().find((entry) => entry.agent === agent.name && entry.time >= began && !entry.message.startsWith('started on'));
        const line = said && traceId && said.message.endsWith(` · trace ${traceId}`) ? said.message.slice(0, -` · trace ${traceId}`.length) : said?.message;
        recorder.end({ output: reason ? `${label}: ${reason}` : (line ?? label), outcome: label, ...(level ? { level, error: statusMessage } : {}) });
        return outcome;
      },
    );
    return result;
  } finally {
    clearInterval(timer);
    run.signal?.removeEventListener('abort', forward);
    spend();
    // However the step ended (done, failed or stopped), the board shows no stale line.
    store.clearProgress(specId);
    store.setRunning(specId, false);
    ledgerStep(context, { spec, column: column.id, agent, run, attempt: attemptNumber, started, ended: Date.now(), ...describeOutcome(result), usage, traceId: stepTraceId });
  }
}

/** What the ledger line of a step is made of. Only names, ids, numbers, the outcome and its reason: never text of the spec, prompt or answer. */
interface LedgerStep {
  spec: Spec;
  column: string;
  agent: AgentDef;
  run: AgentRun;
  attempt: number;
  started: number;
  ended: number;
  outcome: Outcome;
  reason?: string;
  usage?: UsageSum;
  traceId?: string;
}

/** Writes the step's line in the ledger; the store never throws on a failed write. */
function ledgerStep(context: Context, step: LedgerStep): void {
  const { spec, agent } = step;
  const reason = step.outcome === 'done' || step.outcome === 'approved' || step.outcome === 'merged' ? undefined : step.reason;
  context.store.appendStep({
    kind: 'step',
    time: new Date(step.started).toISOString(),
    ended: new Date(step.ended).toISOString(),
    seconds: roundSeconds(step.ended - step.started),
    spec: spec.id,
    ...(spec.issue !== undefined ? { issue: spec.issue } : {}),
    title: spec.title,
    column: step.column,
    agent: agent.name,
    harness: agent.harness ?? DEFAULT_HARNESS,
    ...(agent.model ? { model: agent.model } : {}),
    ...(step.run.runId ? { run: step.run.runId } : {}),
    attempt: step.attempt,
    outcome: step.outcome,
    ...(reason ? { reason: cutReason(reason) } : {}),
    ...(step.usage ?? new UsageSum()).result(),
    ...(step.traceId ? { traceId: step.traceId } : {}),
    ...(agent.tools.includes('edit') ? { branch: branchName(spec) } : {}),
  });
}

/** The outcome of a step for its trace, in the one vocabulary; `reason` is set for a step that failed or that a budget stopped. */
function describeOutcome(outcome: AgentOutcome): { outcome: Outcome; reason?: string } {
  const reason = (outcome.reason ?? 'the agent could not finish').slice(0, 300);
  if (!outcome.ok && outcome.budget) return { outcome: 'budget-stopped', reason };
  if (!outcome.ok) return { outcome: 'failed', reason };
  if (outcome.merged) return { outcome: 'merged' };
  if (outcome.verdict === 'approve') return { outcome: 'approved' };
  if (outcome.verdict === 'reject') return { outcome: 'rejected' };
  if (outcome.ask) return { outcome: 'human-needed' };
  return { outcome: 'done' };
}

const promptVersions = new WeakMap<Store, Map<string, number | undefined>>();

/**
 * Tells the Agents tab where the instructions come from, refreshes the local copy from a Langfuse prompt
 * (without marking the agent as changed) and says in the activity log when the prompt version changed since the last step.
 */
function noteInstructions(context: Context, agent: AgentDef, resolved: ResolvedInstructions): void {
  const { store, dashboard } = context;
  const seen = promptVersions.get(store) ?? new Map<string, number | undefined>();
  promptVersions.set(store, seen);
  const before = seen.has(agent.name) ? seen.get(agent.name) : 'unknown';
  seen.set(agent.name, resolved.version);
  // The kept copy has fields of its own: `instructions` and `dirty` stay as they are, so sync never sees a change.
  if (!resolved.unreachable) {
    const text = resolved.source === 'langfuse' ? resolved.text : undefined;
    const version = resolved.source === 'langfuse' ? resolved.version : undefined;
    if (agent.langfuseInstructions !== text || agent.langfuseVersion !== version) store.saveAgent({ ...agent, langfuseInstructions: text, langfuseVersion: version });
  }
  dashboard.setPromptVersion(agent.name, resolved.version);
  if (before !== 'unknown' && before !== resolved.version) {
    store.log(agent.name, `now runs on ${describeSource(agent.name, resolved.version)} (before: ${describeSource(agent.name, before)})`);
  }
}

/** The model, checked against the budgets and counted before every call. Check and count are one step, so two agents never pass a limit together. */
function meteredLlm(
  context: Context,
  specId: string,
  runId: string | undefined,
  agent: AgentDef,
  usage: UsageSum,
  observe?: { recorder: TraceRecorder; prompt?: unknown },
  progress?: (phase: StepPhase, detail?: string) => void,
): Llm {
  const { store, llm: base } = context;
  // The harness and model of the agent travel with each request; a Claude Code agent without a model sends nothing extra.
  const own = { ...(agent.harness && agent.harness !== DEFAULT_HARNESS ? { harness: agent.harness } : {}), ...(agent.model ? { model: agent.model } : {}) };
  // Only an agent granted `traces` on a harness that offers it gets the Langfuse tools; every other agent's request is as before.
  const traces = agent.tools.includes('traces') && toolUnavailable(agent.harness ?? DEFAULT_HARNESS, 'traces') === undefined;
  // Every model call of the step is the phase `call-model`; the tool loop of the API reports its requests and tool calls as its detail.
  const modelProgress = (detail?: string): void => progress?.('call-model', detail);
  const llm: Llm = {
    name: base.name,
    json: (request) => {
      modelProgress();
      return base.json({ ...own, ...request });
    },
    work: (request) => {
      modelProgress();
      return base.work({ ...own, ...request, onProgress: modelProgress, ...(traces ? { traceTools: createTraceTools(context.reader, traceRepo(context), observe?.recorder) } : {}) });
    },
  };
  // Every model call of the step is a `call-model` generation below the step's observation when it is observed;
  // what the harness reports is added to the step's sums in every case.
  const observed = async <R extends LlmRequest, T>(request: R, call: (request: R) => Promise<T>, answerOf: (result: T) => unknown): Promise<T> => {
    const generation = observe?.recorder.generation({ input: messagesOf(request), model: request.model ?? own.model, prompt: observe.prompt });
    let meta: LlmMeta = {};
    try {
      const result = await call({ ...request, onMeta: (reported) => (meta = reported) });
      generation?.end({ output: answerOf(result), ...meta, model: meta.model ?? request.model ?? own.model });
      return result;
    } catch (error) {
      generation?.end({ error: errorMessage(error) });
      throw error;
    } finally {
      usage.add(meta);
    }
  };
  const count = async <T>(call: () => Promise<T>): Promise<T> => {
    const budgets = effectiveBudgets(store.flow);
    const record = runId ? store.getRun(runId) : undefined;
    if (record) {
      const reached = runLimitReached(record.use, (Date.now() - Date.parse(record.startedAt)) / 1000, budgets.run);
      if (reached) throw new BudgetStop('run', reached);
    }
    const spec = specLimitReached(store.usage(specId), budgets.spec, 'modelRun');
    if (spec) throw new BudgetStop('spec', spec);
    store.addUsage(specId, { modelRuns: 1 });
    if (record) store.saveRun({ ...record, use: { ...record.use, modelRuns: (record.use.modelRuns ?? 0) + 1 } });
    return call();
  };
  return {
    name: llm.name,
    json: (request) => count(() => observed(request, (r) => llm.json(r), (answer) => answer)),
    work: (request) => count(() => observed(request, (r) => llm.work(r), (result) => result.answer)),
  };
}

/** Stops the spec because a limit was reached: it waits for a person, and the log and the issue name the limit. */
function stopSpec(context: Context, spec: Spec, limit: string): AgentOutcome {
  const { store } = context;
  const reason = `budget reached, ${limit}`;
  store.addUsage(spec.id, {}, { stoppedBy: limit });
  store.setHumanNeeded(spec.id, reason);
  const latest = store.getSpec(spec.id);
  if (latest) {
    store.saveSpec({
      ...latest,
      dirty: true,
      updatedAt: now(),
      pendingComments: [...latest.pendingComments, `**agent-mut budget**: stopped "${spec.title}". Limit reached: ${limit}. A person resumes it by clearing the "human needed" mark.`],
    });
  }
  store.log('budget', `stopped "${spec.title}": limit reached, ${limit}`);
  context.dashboard.status(`⚠ "${spec.title}" was stopped: limit reached, ${limit}.`);
  return { ...failed(reason), budget: { scope: 'spec', limit } };
}

/** Hands a spec to the agent of its column. Runs in the background and reports in the activity log. */
export async function runColumnAgent(context: Context, specId: string): Promise<void> {
  await runColumnAgentOutcome(context, specId);
}
