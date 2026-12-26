// The built-in agent that starts and ends an iteration from the Board tab: work done outside the board, tracked as
// an issue labelled `iteration`. It calls the same functions as `agent-mut iteration start | end`.

import { refusedRequest, unexpectedFailure } from '../../core/failures.ts';
import { endIteration, startIteration } from '../../core/iteration.ts';
import type { IterationResult } from '../../core/iteration.ts';
import { githubFailure } from '../../github/failure.ts';
import { isGitHubError } from '../../github/gh.ts';
import { failAction, textOf } from '../runtime.ts';
import type { Agent, Context } from '../runtime.ts';

/** The reason of the refusal when the title is empty; nothing is started. */
export const ITERATION_TITLE_MISSING = 'Type what the iteration is about.';

const refuse = (context: Context, reason: string): void => failAction(context, 'iteration', refusedRequest({ outcome: 'nothing' }, { reason }));

/**
 * Shows the message of the result in the status line, or the failure: a refusal of the iteration, or a failure of
 * GitHub or git, after which the open iteration stays as it was. Returns whether it worked.
 */
async function report(context: Context, work: () => Promise<IterationResult>): Promise<boolean> {
  let result: IterationResult;
  try {
    result = await work();
  } catch (error) {
    // The issue may have been written before the call that failed, so what changed on GitHub is not known.
    const failure = isGitHubError(error) ? githubFailure(error, { outcome: 'unknown' }) : unexpectedFailure({ outcome: 'unknown' });
    failAction(context, 'iteration', failure, { detail: error });
    return false;
  }
  if (result.ok) context.dashboard.status(result.message);
  else refuse(context, result.message);
  return result.ok;
}

export const iterationAgent: Agent = {
  name: 'iteration',
  description: 'Starts and ends an iteration: work done outside the board, tracked as an issue labelled `iteration`.',
  actions: {
    // The field is emptied only when the iteration started; after a failure it keeps what was typed.
    start: async (input, context) => {
      const title = textOf(input, 'title', 256);
      if (!title) return refuse(context, ITERATION_TITLE_MISSING);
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
