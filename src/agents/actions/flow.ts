// The built-in agents that own the flow: its columns, budgets, rules, guardrails and checks.
// All of them are part of the flow, so they are shared; only an admin changes them.

import type { JsonObject } from '../../core/json.ts';
import { checkBase, checkFields, columnFields, ruleFields } from '../../api/drafted.ts';
import { Bus, newPeerId } from '../../bus/bus.ts';
import { missingItem } from '../../core/failures.ts';
import { FLOW_ID, SHIPPED_FLOW_IDS, activeColumns, checkSwitchOff, effectiveBudgets, emptyRules, isActiveColumn, keepActive, keepWorker, normalizeFlow, readBudgets, readChecks, readRules, shippedFlow } from '../../core/flow.ts';
import type { Column, Flow, FlowRules } from '../../core/flow.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Spec, Store } from '../../core/store.ts';
import { effectiveGuardrails, readGuardrails } from '../../guardrails/check.ts';
import { requireAdminStep } from '../step-trace.ts';
import { runInProgress } from './run.ts';
import { errorMessage, failAction, textOf } from '../runtime.ts';
import type { Agent, Busy, Context, Handler } from '../runtime.ts';
import { isRecord } from '../steps/shared.ts';

// ---------------------------------------------------------------------------
// flow: defines the columns of the board.

/** The most rounds of critics that the Flow tab accepts; the command line has no upper limit. */
const MAX_TAB_ROUNDS = 5;

/** The rounds typed in the Flow tab's field; an empty field, and a column without an agent, have none. */
function roundsFromTab(item: Record<string, unknown>, agent: unknown): number | undefined {
  const text = String(item.criticRoundsText ?? '').trim();
  if (typeof agent !== 'string' || agent === 'none' || text === '') return undefined;
  if (!/^\d+$/.test(text) || Number(text) > MAX_TAB_ROUNDS) {
    throw new Refusal(`The critic rounds of "${String(item.title).trim()}" must be a whole number from 0 to ${MAX_TAB_ROUNDS}.`);
  }
  return Number(text);
}

function columnsFromUi(input: JsonObject): Array<Record<string, unknown>> {
  if (!Array.isArray(input.columns)) throw new Refusal('The action did not carry the flow.');
  return input.columns.map((row) => {
    const item = isRecord(row) ? row : {};
    const agent = Array.isArray(item.agentSel) ? item.agentSel[0] : undefined;
    // The Flow tab sends the critics as `criticSel`; the command line and the chat send `critics`.
    const critics = Array.isArray(item.criticSel) ? item.criticSel : item.critics;
    // The Flow tab's buttons send `fromTab`, and their rounds are what its field holds; others send `criticRounds`.
    const criticRounds = input.fromTab === true ? roundsFromTab(item, agent) : item.criticRounds;
    return { id: item.id, title: item.title, agent: typeof agent === 'string' ? agent : undefined, wipLimit: item.wip, closes: item.closes, critics, criticRounds, active: item.active, worker: item.worker };
  });
}

/** Refuses critics that cannot work: on a column without an agent, unknown, or not marked as critics; and bad rounds. */
function checkCritics(context: Context, raw: unknown[], columns: Column[]): void {
  raw.forEach((row, index) => {
    const item = isRecord(row) ? row : {};
    const title = columns[index]?.title ?? String(item.title);
    if (item.critics !== undefined && (!Array.isArray(item.critics) || item.critics.some((c) => typeof c !== 'string'))) {
      throw new Refusal(`The critics of "${title}" must be a list of agent names.`);
    }
    const rounds = item.criticRounds;
    if (rounds !== undefined && rounds !== null && (typeof rounds !== 'number' || !Number.isInteger(rounds) || rounds < 0)) {
      throw new Refusal(`The critic rounds of "${title}" must be a whole number, 0 or more.`);
    }
  });
  for (const column of columns) {
    if (!column.critics) continue;
    if (!column.agent) throw new Refusal(`"${column.title}" has no agent, so it cannot have critics.`);
    for (const name of column.critics) {
      const agent = context.store.getAgent(name);
      if (!agent) throw new Refusal(`There is no critic named "${name}" (column "${column.title}").`);
      if (agent.role !== 'critic') throw new Refusal(`The agent "${name}" is not a critic (column "${column.title}"); mark it as a critic in the Agents tab.`);
    }
  }
}

