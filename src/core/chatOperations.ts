// The changes of the workspace that the chat may propose, each with the areas it changes and what it does in words.
// The chat takes its allowed operations from here.

/** What a proposal changes. */
type Area = 'flow' | 'limits' | 'specs' | 'agents' | 'settings';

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
