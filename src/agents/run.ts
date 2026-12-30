// The autonomous run: one loop that picks the next spec, moves its card through the
// columns and lets each column's agent work, until the board is done, a limit is
// reached or somebody stops it. One run at a time; the record of every run is kept
// in `.agent-mut/runs/`, and its steps go to the activity log and to each spec's issue.

import { hostname } from 'node:os';
import { HeldError } from '../bus/bus.ts';
import type { Bus, Delegation } from '../bus/bus.ts';
import { BudgetStop, runLimitReached, specLimitReached } from '../core/budget.ts';
import { FailureError, alsoBecause, changedBy, delegatedStopped, logDetail, modelFailure, modelUnavailable, refusalError, refusedRequest, reportFailure, unexpectedFailure } from '../core/failures.ts';
import type { Changed, Failure } from '../core/failures.ts';
import { effectiveBudgets, isActiveColumn, previousActiveColumn, sessionWait, switchedOffRefusal } from '../core/flow.ts';
import type { Critique } from '../core/critic.ts';
import type { HumanQuestion } from '../core/questions.ts';
import { PlainRefusal, Refusal, UnsettledRefusal } from '../core/refusal.ts';
import { CLAIM_HOURS, claimActivity, dependencyCycles, isStale, nextSpec, skipReason, waitingFor } from '../core/select.ts';
import type { Selection } from '../core/select.ts';
import type { RunLimits, RunRecord, RunSkip, Spec, Store } from '../core/store.ts';
import { githubFailure, githubRefused } from '../github/failure.ts';
import { isGitHubError } from '../github/gh.ts';
import { OUTBOX_BUSY, flushOutbox } from '../github/outbox.ts';
import { processAlive } from '../github/run-issue.ts';
import type { TraceRecorder } from '../langfuse.ts';
import { RUN_STEP, runTrace, seedTraceId, stepMetadata } from '../trace-step.ts';
import type { Outcome, RunDecision } from '../trace-step.ts';
import { claimsSeen, leaseOn } from './eligibility.ts';
import { NoHarnessError } from './harness.ts';
import { followStep } from './pipeline.ts';
import { branchLastCommit, branchName, pruneStaleWorktrees } from './repo.ts';
import type { Context } from './runtime.ts';
import { langfuseOf } from './runtime.ts';
import { runReportData } from './run-report.ts';
import { doTask, openRunTasks } from './run-tasks.ts';
import { readUsage } from './steps/column.ts';
import { recordStep, signedInLogin } from './step-trace.ts';

export const DEFAULT_LIMITS: RunLimits = { maxSpecs: 10, maxRounds: 3, maxParallelBuilds: 1 };

/** What a column agent gets besides the spec. */
export interface AgentRun {
  /** Stops the agent: the call fails, and nothing it started is published. */
  signal?: AbortSignal;
  /** Work from the default branch as it is on GitHub, not from the user's checkout. */
  fromDefault?: boolean;
  /** What a reviewer asked to change. It is data written from untrusted text. */
  feedback?: string;
  /** The run that asked for the work, so that its model runs are counted against the run budget. */
  runId?: string;
}

/** What a column agent did, as far as the run needs to know. */
export interface AgentOutcome {
  ok: boolean;
  /** Why the agent could not finish; set when `ok` is false or an approved pull request was not merged. */
  reason?: string;
  /** Set when `reason` is a public failure message that is in the Activity log already: it is not cut or logged again. */
  publicFailure?: boolean;
  /** The question for a person, when the agent judged that one is needed. */
  ask?: string;
  /** The questions behind `ask`, already sanitized. Without them `ask` becomes one free-text question. */
  questions?: HumanQuestion[];
  /** A reviewing agent's answer, and the review text. */
  verdict?: 'approve' | 'reject';
  review?: string;
  merged?: boolean;
  /** What the step produced, for the critics of its column: the spec text, the diff and pull request description, or the review. */
  output?: string;
  /** A critic's answer; set only by a critic step. */
  critique?: Critique;
  /** An approved pull request that GitHub could not merge: the base branch is merged in again and it is reviewed again. */
  stale?: boolean;
  /** The agent's rewrite of the text was not applied, because the spec was marked "conflict" meanwhile. */
  discarded?: boolean;
  /** Another session holds the spec: the step did not start, or lost its claim. The spec is left alone, not parked. */
  held?: boolean;
  /** Set with `held` when the files of the plan are leased by another session. */
  leased?: boolean;
  /** The agent or its column is switched off, so it was not started: nothing failed, and the card stays where it is. */
  off?: boolean;
  /** The output of a failed check, when the worker is to fix it itself: answered like a critic that asks for changes. */
  checkFailed?: string;
  /** Set when a budget stopped the agent: the scope and the limit reached, e.g. "spec: attempts 3/3". */
  budget?: { scope: 'spec' | 'run'; limit: string };
  denied: string[];
  /** What agent-mut ran for the agent, e.g. `git push`. */
  commands: string[];
}

export type Execute = (specId: string, run: AgentRun) => Promise<AgentOutcome>;

const now = (): string => new Date().toISOString();

/** What was changed when GitHub failed: without a recorded change, nothing is known when GitHub did not answer. */
const changedOnGitHub = (error: unknown, changes: readonly string[]): Changed =>
  changes.length > 0 ? { outcome: 'done', changes } : { outcome: githubRefused(error) ? 'nothing' : 'unknown' };

/**
 * The public message (docs/errors.md) of an error that a run caught; the raw error goes to the server log only.
 * `changes` are what was changed before it, `otherwise` what is known without them, for an error that is not GitHub's.
 */
