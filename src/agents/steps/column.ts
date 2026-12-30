// The column step: hands a spec to the agent of its column, picks the kind of work from the agent's tools,
// counts it against the budgets and records the outcome in the step's trace and in the step ledger.

import { randomUUID } from 'node:crypto';
import { flushOutbox, outboxProblem } from '../../github/outbox.ts';
import { refreshSteps } from '../../github/step-cache.ts';
import type { StepEntry } from '../../core/ledger.ts';
import { BudgetStop, runLimitReached, specLimitReached } from '../../core/budget.ts';
import { FailureError, changedBy, logDetail, missingItem, modelFailure, refusalError, refusedRequest, reportFailure, unreadableAnswer, withChanged } from '../../core/failures.ts';
import type { Failure } from '../../core/failures.ts';
import { Refusal } from '../../core/refusal.ts';
import { isGitHubError } from '../../github/gh.ts';
import { CRITIC_SCHEMA, CRITIC_SYSTEM, criticChangesLine, criticComment, criticFeedback, criticLimitLine, criticPassedLine, criticPrompt, describeFindings, outputLabel, parseCritique } from '../../core/critic.ts';
import type { CriticRound, Critique } from '../../core/critic.ts';
import { DEFAULT_CRITIC_ROUNDS, effectiveBudgets, isActiveColumn, sessionWait } from '../../core/flow.ts';
import type { Column } from '../../core/flow.ts';
import { UsageSum, cutReason, roundSeconds } from '../../core/ledger.ts';
import { cutText } from '../../core/local-paths.ts';
import type { AgentDef, Spec, Store } from '../../core/store.ts';
import type { Llm, LlmMeta, LlmRequest } from '../llm.ts';
import type { TraceRecorder } from '../../langfuse.ts';
import { checkPrompt, notePrompt } from '../instructions.ts';
import { agentActor, outcomeLevel, seedTraceId, stepMetadata, stepTrace } from '../../trace-step.ts';
import type { Outcome, StepPhase } from '../../trace-step.ts';
import { logStep, recordStep, signedInLogin, traceRepo } from '../step-trace.ts';
import { branchName } from '../repo.ts';
import { DEFAULT_HARNESS, HarnessChain, harnessList, toolUnavailable } from '../harness.ts';
import { createTraceTools } from '../trace-tools.ts';
import { withClaim } from '../claimed.ts';
import type { AgentOutcome, AgentRun } from '../run.ts';
import { problemMessage } from '../problems.ts';
import { errorMessage, langfuseOf, messagesOf } from '../runtime.ts';
import type { Context } from '../runtime.ts';
import { failed, messageBlock, now } from './shared.ts';
import { rewriteSpec } from './rewrite.ts';
import { changeRepository } from './build.ts';
import { reviewPullRequest } from './review.ts';

/** A critic's turn: the critic, and what it criticizes (the output of the column's agent and the agent's instructions). */
interface CriticJob {
  critic: AgentDef;
  output: string;
  producer: AgentDef;
}

/** Whether the outcome of a step would move the card on: a step that failed, asks a person or was rejected does not. */
export function movesOn(outcome: AgentOutcome): boolean {
  return outcome.ok && !outcome.ask && outcome.verdict !== 'reject' && !outcome.merged && !outcome.stale && !outcome.discarded;
}

/**
 * Hands a spec to the agent of its column and tells what came of it. A spec marked
 * "human needed" is left alone. Failures are logged and returned, never thrown.
 * When the outcome would move the card on, the critics of the column run first (see `criticize`).
 */
