// The rules of a generated screen (one opened by `dashboard.showGenerated` without an owner: the Ask box's
// `showSurface` and the chat's `screen`): what the model is told, and the actions its buttons may send. Both live
// here, so that the prompt and the check in `Runtime.run` name the same list. A leaf module: `runtime.ts` imports
// it, and it imports nothing from the agents.

import { catalogInstructions } from '../../a2ui/catalog.ts';

/** The buttons a generated screen may have, as the model is told about them. */
const SCREEN_BUTTONS: ReadonlyArray<{ name: string; context: string; does: string }> = [
  { name: 'spec.open', context: '{"id":{"@path":"id"}}', does: 'opens a spec' },
  { name: 'sync.run', context: '{}', does: 'syncs with GitHub' },
  { name: 'settings.save', context: '{"harness":{"@path":"/settings/harness"},"model":{"@path":"/settings/model"}}', does: 'saves the provider and model' },
];

/** The actions a generated screen may send: its buttons', and `surface.close`, which the renderer sends to close it. */
export const SCREEN_ACTIONS: readonly string[] = [...SCREEN_BUTTONS.map((button) => button.name), 'surface.close'];

/** The status line when a generated screen sends an action that is not in `SCREEN_ACTIONS`. */
export const screenRefused = (name: string): string => `This screen may not send the action "${name}".`;

/**
 * The rules of a generated screen: the catalog, the data model of a generated panel and the actions its buttons may
 * send. The Ask box (for `showSurface`) and the chat (for its `screen`) both give these to the model.
 */
export function screenRules(): string {
  return [
    catalogInstructions(),
    'The data model of the panel is {"specs":[{"id","title","body","column","columnTitle","issue","shared"}],"columns":[{"id","title","agent","count"}],"settings":{"harness":["claude" or "anthropic-api"],"model","apiAvailable"}} and stays up to date; bind to it instead of copying values, e.g. a List with children {"path":"/specs","componentId":"spec_row"}. `settings.harness` is a one-item list, so a ChoicePicker binds to it directly; `apiAvailable` is false when the Anthropic API has no key.',
    `Buttons may send these actions: ${SCREEN_BUTTONS.map((button) => `{"event":{"name":"${button.name}","context":${button.context}}} ${button.does}`).join('; ')}.`,
  ].join('\n');
}
