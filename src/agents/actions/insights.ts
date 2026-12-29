// The built-in agent of the Insights tab: its period. The period lives in the dashboard, in memory only; nothing is
// saved or shared.

import { pickPeriod } from '../../core/failures.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Agent } from '../runtime.ts';
import { PERIODS } from '../views/insights.ts';
import type { Period } from '../views/insights.ts';

/** The period of the action: a value, or a one-item list, which the action also accepts. */
function periodOf(value: unknown): Period {
  const picked = Array.isArray(value) ? value[0] : value;
  const found = PERIODS.find((p) => p.value === picked);
  if (!found) throw new Refusal(pickPeriod(PERIODS.map((p) => p.value)));
  return found.value;
}

export const insightsAgent: Agent = {
  name: 'insights',
  description: 'Shows the figures of the Insights tab for the period picked: 24 hours, 7 days, 30 days or all.',
  actions: {
    period: (input, { dashboard }) => dashboard.setInsightsPeriod(periodOf(input.period)),
  },
};