export async function runColumnAgentOutcome(context: Context, specId: string, run: AgentRun = {}): Promise<AgentOutcome> {
  // agent-mut starts no external agent: nothing is claimed, and the card waits for a session.
  const spec = context.store.getSpec(specId);
  const external = spec && context.store.externalAgent(spec.column);
  if (spec && external) {
    context.store.log(external.name, `"${spec.title}" is waiting for a worker`);
    return { ...failed(`${external.name} is external: the spec is waiting for a worker`), held: true };
  }
  // Nor an agent in a session column: nothing is claimed either, so that a session can take the card.
  const column = context.store.flow.columns.find((c) => c.id === spec?.column);
  if (spec && column && context.store.sessionColumn(column.id)) {
    context.store.log(column.agent!, `"${spec.title}": ${sessionWait(column.title)}`);
    return { ...failed(sessionWait(column.title)), off: true };
  }
  // Without a bus there is nothing to claim, and the step starts at once.
  const outcome = !context.bus
    ? await stepWithCritics(context, specId, run)
    : // The claim's signal stops the agent as a person's stop does, when its file lease cannot be kept.
      await withClaim(context, specId, (claimed, signal) => stepWithCritics(claimed, specId, signal ? { ...run, signal: run.signal ? AbortSignal.any([run.signal, signal]) : signal } : run));
  await postSteps(context);
  return outcome;
}

/** Posts the finished steps on their issues, after the claim has ended. A failure never fails the step: the next sync tries again. */
async function postSteps(context: Context): Promise<void> {
  if (!context.github) return;
  const problem = outboxProblem('ledger', await flushOutbox(context.store, context.github));
  if (problem) context.store.log('ledger', `a step or a run is not posted yet and is tried again at the next sync: ${problem}`);
}

/**
 * The step of the column's agent, with its reruns for the critics. The unread messages for the agent are read once, are
 * in every one of its prompts, and are marked read only when the step succeeds: it did not fail, ask a person, lose its
 * claim or discard its result.
 */
async function stepWithCritics(context: Context, specId: string, run: AgentRun): Promise<AgentOutcome> {
  const { bus, store } = context;
  const spec = store.getSpec(specId);
  const agent = store.flow.columns.find((c) => c.id === spec?.column)?.agent;
  const issue = spec?.issue;
  let read: ReturnType<NonNullable<typeof bus>['agentMail']> | undefined;
  const deliver = bus && agent && issue !== undefined ? () => (read ??= bus.agentMail(agent, issue)) : undefined;
  // One list for the step, its critics and its reruns: what was saved so far, for the message of a later failure.
  // The messages are kept, not the block: each prompt gets a delimiter of its own.
  const inStep: Context = { ...context, changes: [], ...(deliver ? { mail: async () => messageBlock((await deliver()).messages) } : {}) };
  let outcome = await runAgentStep(inStep, specId, run);
  if (movesOn(outcome) && !run.signal?.aborted) outcome = await criticize(inStep, specId, run, outcome);
  if (read && outcome.ok && !outcome.ask && !outcome.discarded && !context.lost?.()) {
    try {
      (await read).markRead();
    } catch (error) {
      reportFailure(store, agent!, problemMessage('The messages of the agent could not be marked read; they are delivered again.', error), error);
    }
  }
  return outcome;
}

/** Reads the claim again before a mark is written: a spec that another session took is not marked. */
async function claimLost(context: Context): Promise<boolean> {
  // A claim that cannot be read is not a lost one.
  await context.holding?.().catch(() => {});
  return context.lost?.() === true;
}

/** Marks the spec "human needed" for a critic's hold (unless a budget stop already did) and returns the outcome that says why. */
async function hold(context: Context, specId: string, reason: string, step?: AgentOutcome, publicFailure = step?.publicFailure): Promise<AgentOutcome> {
  const { store } = context;
  if (context.holding && (await claimLost(context))) return failed(reason);
  if (store.getSpec(specId)?.humanNeeded === undefined) store.setHumanNeeded(specId, reason);
  // A failure of the critic's step is in the Activity log already: one failure, one entry.
  if (!step?.publicFailure) store.log('critic', `holds "${store.getSpec(specId)?.title ?? specId}": ${reason}`);
  return { ...failed(reason), ...(step?.budget ? { budget: step.budget } : {}), ...(publicFailure ? { publicFailure: true } : {}) };
}

/** Queues a comment for the spec's issue; the next sync posts it, and the spec panel shows it until then. */
function postComment(context: Context, specId: string, comment: string): void {
  const latest = context.store.getSpec(specId);
  if (latest) context.store.saveSpec({ ...latest, dirty: true, updatedAt: now(), pendingComments: [...latest.pendingComments, comment] });
}

