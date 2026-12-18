// The built-in agent that owns the autonomous run: it starts, stops and reads the run of a workspace.
// One run controller per store, shared by the button, the command line and the assistant.

import type { Store } from '../../core/store.ts';
import { DEFAULT_LIMITS, RunController, describeRun, limitFrom } from '../run.ts';
import { requireAdminStep } from '../step-trace.ts';
import type { Agent, Context } from '../runtime.ts';
import { runColumnAgentOutcome } from '../steps/column.ts';

// ---------------------------------------------------------------------------
// run: works through the board on its own. The button, the command line and the
// assistant's users all start, stop and read the same run.

const controllers = new WeakMap<Store, RunController>();

export function runController(context: Context): RunController {
  let controller = controllers.get(context.store);
  if (!controller) {
    controller = new RunController(context, (specId, run) => runColumnAgentOutcome(context, specId, run));
    controllers.set(context.store, controller);
  }
  return controller;
}

/** Whether a run is going in this workspace. */
export const runInProgress = (context: Context): boolean => runController(context).running;

export const runAgent: Agent = {
  name: 'run',
  description: 'Works through the board on its own: picks the next spec, moves it through the columns and lets each column\'s agent work.',
  actions: {
    start: async (input, context) => {
      const { store, dashboard } = context;
      const limits = {
        maxSpecs: limitFrom(input.maxSpecs, DEFAULT_LIMITS.maxSpecs, 100),
        maxRounds: limitFrom(input.maxRounds, DEFAULT_LIMITS.maxRounds, 10),
        maxParallelBuilds: limitFrom(input.maxParallelBuilds, DEFAULT_LIMITS.maxParallelBuilds, 16),
      };
      // Until there is a budget setting (spec 24), the budgets are these limits.
      if (JSON.stringify(limits) !== JSON.stringify(DEFAULT_LIMITS)) await requireAdminStep(context, 'start-run', 'start a run with other limits than the defaults');
      const run = runController(context).start(limits);
      dashboard.status(`Run ${run.id} started: at most ${run.limits.maxSpecs} specs, ${run.limits.maxRounds} build-and-review rounds each, ${run.limits.maxParallelBuilds} at a time. Stop it at any moment.`);
      store.log('run', `${run.id} was started by a person`);
    },
    stop: async (_input, context) => {
      const controller = runController(context);
      const stopped = await controller.stop();
      context.dashboard.status(stopped ? describeRun(controller.current, context.store) : 'No run is going.');
    },
    status: (_input, context) => {
      const controller = runController(context);
      context.dashboard.status(describeRun(controller.current, context.store, 8));
    },
  },
};
