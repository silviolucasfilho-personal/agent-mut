// Claims around the work of this process: a step holds the claim of its spec while it runs (a build step also a lease of
// the files its plan names), and a card that a person moves by hand is claimed. Without a bus (no GitHub repository) both do nothing.

import { HeldError, LEASE_MINUTES, LeaseError, LeaseLostError, startHeartbeat } from '../bus/bus.ts';
import type { Bus, Lease } from '../bus/bus.ts';
import { planFiles } from '../bus/paths.ts';
import { reportFailure } from '../core/failures.ts';
import { switchedOffRefusal } from '../core/flow.ts';
import { Refusal } from '../core/refusal.ts';
import { problemMessage } from './problems.ts';
import type { AgentOutcome } from './run.ts';
import { errorMessage } from './runtime.ts';
import type { Context } from './runtime.ts';
import { failed } from './steps/shared.ts';

/** How often a build step looks at its lease, and after how many of these it renews it. */
export const RENEW_TICK_MS = 60_000;
const RENEW_AFTER = 10;

/**
 * Renews a lease every 10 minutes, and every minute after a failure. `lose` is called when it cannot be kept. The
 * returned function stops it and waits for a renewal in progress, so that no edit follows the end of the lease.
 */
function keepLease(bus: Bus, lease: Lease, lose: (why: string) => void, report: (what: string, error: unknown) => void): () => Promise<void> {
  let ticks = 0;
  let renewing: Promise<void> | undefined;
  const timer = setInterval(() => {
    // Counted since the last renewal that arrived: at its time limit the lease is gone, also when GitHub cannot say so.
    if (++ticks >= LEASE_MINUTES) return lose(`the lease of files for #${lease.issue} lapsed, so nothing more is written`);
    if (renewing || ticks < RENEW_AFTER) return;
    renewing = bus
      .renewLease(lease)
      .then(
        () => void (ticks = 0),
        (error: unknown) => {
          if (error instanceof LeaseLostError) lose(error.message);
          else report(`The lease of files for #${lease.issue} could not be renewed.`, error);
        },
      )
      .finally(() => (renewing = undefined));
  }, RENEW_TICK_MS);
  timer.unref?.();
  return async () => {
    clearInterval(timer);
    await renewing;
  };
}

/**
 * Runs a step of a column agent with the claim of its spec: claimed first, checked again before results are written
 * (`context.holding`), and released when the step ends, however it ends. A claim that a move by hand keeps is not
 * released, and a spec assigned to somebody without a claim marker runs unclaimed, as before claims. The spec counts
 * as running all the while, so that no second step starts on it and no command ends before the release.
 *
 * A build step (its agent changes files) also leases the files its plan names, renews the lease while it runs and ends
 * it with the step. `signal` stops the agent when the lease cannot be kept.
 */
