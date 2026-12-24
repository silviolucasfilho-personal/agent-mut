// Spec budget usage, counted from the records of every workspace. Also what a machine carries over from `usage.json`,
// and the record of a step that is still running.

import { readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { Recorded, StepEntry, UsageEntry, Used } from './ledger.ts';

/** Usage that only `usage.json` held, of this machine; written once, when the records became the source. */
export const CARRY_FILE = 'usage-carry.json';
/** One file per running step, so that the use of a step whose process died is not lost. */
export const OPEN_DIR = 'open';

export interface Carry {
  at: string;
  /** Old local records that are from before the count of their spec last started again: they count no more here. */
  skip: string[];
  specs: Record<string, Used & { stoppedBy?: string }>;
}

export type OpenStep = StepEntry & { id: string; used: Used };

export interface Usage extends Used {
  stoppedBy?: string;
}

const count = (value: unknown): number => (typeof value === 'number' && value >= 0 && Number.isFinite(value) ? value : 0);

/** What one record counts. An old step line has no `used`: its model calls and time count, its attempt does not. */
function usedBy(entry: StepEntry | UsageEntry): Used {
  if (entry.used) return { modelRuns: count(entry.used.modelRuns), attempts: count(entry.used.attempts), seconds: count(entry.used.seconds) };
  return { modelRuns: count((entry as StepEntry).modelCalls), attempts: 0, seconds: Math.floor(count(entry.seconds)) };
}

/** What a session says its work used; every figure is optional. */
export interface Reported {
  tokensIn?: number;
  tokensOut?: number;
  cost?: number;
}

/**
 * The figures of the record of a step by an external worker: agent-mut made no model call for it, so it counts nothing
 * against the budgets, and a figure that was not reported is left out, not 0.
 */
export function externalUse({ tokensIn, tokensOut, cost }: Reported): Pick<StepEntry, 'modelCalls' | 'tokens' | 'cost' | 'used'> {
  const tokens = { ...(tokensIn === undefined ? {} : { input: tokensIn }), ...(tokensOut === undefined ? {} : { output: tokensOut }) };
  return {
    modelCalls: 0,
    ...(Object.keys(tokens).length > 0 ? { tokens } : {}),
    ...(cost === undefined ? {} : { cost }),
    used: { modelRuns: 0, attempts: 0, seconds: 0 },
  };
}

/** The use of one spec: its records in the order they ended, with the carry-over at its time. */
export function usageOf(records: Recorded[], specId: string, carry?: Carry): Usage {
  const mine = records.filter((e): e is StepEntry | UsageEntry => e.kind !== 'call' && e.spec === specId);
  const carried = carry?.specs[specId];
  if (carried) {
    const { stoppedBy, ...used } = carried;
    mine.unshift({ kind: 'usage', id: 'carry', time: carry!.at, ended: carry!.at, seconds: 0, spec: specId, agent: 'budget', outcome: 'done', used, ...(stoppedBy ? { stopped: stoppedBy } : {}) });
  }
  let total: Usage = { modelRuns: 0, attempts: 0, seconds: 0 };
  // The sort is stable: of two records with the same time, the one appended first comes first.
  for (const entry of mine.sort((a, b) => String(a.ended).localeCompare(String(b.ended)))) {
    if (entry.kind === 'usage' && entry.reset) {
      total = { modelRuns: 0, attempts: 0, seconds: 0 };
      continue;
    }
    const used = usedBy(entry);
    total.modelRuns += used.modelRuns;
    total.seconds += used.seconds;
    total.attempts = entry.kind === 'step' && entry.clean ? 0 : total.attempts + used.attempts;
    if (typeof entry.stopped === 'string') total.stoppedBy = entry.stopped;
  }
  return total;
}

/**
 * The carry-over for the content of `usage.json`: for each spec, what it holds less what the local step lines of the
 * period add up to, never below zero. The period is taken to be the newest lines whose model calls fit in the count.
 */
export function carryFrom(saved: unknown, local: Recorded[], ids: string[], at: string): Carry {
  const carry: Carry = { at, skip: [], specs: {} };
  const source = saved !== null && typeof saved === 'object' ? (saved as Record<string, Record<string, unknown> | null>) : {};
  const within = new Map<string, { modelRuns: number; seconds: number; full?: boolean }>();
  for (let i = local.length - 1; i >= 0; i--) {
    const entry = local[i]!;
    if (entry.kind !== 'step' || entry.used) continue;
    const sum = within.get(entry.spec) ?? { modelRuns: 0, seconds: 0 };
    within.set(entry.spec, sum);
    const used = usedBy(entry);
    sum.full ||= !source[entry.spec] || sum.modelRuns + used.modelRuns > count(source[entry.spec]!.modelRuns);
    if (sum.full) carry.skip.push(ids[i]!);
    else {
      sum.modelRuns += used.modelRuns;
      sum.seconds += used.seconds;
    }
  }
  for (const [id, raw] of Object.entries(source)) {
    if (raw === null || typeof raw !== 'object') continue;
    const sum = within.get(id);
    carry.specs[id] = {
      modelRuns: Math.max(0, count(raw.modelRuns) - (sum?.modelRuns ?? 0)),
      attempts: count(raw.attempts),
      seconds: Math.max(0, count(raw.seconds) - (sum?.seconds ?? 0)),
      ...(typeof raw.stoppedBy === 'string' ? { stoppedBy: raw.stoppedBy } : {}),
    };
  }
  return carry;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** The content of the file of a running step. */
export const openFile = (step: OpenStep): string => JSON.stringify({ pid: process.pid, host: hostname(), step }) + '\n';

/**
 * The steps that a dead process of this host left unfinished, closed as interrupted; their files are removed. A step
 * whose line is already in the ledger (`known`) only has its file removed.
 */
export function takeInterrupted(dir: string, known: Set<string>, read = (path: string): string => readFileSync(path, 'utf8')): StepEntry[] {
  const open = join(dir, OPEN_DIR);
  let files: string[];
  try {
    files = readdirSync(open);
  } catch {
    return [];
  }
  // Only the records themselves: a process that died while writing one leaves a `.tmp` copy beside it.
  return files.filter((file) => file.endsWith('.json')).flatMap((file) => {
    try {
      const { pid, host, step } = JSON.parse(read(join(open, file))) as { pid: number; host: string; step: OpenStep };
      if (host !== hostname() || !Number.isInteger(pid) || alive(pid)) return [];
      // Only the process that removes the file closes the step: two that start together both read it.
      try {
        unlinkSync(join(open, file));
      } catch {
        return [];
      }
      if (known.has(step.id)) return [];
      return [{ ...step, seconds: step.used.seconds, outcome: 'failed' as const, reason: 'interrupted: the process ended during the step' }];
    } catch {
      // Being written, or not a record: left as it is.
      return [];
    }
  });
}
