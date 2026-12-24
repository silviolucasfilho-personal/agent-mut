// What this machine holds that GitHub does not have yet, for the rebuild check of `agent-mut doctor`. It only reads.
// Of the kinds of state on GitHub, these can be only on this machine:
//   spec, flow, agent, views: a local edit that no sync has shared (`rebuild --push-history` does not post them).
//   steps, runs: a record GitHub has not confirmed. A sync posts the flagged ones; only `rebuild --push-history` posts
//     the old ones; a step of a spec with no issue and no run issue is posted by neither.
//   claims, leases, tasks: a release, an unlease or a release of a task claim that failed, saved in `.agent-mut/bus/` and
//     tried again by the next bus command.
// Peers, messages and the fields of the GitHub Project are written to GitHub at once, or derived from what is, and are
// never only here. A step's reason, a run's stop reason, chats and the activity log stay local by design.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { defaultFlow, normalizeFlow } from '../core/flow.ts';
import type { Store } from '../core/store.ts';
import { OPEN_DIR } from '../core/usage.ts';
import { unposted } from './outbox.ts';
import { unpostedRuns } from './run-issue.ts';
import { unsharedViews } from './views-issue.ts';

/** One kind of state: what of it is only here, or why that cannot be told. */
export interface KindState {
  kind: string;
  items: string[];
  problem?: string;
}

const HISTORY = 'posted only by `agent-mut rebuild --push-history`';

const filesOf = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

function specs(store: Store): string[] {
  return store
    .allSpecs()
    .filter((spec) => spec.issue === undefined || spec.dirty || spec.pendingComments.length > 0 || spec.theirs !== undefined || spec.damaged !== undefined)
    // A sync keeps the local fields of a damaged block and does not replace it on its own.
    .map((spec) => `${spec.issue === undefined ? spec.id : `#${spec.issue}`} "${spec.title}"${spec.damaged === undefined ? '' : ' (damaged block: Keep mine replaces it)'}`);
}

function flow(store: Store): string[] {
  // A flow that was never shared loses nothing while it is still the default one.
  const own = (): boolean => JSON.stringify(normalizeFlow(store.flow)) !== JSON.stringify(normalizeFlow(defaultFlow()));
  return store.flowDirty || (store.flowIssue === undefined && own()) ? ['the flow'] : [];
}

function agents(store: Store): string[] {
  const own = store
    .agents()
    .filter((agent) => agent.dirty || (agent.issue === undefined && !store.isSeedAgent(agent)) || store.refusedAgent(agent.name) !== undefined)
    .map((agent) => agent.name);
  return [...own, ...store.closingIssues().map((issue) => `the deletion of the agent in #${issue}`)];
}

function steps(store: Store): string[] {
  const records = unposted(store, true);
  const lines = [
    [records.filter((r) => !r.old && r.target !== undefined).length, 'record', 'posted at the next sync'],
    [records.filter((r) => r.old && r.target !== undefined).length, 'old record', HISTORY],
    [records.filter((r) => r.target === undefined).length, 'record', 'with no issue to go on'],
    [filesOf(join(store.dir, OPEN_DIR)).filter((file) => file.endsWith('.json')).length, 'running or interrupted step', 'not recorded yet'],
  ] as const;
  return lines.filter(([n]) => n > 0).map(([n, what, how]) => `${count(n, what)} ${how}`);
}

function runs(store: Store): string[] {
  const { pending, old } = unpostedRuns(store);
  return [...pending.map((run) => run.id), ...old.map((run) => `${run.id} (${HISTORY})`)];
}

/** The saved ends of claims, leases or task claims of this repository that GitHub has not taken. */
function ends(store: Store, repo: string, type: 'claim' | 'lease' | 'task'): string[] {
  const dir = join(store.dir, 'bus');
  return filesOf(dir)
    .filter((file) => /^end-\d+\.json$/.test(file))
    .flatMap((file) => {
      const end = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { repo?: string; issue?: number; marker?: { type?: string } };
      return end.repo === repo && end.marker?.type === type ? [`the end of a ${type === 'task' ? 'task claim' : type} on #${end.issue}`] : [];
    });
}

/** Every kind of state that can be only on this machine; a kind that cannot be read says why and leaves the others. */
export function unsharedState(store: Store, repo: string): KindState[] {
  const kinds: Array<[string, () => string[]]> = [
    ['specs', () => specs(store)],
    ['flow', () => flow(store)],
    ['agents', () => agents(store)],
    ['views', () => unsharedViews(store, repo)],
    ['steps', () => steps(store)],
    ['runs', () => runs(store)],
    ['claims', () => ends(store, repo, 'claim')],
    ['leases', () => ends(store, repo, 'lease')],
    ['tasks', () => ends(store, repo, 'task')],
  ];
  return kinds.map(([kind, read]) => {
    try {
      return { kind, items: read() };
    } catch (error) {
      return { kind, items: [], problem: error instanceof Error ? error.message : String(error) };
    }
  });
}
