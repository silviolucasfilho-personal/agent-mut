// The built-in agents that own the flow: its columns, budgets, rules, guardrails and checks.
// All of them are part of the flow, so they are shared; only an admin changes them.

import type { JsonObject } from '../../a2ui/protocol.ts';
import { effectiveBudgets, emptyRules, normalizeFlow, readBudgets, readChecks, readRules } from '../../core/flow.ts';
import type { FlowRules } from '../../core/flow.ts';
import { effectiveGuardrails, readGuardrails } from '../../guardrails/check.ts';
import { requireAdminStep } from '../step-trace.ts';
import { textOf } from '../runtime.ts';
import type { Agent, Context, Handler } from '../runtime.ts';
import { isRecord } from '../steps/shared.ts';

// ---------------------------------------------------------------------------
// flow: defines the columns of the board.

function columnsFromUi(input: JsonObject): Array<Record<string, unknown>> {
  if (!Array.isArray(input.columns)) throw new Error('The action did not carry the flow.');
  return input.columns.map((row) => {
    const item = isRecord(row) ? row : {};
    const agent = Array.isArray(item.agentSel) ? item.agentSel[0] : undefined;
    return { id: item.id, title: item.title, agent: typeof agent === 'string' ? agent : undefined, wipLimit: item.wip, closes: item.closes };
  });
}

export function applyFlow(context: Context, columns: unknown[], note: string): void {
  const { store, dashboard } = context;
  const flow = normalizeFlow({ name: store.flow.name, columns, budgets: store.flow.budgets, rules: store.flow.rules, guardrails: store.flow.guardrails, checks: store.flow.checks });
  for (const column of flow.columns) {
    if (column.agent && !store.getAgent(column.agent)) throw new Error(`There is no agent named "${column.agent}".`);
  }
  store.setFlow(flow, { dirty: true });
  store.log('flow', note);
  dashboard.status(`Flow saved: ${flow.columns.map((c) => c.title).join(' → ')}. Sync to share it.`);
}

function reorder(input: JsonObject, context: Context, offset: number): void {
  const columns = columnsFromUi(input);
  const index = columns.findIndex((c) => c.id === input.id);
  const target = index + offset;
  if (index < 0 || target < 0 || target >= columns.length) return;
  [columns[index], columns[target]] = [columns[target]!, columns[index]!];
  applyFlow(context, columns, `moved the column "${String(columns[target]!.title)}"`);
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
    save: adminOnly((input, context) => applyFlow(context, columnsFromUi(input), 'saved the flow')),
    add: adminOnly((input, context) => {
      const title = textOf(input, 'title', 80);
      if (!title) throw new Error('Type a name for the new column.');
      applyFlow(context, [...columnsFromUi(input), { title }], `added the column "${title}"`);
    }),
    remove: adminOnly((input, context) => {
      const columns = columnsFromUi(input);
      const removed = columns.find((c) => c.id === input.id);
      if (!removed) return;
      applyFlow(context, columns.filter((c) => c !== removed), `removed the column "${String(removed.title)}"`);
    }),
    up: adminOnly((input, context) => reorder(input, context, -1)),
    down: adminOnly((input, context) => reorder(input, context, 1)),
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
      // Every column id must belong to this flow; nothing is saved otherwise.
      const rules = readRules(rulesFromInput(input, store.flow.rules), store.flow.columns);
      store.setFlow({ ...store.flow, rules }, { dirty: true });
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
      const guardrails = effectiveGuardrails(readGuardrails(input, effectiveGuardrails(store.flow.guardrails)));
      store.setFlow({ ...store.flow, guardrails }, { dirty: true });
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
      // Parts that are left out keep their value.
      const checks = readChecks(input, store.flow.checks);
      store.setFlow({ ...store.flow, checks }, { dirty: true });
      store.log('flow', `changed the checks: ${checks.install.length} install and ${checks.commands.length} check commands, ${checks.timeoutSeconds} seconds each`);
      dashboard.status('Checks saved. Sync to share them.');
    },
  },
};
