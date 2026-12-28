// What the forms of the web app type drafts against: the Flow and Agents tabs, a spec's title and text, its answers and
// the settings. An area answers these fields, a save of a draft sends back the ones it was typed against (`base`), and
// the action compares them with what the store holds then. Both sides are in the same form: built here, redacted,
// without the flags of the redactor. web/drafts.js builds the same form from an area's answer.

import { isDeepStrictEqual } from 'node:util';
import { HIDDEN } from '../../web/drafts.js';
import { effectiveAssistant } from '../agents/assistant-setting.ts';
import { harnessList } from '../agents/harness.ts';
import type { Context } from '../agents/runtime.ts';
import { flowData } from '../agents/views/data.ts';
import { FailureError, refusedRequest } from '../core/failures.ts';
import type { FlowRules } from '../core/flow.ts';
import { questionsToAnswer } from '../core/questions.ts';
import type { AgentDef, Spec, Store } from '../core/store.ts';
import { createRedactor, editable, free } from './redact.ts';
import type { Editable, Free } from './redact.ts';

/** The fields of a spec that *Save* writes over. */
export const specFields = (spec: Spec) => ({ title: free(spec.title), body: free(spec.body) });

/** What the answer form is typed against: the questions of a spec that waits for a person. */
export const answerFields = (spec: Spec) => ({ questions: free(questionsToAnswer(spec.humanQuestions)) });

/** The fields of the settings panel; the model is text a person edits. */
export function settingsFields(store: Store, apiKeySet: boolean) {
  const { harness, model } = effectiveAssistant(store, apiKeySet);
  return { harness, model: editable(model ?? '') };
}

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

/**
 * Refuses a drafted save over a stored text that the areas answer redacted: what was on screen is not what is stored,
 * so saving it back would lose the stored text. Each of `texts` is a text that the request writes over.
 */
export function checkHidden(context: Context, ...texts: Array<Free | Editable | undefined>): void {
  const redact = createRedactor({ projectDir: context.store.projectDir });
  if (texts.some((text) => text !== undefined && redact(text) !== text.value)) {
    throw new FailureError(refusedRequest({ outcome: 'nothing' }, { reason: HIDDEN }));
  }
}
