// The rules of a generated screen (one opened by `dashboard.showGenerated` without an owner, as a saved screen is):
// the actions its buttons may send. They live here, so that the screen check and the check in `Runtime.run` name the
// same list. A leaf module: `runtime.ts` imports it, and it imports nothing from the agents.

/** The actions a generated screen may send: its buttons', and `surface.close`, which the renderer sends to close it. */
export const SCREEN_ACTIONS: readonly string[] = ['spec.open', 'sync.run', 'settings.save', 'surface.close'];

/**
 * The action of the Save screen button that agent-mut puts under a generated screen of the Ask box or the chat. It is
 * not in `SCREEN_ACTIONS`: `Runtime.run` lets it through only from that button, whose id the model cannot use.
 */
export const SAVE_SCREEN_ACTION = 'screens.save';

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