/** What the critics of a column judge: the spec, its column and the agent that produced the work. */
export interface CriticSetup {
  spec: Spec;
  column: Column;
  producer: AgentDef;
}

/** The setup of the critics of the spec's column, or undefined when it has none. */
export function criticSetup(context: Context, specId: string): CriticSetup | undefined {
  const { store } = context;
  const spec = store.getSpec(specId);
  const column = store.flow.columns.find((c) => c.id === spec?.column);
  const producer = column?.agent ? store.getAgent(column.agent) : undefined;
  if (!spec || !column || !producer || (column.critics ?? []).length === 0) return undefined;
  return { spec, column, producer };
}

/** How one round of the critics ended: `held` when a critic step failed or the limit of rounds was reached. */
export type CriticVerdict = { kind: 'passed' } | { kind: 'changes'; critic: string; critique: Critique } | { kind: 'held'; outcome: AgentOutcome };

/** Gets the answer of one critic: from the model, or from the session that ran it. */
export type CriticAsk = (critic: AgentDef) => Promise<AgentOutcome>;

/** The critics that agent-mut runs with its model, on what the column's agent produced. */
export const modelCritics =
  (context: Context, setup: CriticSetup, run: AgentRun, produced: AgentOutcome): CriticAsk =>
  (critic) =>
    runAgentStep(context, setup.spec.id, run, { critic, output: produced.output ?? '', producer: setup.producer });

/** The verdicts that a session hands in, one per critic: no model is called. */
export const sessionCritics =
  (verdicts: ReadonlyMap<string, Critique>): CriticAsk =>
  async (critic) => {
    const critique = verdicts.get(critic.name);
    if (!critique) throw new Refusal(`The hand-in lacks the verdict of the critic "${critic.name}"; the column changed since your take.`);
    return { ok: true, critique, denied: [], commands: [] };
  };

/** The critics of a column that run: a switched-off one counts as not configured. A missing one is still named. */
export const activeCritics = (store: Store, column: Column): string[] => (column.critics ?? []).filter((name) => store.getAgent(name)?.active !== false);

/**
 * One round of the critics of a column, in the listed order; `rounds` is how many rounds asked for changes before. A
 * critic that asks for changes stops the round. After `criticRounds` such rounds a further `changes` holds the card, as
 * does a critic step that fails; it never counts as a pass.
 */
export async function criticRound(context: Context, setup: CriticSetup, rounds: number, ask: CriticAsk): Promise<CriticVerdict> {
  const { store } = context;
  const { spec, column } = setup;
  const limit = column.criticRounds ?? DEFAULT_CRITIC_ROUNDS;
  const held = async (reason: string, step?: AgentOutcome): Promise<CriticVerdict> => ({ kind: 'held', outcome: await hold(context, spec.id, reason, step) });
  // A critic that cannot be started holds the card with a failure message.
  const unstarted = async (failure: Failure): Promise<CriticVerdict> => ({ kind: 'held', outcome: await hold(context, spec.id, failure.text, undefined, true) });
  // A sync can make a listed critic external, which saving an agent refuses: no critic of the round is started.
  const critics = activeCritics(store, column);
  const outside = critics.find((name) => store.getAgent(name)?.external);
  if (outside) return await unstarted(refusedRequest(changedBy(context.changes ?? []), { reason: `The critic "${outside}" is external, and agent-mut starts the critics itself.` }));
  for (const name of critics) {
    const critic = store.getAgent(name);
    if (!critic) return await unstarted(missingItem(changedBy(context.changes ?? []), 'agent', name));
    const step = await ask(critic);
    // Switched off while the round was going: it counts as not configured.
    if (step.off) continue;
    if (!step.ok || !step.critique) return await held(step.reason ?? `the critic "${name}" could not finish`, step);
    // The one place a verdict is reported: the issue comment and the Activity line, once per critic step.
    const turn: CriticRound = { critic: name, title: spec.title, column: column.title, round: rounds + 1, rounds: limit + 1 };
    postComment(context, spec.id, criticComment(turn, step.critique));
    if (step.critique.verdict === 'changes') {
      store.log('critic', rounds >= limit ? criticLimitLine(turn) : criticChangesLine(turn, step.critique.summary));
      if (rounds < limit) return { kind: 'changes', critic: name, critique: step.critique };
      return await held(`the critic "${name}" still asks for changes after ${rounds} round${rounds === 1 ? '' : 's'}: ${step.critique.summary}\n${describeFindings(step.critique.findings)}`);
    }
    store.log('critic', criticPassedLine(turn));
  }
  return { kind: 'passed' };
}

