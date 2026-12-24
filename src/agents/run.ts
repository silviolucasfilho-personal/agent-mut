// The autonomous run: one loop that picks the next spec, moves its card through the
// columns and lets each column's agent work, until the board is done, a limit is
// reached or somebody stops it. One run at a time; the record of every run is kept
// in `.agent-mut/runs/`, and its steps go to the activity log and to each spec's issue.

import { hostname } from 'node:os';
import { HeldError } from '../bus/bus.ts';
import type { Bus } from '../bus/bus.ts';
import { planFiles } from '../bus/paths.ts';
import { runLimitReached } from '../core/budget.ts';
import { checkMove, effectiveBudgets } from '../core/flow.ts';
import type { Column } from '../core/flow.ts';
import type { Critique } from '../core/critic.ts';
import { sanitizeQuestions } from '../core/questions.ts';
import type { HumanQuestion, HumanQuestions } from '../core/questions.ts';
import { CLAIM_HOURS, claimActivity, dependencyCycles, isStale, nextSpec, skipReason, waitingFor } from '../core/select.ts';
import type { Selection } from '../core/select.ts';
import type { RunLimits, RunRecord, RunSkip, Spec, Store } from '../core/store.ts';
import { flushOutbox } from '../github/outbox.ts';
import { processAlive } from '../github/run-issue.ts';
import type { TraceRecorder } from '../langfuse.ts';
import { RUN_STEP, runTrace, seedTraceId, stepMetadata } from '../trace-step.ts';
import type { Outcome, RunDecision } from '../trace-step.ts';
import { branchLastCommit, branchName, pruneStaleWorktrees } from './repo.ts';
import type { Context } from './runtime.ts';
import { errorMessage, langfuseOf } from './runtime.ts';
import { runReportData } from './run-report.ts';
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
  /** Set when a budget stopped the agent: the scope and the limit reached, e.g. "spec: attempts 3/3". */
  budget?: { scope: 'spec' | 'run'; limit: string };
  denied: string[];
  /** What agent-mut ran for the agent, e.g. `git push`. */
  commands: string[];
}

export type Execute = (specId: string, run: AgentRun) => Promise<AgentOutcome>;

const now = (): string => new Date().toISOString();
const short = (text: string, max = 300): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A bounded whole number from untrusted input, or the fallback. */
export function limitFrom(value: unknown, fallback: number, max: number): number {
  const number = typeof value === 'string' ? Number(value) : value;
  return typeof number === 'number' && Number.isInteger(number) && number >= 1 ? Math.min(number, max) : fallback;
}

/** One line for each run that is open on GitHub and is not one of this workspace. */
const activeElsewhere = (store: Store): string[] =>
  store.remoteRuns().map((run) => `a run is active on ${run.host}, started ${run.startedAt.slice(0, 19).replace('T', ' ')} UTC (#${run.issue})`);