function runFailure(error: unknown, { changes = [], otherwise = { outcome: 'unknown' } }: { changes?: string[]; otherwise?: Changed } = {}): Failure {
  logDetail('run', error instanceof FailureError ? (error.detail ?? error.message) : error);
  if (error instanceof FailureError) return error.failure;
  const changed: Changed = changes.length > 0 ? { outcome: 'done', changes } : otherwise;
  if (error instanceof Refusal) return refusalError(error, changed).failure;
  // A refusal of the bus, such as a lost claim: its own sentence says why.
  if (error instanceof PlainRefusal) {
    const reason = `${error.message.charAt(0).toUpperCase()}${error.message.slice(1).replace(/\.?$/, '.')}`;
    return refusedRequest(error instanceof UnsettledRefusal ? { outcome: 'unknown' } : changed, { reason });
  }
  if (error instanceof NoHarnessError) return modelUnavailable(changed, error.reason);
  if (isGitHubError(error)) return githubFailure(error, changedOnGitHub(error, changes));
  return modelFailure(changed, error);
}

/** A bounded whole number from untrusted input, or the fallback. */
export function limitFrom(value: unknown, fallback: number, max: number): number {
  const number = typeof value === 'string' ? Number(value) : value;
  return typeof number === 'number' && Number.isInteger(number) && number >= 1 ? Math.min(number, max) : fallback;
}

/** One line for each run that is open on GitHub and is not one of this workspace. */
const activeElsewhere = (store: Store): string[] =>
  store.remoteRuns().map((run) => `a run is active on ${run.host}, started ${run.startedAt.slice(0, 19).replace('T', ' ')} UTC (#${run.issue})`);

/**
 * The run as text for the status line and the command line; `steps` is how many of the last steps to show, `none` what
 * to say without a run.
 */
export function describeRun(run: RunRecord | undefined, store: Store, steps = 0, none = 'No run yet. Start one to let the agents work through the board.'): string {
  const others = activeElsewhere(store);
  if (!run) return [none, ...others].join(' · ');
  const title = (id: string | undefined): string => (id ? `"${store.getSpec(id)?.title ?? id}"` : '');
  const state =
    run.status === 'running'
      ? `running${run.current ? ` on ${title(run.current)}` : ''}`
      : `${run.status}: ${run.stopReason ?? 'no reason recorded'}`;
  const budget = effectiveBudgets(store.flow).run;
  const used = `model runs ${run.use.modelRuns ?? 0}/${budget.modelRuns}, time ${(run.use.seconds / 3600).toFixed(1)}/${budget.hours} h`;
  const head = `Run ${run.id} ${state} · ${run.specs.length}/${run.limits.maxSpecs} specs · ${run.use.agentRuns} agent runs · ${run.use.seconds}s · budget ${used}`;
  const last = run.steps.slice(-steps).map((step) => `  ${step.time.slice(11, 19)} ${step.message}`);
  return [[head, ...others].join(' · '), ...(steps > 0 ? last : [])].join('\n');
}

export class RunController {
  private readonly context: Context;
  private readonly execute: Execute;
  private active: { id: string; abort: AbortController; done: Promise<void> } | undefined;
  /** The run limit that stopped the run in progress, e.g. "run: model runs 200/200". */
  private budgetReason: string | undefined;
  /** Ends when the non-Build agent that holds the turn is done. */
  private turn: Promise<void> = Promise.resolve();
  private pruned = false;
  /** The current time in ms; tests replace it to move past the 24 hours of a claim. */
  private readonly clock: () => number;
  /** The signed-in login, asked once per run. */
  private login: Promise<string> | undefined;
  /** The trace of the run in progress, when Langfuse is on: its decisions are events below it. */
  private recorder: TraceRecorder | undefined;
  /** Why the run in progress failed, when it did. */
  private failure: string | undefined;

  constructor(context: Context, execute: Execute, clock: () => number = Date.now) {
    this.context = context;
    this.execute = execute;
    this.clock = clock;
  }

  get running(): boolean {
    return this.active !== undefined;
  }

  /** The run in progress, or the last one. */
  get current(): RunRecord | undefined {
    const { store } = this.context;
    return (this.active && store.getRun(this.active.id)) || store.runs().at(-1);
  }

  /** Resolves when the run in progress has ended (at once when there is none). */
  async idle(): Promise<void> {
    await this.active?.done;
  }

