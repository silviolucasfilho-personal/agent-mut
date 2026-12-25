// The changes of the workspace that the chat may propose, each with the areas it changes and what it does in words.
// The chat takes its allowed operations from here, and Customize its list of requests to hand to the chat, so that
// there is one list.

/** What a proposal changes, as the Customize row names it: "the flow", "the limits", … */
export type Area = 'flow' | 'limits' | 'specs' | 'agents' | 'settings';

export const CHAT_OPERATIONS: Readonly<Record<string, ReadonlyArray<{ area: Area; what: string }>>> = {
  setFlow: [
    { area: 'flow', what: 'add, remove, rename or reorder the columns of the board, say which agent or critics work on a column, or which column closes the issue' },
    { area: 'limits', what: 'the limit of specs in a column' },
  ],
  createSpec: [{ area: 'specs', what: 'create a spec' }],
  updateSpec: [{ area: 'specs', what: 'change the title or text of a spec, or move it to another column' }],
  saveAgent: [{ area: 'agents', what: 'create or replace an agent and its instructions' }],
  setAssistant: [{ area: 'settings', what: 'choose the provider and the model of the assistant' }],
};

export const AREAS: readonly Area[] = [...new Set(Object.values(CHAT_OPERATIONS).flatMap((changes) => changes.map((change) => change.area)))];

/** "the flow", "the flow and the specs", "the flow, the limits and the specs". */
export function areaWords(areas: readonly Area[]): string {
  const words = areas.map((area) => `the ${area}`);
  return words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}