/** Runs the critics on what the column's agent produced; on `changes` the agent runs again with the findings. */
async function criticize(context: Context, specId: string, run: AgentRun, produced: AgentOutcome): Promise<AgentOutcome> {
  const setup = criticSetup(context, specId);
  if (!setup) return produced;
  let current = produced;
  for (let rounds = 0; ; rounds++) {
    const verdict = await criticRound(context, setup, rounds, modelCritics(context, setup, run, current));
    if (verdict.kind === 'passed') return current;
    if (verdict.kind === 'held') return verdict.outcome;
    current = await runAgentStep(context, specId, { ...run, feedback: criticFeedback(verdict.critic, verdict.critique) });
    // A rerun that failed, asks a person or was rejected is not criticized: the caller handles it.
    if (!movesOn(current) || run.signal?.aborted) return current;
  }
}

/** The critic's turn: it reads the output of the step and answers in the fixed format; an answer that does not fit throws. */
async function judge(context: Context, spec: Spec, column: Column, job: CriticJob, run: AgentRun, critic: AgentDef): Promise<AgentOutcome> {
  const latest = context.store.getSpec(spec.id) ?? spec;
  const answer = await context.llm.json({
    system: CRITIC_SYSTEM(critic.name, critic.description, critic.instructions),
    prompt: criticPrompt({
      columnTitle: column.title,
      label: outputLabel(job.producer.tools, column.id),
      spec: { title: latest.title, body: latest.body },
      output: job.output,
      producer: { name: job.producer.name, instructions: job.producer.instructions },
    }),
    schema: CRITIC_SCHEMA,
    signal: run.signal,
  });
  let critique: Critique;
  try {
    critique = parseCritique(answer);
  } catch (error) {
    throw new FailureError(unreadableAnswer({ outcome: 'nothing' }), errorMessage(error));
  }
  logStep(context, critic.name, `${critique.verdict} on "${spec.title}" in ${column.title}, ${critique.findings.length} finding${critique.findings.length === 1 ? '' : 's'}: ${critique.summary}`, context.traceId);
  return { ok: true, critique, denied: [], commands: [] };
}