/** The run as text for the status line and the command line; `steps` is how many of the last steps to show. */
export function describeRun(run: RunRecord | undefined, store: Store, steps = 0): string {
  const others = activeElsewhere(store);
  if (!run) return ['No run yet. Start one to let the agents work through the board.', ...others].join(' · ');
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
    if (this.active) throw new Error(`Run ${this.active.id} is still going. Stop it first.`);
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
        this.failure = `the run failed: ${errorMessage(error)}`;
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
    const { problem } = await flushOutbox(store, github!, { closeDead });
    if (problem) store.log('run', `the run is not recorded on GitHub yet and is tried again at the next sync: ${problem}`);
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
      const specs = store.specs();
      const inConflict = specs.filter((spec) => spec.theirs).map((spec) => spec.id);
      // Said once in the run for each such spec, so the report shows why it was left alone.
      for (const id of inConflict) {
        if (handled.has(id) || skipped.has(`${id}:conflict`)) continue;
        skipped.add(`${id}:conflict`);
        this.step(runId, 'is in conflict with its issue; left alone', id);
      }
      const selection: Selection = { flow: store.flow, specs, skip: new Set([...handled, ...store.running, ...inflight.keys(), ...inConflict]),...(await this.claimsSeen(specs)) };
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
        .catch((error) => this.park(runId, next.id, `the run failed on this spec: ${errorMessage(error)}`))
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
      reason = left === 0 ? 'the board is done' : `no spec is left that a run may start: ${left} not done (waiting for a person, a dependency or room in a column)${cycle}`;
    }
    this.finish(runId, status, reason, started);
  }

  /** Takes one spec through the columns until it is done, parked or waiting. */
  private async work(runId: string, specId: string, signal: AbortSignal): Promise<void> {
    const { store } = this.context;
    const flow = store.flow;
    let rounds = 0;
    let feedback: string | undefined;
    // Where the card was before this run moved it, and where the run expects it to be.
    let origin: string | undefined;
    let expected: string | undefined;
    for (;;) {
      const spec = store.getSpec(specId);
      if (!spec) return;
      const index = flow.columns.findIndex((c) => c.id === spec.column);
      const column = flow.columns[index];
      if (!column) return;
      if (spec.humanNeeded !== undefined) return this.step(runId, 'marked "human needed" meanwhile; left alone', specId);
      if (expected !== undefined && spec.column !== expected) return this.step(runId, `was moved to ${column.title} by a person; left there`, specId);
      if (column.closes) return this.step(runId, `is in ${column.title}: done`, specId);
      if (spec.theirs) return this.step(runId, 'is in conflict with its issue; left alone', specId);

      let outcome: AgentOutcome | undefined;
      if (column.agent && store.getAgent(column.agent)) {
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
        try {
          outcome = await this.execute(specId, { signal, fromDefault: true, feedback, runId });
        } finally {
          release?.();
        }
        feedback = undefined;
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
        this.step(runId, `${column.agent} finished in ${Math.round((Date.now() - began) / 1000)}s`, specId, outcome.commands);
        const problem = this.problem(outcome);
        if (problem) return this.park(runId, specId, problem);
        if (outcome.discarded) return this.step(runId, `the rewrite was discarded because of a conflict; the spec stays in ${column.title}`, specId);
        // A merged spec is done: a question asked alongside the merge does not mark it again.
        if (outcome.ask && !outcome.merged) {
          const questions = outcome.questions ?? sanitizeQuestions({ question: outcome.ask });
          return this.park(runId, specId, `a person is asked: ${outcome.ask}`, questions.length > 0 ? { askedBy: column.agent, askedAt: now(), questions } : undefined);
        }
      }

      if (outcome?.verdict === 'reject') {
        const limits = store.getRun(runId)!.limits;
        rounds++;
        const building = this.buildingColumn(index);
        if (rounds >= limits.maxRounds || !building) {
          return this.park(runId, specId, `the review rejected the change${rounds > 1 ? ` ${rounds} times` : ''}; the last review: ${short(outcome.review ?? '')}`);
        }
        if (!this.move(runId, specId, column.id, building)) return;
        feedback = outcome.review;
        origin = column.id;
        expected = building.id;
        continue;
      }
      if (outcome?.verdict === 'approve' && !outcome.merged && outcome.stale) {
        // The merge step runs before every review, so reviewing again brings the moved base in; rounds count against the limit.
        rounds++;
        if (rounds < store.getRun(runId)!.limits.maxRounds) {
          this.step(runId, `approved but GitHub cannot merge it; merging the base in and reviewing again (round ${rounds + 1})`, specId, undefined, true);
          continue;
        }
        return this.park(runId, specId, `approved but not merged after ${rounds} rounds: ${short(outcome.reason ?? '')}`);
      }
      if (outcome?.verdict === 'approve' && !outcome.merged) {
        // Without a reviewer that may merge, or when a rule stops it, a person takes over at Review.
        return this.park(runId, specId, `approved but not merged: ${short(outcome.reason ?? 'merging is not allowed')}`);
      }
      if (outcome?.merged) {
        // The reviewing agent moved the card to the column that closes the issue.
        const closing = flow.columns.find((c) => c.closes);
        if (!closing) return this.step(runId, 'was merged; the flow has no column that closes the issue', specId, undefined, true);
        expected = closing.id;
        continue;
      }

      const next = flow.columns[index + 1];
      if (!next) return;
      if (next.closes) return this.park(runId, specId, `ready in ${column.title}: a person reviews and merges it`);
      if (next.wipLimit && store.specs().filter((s) => s.column === next.id).length >= next.wipLimit) {
        return this.step(runId, `stays in ${column.title}: ${next.title} holds its limit of ${next.wipLimit}`, specId);
      }
      if (!this.move(runId, specId, column.id, next)) return;
      origin = column.id;
      expected = next.id;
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

  /** A reason to park the spec when the agent did not do a clean job, or undefined. */
  private problem(outcome: AgentOutcome): string | undefined {
    if (!outcome.ok) return short(outcome.reason ?? 'the agent could not finish');
    return undefined;
  }

  /** The column to send a rejected change back to: the closest earlier one whose agent changes files. */
  private buildingColumn(reviewIndex: number): Column | undefined {
    const { store } = this.context;
    for (let i = reviewIndex - 1; i >= 0; i--) {
      const column = store.flow.columns[i]!;
      if (column.agent && store.getAgent(column.agent)?.tools.includes('edit')) return column;
    }
    return undefined;
  }

  /** Moves the card, unless a person changed it since the run last looked or the target is full. */
  private move(runId: string, specId: string, fromColumn: string, target: Column): boolean {
    const { store } = this.context;
    const latest = store.getSpec(specId);
    const full = target.wipLimit && store.specs().filter((s) => s.column === target.id).length >= target.wipLimit;
    if (!latest || latest.humanNeeded !== undefined || latest.column !== fromColumn || full) {
      this.step(runId, `was not moved to ${target.title}: a person changed it, or the column is full`, specId);
      return false;
    }
    if (latest.theirs) {
      this.step(runId, `was not moved to ${target.title}: resolve the conflict first`, specId, undefined, true);
      return false;
    }
    // The rules of the flow apply to a run too: a refused move leaves the card where it is and says why.
    const check = checkMove(store.flow, latest, fromColumn, target.id);
    const mover = { actor: 'run', run: runId, metadata: { to_column: target.id } };
    if (!check.allowed) {
      void recordStep(this.context, latest, 'move-card', { ...mover, outcome: 'blocked', reason: check.message });
      this.step(runId, `was not moved to ${target.title}: ${check.message}`, specId, undefined, true);
      return false;
    }
    store.saveSpec({ ...latest, column: target.id, dirty: true, updatedAt: now() });
    void recordStep(this.context, latest, 'move-card', { ...mover, outcome: 'done', log: { agent: 'spec', message: `moved "${latest.title}" to ${target.title}` } });
    this.step(runId, `moved to ${target.title}`, specId, undefined, true);
    return true;
  }

  /** After a stop: the work of the column the card entered was not finished, so the card goes back. */
  private rewind(runId: string, specId: string, expected: string | undefined, origin: string | undefined): void {
    const { store } = this.context;
    const latest = store.getSpec(specId);
    const target = store.flow.columns.find((c) => c.id === origin);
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
  private async park(runId: string, specId: string, reason: string, questions?: HumanQuestions): Promise<void> {
    const { store } = this.context;
    store.setHumanNeeded(specId, reason, questions);
    this.step(runId, `marked "human needed": ${reason}`, specId, undefined, true);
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
    const { github, store } = this.context;
    if (!github) return {};
    let login: string;
    try {
      login = await this.signedIn();
    } catch {
      // `claim` says why the spec is not worked on.
      return {};
    }
    const closing = new Set(store.flow.columns.filter((c) => c.closes).map((c) => c.id));
    const activity = new Map<string, { activity?: number; commit?: number }>();
    for (const spec of specs) {
      const others = (spec.assignees ?? []).filter((assignee) => assignee !== login);
      if (spec.issue === undefined || others.length === 0 || closing.has(spec.column) || spec.humanNeeded !== undefined) continue;
      try {
        // Claim markers decide over assignees: such a spec is picked, and `claim` asks who holds it.
        if (await this.context.bus?.marked(spec.issue)) {
          activity.set(spec.id, { activity: 0 });
          continue;
        }
        const seen = await github.assignments(spec.issue);
        activity.set(spec.id, { activity: claimActivity(seen, others), commit: await branchLastCommit(store.projectDir, branchName(spec)) });
      } catch {
        // Not known: the claim counts as fresh.
      }
    }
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
    try {
      // A spec to be built whose files another session has leased is not claimed at all.
      const held = bus && (await this.leased(spec, bus));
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
      for (const other of names) await github.unassign(issue, other);
      // With a bus, the claim marker is written first and the assignment follows it.
      if (!bus && !before.assignees.some((a) => a.login === login)) await github.assign(issue, login);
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
      this.step(runId, `not worked on: GitHub could not be asked (${short(errorMessage(error))})`, spec.id);
      return false;
    }
  }

  /** The lease of another session on the files of the spec's plan, when its column's agent changes files. */
  private async leased(spec: Spec, bus: Bus): Promise<Error | undefined> {
    const { store } = this.context;
    const agent = store.flow.columns.find((c) => c.id === spec.column)?.agent;
    if (!agent || !store.getAgent(agent)?.tools.includes('edit')) return undefined;
    let files: string[];
    try {
      files = planFiles(spec.body);
    } catch {
      // The step says what is wrong with the entry.
      return undefined;
    }
    return files.length > 0 ? bus.leasedBy(files) : undefined;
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
      this.step(runId, `could not release the claim: ${short(errorMessage(error))}`, specId);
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
  private step(runId: string, message: string, specId?: string, commands?: string[], comment = false): void {
    const { store } = this.context;
    const run = store.getRun(runId);
    if (!run) return;
    const entry = { time: now(), ...(specId ? { spec: specId } : {}), message, ...(commands && commands.length > 0 ? { commands } : {}) };
    store.saveRun({ ...run, steps: [...run.steps, entry] });
    const title = specId ? ` "${store.getSpec(specId)?.title ?? specId}"` : '';
    store.log('run', `${runId}${title}: ${message}${commands && commands.length > 0 ? ` (ran ${commands.join(', ')})` : ''}`);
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
      this.comment(id, `**agent-mut run ${runId}** ${status}: ${reason}. This run used ${ended.use.agentRuns} agent runs in ${seconds}s. The spec is in ${column}.${mark}`);
    }
    const report = runReportData(ended, store.steps(), store.allSpecs(), store.flow);
    store.log('run', `run ${runId} ended: ${report.merged.length} merged, ${report.waiting.length} waiting for a person, ${report.notStarted.length} not started`);
    dashboard.status(`${describeRun(ended, store)} · Report: \`agent-mut run report ${runId}\``);
  }
}
