// The flow is the user's definition of the board: an ordered list of columns.
// Each column maps to a GitHub label (`flow:<id>`) and may hand cards to an agent.

import { readGuardrails } from '../guardrails/check.ts';
import type { Guardrails } from '../guardrails/check.ts';
import { cutText } from './local-paths.ts';
import { Refusal } from './refusal.ts';

export interface Column {
  id: string;
  title: string;
  /** Name of the agent that works on a spec when it enters this column. */
  agent?: string;
  /** Maximum number of specs allowed in the column. */
  wipLimit?: number;
  /** Specs in this column have their GitHub issue closed. */
  closes?: boolean;
  /** Names of the critic agents connected to this column; only a column with an agent may have any. */
  critics?: string[];
  /** How many times the critics may send the work back in this column; absent means the default (2). */
  criticRounds?: number;
  /** `false` marks a column that is switched off; it keeps its configuration. Absent means active. */
  active?: false;
  /** `session` marks a column whose work a harness session does: agent-mut starts no agent in it. Absent means its agent. */
  worker?: 'session';
}

/** The critic rounds that apply to a column that does not set its own. */
export const DEFAULT_CRITIC_ROUNDS = 2;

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

/** The only condition type at launch: every item of the spec's acceptance criteria is checked. */
export type Condition = 'all_criteria_checked';
const CONDITIONS: Condition[] = ['all_criteria_checked'];

/** Which moves a flow allows. Columns are referenced by id. Absent means no rules: any move is allowed. */
export interface FlowRules {
  /** Source column -> the columns it may move to. No entry: unrestricted. An empty list: no moves allowed. */
  allowedMoves: Record<string, string[]>;
  /** Target column -> the conditions a spec must meet to enter it. */
  requiredConditions: Record<string, Condition[]>;
}

/**
 * The project's checks, run by agent-mut in a sandbox for an agent with the `run` tool. Every
 * command is a list of arguments, program first; never a shell string.
 */
export interface Checks {
  /** Run first, with network access for package registries, and no project code: e.g. `npm ci --ignore-scripts`. */
  install: string[][];
  /** Run after, without network: e.g. `npx tsc --noEmit`. */
  commands: string[][];
  /** The time limit of one command. */
  timeoutSeconds: number;
}

export const DEFAULT_CHECK_TIMEOUT_SECONDS = 600;
const MAX_COMMANDS = 20;

/** The commands of one list from untrusted input: a list of argument lists, or text with one command per line. */
function commandList(raw: unknown, name: string): string[][] {
  let list: unknown[];
  if (raw === undefined || raw === null) list = [];
  else if (typeof raw === 'string') {
    // A line is split at spaces; a line that starts with `[` is a JSON list of arguments.
    list = raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        if (!line.startsWith('[')) return line.split(/\s+/);
        try {
          return JSON.parse(line) as unknown;
        } catch {
          throw new Refusal(`The ${name} command ${line} is not a valid list of arguments.`);
        }
      });
  } else if (Array.isArray(raw)) list = raw;
  else throw new Refusal(`The ${name} commands must be a list.`);
  if (list.length > MAX_COMMANDS) throw new Refusal(`There can be at most ${MAX_COMMANDS} ${name} commands.`);
  return list.map((command) => {
    if (!Array.isArray(command) || command.length === 0 || command.some((arg) => typeof arg !== 'string' || arg === '')) {
      throw new Refusal(`Every ${name} command must be a non-empty list of non-empty arguments.`);
    }
    return command as string[];
  });
}

/**
 * Checks from untrusted input; a part that is left out keeps its value in `base`. Throws an
 * Error that says what is wrong.
 */
export function readChecks(input: unknown, base?: Checks): Checks {
  const source = record(input) ?? {};
  let timeoutSeconds = base?.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS;
  if (source.timeoutSeconds !== undefined && source.timeoutSeconds !== '') {
    const value = typeof source.timeoutSeconds === 'string' ? Number(source.timeoutSeconds) : source.timeoutSeconds;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 86_400) {
      throw new Refusal('The time limit of a check must be a positive whole number of seconds.');
    }
    timeoutSeconds = value;
  }
  return {
    install: source.install === undefined ? (base?.install ?? []) : commandList(source.install, 'install'),
    commands: source.commands === undefined ? (base?.commands ?? []) : commandList(source.commands, 'check'),
    timeoutSeconds,
  };
}