  /** Starts a run in the background. Only one run goes at a time. */
  start(limits: Partial<RunLimits> = {}): RunRecord {
    const { store } = this.context;
    if (this.active) throw new Refusal(`Run ${this.active.id} is still going. Stop it first.`, { reason: 'A run is still going. Stop it first.' });
    // A record that says "running" but belongs to no live run was cut off when agent-mut closed.
    for (const loaded of store.runs().filter((r) => r.status === 'running')) {
      // Another process of this host may run it, or have ended it since this one read it.
      const old = store.readRun(loaded.id) ?? loaded;
      const elsewhere = old.host === hostname() && old.pid !== process.pid && processAlive(old.pid ?? 0);
      if (old.status !== 'running' || elsewhere) continue;
      const interrupted = old.outbox ? { interrupted: true as const } : {};
      store.saveRun({ ...old, ...interrupted, status: 'stopped', endedAt: now(), current: undefined, stopReason: 'agent-mut was closed while the run was going' });
    }
    const base = `r${Date.now().toString(36)}`;
    let id = base;
    for (let n = 2; store.getRun(id); n++) id = `${base}-${n}`;
    const record: RunRecord = {
      id,
      status: 'running',
      startedAt: now(),
      limits: {
        maxSpecs: limits.maxSpecs ?? DEFAULT_LIMITS.maxSpecs,
        maxRounds: limits.maxRounds ?? DEFAULT_LIMITS.maxRounds,
        maxParallelBuilds: limitFrom(limits.maxParallelBuilds, DEFAULT_LIMITS.maxParallelBuilds, 16),
      },
      specs: [],
      steps: [],
      use: { agentRuns: 0, seconds: 0, modelRuns: 0 },
      outbox: true,
      host: hostname(),
      pid: process.pid,
    };
    store.saveRun(record);
    this.step(record.id, `started (at most ${record.limits.maxSpecs} specs, ${record.limits.maxRounds} rounds each, ${record.limits.maxParallelBuilds} at a time)`);
    const abort = new AbortController();
    // Set before the loop starts, so that the loop can already stop the run.
    const active = { id: record.id, abort, done: Promise.resolve() };
    this.active = active;
    this.budgetReason = undefined;
    this.login = undefined;
    // The time budget is checked on a timer too, so that it also stops an agent that is in the middle of its work.
    const timer = setInterval(() => this.enforce(record.id), 1000);
    this.failure = undefined;
    const work = (): Promise<void> =>
      this.loop(record.id, abort.signal).catch((error) => {
        // `finish` writes the one Activity line, after the run's id.
        this.failure = runFailure(error).text;
        this.finish(record.id, 'finished', this.failure, Date.parse(record.startedAt));
      });
    // With GitHub, the run's issue is opened before the work and closed after it.
    const published = async (): Promise<void> => {
      await this.publish(true);
      await this.traced(record, work);
      await this.publish(false);
    };
    active.done = (this.context.github ? published() : this.traced(record, work))
      .finally(() => {
        clearInterval(timer);
        this.active = undefined;
      });
    return store.getRun(record.id)!;
  }

  /** Stops the run: ends the working agent, discards what it did not publish and puts the card where it really is. */
  async stop(): Promise<boolean> {
    if (!this.active) return false;
    // Asked once in the log, also when a signal and `run stop` both ask.
    if (!this.active.abort.signal.aborted) this.step(this.active.id, 'stop requested');
    this.active.abort.abort();
    await this.active.done;
    return true;
  }

  // The issue of the run

  /** Posts the run records as issues. A failure never stops the run: the record stays and is posted later. */
  private async publish(closeDead: boolean): Promise<void> {
    const { store, github } = this.context;
    const { problem, error, posted } = await flushOutbox(store, github!, { closeDead });
    if (!problem) return;
    // The outbox writes as it goes, and run issues are not counted: a refusal does not say that nothing changed.
    const changed: Changed = posted > 0 ? changedBy([`posted ${posted} step record${posted === 1 ? '' : 's'} on GitHub`]) : { outcome: 'unknown' };
    // An error of this machine, such as of a file, is no failure of GitHub.
    const failure =
      problem === OUTBOX_BUSY
        ? refusedRequest({ outcome: 'nothing' }, { reason: 'Another process is posting steps.' })
        : isGitHubError(error)
          ? githubFailure(error, changed)
          : unexpectedFailure(changed);
    reportFailure(store, 'run', alsoBecause(failure, 'The run is not recorded on GitHub yet and is tried again at the next sync.'), error ?? problem);
  }

  // The trace of the run

  /**
   * Runs `work` inside the run's own trace, `autonomous-run` in the session `run:<run id>`, which stays open for the
   * whole run and is ended in `finally` with the run's outcome. Without Langfuse `work` runs as it is.
   */
  private async traced(record: RunRecord, work: () => Promise<void>): Promise<void> {
    const langfuse = langfuseOf(this.context);
    if (!langfuse.enabled) return work();
    const login = await signedInLogin(this.context);
    const trace = runTrace(record.id, login);
    await langfuse.trace(
      { name: RUN_STEP, type: 'span', traceId: seedTraceId(trace.seed), sessionId: trace.sessionId, userId: login, tags: trace.tags, input: { limits: record.limits }, metadata: trace.metadata },
      async (recorder) => {
        this.recorder = recorder;
        try {
          await work();
        } finally {
          this.recorder = undefined;
          const outcome: Outcome = this.failure ? 'failed' : this.budgetReason ? 'budget-stopped' : 'done';
          const reason = this.failure ?? this.context.store.getRun(record.id)?.stopReason;
          recorder.end({ output: reason, outcome, ...(this.failure ? { level: 'ERROR' as const, error: this.failure } : {}) });
        }
      },
    );
  }

  /** Records a decision of the run as an event of its trace, with the spec in the metadata. */
  private decide(name: RunDecision, spec: Spec | undefined, fields: Record<string, string | undefined> = {}): void {
    this.recorder?.event(name, { metadata: stepMetadata({ card: spec?.id, issue: spec?.issue, ...fields }) });
  }

  /** Records, once per spec and reason, why the run leaves a spec alone that is not done. */
  private noteSkips(runId: string, selection: Selection, noted: Set<string>): void {
    for (const spec of selection.specs) {
      const reason = selection.skip?.has(spec.id) ? undefined : skipReason(spec, selection);
      if (!reason || noted.has(`${spec.id}:${reason}`)) continue;
      noted.add(`${spec.id}:${reason}`);
      this.skip(runId, spec, reason, reason === 'dependency' ? waitingFor(spec, selection.specs, selection.flow) : undefined);
    }
  }

