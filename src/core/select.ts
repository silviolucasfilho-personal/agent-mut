// Which spec an autonomous run works on next. Pure functions over the board, so
// that the rules can be tested without agents or GitHub.

import { nextActiveColumn } from './flow.ts';
import type { Flow } from './flow.ts';
import type { LinkedPullRequest, Spec } from './store.ts';

const ISSUE_REF = /#(\d+)\b|\/issues\/(\d+)\b/g;

function referencesIn(text: string): number[] {
  return [...text.matchAll(ISSUE_REF)].map((match) => Number(match[1] ?? match[2]));
}

/**
 * The issue numbers a spec says it depends on: the references in a "Depends on"
 * section (a heading) or on a "Depends on" line, and in the list under such a line.
 * Free text elsewhere is never read, so "see #12" does not make a dependency.
 */
export function parseDependencies(body: string): number[] {
  const found = new Set<number>();
  let mode: 'none' | 'section' | 'list' = 'none';
  let fenced = false;
  for (const raw of body.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      const title = /^[*_`]*depends on\b[*_`:]*\s*(.*)$/i.exec(heading[1]!);
      mode = title ? 'section' : 'none';
      if (title) referencesIn(title[1]!).forEach((n) => found.add(n));
      continue;
    }
    const inline = /^(?:[-*>]\s+)?[*_`]*depends on\b[*_`:]*\s*(.*)$/i.exec(line);
    if (inline) {
      const refs = referencesIn(inline[1]!);
      refs.forEach((n) => found.add(n));
      mode = refs.length === 0 ? 'list' : 'none';
      continue;
    }
    if (mode === 'none' || line === '') continue;
    if (mode === 'list' && !/^([-*]|\d+[.)])\s/.test(line)) {
      mode = 'none';
      continue;
    }
    referencesIn(line).forEach((n) => found.add(n));
  }
  return [...found].sort((a, b) => a - b);
}

/** The spec a stored dependency names: `#N` by its issue, anything else by its id. */
export function dependencyTarget(entry: string, specs: Spec[]): Spec | undefined {
  const issue = /^#(\d+)$/.exec(entry)?.[1];
  return specs.find((spec) => (issue === undefined ? spec.id === entry : spec.issue === Number(issue)));
}

/**
 * Dependencies as they are stored: `#N` for a spec that has an issue, so that it means the same on every machine, else
 * the entry as given; each once.
 */
export function dependencyEntries(entries: string[], specs: Spec[]): string[] {
  const stored = entries.map((entry) => {
    const issue = dependencyTarget(entry, specs)?.issue;
    return issue === undefined ? entry : `#${issue}`;
  });
  return [...new Set(stored)];
}

/** Where an effective dependency is written: the stored list (the panel, or the hidden block), the text, or both. */
export type DependencySource = 'list' | 'text' | 'both';

/**
 * Everything a spec depends on: its stored list and the "Depends on" lines of its text, each spec once and never the
 * spec itself. `entry` is the stored entry, or `#N` for one that only the text has.
 */
export function effectiveDependencies(spec: Pick<Spec, 'id' | 'issue' | 'body' | 'dependencies'>, specs: Spec[]): Array<{ entry: string; source: DependencySource }> {
  const found = new Map<string, { entry: string; source: DependencySource }>();
  const add = (entry: string, source: 'list' | 'text'): void => {
    const target = dependencyTarget(entry, specs)?.id;
    if (target === spec.id || entry === `#${spec.issue}`) return;
    const known = found.get(target ?? entry);
    if (!known) found.set(target ?? entry, { entry, source });
    else if (known.source !== source) known.source = 'both';
  };
  for (const entry of spec.dependencies ?? []) add(entry, 'list');
  for (const issue of parseDependencies(spec.body)) add(`#${issue}`, 'text');
  return [...found.values()];
}

