// The built-in agent of the Activity tab: its filter and its *Show more*. The filter lives in the dashboard, in
// memory only; nothing is saved or shared.

import { textOf } from '../runtime.ts';
import type { Agent } from '../runtime.ts';

/** The agent of a filter: a name, or a one-item list, which the action also accepts. Empty and "All" mean every agent. */
function agentOf(value: unknown): string | undefined {
  const picked = Array.isArray(value) ? value[0] : value;
  const name = typeof picked === 'string' ? picked.trim() : '';
  return name === '' || name === 'All' ? undefined : name.slice(0, 80);
}

export const activityAgent: Agent = {
  name: 'activity',
  description: 'Filters the lines of the Activity tab by text and agent, and shows more of them.',
  actions: {
    filter: (input, { dashboard }) => dashboard.setActivityFilter(textOf(input, 'text', 1000), agentOf(input.agent)),
    more: (_input, { dashboard }) => dashboard.showMoreActivity(),
  },
};