export async function withClaim(context: Context, specId: string, step: (context: Context, signal?: AbortSignal) => Promise<AgentOutcome>): Promise<AgentOutcome> {
  const { store, bus, dashboard } = context;
  const spec = store.getSpec(specId);
  const agent = store.flow.columns.find((c) => c.id === spec?.column)?.agent;
  // A step that is refused anyway claims nothing.
  if (!bus || spec?.issue === undefined || !agent || !store.getAgent(agent) || store.getAgent(agent)!.active === false || spec.humanNeeded !== undefined || spec.theirs || store.running.has(specId)) return step(context);
  const issue = spec.issue;
  const problem = (message: string): void => {
    store.log(agent, `${message} ("${spec.title}")`);
    dashboard.status(`⚠ ${message}`);
  };
  // A failure message has its own form, so no title follows it; the issue's number says which spec it is.
  const report = (what: string, error: unknown): void => {
    const message = problemMessage(what, error, { retried: true });
    reportFailure(store, agent, message, error);
    dashboard.status(`⚠ ${message.text}`);
  };
  let files: string[] = [];
  /** Why the plan's files cannot be leased. The step then ends below, where a claim handed to it is released. */
  let badFiles: string | undefined;
  try {
    if (store.getAgent(agent)!.tools.includes('edit')) files = planFiles(spec.body);
  } catch (error) {
    badFiles = errorMessage(error);
  }
  store.setRunning(specId, true);
  const stopHeartbeat = startHeartbeat(bus);
  try {
    let assigned = false;
    try {
      assigned = (await bus.assignedOnly(issue)).length > 0;
      if (!assigned && badFiles === undefined && (await bus.claim(issue)).created) bus.setStepClaim(issue, true);
    } catch (error) {
      problem(`did not start: ${errorMessage(error)}`);
      return { ...failed(errorMessage(error)), ...(error instanceof HeldError ? { held: true } : {}) };
    }
    if (assigned && badFiles !== undefined) {
      problem(`did not start: ${badFiles}`);
      return failed(badFiles);
    }
    if (assigned) {
      // `step` marks the spec running itself, before anything it waits for.
      store.setRunning(specId, false);
      return await step(context);
    }
    /** Why nothing more is written for the spec, once the claim or the lease is lost. */
    let lost: string | undefined;
    const stop = new AbortController();
    const lose = (why: string): void => {
      lost ??= why;
      stop.abort();
    };
    const claimLost = `the claim of #${issue} was lost, so nothing more is written`;
    let lease: Lease | undefined;
    let stopRenewing: (() => Promise<void>) | undefined;
    const holding = async (): Promise<void> => {
      if (!lost && !(lease ? await bus.holdsLease(lease) : await bus.holds(issue))) {
        lost = lease && (await bus.holds(issue)) ? `the lease of files for #${issue} lapsed, so nothing more is written` : claimLost;
      }
      if (lost) throw new Error(lost);
    };
    try {
      if (badFiles !== undefined) {
        problem(`did not start: ${badFiles}`);
        return failed(badFiles);
      }
      if (files.length > 0) {
        try {
          lease = await bus.lease(issue, files);
        } catch (error) {
          problem(`did not start: ${errorMessage(error)}`);
          return { ...failed(errorMessage(error)), ...(error instanceof HeldError ? { held: true } : {}), ...(error instanceof LeaseError ? { leased: true } : {}) };
        }
        stopRenewing = keepLease(bus, lease, lose, report);
      }
      // `step` marks the spec running itself, before anything it waits for.
      store.setRunning(specId, false);
      const outcome = await step({ ...context, holding, lost: () => lost !== undefined }, stop.signal);
      return lost ? { ...outcome, ok: false, held: true, reason: lost } : outcome;
    } finally {
      store.setRunning(specId, true);
      await stopRenewing?.();
      // A lost lease is over already, and after a lost claim nothing is written.
      if (lease && !lost) await bus.endLease(lease).catch((error: unknown) => report(`The lease of files for #${issue} could not be ended.`, error));
      try {
        if (bus.isStepClaim(issue)) await bus.release(issue);
      } catch (error) {
        report(`The claim of #${issue} could not be released.`, error);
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
  // A move into an inactive column is refused by `change` itself, so nothing is claimed for it.
  if (!bus || spec?.issue === undefined || column === spec.column || !store.flow.columns.some((c) => c.id === column) || switchedOffRefusal(store.flow, column!)) return change();
  return claimedMove(context, bus, id, spec.issue, column!, change);
}

/** Reports a claim of a move by hand that could not be released. */
const notReleased = (context: Context, issue: number) => (error: unknown): void =>
  reportFailure(context.store, 'spec', problemMessage(`The claim of #${issue} could not be released.`, error, { retried: true }), error);

async function claimedMove<T>(context: Context, bus: Bus, id: string, issue: number, column: string, change: () => T): Promise<T> {
  // An assignee without a claim marker is left as it was before claims: the card moves and nothing is claimed.
  if ((await bus.assignedOnly(issue)).length > 0) return change();
  const { created } = await bus.claim(issue).catch((error: unknown) => {
    // A spec that somebody else holds is a refusal; who holds it is what the person needs, so the sentence stays whole.
    throw error instanceof HeldError ? new Refusal(error.message) : error;
  });
  // A move that starts a step hands its claim to the step; any other keeps it, also while a step is at work.
  const agent = context.store.flow.columns.find((c) => c.id === column)?.agent;
  // A move to a card that waits for a worker does not keep the claim it made: a session is to take the spec.
  const waits = context.store.externalAgent(column) !== undefined || context.store.sessionColumn(column);
  const definition = agent === undefined ? undefined : context.store.getAgent(agent);
  const startsStep = !waits && definition !== undefined && definition.active !== false && !context.store.running.has(id);
  try {
    const result = change();
    bus.setStepClaim(issue, startsStep);
    if (waits && created) await bus.release(issue).catch(notReleased(context, issue));
    return result;
  } catch (error) {
    // The card did not move: only a claim that this move made is ended.
    if (created && context.store.getSpec(id)?.column !== column) {
      await bus.release(issue).catch(notReleased(context, issue));
    }
    throw error;
  }
}
