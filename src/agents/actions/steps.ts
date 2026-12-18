// The built-in agent of the Steps tab: its four filters, *Clear filters*, *Show more*, and the buttons of the Insights
// tab that set a filter. The filters live in the dashboard, in memory only; nothing is saved or shared.

import { DEFAULT_STEPS_FILTER } from '../../core/stepsView.ts';
import { textOf } from '../runtime.ts';
import type { Agent } from '../runtime.ts';

/** The status line after an Insights button: the `Tabs` component cannot be switched from the server. */
export const FOCUS_STATUS = 'Filter set: open the Steps tab.';

/** A picker's value: a text, or a one-item list as the picker binds it. Empty and "All" are every value (''). */
function choiceOf(value: unknown): string {
  const picked = Array.isArray(value) ? value[0] : value;
  const text = typeof picked === 'string' ? picked.trim() : '';
  return text === 'All' ? '' : text.slice(0, 200);
}

export const stepsAgent: Agent = {
  name: 'steps',
  description: 'Filters the Steps tab by spec, agent, outcome and run, clears the filters, and shows more rows.',
  actions: {
    filter: (input, { dashboard }) =>
      dashboard.setStepsFilter({ spec: textOf(input, 'spec', 200), agent: choiceOf(input.agent), outcome: choiceOf(input.outcome), run: choiceOf(input.run) }),
    clear: (_input, { dashboard }) => dashboard.setStepsFilter(DEFAULT_STEPS_FILTER),
    more: (_input, { dashboard }) => dashboard.showMoreSteps(),
    // From the Insights tab: that agent or that outcome alone, every other filter back to "All".
    focus: (input, { dashboard }) => {
      dashboard.setStepsFilter({ ...DEFAULT_STEPS_FILTER, agent: choiceOf(input.agent), outcome: choiceOf(input.outcome) });
      dashboard.status(FOCUS_STATUS);
    },
  },
};
