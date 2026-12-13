// The flow is the user's definition of the board: an ordered list of columns.
// Each column maps to a GitHub label (`flow:<id>`) and may hand cards to an agent.

import { readGuardrails } from '../guardrails/check.ts';
import type { Guardrails } from '../guardrails/check.ts';

export interface Column {
  id: string;
  title: string;
  /** Name of the agent that works on a spec when it enters this column. */
  agent?: string;
  /** Maximum number of specs allowed in the column. */
  wipLimit?: number;
  /** Specs in this column have their GitHub issue closed. */
  closes?: boolean;
}

/** Hard limits on what agents may use. Only model runs, time and attempts are counted; money is not. */
export interface Budgets {
  /** For one spec, across all its agent runs. */
  spec: { modelRuns: number; minutes: number; attempts: number };
  /** For one autonomous run. */
  run: { modelRuns: number; hours: number };
}

/** The budgets that apply until an admin changes them. */
export const DEFAULT_BUDGETS: Budgets = {
  spec: { modelRuns: 20, minutes: 60, attempts: 3 },
  run: { modelRuns: 200, hours: 8 },
};

export interface Flow {
  name: string;
  columns: Column[];
  /** Shared with the flow, so every workspace applies the same ones; absent means the defaults. */
  budgets?: Budgets;
  /** Protected paths and size limits for publishing; shared like the budgets. Absent means the defaults. */
  guardrails?: Guardrails;
}

/** The budgets in force: the ones an admin set, else the defaults. */
export const effectiveBudgets = (flow: Flow): Budgets => flow.budgets ?? DEFAULT_BUDGETS;

/**
 * Budgets from untrusted input: every figure must be a positive whole number, and a
 * figure that is left out keeps its value in `base`. Throws an Error that says what is wrong.
 */
export function readBudgets(input: unknown, base: Budgets = DEFAULT_BUDGETS): Budgets {
  const source = record(input) ?? {};
  const figure = (scope: 'spec' | 'run', key: string): number => {
    const raw = record(source[scope])?.[key];
    const fallback = (base[scope] as Record<string, number>)[key]!;
    if (raw === undefined) return fallback;
    const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1_000_000) {
      throw new Error(`The budget ${scope} ${key} must be a positive whole number.`);
    }
    return value;
  };
  return {
    spec: { modelRuns: figure('spec', 'modelRuns'), minutes: figure('spec', 'minutes'), attempts: figure('spec', 'attempts') },
    run: { modelRuns: figure('run', 'modelRuns'), hours: figure('run', 'hours') },
  };
}

export const SPEC_LABEL = 'spec';
/** On an issue whose spec waits for a person; a run and the column agents leave it alone. */
export const HUMAN_LABEL = 'human needed';
export const FLOW_LABEL_PREFIX = 'flow:';
export const columnLabel = (columnId: string): string => `${FLOW_LABEL_PREFIX}${columnId}`;

const COLUMN_ID = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_TITLE = 40;
const MAX_COLUMNS = 12;

export function defaultFlow(): Flow {
  return {
    name: 'Spec-driven development',
    columns: [
      { id: 'backlog', title: 'Backlog' },
      { id: 'spec', title: 'Spec', agent: 'spec-writer' },
      { id: 'plan', title: 'Plan', agent: 'planner' },
      { id: 'build', title: 'Build', wipLimit: 3 },
      { id: 'review', title: 'Review' },
      { id: 'done', title: 'Done', closes: true },
    ],
    budgets: structuredClone(DEFAULT_BUDGETS),
  };
}

/** A column id derived from a title: lowercase letters, digits and underscores. */
export function slug(title: string, taken: Set<string>): string {
  let base = title
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 30);
  if (!/^[a-z]/.test(base)) base = `c_${base}`.replace(/_$/, '');
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}_${n}`;
  return id;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Turns untrusted input (the UI, a GitHub issue, a language model) into a valid
 * flow, or throws an Error that says what is wrong.
 */
export function normalizeFlow(input: unknown): Flow {
  const source = record(input);
  const rawColumns = source?.columns;
  if (!Array.isArray(rawColumns) || rawColumns.length === 0) throw new Error('A flow needs at least one column.');
  if (rawColumns.length > MAX_COLUMNS) throw new Error(`A flow can have at most ${MAX_COLUMNS} columns.`);

  // Ids that the input already carries are reserved first, so a new column never takes one.
  const taken = new Set<string>();
  for (const raw of rawColumns) {
    const id = record(raw)?.id;
    if (typeof id === 'string' && COLUMN_ID.test(id)) {
      if (taken.has(id)) throw new Error(`Two columns share the id "${id}".`);
      taken.add(id);
    }
  }

  const columns = rawColumns.map((raw): Column => {
    const item = record(raw);
    const title = typeof item?.title === 'string' ? item.title.trim() : '';
    if (!title) throw new Error('Every column needs a title.');
    if (title.length > MAX_TITLE) throw new Error(`Column title "${title.slice(0, 20)}…" is longer than ${MAX_TITLE} characters.`);
    let id = typeof item?.id === 'string' && COLUMN_ID.test(item.id) ? item.id : '';
    if (!id) {
      id = slug(title, taken);
      taken.add(id);
    }
    const column: Column = { id, title };
    if (typeof item?.agent === 'string' && item.agent.trim() && item.agent !== 'none') column.agent = item.agent.trim();
    const wip = Number(item?.wipLimit);
    if (Number.isInteger(wip) && wip > 0) column.wipLimit = wip;
    if (item?.closes === true) column.closes = true;
    return column;
  });

  const name = typeof source?.name === 'string' && source.name.trim() ? source.name.trim().slice(0, 80) : 'Flow';
  // A budget that is not valid is ignored, so the defaults apply rather than no limit at all.
  let budgets: Budgets | undefined;
  if (source?.budgets !== undefined) {
    try {
      budgets = readBudgets(source.budgets);
    } catch {
      budgets = undefined;
    }
  }
  // Guardrails that are not valid are ignored too, so the defaults apply.
  let guardrails: Guardrails | undefined;
  if (source?.guardrails !== undefined) {
    try {
      guardrails = readGuardrails(source.guardrails);
    } catch {
      guardrails = undefined;
    }
  }
  return { name, columns, ...(budgets ? { budgets } : {}), ...(guardrails ? { guardrails } : {}) };
}

/** The column a spec belongs to when its own column no longer exists. */
export function fallbackColumn(flow: Flow): string {
  return flow.columns[0]!.id;
}