  /** Keeps in the run record why the run left a spec alone (one entry per spec, the newest reason), and records the decision in the trace. */
  private skip(runId: string, spec: Spec, reason: RunSkip['reason'], waitsFor?: string[]): void {
    const { store } = this.context;
    const run = store.getRun(runId);
    if (run) {
      const entry: RunSkip = { spec: spec.id, ...(spec.issue !== undefined ? { issue: spec.issue } : {}), reason, ...(waitsFor && waitsFor.length > 0 ? { waitsFor } : {}) };
      store.saveRun({ ...run, skipped: [...(run.skipped ?? []).filter((s) => s.spec !== spec.id), entry] });
    }
    this.decide('skip-spec', spec, { reason });
  }

  // The loop

  private async loop(runId: string, signal: AbortSignal): Promise<void> {
    const { store } = this.context;
    const started = Date.now();
    const handled = new Set<string>();
    // The skips already recorded in the run's trace, as `<spec id>:<reason>`.
    const skipped = new Set<string>();
    // The delegated tasks this run picked up or left: none is tried twice.
    const tried = new Set<string>();
    let reason = '';
    let status: RunRecord['status'] = 'finished';
    // The specs being worked on right now, at most `maxParallelBuilds` of them. Each has a worktree of its own.
    const inflight = new Map<string, Promise<void>>();
    // Worktrees that an earlier, crashed run left behind are removed, once per process and never those of specs that an agent is working on.
    if (!this.pruned) {
      this.pruned = true;
      await pruneStaleWorktrees(store.projectDir, store.running).catch(() => []);
    }
    for (;;) {
      this.enforce(runId);
      if (signal.aborted) break;
      const run = store.getRun(runId)!;
      const parallel = run.limits.maxParallelBuilds ?? 1;
      if (inflight.size >= parallel) {
        await Promise.race(inflight.values());
        continue;
      }
      // Tasks delegated to an agent come first: they move no card.
      if (this.context.bus && (await this.pickTask(runId, signal, tried, inflight))) continue;
      const specs = store.specs();
      const inConflict = specs.filter((spec) => spec.theirs).map((spec) => spec.id);
      // Said once in the run for each such spec, so the report shows why it was left alone.
      for (const id of inConflict) {
        if (handled.has(id) || skipped.has(`${id}:conflict`)) continue;
        skipped.add(`${id}:conflict`);
        this.step(runId, 'is in conflict with its issue; left alone', id);
      }
      // A card of an external agent is not the run's to work on; it is neither claimed nor counted.
      const waiting = specs.filter((spec) => store.externalAgent(spec.column)).map((spec) => spec.id);
      for (const id of waiting) {
        const spec = specs.find((one) => one.id === id)!;
        if (handled.has(id) || skipped.has(`${id}:worker`) || spec.humanNeeded !== undefined || spec.theirs) continue;
        skipped.add(`${id}:worker`);
        this.step(runId, 'is waiting for a worker; left alone', id);
      }
      // A card in a session column is left to a session in the same way. It is read from the flow as it is now.
      const forSession = specs.filter((spec) => store.sessionColumn(spec.column) && !store.flow.columns.find((c) => c.id === spec.column)!.closes);
      for (const spec of forSession) {
        if (handled.has(spec.id) || skipped.has(`${spec.id}:session`) || spec.humanNeeded !== undefined || spec.theirs) continue;
        skipped.add(`${spec.id}:session`);
        this.step(runId, sessionWait(store.flow.columns.find((c) => c.id === spec.column)!.title), spec.id);
      }
      const selection: Selection = { flow: store.flow, specs, skip: new Set([...handled, ...store.running, ...inflight.keys(), ...inConflict, ...waiting, ...forSession.map((spec) => spec.id)]), ...(await this.claimsSeen(specs)) };
      const next = nextSpec(selection);
      this.noteSkips(runId, selection, skipped);
      if (!next) {
        // Something that is working may unblock a dependent spec when it ends.
        if (inflight.size > 0) {
          await Promise.race(inflight.values());
          continue;
        }
        break;
      }
      // The spec is claimed before anything else is done for it; a spec that is given back or cannot be claimed is left alone.
      const overLimit = !run.specs.includes(next.id) && run.specs.length >= run.limits.maxSpecs;
      if (!overLimit && !(await this.claim(runId, next))) {
        handled.add(next.id);
        continue;
      }
      if (!run.specs.includes(next.id)) {
        if (run.specs.length >= run.limits.maxSpecs) {
          reason = `the limit of ${run.limits.maxSpecs} specs per run was reached`;
          break;
        }
        // The record is read again: the skips and steps noted since `run` was read stay in it.
        store.saveRun({ ...store.getRun(runId)!, specs: [...run.specs, next.id] });
      }
      handled.add(next.id);
      store.saveRun({ ...store.getRun(runId)!, current: next.id });
      this.step(runId, `picked "${next.title}"`, next.id);
      this.decide('pick-spec', next, { column: next.column });
      // A failure ends the work on this spec only; the others go on.
      const working = this.work(runId, next.id, signal)
        .catch((error) => this.park(runId, next.id, runFailure(error).text))
        .finally(async () => {
          // A claim that no step released, as when the spec was moved on without one.
          if (this.context.bus) await this.release(runId, next.id);
          inflight.delete(next.id);
        });
      inflight.set(next.id, working);
    }
    await Promise.all(inflight.values());
    if (signal.aborted) {
      status = 'stopped';
      reason = this.budgetReason ? `a budget was reached, ${this.budgetReason}` : 'stopped by a person';
    } else if (!reason) {
      const left = store.specs().filter((spec) => !store.flow.columns.find((c) => c.id === spec.column)?.closes).length;
      const cycles = dependencyCycles(store.specs().filter((spec) => !store.flow.columns.find((c) => c.id === spec.column)?.closes));
      const cycle = cycles.length > 0 ? `; specs that wait for each other are never started: ${cycles.map((ids) => ids.join(' → ')).join(', ')}` : '';
      reason = left === 0 ? 'the board is done' : `no spec is left that a run may start: ${left} not done (waiting for a person, a worker, a dependency or room in a column)${cycle}`;
    }
    this.finish(runId, status, reason, started);
  }

