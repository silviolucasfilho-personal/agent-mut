// The built-in agent that owns the autonomous run: it starts, stops and reads the run of a workspace.
// One run controller per store, shared by the button, the command line and the assistant.

import { Builder, bind, each, event } from '../../a2ui/protocol.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Store } from '../../core/store.ts';
import { RUN_REPORT_SURFACE } from '../dashboard.ts';
import { DEFAULT_LIMITS, RunController, describeRun, limitFrom } from '../run.ts';
import { reportText, runReportData } from '../run-report.ts';
import { requireAdminStep } from '../step-trace.ts';
import type { Agent, Context } from '../runtime.ts';
import { runColumnAgentOutcome } from '../steps/column.ts';

/** The report panel's picker offers this many runs, the newest first. */
export const REPORT_RUNS = 10;

/**
 * Opens the report panel of a run (the last one when `id` is empty), with a picker of the newest runs to see another.
 * The report is lines of plain text: a question or a reason is shown as written, never as Markdown or markup.
 */
function openReport(context: Context, id: string): void {
  const { store, surfaces } = context;
  const run = id ? store.getRun(id) : store.latestRuns(1)[0];
  if (!run) throw new Refusal(id ? `No run ${id}.` : 'No run yet.');
  const cut = (text: string): string => (text.length > 80 ? `${text.slice(0, 79)}…` : text);
  const runs = store.latestRuns(REPORT_RUNS).map((r) => ({ label: `${r.startedAt.slice(0, 16).replace('T', ' ')} · ${cut(r.stopReason ?? r.status)}`, value: r.id }));
  const lines = reportText(runReportData(run, store.steps(), store.allSpecs(), store.flow)).map((text) => ({ text }));
  const ui = new Builder('report');
  const line = ui.add('Text', { text: bind('text'), plain: true }, 'report_line');
  ui.column(
    [
      ui.text('Run report', 'h3'),
      ui.add('ChoicePicker', { label: 'Run', options: runs, value: bind('/report/pick'), variant: 'mutuallyExclusive', displayStyle: 'checkbox' }, 'report_runs'),
      ui.row([
        ui.button('Show this run', event('run.report', { id: bind('/report/pick') }), 'primary', 'report_show'),
        ui.button('Close', event('surface.close', { surfaceId: RUN_REPORT_SURFACE }), undefined, 'report_close'),
      ], {}, 'report_buttons'),
      ui.add('List', { children: each('/report/lines', line) }, 'report_lines'),
    ],
    {},
    'root',
  );
  surfaces.create(RUN_REPORT_SURFACE, ui.components, { report: { id: run.id, pick: [run.id], runs, lines } });
}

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
    // The picker sends its value, a list with one id; `act run.report '{"id":"r1"}'` a string.
    report: (input, context) => {
      const raw = Array.isArray(input.id) ? input.id[0] : input.id;
      openReport(context, typeof raw === 'string' ? raw.trim().slice(0, 80) : '');
    },
  },
};
