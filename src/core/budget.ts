// Budget checks: what a spec or a run has used against its limits. Pure functions;
// the callers stop the work and report. A limit is reached when the use equals it.

import type { Budgets } from './flow.ts';
import type { SpecUsage } from './store.ts';

/** Thrown when a limit stops the work. `limit` names it, e.g. "spec: attempts 3/3". */
export class BudgetStop extends Error {
  readonly scope: 'spec' | 'run';
  readonly limit: string;

  constructor(scope: 'spec' | 'run', limit: string) {
    super(`budget reached, ${limit}`);
    this.scope = scope;
    this.limit = limit;
  }
}

/** Which step is about to start; attempts are only checked before an attempt. */
export type Step = 'attempt' | 'modelRun';

/** The spec limit that is reached, as text, or undefined when there is room for the next step. */
export function specLimitReached(usage: SpecUsage, budget: Budgets['spec'], step: Step): string | undefined {
  if (step === 'attempt' && usage.attempts >= budget.attempts) return `spec: attempts ${usage.attempts}/${budget.attempts}`;
  if (usage.modelRuns >= budget.modelRuns) return `spec: model runs ${usage.modelRuns}/${budget.modelRuns}`;
  if (usage.seconds >= budget.minutes * 60) return `spec: time ${Math.floor(usage.seconds / 60)}/${budget.minutes} minutes`;
  return undefined;
}

/** The run limit that is reached, as text, or undefined. `seconds` is the time since the run started. */
export function runLimitReached(use: { modelRuns?: number }, seconds: number, budget: Budgets['run']): string | undefined {
  const modelRuns = use.modelRuns ?? 0;
  if (modelRuns >= budget.modelRuns) return `run: model runs ${modelRuns}/${budget.modelRuns}`;
  if (seconds >= budget.hours * 3600) return `run: time ${Math.floor(seconds / 3600)}/${budget.hours} hours`;
  return undefined;
}

/** What a spec has used, with each limit next to it, for the interface. */
export function describeSpecUsage(usage: SpecUsage, budget: Budgets['spec']): string {
  const stopped = usage.stoppedBy ? ` Stopped: ${usage.stoppedBy}.` : '';
  return `Used: model runs ${usage.modelRuns}/${budget.modelRuns}, time ${Math.floor(usage.seconds / 60)}/${budget.minutes} min, attempts ${usage.attempts}/${budget.attempts}.${stopped}`;
}
