// Runs as issues: a run record flagged `outbox` is one issue labelled `agent-mut:run`, opened when the run starts, and
// updated with its summary and closed when it ends. It holds a readable summary and a hidden block; no free text of the
// run (the stop reason, the step messages, the commands) is posted, since it can hold local paths and the repository is
// public. What GitHub has confirmed is appended to `.agent-mut/runs-posted.jsonl`. The postings are made by
// `flushOutbox`, under its lock. Run issues are no specs and are not added to the Project.

import { appendFileSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { hidden, writerCheck } from '../bus/marker.ts';
import type { RunRecord, Store } from '../core/store.ts';
import { GitHubRateLimitError, GitHubUnreachableError } from './gh.ts';
import type { AuthoredIssue, GitHub } from './gh.ts';

export const RUN_LABEL = 'agent-mut:run';
export const RUNS_POSTED_FILE = 'runs-posted.jsonl';
/** The longest body GitHub takes for an issue. */
export const BODY_LIMIT = 65_536;
/** The summary names at most this many specs; the block holds them all, unless it is truncated. */
const SUMMARY_SPECS = 50;

/** The hidden block of a run issue. */
export interface RunBlock {
  v: 1;
  id: string;
  host: string;
  /** The process that ran the run, on `host`. */
  pid: number;
  startedAt: string;
  endedAt?: string;
  state: RunRecord['status'] | 'interrupted';
  use: RunRecord['use'];
  /** The issue numbers of the specs the run started. */
  issues: number[];
  /** The run record without its free text. */
  record: {
    limits: RunRecord['limits'];
    specs: string[];
    steps: Array<{ time: string; spec?: string }>;
    skipped?: RunRecord['skipped'];
  };
  /** Set when lists of the record were cut to fit the body. */
  truncated?: true;
}

const BLOCK = /<!-- agent-mut:run (\{[^\n]*\}) -->/;

export function blockOf(run: RunRecord, store: Store): RunBlock {
  return {
    v: 1,
    id: run.id,
    host: run.host ?? hostname(),
    pid: run.pid ?? 0,
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    state: run.interrupted ? 'interrupted' : run.status,
    use: run.use,
    issues: run.specs.flatMap((id) => store.getSpec(id)?.issue ?? []),
    record: {
      limits: run.limits,
      specs: run.specs,
      steps: run.steps.map(({ time, spec }) => ({ time, ...(spec ? { spec } : {}) })),
      ...(run.skipped ? { skipped: run.skipped } : {}),
    },
  };
}

function render(block: RunBlock): string {
  const named = block.issues.slice(0, SUMMARY_SPECS).map((issue) => `#${issue}`);
  if (block.issues.length > named.length) named.push(`and ${block.issues.length - named.length} more`);
  const { agentRuns, modelRuns = 0, seconds } = block.use;
  return [
    `This issue records an **agent-mut run** on ${block.host}. It is written by agent-mut.`,
    '',
    `- State: ${block.state}`,
    `- Started: ${block.startedAt}`,
    ...(block.endedAt ? [`- Ended: ${block.endedAt}`] : []),
    `- Specs: ${named.join(', ') || 'none yet'}`,
    `- Totals: ${agentRuns} agent runs, ${modelRuns} model runs, ${seconds} s`,
    '',
    `<!-- agent-mut:run ${hidden(block)} -->`,
  ].join('\n');
}

/**
 * The body of a run issue, within GitHub's limit: the detail lists are cut until it fits (steps first, then skipped specs,
 * then specs). The identity, state and totals always stay, so that a run can always be closed.
 */
export function renderRunBody(block: RunBlock): string {
  let next = block;
  let body = render(next);
  while (body.length > BODY_LIMIT) {
    const { record, issues } = next;
    if (record.steps.length > 0) next = { ...next, record: { ...record, steps: record.steps.slice(0, record.steps.length >> 1) } };
    else if (record.skipped?.length) next = { ...next, record: { ...record, skipped: record.skipped.slice(0, record.skipped.length >> 1) } };
    else if (record.specs.length > 0 || issues.length > 0) {
      next = { ...next, record: { ...record, specs: record.specs.slice(0, record.specs.length >> 1) }, issues: issues.slice(0, issues.length >> 1) };
    } else break;
    next = { ...next, truncated: true };
    body = render(next);
  }
  return body;
}

export function parseRunBody(body: string): RunBlock | undefined {
  const match = BLOCK.exec(body);
  if (!match) return undefined;
  try {
    const block = JSON.parse(match[1]!) as RunBlock;
    const valid = block?.v === 1 && typeof block.id === 'string' && typeof block.host === 'string' && Number.isInteger(block.pid) && typeof block.startedAt === 'string';
    return valid && block.use && block.record && Array.isArray(block.issues) ? block : undefined;
  } catch {
    return undefined;
  }
}

/** Every run issue with a block whose author may write to the repository, the lowest number first. */
async function runIssues(github: GitHub): Promise<Array<{ issue: AuthoredIssue; block: RunBlock }>> {
  const isWriter = writerCheck(github, Date.now);
  // Our own issue counts without the check; asked only when there is one, so that no run issue asks nothing.
  let me: string | undefined;
  const found: Array<{ issue: AuthoredIssue; block: RunBlock }> = [];
  for (const issue of (await github.listLabelled(RUN_LABEL)).sort((a, b) => a.number - b.number)) {
    const block = parseRunBody(issue.body);
    if (block && (issue.author === (me ??= await github.currentLogin()) || (await isWriter(issue.author)))) found.push({ issue, block });
  }
  return found;
}

/** The issue of each run that GitHub has, and whether it has confirmed it closed. */
export function postedRuns(store: Store): Map<string, { issue: number; closed?: true }> {
  let text = '';
  try {
    text = readFileSync(join(store.dir, RUNS_POSTED_FILE), 'utf8');
  } catch {
    // Nothing was posted yet.
  }
  const posted = new Map<string, { issue: number; closed?: true }>();
  for (const line of text.split('\n')) {
    try {
      const { id, issue, closed } = JSON.parse(line) as { id?: unknown; issue?: unknown; closed?: unknown };
      if (typeof id === 'string' && typeof issue === 'number') posted.set(id, { issue, ...(closed === true ? { closed } : {}) });
    } catch {
      // An empty or cut off line: the run is looked up by its id again.
    }
  }
  return posted;
}

const confirm = (store: Store, id: string, issue: number, closed: boolean): void =>
  appendFileSync(join(store.dir, RUNS_POSTED_FILE), `${JSON.stringify({ id, issue, ...(closed ? { closed: true } : {}) })}\n`);

/** The flagged runs whose latest state GitHub has not confirmed. A record without the flag is old history. */
export function pendingRuns(store: Store): RunRecord[] {
  const posted = postedRuns(store);
  return store.runIds().flatMap((id) => {
    const entry = posted.get(id);
    if (entry?.closed) return [];
    const run = store.readRun(id);
    // An open issue of a running run is up to date until the run ends.
    return run?.outbox && !(entry && run.status === 'running') ? [run] : [];
  });
}

/**
 * Opens, updates and closes the issues of the pending runs. `alive` says whether the lock is still held; a run is left as
 * soon as it is not. Returns why runs stay unposted.
 */
export async function postRuns(store: Store, github: GitHub, alive: () => boolean): Promise<string | undefined> {
  const runs = pendingRuns(store);
  if (runs.length === 0) return undefined;
  let problem: string | undefined;
  let listed: Awaited<ReturnType<typeof runIssues>> | undefined;
  for (const run of runs) {
    try {
      const final = run.status !== 'running';
      let issue = postedRuns(store).get(run.id)?.issue;
      let open = true;
      let written = false;
      if (issue === undefined) {
        // Looked up first: the reply to an earlier create may have been lost.
        listed ??= await runIssues(github);
        const found = listed.find((entry) => entry.block.id === run.id)?.issue;
        if (found) {
          issue = found.number;
          open = found.state === 'open';
        } else {
          if (!alive()) return problem;
          await github.ensureLabels([{ name: RUN_LABEL, color: '5319e7', description: 'An autonomous run of agent-mut' }]);
          issue = (await github.createIssue({ title: `agent-mut run ${run.id}`, body: renderRunBody(blockOf(run, store)), labels: [RUN_LABEL] })).number;
          written = true;
        }
        confirm(store, run.id, issue, false);
      }
      if (!final) continue;
      if (!alive()) return problem;
      if (!written) await github.editIssue(issue, { body: renderRunBody(blockOf(run, store)) });
      if (open) await github.setState(issue, 'closed');
      confirm(store, run.id, issue, true);
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
      if (error instanceof GitHubUnreachableError || error instanceof GitHubRateLimitError) break;
    }
  }
  return problem;
}

/** Whether a process of this host is there. */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Closes, as interrupted, the open run issues that dead processes of this host left. A run whose local record says it
 * ended is left to `postRuns`, so that a run that finished is never closed as interrupted.
 */
export async function closeDeadRuns(store: Store, github: GitHub, alive: () => boolean): Promise<string | undefined> {
  try {
    for (const { issue, block } of await runIssues(github)) {
      if (issue.state !== 'open' || block.host !== hostname() || processAlive(block.pid)) continue;
      const local = store.readRun(block.id);
      if (local && local.status !== 'running') continue;
      if (!alive()) break;
      const endedAt = new Date().toISOString();
      await github.editIssue(issue.number, { body: renderRunBody({ ...block, state: 'interrupted', endedAt }) });
      await github.setState(issue.number, 'closed');
      if (local) store.saveRun({ ...local, status: 'stopped', interrupted: true, endedAt, current: undefined, stopReason: 'the process of the run ended' });
      confirm(store, block.id, issue.number, true);
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Keeps the open run issues for the views. Never throws: after a failure what was read before stays. */
export async function refreshRuns(store: Store, github: GitHub): Promise<{ problem?: string }> {
  try {
    const runs = (await runIssues(github))
      .filter(({ issue }) => issue.state === 'open')
      .map(({ issue, block }) => ({ id: block.id, host: block.host, startedAt: block.startedAt, issue: issue.number }));
    store.saveRemoteRuns({ repo: github.repo, runs });
    return {};
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}
