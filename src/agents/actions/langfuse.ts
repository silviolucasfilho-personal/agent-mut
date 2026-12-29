// The built-in agent of the Langfuse panel: what `agent-mut langfuse status | push | traces | web` do, inside the
// workspace and from the same functions. The prompt status and the traces page are read when the panel opens; the
// traces only on *Search*. Every read goes through the reads of the Spec panel (`Dashboard.readLangfuse`): it waits at
// most 20 seconds, a failure is one fixed sentence, and an answer for a panel closed or searched again since is dropped.
// Refusals and failures read as docs/errors.md says, with that sentence as the reason; a row that only fails to load
// adds no line of its own to the Activity log, but prompts that Langfuse does not give are logged once (`panelLangfuse`).

import type { JsonObject } from '../../a2ui/protocol.ts';
import { FailureError, langfuseUnreachable, langfuseUnreadable, logDetail, partialRequest, refusedRequest, reportFailure } from '../../core/failures.ts';
import type { Failure } from '../../core/failures.ts';
import { Refusal } from '../../core/refusal.ts';
import { guarded, noopLangfuse } from '../../langfuse.ts';
import type { Langfuse } from '../../langfuse.ts';
import { LANGFUSE_OFF, panelReadFailure } from '../../langfuse-commands.ts';
import type { TraceFilters } from '../../langfuse-commands.ts';
import { LANGFUSE_SURFACE, READING_LANGFUSE } from '../dashboard.ts';
import { promptStatus, pushPrompts } from '../prompts.ts';
import { failAction, langfuseOf, textOf } from '../runtime.ts';
import type { Agent, Context } from '../runtime.ts';
import { requireAdminStep } from '../step-trace.ts';
import { langfuseTraceRow, langfuseTracesState, linksText, promptRows, tracesData } from '../views/data.ts';
import type { LangfusePanel } from '../views/data.ts';

/** What the Traces section says of an Issue that is not a number; nothing is read. */
export const ISSUE_NOT_A_NUMBER = 'The issue must be a whole number, such as 121.';

/** The message of a refused Search; `reason` is its sentence. */
const refusedSearch = (reason: string): Failure => refusedRequest({ outcome: 'nothing' }, { reason });

/** The message of prompts that Langfuse did not give. */
const unreached = (): Failure => langfuseUnreadable({ outcome: 'nothing' }, 'Langfuse could not be reached.');

/** The state line of the Prompts rows: a status that could not reach Langfuse for an agent still has its rows. */
const promptsState = (status: string): string => (status.includes('(Langfuse could not be reached)') ? unreached().text : '');

const panelClients = new WeakMap<Langfuse, Langfuse>();

/**
 * The client of the panel's reads. It is not the one of the agent steps, whose Activity line speaks of the agents: its
 * one line holds the text of the Prompts rows, and the error goes to the server log.
 */
function panelLangfuse(context: Context): Langfuse {
  const raw = context.langfuse ?? noopLangfuse;
  let safe = panelClients.get(raw);
  if (!safe) {
    safe = guarded(raw, (detail) => reportFailure(context.store, 'langfuse', unreached(), detail));
    panelClients.set(raw, safe);
  }
  return safe;
}

/** Reads `agent-mut langfuse status` into the Prompts rows. */
async function readPrompts(context: Context, langfuse: Langfuse = panelLangfuse(context)): Promise<void> {
  const { dashboard, store } = context;
  dashboard.setLangfuseData('/prompts/state', READING_LANGFUSE);
  await dashboard.readLangfuse(
    'prompts',
    (reads) => reads.call(() => promptStatus(store, langfuse)),
    (read) => dashboard.setLangfuseData('/prompts', read.ok ? { state: promptsState(read.value), rows: promptRows(read.value) } : { state: panelReadFailure(read).text, rows: [] }),
  );
}

/**
 * The message of a push that left prompts out, from the lines of `pushPrompts`; undefined when it left none out. A
 * prompt that Langfuse did not take may still have arrived.
 */
function pushFailure(lines: string[]): Failure | undefined {
  const left = lines.filter((line) => /: (skipped|not created), /.test(line));
  if (left.length === 0) return undefined;
  const reason = left.map((line) => `${line}.`).join(' ');
  const created = lines.filter((line) => line.endsWith(': created')).map((line) => `created the prompt ${line.slice(0, -': created'.length)}`);
  if (created.length > 0) return partialRequest({ outcome: 'done', changes: created }, reason);
  return langfuseUnreachable({ outcome: left.some((line) => line.includes(': not created, ')) ? 'unknown' : 'nothing' }, reason);
}

/** Reads the pages of the Links section: the traces page, and the run's and the issue's session when given. */
async function readLinks(context: Context, options: { issue?: number; run?: string }): Promise<void> {
  const { dashboard } = context;
  dashboard.setLangfuseData('/links/state', READING_LANGFUSE);
  await dashboard.readLangfuse(
    'links',
    (reads) => reads.links(options),
    (read) => dashboard.setLangfuseData('/links', read.ok ? { state: '', text: linksText(read.value) } : { state: panelReadFailure(read).text, text: '' }),
  );
}

/** Opens the Langfuse panel. With Langfuse on it reads the prompt status and the traces page, and no trace. */
export async function openLangfusePanel(context: Context): Promise<void> {
  const on = langfuseOf(context).enabled;
  context.dashboard.openLangfuse(on);
  if (on) await Promise.all([readPrompts(context), readLinks(context, {})]);
}

