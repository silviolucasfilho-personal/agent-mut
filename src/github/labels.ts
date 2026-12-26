// The label "human needed" on pull requests. The reviewer adds it when it rejects a pull request
// (`labelHumanNeeded` in `agents/steps/review.ts`); it is taken off once the pull request is approved,
// merged or closed. Only the GitHub type is imported, so that the agents and the sync can both use it.

import { githubText } from './failure.ts';
import type { GitHub } from './gh.ts';

/** The one name of the label, for adding and removing it alike. */
export const HUMAN_NEEDED_LABEL = 'human needed';

/**
 * Takes the label "human needed" off a pull request. A pull request without it is no error. Any failure
 * is passed to `log`, once, and never thrown: removing the label never fails the step that asks for it.
 */
export async function unlabelHumanNeeded(github: GitHub, pullRequest: number, log: (message: string) => void): Promise<void> {
  try {
    await github.removePullRequestLabel(pullRequest, HUMAN_NEEDED_LABEL);
  } catch (error) {
    // A review or a sync may have written to GitHub before this, so a refusal does not say that nothing changed.
    log(`could not remove the label "${HUMAN_NEEDED_LABEL}" from pull request #${pullRequest}: ${githubText('sync', error, { outcome: 'unknown' })}`);
  }
}