/** Whether the column has an agent that exists; one that is only switched off counts. */
const hasAgent = (context: Context, column: Column): boolean => column.agent !== undefined && context.store.getAgent(column.agent) !== undefined;

/** Refuses to set the worker of a column that is switched off or has no agent. */
function checkWorker(context: Context, flow: Flow, column: Column): void {
  if (!isActiveColumn(flow, column)) throw new Refusal(`"${column.title}" is switched off, so its worker cannot be set. Switch "${column.title}" on first, with the action flow.switchColumn.`);
  if (!hasAgent(context, column)) throw new Refusal(`"${column.title}" has no agent, so its worker cannot be set. Assign one in the Flow tab.`);
}

export function applyFlow(context: Context, columns: unknown[], note: string, switches = false): void {
  const { store, dashboard } = context;
  // Each column keeps its own switch and worker, whatever the Flow tab or the assistant send. Only `config set` passes `switches`.
  const proposed = keepWorker(keepActive(columns, store.flow.columns, switches), store.flow.columns, switches);
  const flow = normalizeFlow({ name: store.flow.name, columns: proposed, budgets: store.flow.budgets, rules: store.flow.rules, guardrails: store.flow.guardrails, checks: store.flow.checks, project: store.flow.project });
  for (const column of flow.columns) {
    if (column.agent && !store.getAgent(column.agent)) throw new Refusal(`There is no agent named "${column.agent}".`, { missing: { item: 'agent', name: column.agent } });
  }
  checkCritics(context, columns, flow.columns);
  checkSwitchOff(store.flow, flow, store.specs());
  // Only a worker that `config set` changes is checked: a stored one may stay on a column that is off.
  if (switches) {
    for (const column of flow.columns) {
      if (store.flow.columns.find((c) => c.id === column.id)?.worker !== column.worker) checkWorker(context, flow, column);
    }
  }
  store.setFlow(flow, { dirty: true });
  context.changes?.push(note);
  store.log('flow', note);
  dashboard.status(`Flow saved: ${flow.columns.map((c) => c.title).join(' → ')}. Sync to share it.`);
}

/**
 * `columns` with the column `id` put directly before the previous shown one (`step` -1) or directly after the next
 * shown one (1); the others keep their order. Without `shown` every column is shown. Undefined when there is none.
 */
export function movedColumns<T extends { id?: unknown }>(columns: T[], id: unknown, step: -1 | 1, shown?: ReadonlySet<unknown>): T[] | undefined {
  const from = columns.findIndex((c) => c.id === id);
  if (from < 0) return undefined;
  let to = from + step;
  while (shown && columns[to] !== undefined && !shown.has(columns[to]!.id)) to += step;
  if (columns[to] === undefined) return undefined;
  const result = columns.filter((_, index) => index !== from);
  // Taking the column out first makes the target's old position "before it" going up and "after it" going down.
  result.splice(to, 0, columns[from]!);
  return result;
}

/** The refusal for a column that the request does not hold, by its title when the flow still has it. */
function missingColumn(input: JsonObject, context: Context): void {
  const title = context.store.flow.columns.find((c) => c.id === input.id)?.title;
  failAction(context, 'flow', missingItem({ outcome: 'nothing' }, 'flow column', title));
}

/** A request of the web app's Flow tab names the columns it was made from (see api/drafted.ts). */
const checkColumns = (input: JsonObject, context: Context): void => checkBase(context, input.base, () => columnFields(context.store));

