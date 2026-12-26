// Automatic sync for a running workspace: on a schedule, and shortly after local
// changes have settled. Every sync, manual ones included, goes through syncOnce(), so
// two never run at the same time.

import type { StepRecorder } from '../agents/step-trace.ts';
import type { Store } from '../core/store.ts';
import { githubText } from './failure.ts';
import { isGitHubError } from './gh.ts';
import type { GitHub } from './gh.ts';
import { describeReport, syncOnce } from './sync.ts';
import type { InstructionsCopy } from './sync.ts';

export interface AutoSyncOptions {
  /** Time between scheduled syncs. */
  intervalMs: number;
  /** Quiet time after the last local change before it is shared. */
  settleMs: number;
  /** Longest wait between attempts while GitHub cannot be reached. */
  maxBackoffMs: number;
  /** For this run only, instead of the saved choice. */
  enabled?: boolean;
}

export const AUTO_SYNC_DEFAULTS: AutoSyncOptions = { intervalMs: 60_000, settleMs: 3_000, maxBackoffMs: 15 * 60_000 };

export interface AutoSyncHooks {
  /** The spec that is open in the editor, whose text must not be replaced under the user. */
  editing(): string | undefined;
  /** Called when the state changes (on, off, failing), to update the interface. */
  changed(): void;
  /** A problem the user should see. */
  problem(text: string): void;
  /** Records the `sync-spec` step of each spec a sync changed; left out, nothing is recorded. */
  record?: StepRecorder;
  /** Copies changed agent instructions to Langfuse; left out when Langfuse is off. */
  instructions?: InstructionsCopy;
  /** Moves a card that was moved on the GitHub Project, as a move by hand does. */
  move?: (specId: string, column: string) => void;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class AutoSync {
  private readonly store: Store;
  private readonly github: GitHub;
  private readonly hooks: AutoSyncHooks;
  private readonly options: AutoSyncOptions;
  private override: boolean | undefined;
  private started = false;
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  private nextAt = 0;
  private settleAt: number | undefined;
  /** Failed attempts in a row. */
  private failures = 0;
  /** What was unshared when the last sync started; the same again means it could not be shared. */
  private attempted = '';
  private lastProblem = '';
  /** Syncs started automatically, for tests. */
  runs = 0;

  constructor(store: Store, github: GitHub, hooks: AutoSyncHooks, options: Partial<AutoSyncOptions> = {}) {
    this.store = store;
    this.github = github;
    this.hooks = hooks;
    this.options = { ...AUTO_SYNC_DEFAULTS, ...options };
    this.override = options.enabled;
  }

  get on(): boolean {
    return this.override ?? this.store.autoSync;
  }

  get failing(): boolean {
    return this.failures > 0;
  }

  /** Turns automatic sync on or off and keeps the choice for this machine. */
  setOn(on: boolean): void {
    this.override = undefined;
    this.store.setAutoSync(on);
    if (on) this.failures = 0;
    this.plan(on ? 0 : undefined);
    this.hooks.changed();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.store.on('change', this.onChange);
    if (this.on) this.plan(0);
    this.hooks.changed();
  }

  stop(): void {
    this.started = false;
    this.store.off('change', this.onChange);
    this.plan(undefined);
  }

  /** A manual sync worked: GitHub is reachable again, so the normal schedule resumes. */
  succeeded(): void {
    if (this.failures === 0) return;
    this.failures = 0;
    this.lastProblem = '';
    if (this.started && this.on) this.plan(this.options.intervalMs);
    this.hooks.changed();
  }

  private readonly onChange = (kind: string): void => {
    // The activity log is never shared, and a step is posted when it ends (a failed post waits for the next sync).
    if (kind === 'log' || kind === 'steps' || this.running || !this.on) return;
    this.settle();
  };

  /** Shares new local changes once they have been quiet for the settle time. */
  private settle(): void {
    // While GitHub is failing, a local change does not retry sooner.
    if (this.failures > 0) return;
    const unshared = this.store.unshared();
    if (!unshared || unshared === this.attempted) return;
    this.settleAt = Date.now() + this.options.settleMs;
    this.arm();
  }

  /** Sets the next scheduled sync `delay` from now, or cancels everything. */
  private plan(delay: number | undefined): void {
    this.settleAt = undefined;
    if (delay === undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    this.nextAt = Date.now() + delay;
    this.arm();
  }

  private arm(): void {
    clearTimeout(this.timer);
    if (!this.started || !this.on || this.running) return;
    const due = Math.min(this.nextAt, this.settleAt ?? Infinity);
    this.timer = setTimeout(() => void this.run(), Math.max(0, due - Date.now()));
    this.timer.unref();
  }

  private async run(): Promise<void> {
    if (this.running || !this.started || !this.on) return;
    this.running = true;
    this.settleAt = undefined;
    this.attempted = this.store.unshared();
    this.runs++;
    let problem = '';
    try {
      // Asked per spec while the sync runs: the user may open the editor after it started.
      const report = await syncOnce(this.store, this.github, { keep: (specId) => this.hooks.editing() === specId, record: this.hooks.record, move: this.hooks.move, instructions: this.hooks.instructions });
      // A sync that moved nothing says nothing.
      if (report.pushed + report.pulled + report.comments > 0) this.store.log('sync', `Automatic ${describeReport({ ...report, notes: [] }).replace(/^S/, 's')}`);
      problem = [...report.notes, ...(report.project ? [report.project] : [])].join(' ');
      if (this.failures > 0) {
        this.failures = 0;
        this.hooks.changed();
      }
    } catch (error) {
      this.failures++;
      // A sync writes as it goes, so what it changed is not known after a refusal either.
      problem = isGitHubError(error) ? `Automatic sync did not finish. ${githubText('sync', error, { outcome: 'unknown' })}` : `Automatic sync could not reach GitHub: ${message(error)}`;
      if (this.failures === 1) this.hooks.changed();
    }
    // The same problem is reported once, not on every attempt.
    if (problem && problem !== this.lastProblem) {
      this.store.log('sync', problem);
      this.hooks.problem(problem);
    }
    this.lastProblem = problem;
    this.running = false;
    if (!this.started || !this.on) return;
    const wait = this.failures > 0 ? Math.min(this.options.intervalMs * 2 ** this.failures, this.options.maxBackoffMs) : this.options.intervalMs;
    this.plan(wait);
    // What changed while the sync was running is shared next.
    this.settle();
  }
}