/** The files a spec's Plan section names (paths with a slash, or names with an extension). */
export function planFiles(body: string): Set<string> {
  const text = body.replace(/\r\n/g, '\n');
  const start = /^#{1,6}[ \t]+plan\b.*$/im.exec(text);
  if (!start) return new Set();
  const rest = text.slice(start.index + start[0].length);
  const end = /^#{1,6}[ \t]/m.exec(rest);
  const section = end ? rest.slice(0, end.index) : rest;
  return new Set((section.match(/(?:[\w.-]+\/)*[\w-]+\.[A-Za-z]{2,5}\b/g) ?? []).map((file) => file.replace(/^\.\//, '')));
}

/**
 * The specs that `spec` waits for besides its explicit "Depends on" issues: an
 * earlier spec (lower id) whose plan names a file that this plan names too. The
 * earlier spec always goes first, so inferred edges never form a cycle.
 */
export function inferredDependencies(spec: Spec, specs: Spec[]): Spec[] {
  const mine = planFiles(spec.body);
  if (mine.size === 0) return [];
  return specs.filter((other) => {
    if (other.id === spec.id || idNumber(other) >= idNumber(spec)) return false;
    return [...planFiles(other.body)].some((file) => mine.has(file));
  });
}

/**
 * The specs a spec waits for: effective and inferred dependencies that are not in the
 * column that closes the issue yet (an entry that no spec on the board has counts as not merged).
 */
export function waitingFor(spec: Spec, specs: Spec[], flow: Flow): string[] {
  const closing = new Set(flow.columns.filter((column) => column.closes).map((column) => column.id));
  const waiting = new Set<string>();
  for (const { entry } of effectiveDependencies(spec, specs)) {
    const dependency = dependencyTarget(entry, specs);
    if (!dependency || !closing.has(dependency.column)) waiting.add(dependency ? dependency.id : entry);
  }
  for (const dependency of inferredDependencies(spec, specs)) if (!closing.has(dependency.column)) waiting.add(dependency.id);
  return [...waiting];
}

/** Groups of specs that wait for each other and so can never start; each group lists spec ids. */
export function dependencyCycles(specs: Spec[]): string[][] {
  const edges = new Map<string, string[]>();
  for (const spec of specs) {
    const ids = new Set<string>(inferredDependencies(spec, specs).map((other) => other.id));
    for (const { entry } of effectiveDependencies(spec, specs)) {
      const other = dependencyTarget(entry, specs);
      if (other) ids.add(other.id);
    }
    edges.set(spec.id, [...ids]);
  }
  const cycles: string[][] = [];
  const state = new Map<string, 'open' | 'done'>();
  const stack: string[] = [];
  const visit = (id: string): void => {
    state.set(id, 'open');
    stack.push(id);
    for (const next of edges.get(id) ?? []) {
      if (!state.has(next)) visit(next);
      else if (state.get(next) === 'open') cycles.push(stack.slice(stack.indexOf(next)));
    }
    stack.pop();
    state.set(id, 'done');
  };
  for (const spec of specs) if (!state.has(spec.id)) visit(spec.id);
  return cycles;
}

/**
 * The pull request a card shows: the open one, or undefined when none is open (this
 * includes no pull requests). When several are open, the highest number, which is
 * the most recently opened, is shown.
 */
export function pullRequestToShow(pullRequests: LinkedPullRequest[] | undefined): LinkedPullRequest | undefined {
  return (pullRequests ?? []).filter((pr) => pr.open).sort((a, b) => b.number - a.number)[0];
}

// Type aliases, not interfaces: an interface has no implicit index signature,
// so it would not be assignable to the Json type the dashboard serves.
export type GraphNode = {
  id: string;
  title: string;
  /** The title of the spec's column. */
  state: string;
  /** The spec this node stands for no longer exists. */
  missing: boolean;
  /** The spec is part of a dependency cycle. */
  cycle: boolean;
  /** How many specs this one depends on. */
  dependencyCount: number;
  /** How many specs depend on this one. */
  dependentCount: number;
};

export type GraphEdge = {
  /** The spec that depends on `to`. */
  from: string;
  to: string;
  /** The edge is part of a dependency cycle. */
  cycle: boolean;
};

/**
 * The dependency graph of all specs, in every column: a node for each, and an edge
 * dependent -> dependency for each stored dependency. An id that is no spec gets a
 * "missing" node. Nodes and edges that are in a cycle (a spec that depends on itself
 * is one) are marked.
 */
export function dependencyGraph(specs: Spec[], flow: Flow): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const board = specs.filter((spec) => !spec.archived);
  const known = new Set(board.map((spec) => spec.id));
  const links: Array<{ from: string; to: string }> = [];
  const missing: string[] = [];
  for (const spec of board) {
    for (const to of new Set((spec.dependencies ?? []).map((entry) => dependencyTarget(entry, specs)?.id ?? entry))) {
      links.push({ from: spec.id, to });
      if (!known.has(to) && !missing.includes(to)) missing.push(to);
    }
  }
  const ids = [...board.map((spec) => spec.id), ...missing];

  // Strongly connected components (Tarjan): a component of two or more nodes is a cycle.
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const link of links) out.get(link.from)!.push(link.to);
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const component = new Map<string, number>();
  const size: number[] = [];
  const stack: string[] = [];
  const onStack = new Set<string>();
  const visit = (id: string): void => {
    index.set(id, index.size);
    low.set(id, index.get(id)!);
    stack.push(id);
    onStack.add(id);
    for (const next of out.get(id)!) {
      if (!index.has(next)) {
        visit(next);
        low.set(id, Math.min(low.get(id)!, low.get(next)!));
      } else if (onStack.has(next)) low.set(id, Math.min(low.get(id)!, index.get(next)!));
    }
    if (low.get(id) === index.get(id)) {
      const number = size.length;
      size.push(0);
      for (let top = ''; top !== id; ) {
        top = stack.pop()!;
        onStack.delete(top);
        component.set(top, number);
        size[number]++;
      }
    }
  };
  for (const id of ids) if (!index.has(id)) visit(id);
  const selfLoop = new Set(links.filter((link) => link.from === link.to).map((link) => link.from));
  const inCycle = (id: string): boolean => size[component.get(id)!] > 1 || selfLoop.has(id);

  const state = (spec: Spec): string => flow.columns.find((column) => column.id === spec.column)?.title ?? spec.column;
  const dependencyCount = (id: string): number => links.filter((link) => link.from === id).length;
  const dependentCount = (id: string): number => links.filter((link) => link.to === id).length;
  const nodes: GraphNode[] = [
    ...board.map((spec) => ({ id: spec.id, title: spec.title, state: state(spec), missing: false, cycle: inCycle(spec.id), dependencyCount: dependencyCount(spec.id), dependentCount: dependentCount(spec.id) })),
    ...missing.map((id) => ({ id, title: id, state: 'missing', missing: true, cycle: false, dependencyCount: 0, dependentCount: dependentCount(id) })),
  ];
  const edges = links.map((link) => ({
    ...link,
    cycle: link.from === link.to || (component.get(link.from) === component.get(link.to) && size[component.get(link.from)!] > 1),
  }));
  return { nodes, edges };
}

const idNumber = (spec: Spec): number => Number(spec.id.slice(1));

/** A claim ends after this long without activity. */
export const CLAIM_HOURS = 24;

/**
 * Whether a claim is stale: the latest of the issue's last activity and the spec branch's
 * last commit (both in ms) is more than 24 hours before `now`. With neither known, nothing says it is stale.
 */
export function isStale(now: number, lastActivity: number | undefined, lastCommit: number | undefined): boolean {
  const latest = Math.max(lastActivity ?? -Infinity, lastCommit ?? -Infinity);
  return latest !== -Infinity && now - latest > CLAIM_HOURS * 3_600_000;
}

/**
 * The latest sign of life of the claim held by `holders` (ms): the issue's last activity or the
 * time a holder was assigned. Assignments of anybody else do not count.
 */
export function claimActivity(
  seen: { assignees: Array<{ login: string; assignedAt: string }>; lastActivity?: string },
  holders: string[],
): number | undefined {
  const times = [seen.lastActivity, ...seen.assignees.filter((a) => holders.includes(a.login)).map((a) => a.assignedAt)]
    .map((time) => (time === undefined ? NaN : Date.parse(time)))
    .filter((time) => !Number.isNaN(time));
  return times.length > 0 ? Math.max(...times) : undefined;
}

export interface Selection {
  flow: Flow;
  specs: Spec[];
  /** Ids to leave out: the run has handled them already, or an agent is working on them. */
  skip?: ReadonlySet<string>;
  /** The signed-in GitHub login. Without it (no GitHub repository) claims are not looked at. */
  login?: string;
  /** The current time in ms, for the stale check; defaults to the clock. */
  now?: number;
  /** For each claimed spec: the issue's last activity and the branch's last commit (ms). Without an entry the claim is not stale. */
  activity?: ReadonlyMap<string, { activity?: number; commit?: number }>;
  /** What the board alone cannot tell, by spec id: a claim marker, a lease of files or a spent budget. */
  blocks?: ReadonlyMap<string, Block>;
}

/** Why a spec may not be worked on. `detail` says more where there is more to say; `waitsFor` goes with `dependency`. */
export interface Block {
  why: 'done' | 'marked' | 'conflict' | 'skipped' | 'claimed' | 'dependency' | 'wip' | 'leased' | 'budget';
  detail?: string;
  waitsFor?: string[];
}

/** A spec of the board: free when `blocked` is not set. */
export interface Eligibility {
  spec: Spec;
  blocked?: Block;
}

/** Whether somebody else holds a claim on the spec that is not stale. */
export function claimedByOther(spec: Spec, selection: Pick<Selection, 'login' | 'now' | 'activity'>): boolean {
  const { login, now = Date.now(), activity } = selection;
  if (login === undefined || !(spec.assignees ?? []).some((assignee) => assignee !== login)) return false;
  const seen = activity?.get(spec.id);
  return !(seen && isStale(now, seen.activity, seen.commit));
}

/**
 * Why a run leaves a spec that is not done alone, for the run's trace: it is marked "human needed", claimed by
 * another user, or waits for a dependency. Undefined for a spec the run may take, or one that is done.
 */
export function skipReason(spec: Spec, selection: Selection): 'marked' | 'claimed' | 'dependency' | undefined {
  const why = blockOf(spec, { ...selection, skip: undefined })?.why;
  return why === 'marked' || why === 'claimed' || why === 'dependency' ? why : undefined;
}

/**
 * Why a spec may not be worked on, or undefined when it is free. It is blocked when it is done, marked "human needed",
 * in conflict with its issue, skipped, claimed by another user (unless the claim is stale), waiting for a dependency,
 * when the column it would move to (other than the one that closes the issue) is full, or by an entry of `blocks`.
 */
function blockOf(spec: Spec, selection: Selection): Block | undefined {
  const { flow, specs, skip } = selection;
  const columns = flow.columns;
  const index = columns.findIndex((column) => column.id === spec.column);
  if (index < 0 || columns[index]!.closes) return { why: 'done' };
  if (spec.humanNeeded !== undefined) return { why: 'marked', detail: spec.humanNeeded };
  if (spec.theirs) return { why: 'conflict' };
  if (skip?.has(spec.id)) return { why: 'skipped' };
  if (claimedByOther(spec, selection)) return { why: 'claimed' };
  const waitsFor = waitingFor(spec, specs, flow);
  if (waitsFor.length > 0) return { why: 'dependency', waitsFor };
  const next = nextActiveColumn(flow, spec.column);
  if (next && !next.closes && next.wipLimit && specs.filter((other) => other.column === next.id).length >= next.wipLimit) {
    return { why: 'wip', detail: `${next.title} holds its limit of ${next.wipLimit}` };
  }
  return selection.blocks?.get(spec.id);
}

/** Every spec of the selection as free or blocked, with why. */
export function eligibility(selection: Selection): Eligibility[] {
  return selection.specs.map((spec) => {
    const blocked = blockOf(spec, selection);
    return blocked ? { spec, blocked } : { spec };
  });
}

/**
 * The next spec a run may work on, or undefined: of the free specs, the furthest along the flow comes first, so started
 * work is finished before new work begins; then board order.
 */
export function nextSpec(selection: Selection): Spec | undefined {
  const free = eligibility(selection).flatMap(({ spec, blocked }) => (blocked ? [] : [spec]));
  const position = (spec: Spec): number => selection.flow.columns.findIndex((column) => column.id === spec.column);
  return free.sort((a, b) => position(b) - position(a) || idNumber(a) - idNumber(b))[0];
}
