// The built-in agent that shares the workspace through GitHub issues: it runs a sync
// and turns automatic sync on or off for this machine.

import { Refusal } from '../../core/refusal.ts';
import { describeReport, syncOnce } from '../../github/sync.ts';
import { instructionsCopy } from '../instructions.ts';
import { stepRecorder } from '../step-trace.ts';
import { langfuseOf } from '../runtime.ts';
import type { Agent } from '../runtime.ts';
import { changeSpec } from './spec.ts';

// ---------------------------------------------------------------------------
// sync: shares everything through GitHub issues.

export const syncAgent: Agent = {
  name: 'sync',
  description: 'Shares specs, the flow and the agents through GitHub issues.',
  actions: {
    run: async (_input, context) => {
      const { store, dashboard, github, autoSync } = context;
      if (!github) throw new Refusal('No GitHub repository was found. Run agent-mut inside a repository that `gh` can reach.');
      dashboard.status(`Syncing with ${github.repo}…`);
      // A move on the GitHub Project is a move by hand: the column's agent starts.
      const move = (id: string, column: string): void => void changeSpec(context, id, { column });
      const summary = describeReport(await syncOnce(store, github, { record: stepRecorder(context), move, instructions: instructionsCopy(store, langfuseOf(context)) }));
      store.log('sync', summary);
      dashboard.status(summary);
      autoSync?.succeeded();
    },
    // Turns automatic sync on or off; the choice is kept for this machine.
    auto: (input, { store, dashboard, autoSync }) => {
      if (!autoSync) throw new Refusal('No GitHub repository was found, so there is nothing to sync with.');
      const on = typeof input.on === 'boolean' ? input.on : !autoSync.on;
      autoSync.setOn(on);
      // From the command line or over MCP the change is logged, so that what a harness changed can be seen.
      if (store.origin) store.log('sync', `turned automatic sync ${on ? 'on' : 'off'}`);
      dashboard.status(on ? 'Automatic sync is on.' : 'Automatic sync is off. Use "Sync with GitHub" to share and pull.');
    },
  },
};
