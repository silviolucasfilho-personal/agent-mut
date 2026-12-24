// Which specs may be worked on, with what has to be asked of GitHub: claims, leases of files and budgets, on top of the
// rules of the board in `core/select.ts`. A run asks these as it goes; `boardEligibility` asks them all at once.

import type { Bus } from '../bus/bus.ts';
import { planFiles } from '../bus/paths.ts';
import { specLimitReached } from '../core/budget.ts';
import { effectiveBudgets } from '../core/flow.ts';
import { claimActivity, eligibility } from '../core/select.ts';
import type { Block, Eligibility, Selection } from '../core/select.ts';
import type { Spec, Store } from '../core/store.ts';
import { refreshSteps } from '../github/step-cache.ts';
import { branchLastCommit, branchName } from './repo.ts';
import type { Context } from './runtime.ts';

/** The sign of life of each claim of somebody else than `login`, which says whether the claim is stale. */
export async function claimsSeen(context: Context, specs: Spec[], login: string): Promise<NonNullable<Selection['activity']>> {
  const { github, store, bus } = context;
  const closing = new Set(store.flow.columns.filter((c) => c.closes).map((c) => c.id));
  const activity = new Map<string, { activity?: number; commit?: number }>();
  for (const spec of specs) {
    const others = (spec.assignees ?? []).filter((assignee) => assignee !== login);
    if (!github || spec.issue === undefined || others.length === 0 || closing.has(spec.column) || spec.humanNeeded !== undefined) continue;
    try {
      // Claim markers decide over assignees: such a spec counts as free here, and the claim asks who holds it.
      if (await bus?.marked(spec.issue)) {
        activity.set(spec.id, { activity: 0 });
        continue;
      }
      const seen = await github.assignments(spec.issue);
      activity.set(spec.id, { activity: claimActivity(seen, others), commit: await branchLastCommit(store.projectDir, branchName(spec)) });
    } catch {
      // Not known: the claim counts as fresh.
    }
  }
  return activity;
}

/** The lease of another session on the files of the spec's plan, when its column's agent changes files. */
export async function leaseOn(store: Store, bus: Bus, spec: Spec): Promise<Error | undefined> {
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

/**
 * Every spec of the board as free or blocked, with why, as a run would find it: claims (assignees and claim markers),
 * dependencies, WIP limits, leases and the budget of the spec. Nothing is claimed or written for a spec. It throws when
 * GitHub cannot say who holds a spec.
 */
export async function boardEligibility(context: Context, now: number = Date.now()): Promise<Eligibility[]> {
  const { store, github, bus } = context;
  const specs = store.specs();
  // What other workspaces used counts against the budgets.
  if (github) await refreshSteps(store, github);
  const login = github ? await github.currentLogin() : undefined;
  const selection: Selection = {
    flow: store.flow,
    specs,
    skip: store.running,
    ...(login !== undefined ? { login, now, activity: await claimsSeen(context, specs, login) } : {}),
  };
  const budget = effectiveBudgets(store.flow).spec;
  const blocks = new Map<string, Block>();
  // Only the specs that the board leaves free are asked about.
  for (const { spec, blocked } of eligibility(selection)) {
    if (blocked) continue;
    const held = bus && spec.issue !== undefined ? await bus.heldElsewhere(spec.issue) : undefined;
    if (held) {
      blocks.set(spec.id, { why: 'claimed', detail: held.message });
      continue;
    }
    const leased = bus && spec.issue !== undefined ? await leaseOn(store, bus, spec) : undefined;
    if (leased) {
      blocks.set(spec.id, { why: 'leased', detail: leased.message });
      continue;
    }
    const reached = specLimitReached(store.usage(spec.id), budget, 'attempt');
    if (reached) blocks.set(spec.id, { why: 'budget', detail: reached });
  }
  return eligibility({ ...selection, blocks });
}
