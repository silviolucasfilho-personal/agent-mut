// The built-in agent that starts and ends an iteration from the Board tab: work done outside the board, tracked as
// an issue labelled `iteration`. It calls the same functions as `agent-mut iteration start | end`.

import { endIteration, startIteration } from '../../core/iteration.ts';
import type { IterationResult } from '../../core/iteration.ts';
import { errorMessage, textOf } from '../runtime.ts';
import type { Agent, Context } from '../runtime.ts';

/** The status line when the title is empty; nothing is started. */
export const ITERATION_TITLE_MISSING = 'Type what the iteration is about.';

/**
 * Shows the message of the result in the status line, with ⚠ when it is not ok. A failure that throws (GitHub, git)
 * is shown the same way, so the open iteration stays as it was. Returns whether it worked.
 */
async function report(context: Context, work: () => Promise<IterationResult>): Promise<boolean> {
  let result: IterationResult;
  try {
    result = await work();
  } catch (error) {
    result = { ok: false, message: errorMessage(error) };
  }
  context.dashboard.status(result.ok ? result.message : `⚠ ${result.message}`);
  if (!result.ok) context.answer?.(false, undefined, result.message);
  return result.ok;
}

export const iterationAgent: Agent = {
  name: 'iteration',
  description: 'Starts and ends an iteration: work done outside the board, tracked as an issue labelled `iteration`.',
  actions: {
    // The field is emptied only when the iteration started; after a failure it keeps what was typed.
    start: async (input, context) => {
      const title = textOf(input, 'title', 256);
      if (!title) {
        context.answer?.(false, undefined, ITERATION_TITLE_MISSING);
        return context.dashboard.status(`⚠ ${ITERATION_TITLE_MISSING}`);
      }
      const { store, github, git } = context;
      if (await report(context, () => startIteration(store, github, title, git))) context.dashboard.setAppData('/iteration/title', '');
    },
    // An empty outcome is allowed, as on the command line.
    end: async (input, context) => {
      const outcome = textOf(input, 'outcome');
      const { store, github, git } = context;
      if (await report(context, () => endIteration(store, github, outcome, git))) context.dashboard.setAppData('/iteration/outcome', '');
    },
  },
};
