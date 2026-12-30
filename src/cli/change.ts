// The one step that every changing command of the command line goes through: check the input against the registry, then
// either try the change on a copy of the files (`--dry-run`) or make it, through the running workspace when there is one
// (it saves, and open browsers update at once) or through the files when there is none. Both ways run the action that the
// web app sends, so the checks are the web app's, and both say "from the command line" in the Activity log.

import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { Json, JsonObject } from '../core/json.ts';
import { inputRefusal } from '../agents/action-registry.ts';
import type { Llm } from '../agents/llm.ts';
import type { Busy } from '../agents/runtime.ts';
import { APP_SURFACE } from '../agents/dashboard.ts';
import { refusedRequest } from '../core/failures.ts';
import { inputReason } from './report.ts';
import { Store } from '../core/store.ts';
import type { GitHub } from '../github/gh.ts';
import { createApp, runAndReport } from '../server.ts';
import type { ActionReport } from '../server.ts';
import { configOf, describeDifferences, diffConfig, diffLines } from './config.ts';
import { UNREAD_NEXT, liveSnapshot, postAction, readLiveSnapshot } from './live.ts';

/** What a command prints and returns. */
export interface Outcome {
  code: number;
  text: string;
  /** The message of a partial failure: the change was made in part, so `code` is 0. */
  failure?: string;
}

/** What an action that ran reported. */
function outcomeOf({ status, failure, applied }: ActionReport): Outcome {
  if (failure !== undefined) {
    if (!applied) return { code: 1, text: failure };
    return { code: 0, text: status && !status.startsWith('⚠') ? status : 'Done.', failure };
  }
  return { code: status?.startsWith('⚠') ? 1 : 0, text: status ?? 'Done.' };
}

/**
 * The actions that a dry run runs on a copy of the files, because they change the configuration and the copy can be
 * compared with the original. Any other action is checked only (its input, and that it exists): it starts agents, calls a
 * model, reaches GitHub or changes what the workspace shows, and none of that can be tried on a copy.
 */
export const TRIED_ON_A_COPY = new Set([
  'flow.save',
  'flow.add',
  'flow.remove',
  'flow.up',
  'flow.down',
  'flow.switchColumn',
  'flow.setWorker',
  'flow.use',
  'flow.copy',
  'budget.save',
  'rules.save',
  'guardrails.save',
  'checks.save',
  'agent.save',
  'agent.delete',
  'agent.switch',
  'settings.save',
]);

/**
 * `--dry-run`: runs every check of the action and says what would change, in words and as a diff of the configuration;
 * changes nothing (the copy goes away, the Activity log and the browsers are not touched).
 *
 * Whether a run is going or an agent works is in memory only, so a switch of the flow asks the running workspace on
 * `port`, and otherwise takes `busy`, what the caller's own workspace is doing. When that workspace is slow to answer or
 * cannot be read, the answer ends by saying that it could not tell.
 */
export async function dryRun(options: { store: Store; github: GitHub | undefined; llm: Llm; port?: number; busy?: Busy | undefined }, name: string, input: JsonObject): Promise<Outcome> {
  const { store, port } = options;
  const refusal = inputRefusal(name, input);
  if (refusal) return { code: 1, text: refusedRequest({ outcome: 'nothing' }, { reason: inputReason(refusal) }).text };
  if (!TRIED_ON_A_COPY.has(name)) {
    return { code: 0, text: `Dry run: ${name} was accepted. Its input is valid. It starts agents, calls a model, reaches GitHub or changes only what is shown, so it was not run. Nothing was changed.` };
  }
  const read = name === 'flow.use' && port !== undefined ? await readLiveSnapshot(port, store.projectDir) : undefined;
  const busy = (read?.kind === 'ok' ? read.live.busy : undefined) ?? options.busy;
  const outcome = await tryOnCopy(options, name, input, busy);
  // What the caller's own workspace is doing is known either way.
  if (busy || (read?.kind !== 'slow' && read?.kind !== 'failed')) return outcome;
  return { ...outcome, text: `${outcome.text}\nCould not tell whether a run or agent is busy. ${UNREAD_NEXT}` };
}

/** The folders of `.agent-mut/` that hold git checkouts. */
const CHECKOUTS = ['worktrees', 'sessions'];

async function tryOnCopy(options: { store: Store; github: GitHub | undefined; llm: Llm }, name: string, input: JsonObject, busy: Busy | undefined): Promise<Outcome> {
  const { store } = options;
  const scratch = mkdtempSync(join(tmpdir(), 'agent-mut-dry-run-'));
  try {
    // A project without the folder yet (`setup`) is tried on a new workspace. The checkouts of runs and sessions are
    // left out: they can be large, and no action that is tried here reads them.
    if (existsSync(store.dir)) cpSync(store.dir, join(scratch, '.agent-mut'), { recursive: true, filter: (from) => !CHECKOUTS.includes(relative(store.dir, from)) });
    const copy = new Store(scratch);
    const before = configOf(copy);
    const app = createApp({ store: copy, llm: options.llm, github: options.github });
    app.runtime.context.busyElsewhere = busy;
    const report = await runAndReport(app.runtime, { name, context: input as never });
    if (report.status?.startsWith('⚠')) return { code: 1, text: `${report.status.replace(/^⚠\s*/, '')}\nNothing was changed.` };
    // A failure that is shown elsewhere (next to a button) leaves no status line.
    if (report.failure !== undefined && !report.applied) return { code: 1, text: `${report.failure}\nNothing was changed.` };
    const differences = diffConfig(before, configOf(copy));
    if (differences.length === 0) return { code: 0, text: `Dry run: ${name} was accepted and would change nothing. Nothing was changed.` };
    const words = describeDifferences(differences).map((line) => `  ${line}`);
    return { code: 0, text: ['Dry run: it was accepted and would make these changes:', ...words, '', 'Diff of the configuration:', ...diffLines(differences), '', 'Nothing was changed.'].join('\n') };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Makes the change: through the running workspace on `port` when there is one, so that it saves it and open browsers
 * update; through the files otherwise. `route` says which was used.
 */
export async function applyChange(
  options: { store: Store; github: GitHub | undefined; llm: Llm; port: number },
  name: string,
  input: JsonObject,
): Promise<Outcome & { route: 'the running workspace' | 'the files' }> {
  const { store, port } = options;
  const refusal = inputRefusal(name, input);
  if (refusal) return { code: 1, text: refusedRequest({ outcome: 'nothing' }, { reason: inputReason(refusal) }).text, route: 'the files' };
  if (await liveSnapshot(port, store.projectDir)) {
    const { report, error } = await postAction(port, APP_SURFACE, name, input as Json);
    if (!report) return { code: 1, text: error ?? 'The workspace did not answer.', route: 'the running workspace' };
    return { ...outcomeOf(report), route: 'the running workspace' };
  }
  const app = createApp({ store, llm: options.llm, github: options.github });
  const report = await store.withOrigin('cli', () => runAndReport(app.runtime, { name, context: input as never }));
  return { ...outcomeOf(report), route: 'the files' };
}