export interface Flow {
  name: string;
  columns: Column[];
  /** Shared with the flow, so every workspace applies the same ones; absent means the defaults. */
  budgets?: Budgets;
  /** Shared with the flow; absent means no rules. */
  rules?: FlowRules;
  /** Protected paths and size limits for publishing; shared like the budgets. Absent means the defaults. */
  guardrails?: Guardrails;
  /** The commands agent-mut runs on an agent's change before it publishes; shared like the budgets. Absent means none. */
  checks?: Checks;
  /** The GitHub Project that shows the board, by its number at the repository's owner; absent means none. */
  project?: { number: number };
}

export const emptyRules = (): FlowRules => ({ allowedMoves: {}, requiredConditions: {} });

/**
 * Rules from untrusted input, checked against the columns of the flow. Throws an Error that says
 * what is wrong; with `lenient`, ids that are not columns of the flow are dropped instead.
 */
export function readRules(input: unknown, columns: Column[], lenient = false): FlowRules {
  const source = record(input) ?? {};
  const ids = new Set(columns.map((c) => c.id));
  const rules = emptyRules();
  const known = (id: string, where: string): boolean => {
    if (ids.has(id)) return true;
    if (lenient) return false;
    throw new Refusal(`The rules name "${id}" in ${where}, which is not a column of this flow.`, { missing: { item: 'flow column' } });
  };
  for (const [from, targets] of Object.entries(record(source.allowedMoves) ?? {})) {
    if (!known(from, 'allowed moves')) continue;
    if (!Array.isArray(targets)) throw new Refusal(`The allowed moves of "${from}" must be a list of columns.`, { reason: 'The allowed moves of a column must be a list of columns.' });
    const list = targets.filter((t): t is string => typeof t === 'string' && known(t, 'allowed moves'));
    if (list.length !== targets.length && !lenient) throw new Refusal(`The allowed moves of "${from}" must be a list of column ids.`, { reason: 'The allowed moves of a column must be a list of column ids.' });
    rules.allowedMoves[from] = [...new Set(list)];
  }
  for (const [to, conditions] of Object.entries(record(source.requiredConditions) ?? {})) {
    if (!known(to, 'required conditions')) continue;
    if (!Array.isArray(conditions)) throw new Refusal(`The required conditions of "${to}" must be a list.`, { reason: 'The required conditions of a column must be a list.' });
    const list = conditions.filter((c): c is Condition => CONDITIONS.includes(c as Condition));
    if (list.length !== conditions.length && !lenient) throw new Refusal(`The only supported condition is "${CONDITIONS[0]}".`);
    if (list.length > 0) rules.requiredConditions[to] = [...new Set(list)];
  }
  return rules;
}

export type MoveCheck = { allowed: true } | { allowed: false; rule: 'inactive_column' | 'allowed_moves' | Condition; message: string };

/** The acceptance criteria of a spec body: the checklist items under its "Acceptance criteria" heading. */
export function acceptanceCriteria(body: string): { checked: number; total: number } {
  let inSection = false;
  let checked = 0;
  let total = 0;
  for (const line of body.split('\n')) {
    const heading = /^#{1,6}\s+(.*?)\s*$/.exec(line);
    if (heading) {
      inSection = /^acceptance criteria\b/i.test(heading[1]!);
      continue;
    }
    const item = inSection ? /^\s*[-*]\s+\[([ xX])\]/.exec(line) : null;
    if (item) {
      total++;
      if (item[1] !== ' ') checked++;
    }
  }
  return { checked, total };
}

/**
 * Where the allowed moves of a column lead, with switched-off columns skipped: a target that is off stands for the
 * nearest active column further in the direction of the move. A card in a switched-off column, which only sync or
 * `rebuild` puts there, may also go to the nearest active column on either side, so no rule holds it there.
 */