  /** Starts the next delegated task for an agent of this workspace; false when there is none. */
  private async pickTask(runId: string, signal: AbortSignal, tried: Set<string>, inflight: Map<string, Promise<void>>): Promise<boolean> {
    const { store } = this.context;
    let task: Delegation | undefined;
    try {
      task = (await openRunTasks(this.context)).find((candidate) => !tried.has(candidate.id));
      if (!task || signal.aborted) return false;
      tried.add(task.id);
    } catch (error) {
      // Only a read: nothing was changed, unless GitHub did not answer (docs/errors.md).
      const failure = runFailure(error, { otherwise: { outcome: 'nothing' } });
      reportFailure(store, 'run', failure);
      return false;
    }
    const key = `task:${task.id}`;
    inflight.set(key, this.task(runId, task, signal).finally(() => void inflight.delete(key)));
    return true;
  }

  /** Has the agent of a delegated task answer it, in the turn of the agents that do not build. */
  private async task(runId: string, task: Delegation, signal: AbortSignal): Promise<void> {
    const { store } = this.context;
    const specId = task.spec === undefined ? undefined : store.specByIssue(task.spec)?.id;
    const release = await this.takeTurn();
    try {
      // The budget of the spec is checked in the turn: a task that ran before this one has recorded its model run.
      if (specId) await readUsage(this.context, specId);
      this.enforce(runId);
      if (signal.aborted) return;
      const spent = specId && specLimitReached(store.usage(specId), effectiveBudgets(store.flow).spec, 'modelRun');
      if (spent) return this.step(runId, `left the delegated task ${task.id}: budget reached, ${spent}`, specId);
      const starting = (): void => {
        const run = store.getRun(runId)!;
        const reached = runLimitReached(run.use, (Date.now() - Date.parse(run.startedAt)) / 1000, effectiveBudgets(store.flow).run);
        if (reached) {
          this.stopForBudget(runId, reached);
          throw new Error(`budget reached, ${reached}`);
        }
        store.saveRun({ ...run, use: { ...run.use, agentRuns: run.use.agentRuns + 1, modelRuns: (run.use.modelRuns ?? 0) + 1 } });
        this.step(runId, `${task.toAgent} works on the delegated task ${task.id}`, specId);
      };
      const sent = await doTask(this.context, task, { signal, runId, starting, budgetReached: () => this.budgetReason });
      const why = task.toAgent && store.getAgent(task.toAgent)?.active === false ? `the agent "${task.toAgent}" is switched off` : 'another worker has it or it is done';
      this.step(runId, sent ? `sent the result of the delegated task ${task.id} to ${sent.to}` : `left the delegated task ${task.id}: ${why}`, specId);
    } catch (error) {
      // A stop on purpose keeps its own words (docs/errors.md).
      if (error instanceof BudgetStop) this.step(runId, `the delegated task ${task.id} failed and can be taken again: ${error.message}`, specId);
      else if (signal.aborted) {
        logDetail('run', error instanceof FailureError ? (error.detail ?? error.message) : error);
        // The same text as the step record holds.
        this.step(runId, (error instanceof FailureError ? error.failure : delegatedStopped()).text, specId);
      } else this.step(runId, runFailure(error).text, specId);
    } finally {
      release();
    }
  }