/** One step: the agent of the spec's column, or with a `job` a critic of that column. */
async function runAgentStep(context: Context, specId: string, run: AgentRun = {}, job?: CriticJob): Promise<AgentOutcome> {
  const { store } = context;
  // Before the checks below, which run without a pause up to the count: what other workspaces used is read first.
  await readUsage(context, specId);
  const spec = store.getSpec(specId);
  const column = store.flow.columns.find((c) => c.id === spec?.column);
  const agent = job ? job.critic : column?.agent ? store.getAgent(column.agent) : undefined;
  if (!spec || !column || !agent) return failed('there is no agent for the column of the spec');
  // Every column agent and critic starts here: the switch is read at the moment of starting.
  if (agent.active === false) return { ...failed(`the agent "${agent.name}" is switched off`), off: true };
  // A switched-off column, where only sync or `rebuild` leaves a card, has no agent to start.
  if (!job && !isActiveColumn(store.flow, column)) return { ...failed(`the column "${column.title}" is switched off`), off: true };
  // A column set to `session` since the step began: no rework round starts. Critics still judge what its agent made.
  if (!job && store.sessionColumn(column.id)) return { ...failed(sessionWait(column.title)), off: true };
  if (spec.humanNeeded !== undefined) return failed('the spec is marked "human needed"');
  if (spec.theirs && !job) return failed('the spec is in conflict with its issue');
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
    return stopSpec(context, spec, reached, run.runId);
  }
  const opened = Date.now();
  const first = { spec, column: column.id, agent, run, attempt: store.usage(specId).attempts + 1, started: opened, ended: opened, outcome: 'failed' as const };
  store.openStep({ ...stepLine(first), id: randomUUID(), used: { modelRuns: 0, attempts: 0, seconds: 0 } });
  const attemptNumber = store.addUsage(specId, { attempts: 1 }).attempts;

  store.setRunning(specId, true);
  // The board shows the agent at once; the step names its phases as they begin. Cleared in the `finally` below.
  store.setProgress(specId, agent.name);
  const progress = (phase: StepPhase, detail?: string): void => store.setProgress(specId, agent.name, phase, detail);
  const started = Date.now();
  const began = new Date(started).toISOString();
  store.log(agent.name, `started on "${spec.title}"`);
  const langfuse = langfuseOf(context);
  // The agent's own instructions are used, whatever Langfuse says. A prompt that is a copy of them is linked to the
  // generations; one that differs is reported.
  let prompt: unknown;
  try {
    const state = await checkPrompt(langfuse, agent);
    if (state.kind === 'same') prompt = state.handle;
    notePrompt(store, agent.name, state);
  } catch (error) {
    reportFailure(store, agent.name, problemMessage('The Langfuse prompt of the agent could not be read.', error), error);
  }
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
  const chain = new HarnessChain(harnessList(agent), context.lookup, (next, why, detail) => {
    store.log(agent.name, why);
    logDetail(agent.name, detail);
    // A step that is cut off is recorded with the harness that was running. Only the first one gets the agent's model.
    store.noteStep(specId, { harness: next, model: undefined });
  });
  const attempt = async(recorder: TraceRecorder, traceId: string | undefined): Promise<AgentOutcome> => {
    // The lines the agent writes in the activity log during its step end with the step's trace id.
    // What the column step has saved so far, for the message of a failure that comes later.
    const changes = context.changes ?? [];
    const metered = { ...context, changes, llm: meteredLlm(context, specId, run.runId, agent, chain, usage, { recorder, prompt }, progress), trace: recorder, traceId, progress };
    try {
      // Once per run; nothing deeper checks again.
      chain.ready();
      // Read before the step does anything: when GitHub cannot say what was sent, the step fails here.
      if (!job) await context.mail?.();
      let outcome: AgentOutcome;
      if (job) outcome = await judge(metered, spec, column, job, inner, agent);
      else if (agent.tools.includes('edit')) outcome = await changeRepository(metered, spec, column, agent, inner);
      else if (agent.tools.includes('review')) outcome = await reviewPullRequest(metered, spec, column, agent, inner);
      else outcome = await rewriteSpec(metered, spec, column, agent, inner);
      if (timeStop) return stopSpec(context, spec, timeStop, run.runId);
      // A clean run ends the streak of failed attempts.
      if (outcome.ok && outcome.denied.length === 0) store.addUsage(specId, {}, { attempts: 0 });
      return outcome;
    } catch (error) {
      if (timeStop) return stopSpec(context, spec, timeStop, run.runId);
      if (error instanceof BudgetStop) {
        if (error.scope === 'spec') return stopSpec(context, spec, error.limit, run.runId);
        logStep(context, agent.name, `stopped on "${spec.title}": ${error.message}`, traceId);
        return { ...failed(error.message), budget: { scope: 'run', limit: error.limit } };
      }
      // A step stopped on purpose, a lost claim and a failure of GitHub keep their own words.
      if (run.signal?.aborted || context.lost?.() || isGitHubError(error)) {
        logStep(context, agent.name, `failed on "${spec.title}": ${errorMessage(error)}`, traceId);
        context.dashboard.status(`⚠ ${agent.name} failed: ${errorMessage(error)}`);
        return failed(`${agent.name} failed: ${errorMessage(error)}`);
      }
      const changed = changedBy(changes);
      const known = error instanceof Refusal ? refusalError(error, changed) : error;
      // An error that carries its message keeps it; what it says was changed is brought up to what the step saved.
      const message = !(known instanceof FailureError) ? modelFailure(changed, error) : changes.length > 0 ? withChanged(known.failure, changed) : known.failure;
      const activity = { log: (name: string, text: string) => logStep(context, name, `failed on "${spec.title}": ${text}`, traceId) };
      reportFailure(activity, agent.name, message, known instanceof FailureError ? known.detail : error);
      context.dashboard.status(`⚠ ${message.text}`);
      return { ...failed(message.text), publicFailure: true };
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
      // A critic's step names the column it criticizes in `column`.
      role: job ? 'critic' : undefined,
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
        const critique = outcome.critique;
        recorder.end({
          output: reason ? `${label}: ${reason}` : (line ?? label),
          outcome: label,
          ...(critique ? { metadata: stepMetadata({ verdict: critique.verdict, findings: critique.findings.length }) } : {}),
          ...(level ? { level, error: statusMessage } : {}),
        });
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
    ledgerStep(context, { spec, column: column.id, agent, run, attempt: attemptNumber, started, ended: Date.now(), ...describeOutcome(result), ran: chain, usage, traceId: stepTraceId, critique: result.critique });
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
  /** The harnesses the step tried; without it, the step never ran and the agent's first one is recorded. */
  ran?: HarnessChain;
  usage?: UsageSum;
  traceId?: string;
  /** Set for the step of a critic that answered. A critic whose step failed has none, and its line has no verdict. */
  critique?: Critique;
}

/** Writes the step's line in the ledger, with what its record counted; the store never throws on a failed write. */
function ledgerStep(context: Context, step: LedgerStep): void {
  const open = context.store.closeStep(step.spec.id);
  context.store.appendStep({
    ...stepLine(step),
    id: open?.id ?? randomUUID(),
    used: open?.used ?? { modelRuns: 0, attempts: 0, seconds: 0 },
    ...(open?.clean ? { clean: true as const } : {}),
    ...(open?.stopped ? { stopped: open.stopped } : {}),
  });
}

function stepLine(step: LedgerStep): StepEntry {
  const { spec, agent } = step;
  const reason = step.outcome === 'done' || step.outcome === 'approved' || step.outcome === 'merged' ? undefined : step.reason;
  return {
    kind: 'step',
    outbox: true,
    time: new Date(step.started).toISOString(),
    ended: new Date(step.ended).toISOString(),
    seconds: roundSeconds(step.ended - step.started),
    spec: spec.id,
    ...(spec.issue !== undefined ? { issue: spec.issue } : {}),
    title: spec.title,
    column: step.column,
    agent: agent.name,
    harness: step.ran?.current ?? agent.harness ?? DEFAULT_HARNESS,
    ...(agent.model && (step.ran?.first ?? true) ? { model: agent.model } : {}),
    ...(step.run.runId ? { run: step.run.runId } : {}),
    attempt: step.attempt,
    outcome: step.outcome,
    ...(reason ? { reason: cutReason(reason) } : {}),
    ...(step.usage ?? new UsageSum()).result(),
    ...(step.traceId ? { traceId: step.traceId } : {}),
    ...(agent.tools.includes('edit') ? { branch: branchName(spec) } : {}),
    ...(step.critique ? { role: 'critic' as const, verdict: step.critique.verdict, findings: step.critique.findings.length } : {}),
  };
}

/** Reads the new step comments before a budget check; when GitHub cannot be reached, the cached and local records count. */
export async function readUsage(context: Context, specId: string): Promise<void> {
  // A spec without an issue has no records anywhere else.
  if (context.github && context.store.getSpec(specId)?.issue !== undefined) await refreshSteps(context.store, context.github);
}

/** The outcome of a step for its trace, in the one vocabulary; `reason` is set for a step that failed or that a budget stopped. */
function describeOutcome(outcome: AgentOutcome): { outcome: Outcome; reason?: string } {
  // A public failure message is kept whole, so that it reads the same wherever it is shown.
  const reason = outcome.publicFailure ? cutReason(outcome.reason!) : cutText(outcome.reason ?? 'the agent could not finish', 300);
  if (!outcome.ok && outcome.budget) return { outcome: 'budget-stopped', reason };
  if (!outcome.ok) return { outcome: 'failed', reason };
  if (outcome.merged) return { outcome: 'merged' };
  if (outcome.verdict === 'approve') return { outcome: 'approved' };
  if (outcome.verdict === 'reject') return { outcome: 'rejected' };
  if (outcome.ask) return { outcome: 'human-needed' };
  return { outcome: 'done' };
}

/** The model, checked against the budgets and counted before every call. Check and count are one step, so two agents never pass a limit together. */
function meteredLlm(
  context: Context,
  specId: string,
  runId: string | undefined,
  agent: AgentDef,
  chain: HarnessChain,
  usage: UsageSum,
  observe?: { recorder: TraceRecorder; prompt?: unknown },
  progress?: (phase: StepPhase, detail?: string) => void,
): Llm {
  const { store, llm: base } = context;
  // The harness in use and the agent's model travel with each request; Claude Code without a model sends nothing extra.
  // The model is only for the first harness of the list: model names differ between harnesses.
  const own = (): { harness?: string; model?: string } => ({
    ...(chain.current !== DEFAULT_HARNESS ? { harness: chain.current } : {}),
    ...(agent.model && chain.first ? { model: agent.model } : {}),
  });
  // Only an agent granted `traces` on a harness that offers it gets the Langfuse tools; every other agent's request is as before.
  const traces = (): boolean => agent.tools.includes('traces') && toolUnavailable(chain.current, 'traces') === undefined;
  // Every model call of the step is the phase `call-model`; the tool loop of the API reports its requests and tool calls as its detail.
  const modelProgress = (detail?: string): void => progress?.('call-model', detail);
  const llm: Llm = {
    name: base.name,
    json: (request) => {
      modelProgress();
      return chain.call(() => base.json({ ...own(), ...request }));
    },
    work: (request) => {
      modelProgress();
      // A later harness works in the same checkout, as the one before left it.
      return chain.call(() => base.work({ ...own(), ...request, onProgress: modelProgress, ...(traces() ? { traceTools: createTraceTools(context.reader, traceRepo(context), observe?.recorder) } : {}) }));
    },
  };
  // Every model call of the step is a `call-model` generation below the step's observation when it is observed;
  // what the harness reports is added to the step's sums in every case.
  const observed = async <R extends LlmRequest, T>(request: R, call: (request: R) => Promise<T>, answerOf: (result: T) => unknown): Promise<T> => {
    const generation = observe?.recorder.generation({ input: messagesOf(request), model: request.model ?? own().model, prompt: observe.prompt });
    let meta: LlmMeta = {};
    try {
      const result = await call({ ...request, onMeta: (reported) => (meta = reported) });
      generation?.end({ output: answerOf(result), ...meta, model: meta.model ?? request.model ?? own().model });
      return result;
    } catch (error) {
      generation?.end({ error: errorMessage(error) });
      throw error;
    } finally {
      usage.add(meta);
      store.noteStep(specId, usage.result());
    }
  };
  const count = async <T>(call: () => Promise<T>): Promise<T> => {
    await readUsage(context, specId);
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
    const result = await call();
    // Every result of a step is written after a model call: the claim is checked again in between.
    await context.holding?.();
    return result;
  };
  return {
    name: llm.name,
    json: (request) => count(() => observed(request, (r) => llm.json(r), (answer) => answer)),
    work: (request) => count(() => observed(request, (r) => llm.work(r), (result) => result.answer)),
  };
}

/** Stops the spec because a limit was reached: it waits for a person, and the log and the issue name the limit. */
async function stopSpec(context: Context, spec: Spec, limit: string, runId?: string): Promise<AgentOutcome> {
  const { store } = context;
  const reason = `budget reached, ${limit}`;
  if (context.holding && (await claimLost(context))) return { ...failed(reason), budget: { scope: 'spec', limit } };
  store.addUsage(spec.id, {}, { stoppedBy: limit, run: runId });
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