function reorder(input: JsonObject, context: Context, step: -1 | 1): void {
  checkColumns(input, context);
  const shown = Array.isArray(input.shown) ? new Set<unknown>(input.shown) : undefined;
  const columns = columnsFromUi(input);
  if (!columns.some((c) => c.id === input.id)) return missingColumn(input, context);
  const moved = movedColumns(columns, input.id, step, shown);
  // Already the first or the last one shown: the column is as far as it goes.
  if (!moved) return;
  applyFlow(context, moved, `moved the column "${String(columns.find((c) => c.id === input.id)!.title)}"`);
}

/**
 * Switches one column off or on. Its `active` field is all that changes, so the column keeps its configuration. The only
 * other change of the columns that sets the switch is `config set flow.columns` (`switches` of `flow.save`).
 */
function switchColumn(input: JsonObject, context: Context): void {
  const { store, dashboard } = context;
  const { flow } = store;
  const column = flow.columns.find((c) => c.id === input.id);
  if (!column) return missingColumn(input, context);
  if (typeof input.active !== 'boolean') throw new Refusal('Say whether the column is to be switched on or off.');
  const active = input.active;
  const state = active ? 'on' : 'off';
  const withSwitch = (on: boolean): Column[] =>
    flow.columns.map((c) => {
      if (c !== column) return c;
      const { active: _active, ...rest } = c;
      return on ? rest : { ...rest, active: false as const };
    });
  // Checked as a switch from on, so that a first or closing column that is stored as off is refused too.
  if (!active && isActiveColumn(flow, column)) checkSwitchOff({ ...flow, columns: withSwitch(true) }, { ...flow, columns: withSwitch(false) }, store.specs());
  if ((column.active !== false) === active) {
    dashboard.status(`"${column.title}" is already switched ${state}.`);
    return;
  }
  store.setFlow({ ...flow, columns: withSwitch(active) }, { dirty: true });
  const note = `switched the column "${column.title}" ${state}`;
  context.changes?.push(note);
  store.log('flow', note);
  dashboard.status(`"${column.title}" is switched ${state}. Sync to share it.`);
}

/**
 * Sets who works one column (`id`) or every active column that has an agent (`all`). Its `worker` field is all that
 * changes. The only other change that sets it is `config set flow.columns` (`switches` of `flow.save`).
 */
function setWorker(input: JsonObject, context: Context): void {
  const { store, dashboard } = context;
  const { flow } = store;
  const { worker } = input;
  if ((input.id === undefined) === (input.all !== true)) throw new Refusal('Name one column with "id", or every column with "all": true.');
  const column = flow.columns.find((c) => c.id === input.id);
  if (input.all !== true && !column) return missingColumn(input, context);
  if (worker !== 'agent' && worker !== 'session') throw new Refusal('The worker of a column must be "agent" or "session".');
  if (column) checkWorker(context, flow, column);
  const targets = column ? [column] : flow.columns.filter((c) => isActiveColumn(flow, c) && hasAgent(context, c));
  const value = worker === 'session' ? worker : undefined;
  const changed = new Set(targets.filter((c) => c.worker !== value));
  if (changed.size === 0) {
    dashboard.status(column ? `"${column.title}" is already worked by ${worker === 'session' ? 'a session' : 'its agent'}.` : 'No column needed a change. Nothing was changed.');
    return;
  }
  const columns = flow.columns.map((c): Column => {
    if (!changed.has(c)) return c;
    const { worker: _worker, ...rest } = c;
    return value ? { ...rest, worker: value } : rest;
  });
  store.setFlow({ ...flow, columns }, { dirty: true });
  const names = [...changed].map((c) => `"${c.title}"`).join(', ');
  const note = `set the worker of ${changed.size === 1 ? 'the column' : 'the columns'} ${names} to ${worker}`;
  context.changes?.push(note);
  store.log('flow', note);
  dashboard.status(`${names} ${changed.size === 1 ? 'is' : 'are'} now worked by ${worker === 'session' ? 'a session' : 'agent-mut'}. Sync to share it.`);
}