  /** Takes one spec through the columns until it is done, parked or waiting. */
  private async work(runId: string, specId: string, signal: AbortSignal): Promise<void> {
    const { store } = this.context;
    let rounds = 0;
    let feedback: string | undefined;
    // The column's step is to be done again, such as a review whose pull request could not be merged.
    let again = false;
    // Where the card was before this run moved it, and where the run expects it to be.
    let origin: string | undefined;
    let expected: string | undefined;
    for (;;) {
      const spec = store.getSpec(specId);
      if (!spec) return;
      // The flow is read anew each time: a column may be switched off or on while the run goes.
      const column = store.flow.columns.find((c) => c.id === spec.column);
      if (!column) return;
      if (spec.humanNeeded !== undefined) return this.step(runId, 'marked "human needed" meanwhile; left alone', specId);
      if (expected !== undefined && spec.column !== expected) return this.step(runId, `was moved to ${column.title} by a person; left there`, specId);
      if (column.closes) return this.step(runId, `is in ${column.title}: done`, specId);
      if (spec.theirs) return this.step(runId, 'is in conflict with its issue; left alone', specId);
      // The run moved the card here: the claim is released when the work on the spec ends.
      if (store.externalAgent(column.id)) return this.step(runId, `is waiting for a worker in ${column.title}`, specId);
      if (store.sessionColumn(column.id)) return this.step(runId, sessionWait(column.title), specId);

      let outcome: AgentOutcome | undefined;
      // A switched-off column or agent counts as no agent, so the card goes on. A step that is owed to it is not passed over.
      const agent = column.agent ? store.getAgent(column.agent) : undefined;
      const columnOff = !isActiveColumn(store.flow, column);
      const agentOff = `stays in ${column.title}: the agent "${column.agent}" is switched off`;
      if ((columnOff || agent?.active === false) && (again || feedback !== undefined)) {
        return this.step(runId, columnOff ? `stays in ${column.title}: the column is switched off` : agentOff, specId);
      }
      if (column.agent && agent && agent.active !== false && !columnOff) {
        // The run budget is checked before every agent starts; a stop leaves the spec where it is.
        this.enforce(runId);
        if (signal.aborted) return this.rewind(runId, specId, expected, origin);
        const began = Date.now();
        const run = store.getRun(runId)!;
        store.saveRun({ ...run, use: { ...run.use, agentRuns: run.use.agentRuns + 1 } });
        this.step(runId, `${column.agent} works on "${spec.title}" in ${column.title}`, specId);
        // Only the Build column (id `build`) runs in parallel, whatever tools its agent has; the other stages take turns.
        const parallelStage = column.id === 'build';
        const release = parallelStage ? undefined : await this.takeTurn();
        // Switched off while this spec waited for its turn: the agent is not started and not counted.
        const agentSwitched = store.getAgent(column.agent)?.active === false;
        if (agentSwitched || switchedOffRefusal(store.flow, column.id) || store.sessionColumn(column.id)) {
          release?.();
          const latest = store.getRun(runId)!;
          store.saveRun({ ...latest, use: { ...latest.use, agentRuns: latest.use.agentRuns - 1 } });
          if (agentSwitched) return this.step(runId, agentOff, specId);
          // The column: the card is looked at again. It goes on as from a column without an agent, or waits for a session.
          continue;
        }
        try {
          outcome = await this.execute(specId, { signal, fromDefault: true, feedback, runId });
        } finally {
          release?.();
        }
        feedback = undefined;
        again = false;
        // A run limit reached inside the agent stops the whole run; the other specs are stopped too.
        if (outcome.budget?.scope === 'run') this.stopForBudget(runId, outcome.budget.limit);
        // Before anything else is written: another session holds the spec.
        if (outcome.held) {
          this.step(runId, `left alone: ${outcome.reason}`, specId);
          return this.skip(runId, spec, outcome.leased ? 'leased' : 'claimed');
        }
        if (signal.aborted) {
          // An agent that had finished by the time of the stop keeps its work; otherwise the card goes back.
          if (outcome.ok) return this.step(runId, `stopped after ${column.agent} finished; the spec stays in ${column.title}`, specId, outcome.commands, true);
          return this.rewind(runId, specId, expected, origin);
        }
        // Switched off before its step or its rework round could start.
        if (outcome.off) return this.step(runId, `stays in ${column.title}: ${outcome.reason}`, specId, outcome.commands);
        this.step(runId, `${column.agent} finished in ${Math.round((Date.now() - began) / 1000)}s`, specId, outcome.commands);
      }

      // The critics of the column have run inside the step.
      const result = await followStep(this.context, specId, { column, outcome, rounds, maxRounds: store.getRun(runId)!.limits.maxRounds, actor: 'run', run: runId });
      rounds = result.rounds;
      switch (result.kind) {
        case 'human':
          return this.parked(runId, specId, result.reason, outcome?.publicFailure);
        case 'moved':
          this.step(runId, `moved to ${result.to.title}`, specId, undefined, true);
          feedback = result.feedback;
          origin = column.id;
          expected = result.to.id;
          continue;
        case 'again':
          again = true;
          this.step(runId, result.message, specId, undefined, true);
          continue;
        case 'merged':
          expected = result.closing.id;
          continue;
        case 'stays':
          if (result.message) this.step(runId, result.message, specId, undefined, result.comment);
          return;
        case 'changes':
          // Only a step that answers a failed check with changes leads here; an agent of a run reruns inside its step.
          return;
      }
    }
  }

  /** Keeps the run's time figure current and stops the run when its budget is reached. */
  private enforce(runId: string): void {
    const { store } = this.context;
    const run = store.getRun(runId);
    if (!run || run.status !== 'running' || !this.active || this.active.id !== runId) return;
    const seconds = Math.round((Date.now() - Date.parse(run.startedAt)) / 1000);
    if (seconds !== run.use.seconds) store.saveRun({ ...run, use: { ...run.use, seconds } });
    const reached = runLimitReached(run.use, seconds, effectiveBudgets(store.flow).run);
    if (reached) this.stopForBudget(runId, reached);
  }

  /** Ends every agent of the run and says which limit did it; `finish` writes it to the log and to each issue. */
  private stopForBudget(runId: string, limit: string): void {
    if (this.budgetReason || !this.active) return;
    this.budgetReason = limit;
    this.step(runId, `stopping: the budget was reached, ${limit}`);
    this.decide('stop-run', undefined, { outcome: 'budget-stopped', reason: limit });
    this.active.abort.abort();
  }

  /** Waits until no other non-Build agent is working; the returned function ends the turn. */
  private async takeTurn(): Promise<() => void> {
    const before = this.turn;
    let release!: () => void;
    this.turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    await before;
    return release;
  }

