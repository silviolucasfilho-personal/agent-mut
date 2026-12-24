// Claims around the work of this process: a step holds the claim of its spec while it runs, and a card that a person
// moves by hand is claimed. Without a bus (no GitHub repository) both do nothing.

import { HeldError, startHeartbeat } from '../bus/bus.ts';
import type { Bus } from '../bus/bus.ts';
import type { AgentOutcome } from './run.ts';
import { errorMessage } from './runtime.ts';
import type { Context } from './runtime.ts';
import { failed } from './steps/shared.ts';

/**
 * Runs a step of a column agent with the claim of its spec: claimed first, checked again before results are written
 * (`context.holding`), and released when the step ends, however it ends. The spec counts as running all the while, so
 * that no second step starts on it and no command ends before the release.
 */
export async function withClaim(context: Context, specId: string, step: (context: Context) => Promise<AgentOutcome>): Promise<AgentOutcome> {
  const { store, bus, dashboard } = context;
  const spec = store.getSpec(specId);
  const agent = store.flow.columns.find((c) => c.id === spec?.column)?.agent;
  // A step that is refused anyway claims nothing.
  if (!bus || spec?.issue === undefined || !agent || !store.getAgent(agent) || spec.humanNeeded !== undefined || spec.theirs || store.running.has(specId)) return step(context);
  const issue = spec.issue;
  const problem = (message: string): void => {
    store.log(agent, `${message} ("${spec.title}")`);
    dashboard.status(`⚠ ${message}`);
  };
  store.setRunning(specId, true);
  const stopHeartbeat = startHeartbeat(bus);
  try {
    try {
      await bus.claim(issue);
    } catch (error) {
      problem(`did not start: ${errorMessage(error)}`);
      return { ...failed(errorMessage(error)), ...(error instanceof HeldError ? { held: true } : {}) };
    }
    let lost = false;
    const holding = async (): Promise<void> => {
      if (await bus.holds(issue)) return;
      lost = true;
      throw new Error(`the claim of #${issue} was lost, so nothing more is written`);
    };
    // `step` marks the spec running itself, before anything it waits for.
    store.setRunning(specId, false);
    try {
      const outcome = await step({ ...context, holding });
      return lost ? { ...outcome, ok: false, held: true } : outcome;
    } finally {
      store.setRunning(specId, true);
      try {
        await bus.release(issue);
      } catch (error) {
        problem(`could not release the claim of #${issue}; it is tried again: ${errorMessage(error)}`);
      }
    }
  } finally {
    stopHeartbeat();
    store.setRunning(specId, false);
  }
}

/**
 * Makes a change that a person asked for, which moves the card to `column`: the spec is claimed first, so that a move of
 * a spec that another session holds is refused. Without a bus, an issue or a move, `change` runs at once.
 */
export function byHand<T>(context: Context, id: string, column: string | undefined, change: () => T): T | Promise<T> {
  const { store, bus } = context;
  const spec = store.getSpec(id);
  if (!bus || spec?.issue === undefined || column === spec.column || !store.flow.columns.some((c) => c.id === column)) return change();
  return claimedMove(context, bus, id, spec.issue, column!, change);
}

async function claimedMove<T>(context: Context, bus: Bus, id: string, issue: number, column: string, change: () => T): Promise<T> {
  // An assignee without a claim marker is left as it was before claims: the card moves and nothing is claimed.
  if ((await bus.assignedOnly(issue)).length > 0) return change();
  const { created } = await bus.claim(issue);
  try {
    return change();
  } catch (error) {
    // The card did not move: only a claim that this move made is ended.
    if (created && context.store.getSpec(id)?.column !== column) {
      await bus.release(issue).catch((failure: unknown) => context.store.log('spec', `could not release the claim of #${issue}; it is tried again: ${errorMessage(failure)}`));
    }
    throw error;
  }
}