/**
 * The flow that picking `id` would make active: the stored one, else a shipped one as first made. The budgets,
 * guardrails, checks and project stay those of the workspace.
 */
function targetFlow(store: Store, id: string): Flow {
  const { flows } = store.flows();
  const definition = Object.hasOwn(flows, id) ? flows[id] : id === 'short' || id === 'board' ? shippedFlow(id, store.flow) : undefined;
  if (!definition) throw new Refusal(`There is no flow named "${id}".`);
  const { budgets, guardrails, checks, project } = store.flow;
  return normalizeFlow({ budgets, guardrails, checks, project, ...definition });
}

/** A card that a session holds a claim on. A card in a closing column has no work to claim. */
async function claimedCard({ store, bus, github }: Context): Promise<Spec | undefined> {
  // A process without a peer of its own still reads the claims: `heldClaim` writes nothing.
  const reader = bus ?? (github && new Bus({ github, dir: store.dir, id: newPeerId(), harness: 'cli' }));
  if (!reader) return undefined;
  const closing = new Set(store.flow.columns.filter((c) => c.closes).map((c) => c.id));
  for (const spec of store.specs()) {
    if (spec.issue !== undefined && !closing.has(spec.column) && (await reader.heldClaim(spec.issue))) return spec;
  }
  return undefined;
}