function allowedTargets(flow: Flow, fromColumn: string, allowed: readonly string[]): string[] {
  const position = (id: string): number => flow.columns.findIndex((column) => column.id === id);
  const from = position(fromColumn);
  const targets = allowed.flatMap((id): Column[] => {
    const column = flow.columns[position(id)];
    if (!column) return [];
    if (isActiveColumn(flow, column)) return [column];
    const beyond = position(id) > from ? nextActiveColumn(flow, id) : previousActiveColumn(flow, id);
    return beyond ? [beyond] : [];
  });
  const source = flow.columns[from];
  if (source && !isActiveColumn(flow, source)) targets.push(...[previousActiveColumn(flow, fromColumn), nextActiveColumn(flow, fromColumn)].flatMap((column) => column ?? []));
  return [...new Set(targets.map((column) => column.id))];
}

/**
 * Checks a move against this flow: an inactive column takes no card, then its rules: allowed moves first, then required
 * conditions. Unknown column ids are ignored. A refusal names the broken rule.
 */
export function checkMove(flow: Flow, spec: { body: string }, fromColumn: string, toColumn: string): MoveCheck {
  if (fromColumn === toColumn) return { allowed: true };
  const off = switchedOffRefusal(flow, toColumn);
  if (off) return { allowed: false, rule: 'inactive_column', message: off };
  const rules = flow.rules;
  if (!rules) return { allowed: true };
  const title = (id: string): string => flow.columns.find((c) => c.id === id)?.title ?? id;
  const known = (id: string): boolean => flow.columns.some((c) => c.id === id);
  const allowed = rules.allowedMoves[fromColumn];
  if (allowed && known(fromColumn)) {
    const targets = allowedTargets(flow, fromColumn, allowed);
    if (!targets.includes(toColumn)) {
      const only = targets.length === 0 ? 'cannot move anywhere' : `can only move to ${targets.map(title).join(' or ')}`;
      return { allowed: false, rule: 'allowed_moves', message: `${title(fromColumn)} ${only}, not to ${title(toColumn)}.` };
    }
  }
  if (known(toColumn) && rules.requiredConditions[toColumn]?.includes('all_criteria_checked')) {
    const { checked, total } = acceptanceCriteria(spec.body);
    if (checked < total) {
      return {
        allowed: false,
        rule: 'all_criteria_checked',
        message: `${title(toColumn)} requires all acceptance criteria to be checked (${checked} of ${total} checked).`,
      };
    }
  }
  return { allowed: true };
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
      throw new Refusal(`The budget ${scope} ${key} must be a positive whole number.`);
    }
    return value;
  };
  return {
    spec: { modelRuns: figure('spec', 'modelRuns'), minutes: figure('spec', 'minutes'), attempts: figure('spec', 'attempts') },
    run: { modelRuns: figure('run', 'modelRuns'), hours: figure('run', 'hours') },
  };
}

export const SPEC_LABEL = 'spec';
/** On the issue of an iteration (work done outside the board); such an issue is never a card. */
export const ITERATION_LABEL = 'iteration';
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

/** The id of the flow that is active until another is picked. A flow's id is apart from its title `name`. */
export const DEFAULT_FLOW_ID = 'full';
/** The ids of the flows agent-mut ships; a copy cannot take one. */
export const SHIPPED_FLOW_IDS: readonly string[] = [DEFAULT_FLOW_ID, 'short', 'board'];
export const FLOW_ID = /^[a-z0-9-]{1,32}$/;

/** What belongs to one flow. Budgets, guardrails, checks and the project belong to the workspace. */
export type FlowDefinition = Pick<Flow, 'name' | 'columns' | 'rules'>;

/** `.agent-mut/flows.json`: the active id, and the flows as they were when they were last left or copied. */
export interface Flows {
  active: string;
  flows: Record<string, FlowDefinition>;
}

export const definitionOf = ({ name, columns, rules }: FlowDefinition): FlowDefinition => ({ name, columns, ...(rules ? { rules } : {}) });