  /** After a stop: the work of the column the card entered was not finished, so the card goes back. */
  private rewind(runId: string, specId: string, expected: string | undefined, origin: string | undefined): void {
    const { store } = this.context;
    const latest = store.getSpec(specId);
    const from = store.flow.columns.find((c) => c.id === origin);
    // A column that was switched off meanwhile takes no card: the card goes to the nearest active one before it.
    const target = from && (isActiveColumn(store.flow, from) ? from : previousActiveColumn(store.flow, from.id));
    if (latest && target && expected !== undefined && latest.column === expected && latest.humanNeeded === undefined && !latest.theirs) {
      store.saveSpec({ ...latest, column: target.id, dirty: true, updatedAt: now() });
      void recordStep(this.context, latest, 'move-card', {
        actor: 'run',
        run: runId,
        outcome: 'done',
        metadata: { to_column: target.id },
        log: { agent: 'spec', message: `moved "${latest.title}" back to ${target.title}` },
      });
      this.step(runId, `stopped before ${store.flow.columns.find((c) => c.id === expected)?.title ?? expected} was done; moved back to ${target.title}`, specId, undefined, true);
    } else {
      this.step(runId, 'stopped while the agent was working; its unpublished work was discarded', specId, undefined, true);
    }
  }

  /** Marks the spec "human needed" with the reason and goes on with the next spec. */
  private async park(runId: string, specId: string, reason: string): Promise<void> {
    this.context.store.setHumanNeeded(specId, reason);
    await this.parked(runId, specId, reason);
  }

  /**
   * Records that the spec is marked "human needed" and gives up its claim. A failure that is `logged` already is not
   * written to the Activity log a second time.
   */
  private async parked(runId: string, specId: string, reason: string, logged = false): Promise<void> {
    const mark = 'marked "human needed"';
    this.step(runId, `${mark}: ${reason}`, specId, undefined, true, logged ? mark : undefined);
    await this.release(runId, specId);
  }

  // Claims: a run claims a spec by assigning its issue to the signed-in user.

  private signedIn(): Promise<string> {
    const { github } = this.context;
    this.login ??= github!.currentLogin();
    // A failed question is asked again next time.
    this.login.catch(() => (this.login = undefined));
    return this.login;
  }

  /** What `nextSpec` needs to leave out specs that others claimed: the login, the time and the sign of life of each foreign claim. */
  private async claimsSeen(specs: Spec[]): Promise<Pick<Selection, 'login' | 'now' | 'activity'>> {
    const { github } = this.context;
    if (!github) return {};
    let login: string;
    try {
      login = await this.signedIn();
    } catch {
      // `claim` says why the spec is not worked on.
      return {};
    }
    const activity = await claimsSeen(this.context, specs, login);
    return { login, now: this.clock(), activity };
  }

  /**
   * Claims the spec for the signed-in user before an agent works on it. Returns false when
   * the spec must be left alone: somebody else holds it, it was given back after a race,
   * or GitHub could not be asked. Without a GitHub repository (or an issue) there is nothing to claim.
   */
  private async claim(runId: string, spec: Spec): Promise<boolean> {
    const { github, store, bus } = this.context;
    if (!github || spec.issue === undefined) return true;
    const issue = spec.issue;
    // What was written on GitHub so far, for the message of a failure.
    const changes: string[] = [];
    try {
      // A spec to be built whose files another session has leased is not claimed at all.
      const held = bus && (await leaseOn(store, bus, spec));
      if (held) {
        this.step(runId, `left alone: ${held.message}`, spec.id);
        this.skip(runId, spec, 'leased');
        return false;
      }
      // With claim markers on the spec, they alone decide.
      if (bus && (await bus.marked(issue))) return await this.busClaim(runId, spec, bus, issue);
      const login = await this.signedIn();
      const commit = await branchLastCommit(store.projectDir, branchName(spec));
      const before = await github.assignments(issue);
      const others = before.assignees.filter((a) => a.login !== login);
      const names = others.map((a) => a.login);
      if (others.length > 0 && !isStale(this.clock(), claimActivity(before, names), commit)) {
        this.step(runId, `left alone: ${names.join(', ')} has claimed it`, spec.id);
        this.skip(runId, spec, 'claimed');
        return false;
      }
      const taken = others.length > 0;
      for (const other of names) {
        await github.unassign(issue, other);
        changes.push(`removed ${other} from issue #${issue}`);
      }
      // With a bus, the claim marker is written first and the assignment follows it.
      if (!bus && !before.assignees.some((a) => a.login === login)) {
        await github.assign(issue, login);
        changes.push(`assigned issue #${issue} to ${login}`);
      }
      if (taken) {
        await github.comment(issue, `**agent-mut run ${runId}**: took over this spec from ${names.join(', ')}: no activity for ${CLAIM_HOURS} hours. It is now claimed by ${login}.`);
        this.step(runId, `took over the claim of ${names.join(', ')}: no activity for ${CLAIM_HOURS} hours`, spec.id);
      }

      if (bus) return await this.busClaim(runId, spec, bus, issue);

      // Another run may have assigned at the same time: the earliest assignment wins, a tie goes to the first login.
      const after = await github.assignments(issue);
      const mine = after.assignees.find((a) => a.login === login);
      const earlier = after.assignees.filter(
        (a) => a.login !== login && mine !== undefined && (a.assignedAt < mine.assignedAt || (a.assignedAt === mine.assignedAt && a.login < login)),
      );
      const holders = earlier.filter((a) => !isStale(this.clock(), claimActivity(after, [a.login]), commit)).map((a) => a.login);
      if (holders.length > 0) {
        await github.unassign(issue, login);
        this.setAssignees(spec.id, after.assignees.map((a) => a.login).filter((a) => a !== login));
        this.step(runId, `gave it back: ${holders.join(', ')} claimed it first`, spec.id);
        this.skip(runId, spec, 'claimed');
        return false;
      }
      this.setAssignees(spec.id, after.assignees.some((a) => a.login === login) ? after.assignees.map((a) => a.login) : [...after.assignees.map((a) => a.login), login]);
      if (!before.assignees.some((a) => a.login === login)) {
        this.step(runId, `claimed for ${login}`, spec.id);
        void recordStep(this.context, spec, 'claim-spec', { outcome: 'done', actor: 'run', run: runId });
      }
      return true;
    } catch (error) {
      this.step(runId, runFailure(error, { changes }).text, spec.id);
      return false;
    }
  }

