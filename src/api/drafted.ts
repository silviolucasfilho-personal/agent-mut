// What the Flow and Agents tabs of the web app type drafts against. An area answers these fields, a save of a draft
// sends back the ones it was typed against (`base`), and the action compares them with what the store holds then. Both
// sides are in the same form: built here, redacted, without the flags of the redactor. web/drafts.js builds the same
// form from an area's answer.

import { isDeepStrictEqual } from 'node:util';
import { harnessList } from '../agents/harness.ts';
import type { Context } from '../agents/runtime.ts';
import { flowData } from '../agents/views/data.ts';
import { FailureError, refusedRequest } from '../core/failures.ts';
import type { FlowRules } from '../core/flow.ts';
import type { AgentDef, Store } from '../core/store.ts';
import { createRedactor, editable, free } from './redact.ts';

export const CHANGED_OUTSIDE = 'Changed outside this window.';

/** The columns as the `flow` area answers them. */
export const columnFields = (store: Store) =>
  store.flow.columns.map((column) => ({
    id: column.id,
    title: editable(column.title),
    agent: column.agent ?? '',
    wipLimit: column.wipLimit ?? null,
    closes: column.closes === true,
    critics: [...(column.critics ?? [])],
    criticRounds: column.criticRounds ?? null,
  }));

/** The fields that *Save checks* saves. The commands are text a person edits. */
export function checkFields(store: Store) {
  const shown = flowData(store).checks as { install: string; commands: string; timeoutSeconds: string };
  return { install: editable(shown.install), commands: editable(shown.commands), timeoutSeconds: shown.timeoutSeconds };
}

/** The rules by column id, without the columns that have none, so that an added column without rules changes nothing. */
export function ruleFields(rules: FlowRules | undefined): Record<string, { restrict: boolean; targets: string[]; criteria: boolean }> {
  const ids = [...new Set([...Object.keys(rules?.allowedMoves ?? {}), ...Object.keys(rules?.requiredConditions ?? {})])];
  return Object.fromEntries(
    ids.flatMap((id): Array<[string, { restrict: boolean; targets: string[]; criteria: boolean }]> => {
      const targets = rules?.allowedMoves[id];
      const criteria = rules?.requiredConditions[id]?.includes('all_criteria_checked') === true;
      return targets === undefined && !criteria ? [] : [[id, { restrict: targets !== undefined, targets: [...(targets ?? [])].sort(), criteria }]];
    }),
  );
}

/** The fields of the editor of an agent. */
export const agentFields = (agent: AgentDef) => ({
  description: free(agent.description),
  instructions: free(agent.instructions),
  tools: [...agent.tools],
  critic: agent.role === 'critic',
  harness: harnessList(agent),
  model: agent.model ?? '',
});

/** Takes out the `redacted` flags that the redactor adds. */
function unflagged(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unflagged);
  if (value === null || typeof value !== 'object') return value;
  const kept = Object.entries(value).filter(([key]) => key !== 'redacted');
  return Object.fromEntries(kept.map(([key, item]) => [key, unflagged(item)] as const));
}

/**
 * Refuses a save whose draft was typed against another value than the store holds now; nothing is written then. A
 * request without a `base`, as the command line sends it, is not checked. The store is reread first, and the caller
 * writes without waiting for anything in between, so that two requests of this app cannot interleave.
 */
export function checkBase(context: Context, base: unknown, current: () => unknown): void {
  if (base === undefined) return;
  context.store.readChanges();
  const held = current();
  const shown = held === undefined ? null : unflagged(createRedactor({ projectDir: context.store.projectDir })(held));
  if (!isDeepStrictEqual(shown, base)) throw new FailureError(refusedRequest({ outcome: 'nothing' }, { reason: CHANGED_OUTSIDE }));
}