/** Refuses a switch to `next` that would leave a card in a column that is not there or is switched off. */
function checkStranded(store: Store, id: string, next: Flow): void {
  const takes = activeColumns(next);
  const stranded = store.specs().filter((spec) => !takes.some((column) => column.id === spec.column));
  if (stranded.length === 0) return;
  const cards = stranded.map((spec) => {
    const column = store.flow.columns.find((c) => c.id === spec.column)?.title ?? spec.column;
    return `"${spec.title}"${spec.issue === undefined ? '' : ` (#${spec.issue})`} in "${column}"`;
  });
  throw new Refusal(`Switching to "${id}" would strand cards: ${cards.join(', ')}. Move them first to one of: ${takes.map((c) => c.title).join(', ')}.`);
}

/** What this process is doing that refuses a switch; undefined when nothing. */
export function busyNow(context: Context): Busy | undefined {
  const run = runInProgress(context);
  const agent = context.store.running.size > 0;
  return run || agent ? { run, agent } : undefined;
}

/** Makes the flow `id` the active one. `config set flow.active` comes here too. */
async function useFlow(input: JsonObject, context: Context): Promise<void> {
  const { store, dashboard } = context;
  const id = textOf(input, 'id', 80);
  const already = (): boolean => id === store.activeFlowId();
  if (already()) return dashboard.status(`"${id}" is already the active flow. Nothing was changed.`);
  targetFlow(store, id);
  const claimed = await claimedCard(context);
  // Everything is read again after that wait, and nothing waits from here to the write.
  if (already()) return dashboard.status(`"${id}" is already the active flow. Nothing was changed.`);
  const next = targetFlow(store, id);
  const busy = context.busyElsewhere ?? busyNow(context);
  if (busy?.run) throw new Refusal('A run is going, so the flow cannot be switched. Stop the run first.');
  if (busy?.agent) throw new Refusal('An agent is working, so the flow cannot be switched. Wait until it has finished.');
  if (claimed) throw new Refusal(`A session holds a claim on "${claimed.title}", so the flow cannot be switched. Release the claim first.`);
  checkStranded(store, id, next);
  try {
    store.switchFlow(id, next);
  } catch {
    // The raw error names a local path.
    throw new Refusal('The flow could not be written. Check that the files in .agent-mut/ can be written.');
  }
  const note = `switched to the flow "${id}"`;
  context.changes?.push(note);
  store.log('flow', note);
  dashboard.status(`The flow "${id}" is active: ${next.columns.map((c) => c.title).join(' → ')}. Sync to share it.`);
}

/** Saves a copy of the active flow under a new name. */
function copyFlow(input: JsonObject, context: Context): void {
  const { store, dashboard } = context;
  const id = typeof input.id === 'string' ? input.id : '';
  if (!FLOW_ID.test(id)) throw new Refusal(`"${id.slice(0, 40)}" is not a valid flow name: use 1 to 32 lowercase letters, digits and hyphens.`);
  if (SHIPPED_FLOW_IDS.includes(id)) throw new Refusal(`"${id}" is the name of a shipped flow. Choose another name.`);
  const { active, flows } = store.flows();
  if (id === active || Object.hasOwn(flows, id)) throw new Refusal(`There is already a flow named "${id}". Choose another name.`);
  store.copyFlow(id);
  const note = `copied the active flow to "${id}"`;
  context.changes?.push(note);
  store.log('flow', note);
  dashboard.status(`Saved the flow "${id}"; "${active}" stays active. Sync to share it.`);
}

/** Refuses the change, and says why, unless the user is an admin. */
const adminOnly = (handler: Handler): Handler => async (input, context) => {
  await requireAdminStep(context, 'change-columns', 'change the board columns');
  await handler(input, context);
};

export const flowAgent: Agent = {
  name: 'flow',
  description: 'Defines the columns of the board and the agent of each column.',
  actions: {
    save: adminOnly((input, context) => {
      checkColumns(input, context);
      applyFlow(context, columnsFromUi(input), 'saved the flow', input.switches === true);
    }),
    add: adminOnly((input, context) => {
      const title = textOf(input, 'title', 80);
      if (!title) throw new Refusal('Type a name for the new column.');
      checkColumns(input, context);
      applyFlow(context, [...columnsFromUi(input), { title }], `added the column "${title}"`);
    }),
    remove: adminOnly((input, context) => {
      checkColumns(input, context);
      const columns = columnsFromUi(input);
      const removed = columns.find((c) => c.id === input.id);
      if (!removed) return missingColumn(input, context);
      applyFlow(context, columns.filter((c) => c !== removed), `removed the column "${String(removed.title)}"`);
    }),
    up: adminOnly((input, context) => reorder(input, context, -1)),
    down: adminOnly((input, context) => reorder(input, context, 1)),
    switchColumn: adminOnly(switchColumn),
    setWorker: adminOnly(setWorker),
    use: adminOnly(useFlow),
    copy: adminOnly(copyFlow),
  },
};

// ---------------------------------------------------------------------------
// budget: the limits on model runs, time and attempts. They are part of the flow, so they are shared.

export const budgetAgent: Agent = {
  name: 'budget',
  description: 'Changes the budgets that limit model runs, time and attempts. Only an admin can.',
  actions: {
    save: async (input, context) => {
      await requireAdminStep(context, 'change-budgets', 'change the budgets');
      const { store, dashboard } = context;
      // Figures that are left out keep their value; every figure must be a positive whole number.
      const budgets = readBudgets(input, effectiveBudgets(store.flow));
      store.setFlow({ ...store.flow, budgets }, { dirty: true });
      context.changes?.push('changed the budgets');
      const { spec, run } = budgets;
      store.log('flow', `changed the budgets: per spec ${spec.modelRuns} model runs, ${spec.minutes} minutes, ${spec.attempts} attempts; per run ${run.modelRuns} model runs, ${run.hours} hours`);
      dashboard.status('Budgets saved. Sync to share them.');
    },
  },
};

// ---------------------------------------------------------------------------
// rules: which columns a spec may move to, and what must hold to enter a column. Part of the flow.

/** The rules from the editor's rows (one per column) or from a `rules` object. */
function rulesFromInput(input: JsonObject, current: FlowRules | undefined): unknown {
  if (!Array.isArray(input.rows)) return input.rules;
  const rules = emptyRules();
  // A column that the rows do not hold (a view of the rules list hides it) keeps the rules it has.
  const sent = new Set(input.rows.flatMap((row) => (isRecord(row) && typeof row.id === 'string' ? [row.id] : [])));
  for (const [id, targets] of Object.entries(current?.allowedMoves ?? {})) if (!sent.has(id)) rules.allowedMoves[id] = [...targets];
  for (const [id, conditions] of Object.entries(current?.requiredConditions ?? {})) if (!sent.has(id)) rules.requiredConditions[id] = [...conditions];
  for (const row of input.rows) {
    const item = isRecord(row) ? row : {};
    if (typeof item.id !== 'string') continue;
    // Restricting is explicit: an unrestricted column has no entry, a restricted one with no target allows no move.
    if (item.restrict === true) rules.allowedMoves[item.id] = Array.isArray(item.targets) ? item.targets.filter((t): t is string => typeof t === 'string') : [];
    if (item.criteria === true) rules.requiredConditions[item.id] = ['all_criteria_checked'];
  }
  return rules;
}

export const rulesAgent: Agent = {
  name: 'rules',
  description: 'Defines which moves the flow allows and which conditions a spec must meet to enter a column. Only an admin can.',
  actions: {
    save: async (input, context) => {
      await requireAdminStep(context, 'change-rules', 'change the flow rules');
      const { store, dashboard } = context;
      checkBase(context, input.base, () => ruleFields(store.flow.rules));
      // Every column id must belong to this flow; nothing is saved otherwise.
      const rules = readRules(rulesFromInput(input, store.flow.rules), store.flow.columns);
      store.setFlow({ ...store.flow, rules }, { dirty: true });
      context.changes?.push('changed the flow rules');
      store.log('flow', 'changed the flow rules');
      dashboard.status('Flow rules saved. Sync to share them.');
    },
  },
};

// ---------------------------------------------------------------------------
// guardrails: the paths an agent may never publish a change to, and the size above which a change waits for a person.
// Part of the flow like the budgets; only an admin changes them. Reading them is open (they are in the flow).

export const guardrailsAgent: Agent = {
  name: 'guardrails',
  description: 'Changes the protected paths and the size limits for publishing. Only an admin can.',
  actions: {
    save: async (input, context) => {
      await requireAdminStep(context, 'change-guardrails', 'change the protected paths and size limits');
      const { store, dashboard } = context;
      // Parts that are left out keep their value.
      let guardrails;
      try {
        guardrails = effectiveGuardrails(readGuardrails(input, effectiveGuardrails(store.flow.guardrails)));
      } catch (error) {
        // `readGuardrails` throws only to say what is wrong with the input, in a full sentence.
        throw new Refusal(errorMessage(error));
      }
      store.setFlow({ ...store.flow, guardrails }, { dirty: true });
      context.changes?.push('changed the guardrails');
      const { maxFiles, maxLines } = guardrails.sizeLimits;
      store.log('flow', `changed the guardrails: protected paths ${guardrails.protectedPaths.join(', ')}; size limit ${maxFiles} files, ${maxLines} lines`);
      dashboard.status('Guardrails saved. Sync to share them.');
    },
  },
};

// ---------------------------------------------------------------------------
// checks: the commands agent-mut runs, in a sandbox, on the change of an agent with the `run` tool.
// Part of the flow like the budgets; only an admin changes them. Reading them is open (they are in the flow).

export const checksAgent: Agent = {
  name: 'checks',
  description: "Declares the install and check commands that agent-mut runs on an agent's change before it publishes. Only an admin can.",
  actions: {
    save: async (input, context) => {
      await requireAdminStep(context, 'change-checks', 'change the checks');
      const { store, dashboard } = context;
      checkBase(context, input.base, () => checkFields(store));
      // Parts that are left out keep their value.
      const checks = readChecks(input, store.flow.checks);
      store.setFlow({ ...store.flow, checks }, { dirty: true });
      context.changes?.push('changed the checks');
      store.log('flow', `changed the checks: ${checks.install.length} install and ${checks.commands.length} check commands, ${checks.timeoutSeconds} seconds each`);
      dashboard.status('Checks saved. Sync to share them.');
    },
  },
};