/** The flows from untrusted input: only `active` and the normalized definitions are kept. */
export function readFlows(input: unknown): Flows {
  const source = record(input);
  const flows: Flows['flows'] = {};
  for (const [id, entry] of Object.entries(record(source?.flows) ?? {})) {
    if (!FLOW_ID.test(id)) continue;
    try {
      flows[id] = definitionOf(normalizeFlow(entry));
    } catch {
      // An entry that is no flow is left out.
    }
  }
  const active = typeof source?.active === 'string' && FLOW_ID.test(source.active) ? source.active : DEFAULT_FLOW_ID;
  return { active, flows };
}

/**
 * A shipped flow as it is first made for a workspace. A column of `short` that `current` has too takes its agent,
 * critics, critic rounds, limit and worker from there; `board` never has agents. `full` is never made this way: it is
 * always the active flow or a stored one.
 */
export function shippedFlow(id: 'short' | 'board', current: Flow): FlowDefinition {
  if (id === 'board') {
    return { name: 'Plain board', columns: [{ id: 'backlog', title: 'Backlog' }, { id: 'doing', title: 'Doing' }, { id: 'done', title: 'Done', closes: true }] };
  }
  const columns: Column[] = [
    { id: 'backlog', title: 'Backlog' },
    { id: 'build', title: 'Build', wipLimit: 3 },
    { id: 'review', title: 'Review' },
    { id: 'done', title: 'Done', closes: true },
  ];
  return {
    name: 'Short flow',
    columns: columns.map((column) => {
      const own = current.columns.find((c) => c.id === column.id);
      if (!own) return column;
      const { agent, critics, criticRounds, wipLimit, worker } = own;
      const { id: columnId, title, closes } = column;
      return { id: columnId, title, ...(closes ? { closes } : {}), agent, critics, criticRounds, wipLimit, worker };
    }),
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
  if (!Array.isArray(rawColumns) || rawColumns.length === 0) throw new Refusal('A flow needs at least one column.');
  if (rawColumns.length > MAX_COLUMNS) throw new Refusal(`A flow can have at most ${MAX_COLUMNS} columns.`);

  // Ids that the input already carries are reserved first, so a new column never takes one.
  const taken = new Set<string>();
  for (const raw of rawColumns) {
    const id = record(raw)?.id;
    if (typeof id === 'string' && COLUMN_ID.test(id)) {
      if (taken.has(id)) throw new Refusal(`Two columns share the id "${id}".`, { reason: 'Two columns share one id.' });
      taken.add(id);
    }
  }

  const columns = rawColumns.map((raw): Column => {
    const item = record(raw);
    const title = typeof item?.title === 'string' ? item.title.trim() : '';
    if (!title) throw new Refusal('Every column needs a title.');
    if (title.length > MAX_TITLE) throw new Refusal(`Column title "${title.slice(0, 20)}…" is longer than ${MAX_TITLE} characters.`);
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
    const rawCritics = item?.critics;
    if (Array.isArray(rawCritics)) {
      const critics = [...new Set(rawCritics.filter((c): c is string => typeof c === 'string' && c.trim() !== '').map((c) => c.trim()))];
      if (critics.length > 0) column.critics = critics;
    }
    const rounds = item?.criticRounds;
    if (typeof rounds === 'number' && Number.isInteger(rounds) && rounds >= 0) column.criticRounds = rounds;
    // Only an explicit `false` switches a column off, so a flow without the field stays as it was.
    if (item?.active === false) column.active = false;
    // Only `session` is stored: any other value means the column's agent.
    if (item?.worker === 'session') column.worker = 'session';
    return column;
  });

  const name = typeof source?.name === 'string' && source.name.trim() ? cutText(source.name.trim(), 80) : 'Flow';
  // A budget that is not valid is ignored, so the defaults apply rather than no limit at all.
  let budgets: Budgets | undefined;
  if (source?.budgets !== undefined) {
    try {
      budgets = readBudgets(source.budgets);
    } catch {
      budgets = undefined;
    }
  }
  // Rules that name a column that is gone are dropped, so a removed column never leaves a stale rule.
  const rules = source?.rules !== undefined ? readRules(source.rules, columns, true) : undefined;
  const hasRules = rules && (Object.keys(rules.allowedMoves).length > 0 || Object.keys(rules.requiredConditions).length > 0);
  // Guardrails that are not valid are ignored too, so the defaults apply.
  let guardrails: Guardrails | undefined;
  if (source?.guardrails !== undefined) {
    try {
      guardrails = readGuardrails(source.guardrails);
    } catch {
      guardrails = undefined;
    }
  }
  // Checks that are not valid are dropped: nothing runs rather than something unexpected.
  let checks: Checks | undefined;
  if (source?.checks !== undefined) {
    try {
      checks = readChecks(source.checks);
    } catch {
      checks = undefined;
    }
  }
  const number = record(source?.project)?.number;
  const project = typeof number === 'number' && Number.isInteger(number) && number > 0 ? { number } : undefined;
  return { name, columns, ...(budgets ? { budgets } : {}), ...(hasRules ? { rules } : {}), ...(guardrails ? { guardrails } : {}), ...(checks ? { checks } : {}), ...(project ? { project } : {}) };
}

/**
 * The column of `current` that a proposed one stands for: the one with its `id`, or, without an id, the one with its
 * exact title whose id no proposed column (`ids`) has.
 */
function currentColumn(item: Record<string, unknown>, ids: ReadonlySet<unknown>, current: readonly Column[]): Column | undefined {
  return item.id
    ? current.find((column) => column.id === item.id)
    : current.find((column) => !ids.has(column.id) && column.title === String(item.title).trim());
}

/**
 * The columns of a proposed flow, each switched off or on as its column in `current` is, whatever the proposal says: a
 * change of the flow does not switch a column, and a new column is active. With `switches` (`config set`), an `active`
 * that the proposal holds counts instead.
 */
export function keepActive(proposed: unknown[], current: readonly Column[], switches = false): unknown[] {
  const ids = new Set(proposed.map((column) => record(column)?.id));
  return proposed.map((raw) => {
    const item = record(raw);
    if (!item) return raw;
    if (!switches || item.active === undefined) return { ...item, active: currentColumn(item, ids, current)?.active };
    if (typeof item.active !== 'boolean') throw new Refusal(`The "active" of "${String(item.title).trim()}" must be true or false.`);
    return item;
  });
}

/**
 * The columns of a proposed flow, each worked as its column in `current` is, under the same terms as `keepActive`: with
 * `workers` (`config set`), a `worker` that the proposal holds counts instead.
 */
export function keepWorker(proposed: unknown[], current: readonly Column[], workers = false): unknown[] {
  const ids = new Set(proposed.map((column) => record(column)?.id));
  return proposed.map((raw) => {
    const item = record(raw);
    if (!item) return raw;
    if (!workers || item.worker === undefined) return { ...item, worker: currentColumn(item, ids, current)?.worker };
    if (item.worker !== 'agent' && item.worker !== 'session') throw new Refusal(`The "worker" of "${String(item.title).trim()}" must be "agent" or "session".`);
    return item;
  });
}

/**
 * The columns of a proposed flow with the critics and critic rounds of `current` where the proposal leaves them out
 * (absent or null): a column is the one with its `id`, or, without an id, the one with its exact title. `critics: []`
 * removes them. A column proposed without an agent cannot have critics, so those it leaves out are not kept.
 */
export function keepCritics(proposed: unknown[], current: readonly Column[]): unknown[] {
  const ids = new Set(proposed.map((column) => record(column)?.id));
  return proposed.map((raw) => {
    const item = record(raw);
    if (!item) return raw;
    const source = currentColumn(item, ids, current);
    const merged = { ...item };
    const hasAgent = typeof item.agent === 'string' && item.agent.trim() !== '' && item.agent !== 'none';
    for (const key of ['critics', 'criticRounds'] as const) {
      if (merged[key] !== undefined && merged[key] !== null) continue;
      if (source?.[key] === undefined || (key === 'critics' && !hasAgent)) delete merged[key];
      else merged[key] = source[key];
    }
    return merged;
  });
}

/**
 * Whether the column is active in effect: the first column and a closing column always are, whatever is stored (sync or a
 * hand edit can leave them switched off). Every read of `Column.active` goes through here.
 */
export function isActiveColumn(flow: Flow, column: Column): boolean {
  return column.active !== false || column.closes === true || column.id === flow.columns[0]?.id;
}

/** Why the column takes no card; undefined when it takes one, and for an id that no column has. */
export function switchedOffRefusal(flow: Flow, columnId: string): string | undefined {
  const column = flow.columns.find((c) => c.id === columnId);
  if (!column || isActiveColumn(flow, column)) return undefined;
  return `"${column.title}" is switched off, so it takes no card. Switch "${column.title}" on first, with the action flow.switchColumn.`;
}

/**
 * Whether a session does the work of the column: it is active, has an active agent (`agentOf` finds it) and its worker
 * is `session`. Every check of the behaviour and both displays ask here.
 */
export function isSessionColumn(flow: Flow, columnId: string, agentOf: (name: string) => { active?: false } | undefined): boolean {
  const column = flow.columns.find((c) => c.id === columnId);
  if (column?.worker !== 'session' || !column.agent || !isActiveColumn(flow, column)) return false;
  const agent = agentOf(column.agent);
  return agent !== undefined && agent.active !== false;
}

/** What is said where agent-mut leaves a card to a session. */
export const sessionWait = (title: string): string => `"${title}" waits for a session: \`work next\` or \`work take\` picks the card up`;

/** The columns that are active in effect, in the order of the flow. */
export function activeColumns(flow: Flow): Column[] {
  return flow.columns.filter((column) => isActiveColumn(flow, column));
}

/**
 * The nearest active column after `columnId`, which may itself be inactive; undefined when there is none, or when the
 * flow has no column with that id.
 */
export function nextActiveColumn(flow: Flow, columnId: string): Column | undefined {
  const index = flow.columns.findIndex((column) => column.id === columnId);
  return index < 0 ? undefined : flow.columns.slice(index + 1).find((column) => isActiveColumn(flow, column));
}

/** The nearest active column before `columnId`, under the same terms as `nextActiveColumn`. */
export function previousActiveColumn(flow: Flow, columnId: string): Column | undefined {
  const index = flow.columns.findIndex((column) => column.id === columnId);
  return index < 0 ? undefined : flow.columns.slice(0, index).findLast((column) => isActiveColumn(flow, column));
}

/**
 * Refuses a change of the flow from `before` to `after` that would newly leave a switched-off column as the first or a
 * closing one, move an already switched-off column to the end, or newly switch off a column that holds `cards`. What
 * `before` already has is not refused, so a flow that sync or a hand edit left so can still be saved. Every change of the
 * columns by a person asks here; sync and `rebuild` do not.
 */
export function checkSwitchOff(before: Flow, after: Flow, cards: readonly { column: string }[]): void {
  const previous = new Map(before.columns.map((column) => [column.id, column]));
  after.columns.forEach((column, index) => {
    const old = previous.get(column.id);
    if (column.active === false) {
      const wasOff = old?.active === false;
      // The end of the flow takes no column that is off already; a switch itself only protects the first and closing ones.
      const place =
        index === 0 && !(wasOff && before.columns[0] === old)
          ? 'first'
          : column.closes && !(wasOff && old?.closes)
            ? 'closing'
            : wasOff && index === after.columns.length - 1 && before.columns.at(-1) !== old
              ? 'last'
              : undefined;
      if (place) {
        throw new Refusal(
          wasOff
            ? `"${column.title}" is switched off, so it cannot be the ${place} column. Switch "${column.title}" on first, with the action flow.switchColumn.`
            : `"${column.title}" is the ${place} column, so it cannot be switched off.`,
        );
      }
    }
    if (old && isActiveColumn(before, old) && !isActiveColumn(after, column)) {
      const held = cards.filter((card) => card.column === column.id).length;
      if (held > 0) {
        throw new Refusal(`"${column.title}" holds ${held} ${held === 1 ? 'card' : 'cards'}, so it cannot be switched off. Move ${held === 1 ? 'it' : 'them'} to another column first.`);
      }
    }
  });
}

/** The column a spec belongs to when its own column no longer exists. */
export function fallbackColumn(flow: Flow): string {
  return flow.columns[0]!.id;
}