/** Opens the panel when it is closed (an action from `agent-mut act`), its reads going on meanwhile; tells whether Langfuse is on. */
function ensureOpen(context: Context): boolean {
  if (!context.dashboard.isOpen(LANGFUSE_SURFACE)) {
    void openLangfusePanel(context).catch(() => {});
    // The host sends these from inside its open panel: nothing is to be opened for it.
    if (!context.host) context.show?.({ open: 'langfuse' });
  }
  return langfuseOf(context).enabled;
}

/** A field of *Search* as text: a number field may send a number, the Outcome picker a list. */
function fieldText(input: JsonObject, key: string): string {
  const value = input[key];
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    const first = value[0];
    return typeof first === 'string' ? first.trim().slice(0, 200) : '';
  }
  return textOf(input, key, 200);
}

/** The filters of *Search*, as `langfuse traces` takes them: an empty field and "All" are no filter. An Issue that is not a whole number is refused. */
export function searchFilters(input: JsonObject): { fields: Omit<LangfusePanel['filters'], 'showCost'> } & ({ filters: TraceFilters } | { error: string }) {
  const issue = fieldText(input, 'issue');
  const step = fieldText(input, 'step');
  const run = fieldText(input, 'run');
  const picked = fieldText(input, 'outcome');
  const outcome = picked === 'All' ? '' : picked;
  const fields = { issue, step, outcome: [outcome], run };
  const number = Number(issue.replace(/^#/, ''));
  if (issue && (!/^#?\d+$/.test(issue) || !Number.isSafeInteger(number) || number < 1)) return { fields, error: ISSUE_NOT_A_NUMBER };
  const filters: TraceFilters = { ...(issue ? { issue: number } : {}), ...(step ? { step } : {}), ...(outcome ? { outcome } : {}), ...(run ? { run } : {}) };
  return { fields, filters };
}

export const langfuseAgent: Agent = {
  name: 'langfuse',
  description: 'Shows the Langfuse panel: where the instructions come from, the missing prompts, the traces and the links to Langfuse.',
  actions: {
    open: (_input, context) => {
      context.show?.({ open: 'langfuse' });
      // A window's panel opens while the app holds one: what another window searched stays; the prompts are read again.
      if (context.host && context.dashboard.isOpen(LANGFUSE_SURFACE) && langfuseOf(context).enabled) return readPrompts(context);
      return openLangfusePanel(context);
    },
    // `agent-mut langfuse push`: creates the prompt of every agent that has none, never overwrites one. Admins only.
    push: async (_input, context) => {
      const { dashboard, store } = context;
      // A member is refused before anything is read or created; the refusal is a `blocked` trace.
      await requireAdminStep(context, 'push-prompts', 'create the missing Langfuse prompts');
      if (!ensureOpen(context)) throw new Refusal(LANGFUSE_OFF);
      // Not the client of the agent steps: it would add a line of its own to the Activity log, with the raw error.
      const langfuse = guarded(context.langfuse ?? noopLangfuse, (raw) => logDetail('langfuse', raw));
      // A request that ran out of time may still be creating prompts.
      const unread = (result: { message: string; failure?: Failure }): Failure => panelReadFailure(result, { outcome: 'unknown' });
      dashboard.setLangfuseData('/push', READING_LANGFUSE);
      const read = await dashboard.readLangfuse(
        'push',
        (reads) => reads.call(() => pushPrompts(store, langfuse)),
        (result) => dashboard.setLangfuseData('/push', result.ok ? result.value : unread(result).text),
      );
      const lines = read.ok ? read.value.split('\n') : [];
      const failure = read.ok ? pushFailure(lines) : unread(read);
      const created = lines.filter((line) => line.endsWith(': created')).length;
      if (failure) failAction(context, 'langfuse', failure, { applied: created > 0 });
      else dashboard.status(`Created ${created} missing prompt${created === 1 ? '' : 's'}; the prompts that exist were left as they are.`);
      // The rows show the new state without a second click.
      await readPrompts(context, langfuse);
    },
    // `agent-mut langfuse traces` with the filters of the panel: the newest 20, newest first, and the links of `langfuse web`;
    // their costs only with "Show cost".
    traces: async (input, context) => {
      const { dashboard } = context;
      if (!ensureOpen(context)) throw new Refusal(LANGFUSE_OFF);
      const search = searchFilters(input);
      const showCost = input.showCost === true;
      dashboard.setLangfuseData('/filters', { ...search.fields, showCost });
      if ('error' in search) {
        // A search still on its way is dropped: its rows would not match the fields.
        dashboard.dropLangfuseRead('traces');
        dashboard.setLangfuseData('/traces', { state: refusedSearch(search.error).text, rows: [] });
        throw new Refusal(search.error);
      }
      const { filters } = search;
      dashboard.setLangfuseData('/traces', { state: READING_LANGFUSE, rows: [] });
      const [read] = await Promise.all([
        dashboard.readLangfuse(
          'traces',
          (reads) => reads.traces(filters, showCost),
          (result) =>
            dashboard.setLangfuseData(
              '/traces',
              result.ok ? tracesData(langfuseTracesState(result.value.rows.length), result.value.rows.map(langfuseTraceRow), result.value, 'panel') : { state: panelReadFailure(result).text, rows: [] },
            ),
        ),
        readLinks(context, { issue: filters.issue, run: filters.run }),
      ]);
      if (!read.ok) throw new FailureError(panelReadFailure(read));
      // The answer of the action: `agent-mut act langfuse.traces` prints this line.
      dashboard.status(langfuseTracesState(read.value.rows.length));
    },
  },
};