  /** Claims through the bus. A spec that another session holds is noted as claimed and left alone. */
  private async busClaim(runId: string, spec: Spec, bus: Bus, issue: number): Promise<boolean> {
    try {
      if ((await bus.claim(issue)).created) bus.setStepClaim(issue, true);
    } catch (error) {
      if (!(error instanceof HeldError)) throw error;
      this.step(runId, `left alone: ${error.message}`, spec.id);
      this.skip(runId, spec, 'claimed');
      return false;
    }
    this.step(runId, 'claimed', spec.id);
    void recordStep(this.context, spec, 'claim-spec', { outcome: 'done', actor: 'run', run: runId });
    return true;
  }

  /** Gives up the claim of a spec that now waits for a person, so that anybody can answer. */
  private async release(runId: string, specId: string): Promise<void> {
    const { github, bus } = this.context;
    const spec = this.context.store.getSpec(specId);
    if (!github || !spec || spec.issue === undefined) return;
    try {
      if (bus) {
        // Only what the run or its steps claimed: a claim from a move by hand stays.
        if (!bus.isStepClaim(spec.issue) || !(await bus.release(spec.issue))) return;
        this.step(runId, 'released the claim', specId);
        void recordStep(this.context, spec, 'release-spec', { outcome: 'done', actor: 'run', run: runId });
        return;
      }
      const login = await this.signedIn();
      if (!(spec.assignees ?? []).includes(login)) return;
      await github.unassign(spec.issue, login);
      this.setAssignees(specId, (spec.assignees ?? []).filter((a) => a !== login));
      this.step(runId, 'released the claim: a person can take over', specId);
      void recordStep(this.context, spec, 'release-spec', { outcome: 'done', actor: 'run', run: runId });
    } catch (error) {
      this.step(runId, runFailure(error).text, specId);
    }
  }

  /** Shows the claimants on the card; the next sync pulls the truth. */
  private setAssignees(specId: string, assignees: string[]): void {
    const { store } = this.context;
    const latest = store.getSpec(specId);
    if (latest) store.saveSpec({ ...latest, assignees: assignees.length > 0 ? assignees : undefined });
  }

  // The record

  /** Adds a step to the record and the activity log; with `comment`, also to the spec's issue. */
  private step(runId: string, message: string, specId?: string, commands?: string[], comment = false, activity = message): void {
    const { store } = this.context;
    const run = store.getRun(runId);
    if (!run) return;
    const entry = { time: now(), ...(specId ? { spec: specId } : {}), message, ...(commands && commands.length > 0 ? { commands } : {}) };
    store.saveRun({ ...run, steps: [...run.steps, entry] });
    const title = specId ? ` "${store.getSpec(specId)?.title ?? specId}"` : '';
    store.log('run', `${runId}${title}: ${activity}${commands && commands.length > 0 ? ` (ran ${commands.join(', ')})` : ''}`);
    if (comment && specId) this.comment(specId, `**agent-mut run ${runId}**: ${message}`);
  }

  private comment(specId: string, text: string): void {
    const { store } = this.context;
    const latest = store.getSpec(specId);
    if (latest) store.saveSpec({ ...latest, dirty: true, updatedAt: now(), pendingComments: [...latest.pendingComments, text] });
  }

  private finish(runId: string, status: RunRecord['status'], reason: string, started: number): void {
    const { store, dashboard } = this.context;
    const run = store.getRun(runId);
    if (!run) return;
    const seconds = Math.round((Date.now() - started) / 1000);
    const ended: RunRecord = { ...run, status, endedAt: now(), current: undefined, stopReason: reason, use: { ...run.use, seconds } };
    store.saveRun(ended);
    store.log('run', `${runId} ${status}: ${reason} (${ended.specs.length} specs, ${ended.use.agentRuns} agent runs, ${seconds}s)`);
    // A spec that another session holds gets no comment of this run.
    const held = new Set(ended.skipped?.filter((s) => s.reason === 'claimed' || s.reason === 'leased').map((s) => s.spec));
    for (const id of ended.specs.filter((specId) => !held.has(specId))) {
      const spec = store.getSpec(id);
      const column = store.flow.columns.find((c) => c.id === spec?.column)?.title ?? '?';
      const mark = spec?.humanNeeded ? ` It waits for a person: ${spec.humanNeeded}` : '';
      this.comment(id, `**agent-mut run ${runId}** ${status}: ${reason.replace(/\.$/, '')}. This run used ${ended.use.agentRuns} agent runs in ${seconds}s. The spec is in ${column}.${mark}`);
    }
    const report = runReportData(ended, store.steps(), store.allSpecs(), store.flow);
    store.log('run', `run ${runId} ended: ${report.merged.length} merged, ${report.waiting.length} waiting for a person, ${report.notStarted.length} not started`);
    dashboard.status(`${describeRun(ended, store)} · Report: \`agent-mut run report ${runId}\``);
  }
}
