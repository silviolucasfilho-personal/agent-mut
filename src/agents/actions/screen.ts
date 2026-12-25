// The rules of a generated screen (one opened by `dashboard.showGenerated` without an owner: the Ask box's
// `showSurface` and the chat's `screen`): what the model is told, and the actions its buttons may send. Both live
// here, so that the prompt and the check in `Runtime.run` name the same list. A leaf module: `runtime.ts` imports
// it, and it imports nothing from the agents.

import { catalogInstructions } from '../../a2ui/catalog.ts';
import { FIELDS, MAX_LIMIT, OPERATORS } from '../../core/dataview.ts';

/** The buttons a generated screen may have, as the model is told about them. */
const SCREEN_BUTTONS: ReadonlyArray<{ name: string; context: string; does: string }> = [
  { name: 'spec.open', context: '{"id":{"@path":"id"}}', does: 'opens a spec' },
  { name: 'sync.run', context: '{}', does: 'syncs with GitHub' },
  { name: 'settings.save', context: '{"harness":{"@path":"/settings/harness"},"model":{"@path":"/settings/model"}}', does: 'saves the provider and model' },
];

/** The actions a generated screen may send: its buttons', and `surface.close`, which the renderer sends to close it. */
export const SCREEN_ACTIONS: readonly string[] = [...SCREEN_BUTTONS.map((button) => button.name), 'surface.close'];

/**
 * The action of the Save screen button that agent-mut puts under a generated screen of the Ask box or the chat. It is
 * not in `SCREEN_ACTIONS`: `Runtime.run` lets it through only from that button, whose id the model cannot use.
 */
export const SAVE_SCREEN_ACTION = 'screens.save';

/**
 * The actions of the Customize control of a saved screen. Like `SAVE_SCREEN_ACTION` they are not in `SCREEN_ACTIONS`:
 * `Runtime.run` lets them through only from a control that agent-mut added to a saved screen.
 */
export const CUSTOMIZE_ACTIONS: readonly string[] = ['screens.customize', 'screens.preview', 'screens.apply', 'screens.retry', 'screens.discard', 'chat.open'];

/** The status line when a generated screen sends an action that is not in `SCREEN_ACTIONS`. */
export const screenRefused = (name: string): string => `This screen may not send the action "${name}".`;

/**
 * The actions in `components` that a generated screen may not send, one line each: every `{"event": {"name"}}` in
 * any property of a component (a button's `action`, a column's `dropAction`, a picker's `action`…). Empty when every
 * action is in `SCREEN_ACTIONS`. A saved screen is checked with it each time it is saved or loaded, so that a
 * hand-edited file cannot widen what it may send; `Runtime.run` still checks every action that is sent.
 */
export function screenActionProblems(components: unknown): string[] {
  const problems: string[] = [];
  const walk = (value: unknown, id: string, depth: number): void => {
    if (depth > 40 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, id, depth + 1);
      return;
    }
    const event = (value as Record<string, unknown>).event;
    if (event !== null && typeof event === 'object' && typeof (event as { name?: unknown }).name === 'string') {
      const name = (event as { name: string }).name;
      if (!SCREEN_ACTIONS.includes(name)) problems.push(`"${id}" sends the action "${name.slice(0, 80)}", which a screen may not send`);
    }
    for (const item of Object.values(value)) walk(item, id, depth + 1);
  };
  for (const component of Array.isArray(components) ? components : []) {
    const id = component !== null && typeof component === 'object' && typeof (component as { id?: unknown }).id === 'string' ? (component as { id: string }).id.slice(0, 80) : '?';
    walk(component, id, 0);
  }
  return problems;
}

/**
 * The rules of a generated screen: the catalog, the data model of a generated panel and the actions its buttons may
 * send. The Ask box (for `showSurface`) and the chat (for its `screen`) both give these to the model.
 */
export function screenRules(): string {
  return [
    catalogInstructions(),
    'The data model of the panel is {"specs":[{"id","title","body","column","columnTitle","issue","shared"}],"columns":[{"id","title","agent","count"}],"settings":{"harness":["claude" or "anthropic-api"],"model","apiAvailable"}} and stays up to date; bind to it instead of copying values, e.g. a List with children {"path":"/specs","componentId":"spec_row"}. `settings.harness` is a one-item list, so a ChoicePicker binds to it directly; `apiAvailable` is false when the Anthropic API has no key.',
    `A List, Row or Column whose children are {"path":"/specs","componentId"} may carry "view": {"filter","sort","limit"}, each optional, so that it lists only some of the specs, for example the specs in Done. filter is a condition {"field","op","value"} or {"all":[…]}, {"any":[…]}, {"not":condition}; op is one of ${OPERATORS.join(', ')} (exists and empty take no value; in takes a list). sort is [{"field","direction":"asc"|"desc"}]. limit is a whole number up to ${MAX_LIMIT}, applied after filter and sort. The fields of a spec for a view are: ${FIELDS.spec.map((field) => `${field.name} (${field.type}: ${field.meaning})`).join('; ')}. A view only changes what is listed; the rows still bind to the fields of the data model above. Do not filter in any other way.`,
    `Buttons may send these actions: ${SCREEN_BUTTONS.map((button) => `{"event":{"name":"${button.name}","context":${button.context}}} ${button.does}`).join('; ')}.`,
  ].join('\n');
}
