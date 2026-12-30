// The tools of `agent-mut mcp serve`: the table of the `agent_mut_` names and what runs each one. Read tools load the
// state from the files (the running workspace saves every change). Change tools go the way `act` goes: through the
// running workspace when there is one, through the files otherwise, one at a time in the order received. Every input
// schema comes from the action registry.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRefs } from '../core/json.ts';
import type { JsonObject } from '../core/json.ts';
import { ACTIONS, TOOL_DEFS, actionNames, jsonSchemaOf, refusalMessage, validate } from '../agents/action-registry.ts';
import type { ActionDef, Problem } from '../agents/action-registry.ts';
import { runController, runInProgress } from '../agents/builtin.ts';
import { APP_SURFACE } from '../agents/dashboard.ts';
import { startHeartbeat } from '../bus/bus.ts';
import type { Bus } from '../bus/bus.ts';
import { BUS_OPS, runBusOp } from '../bus/ops.ts';
import type { Llm } from '../agents/llm.ts';
import type { ChecksOptions } from '../agents/checks.ts';
import type { ProgramLookup } from '../agents/harness.ts';
import { closeNames } from '../cli/actions.ts';
import { busyNow } from '../agents/actions/flow.ts';
import { dryRun } from '../cli/change.ts';
import { configOf, lookup } from '../cli/config.ts';
import { OLDER_WORKSPACE, liveSnapshot, liveWorkspace, postAction } from '../cli/live.ts';
import { writtenSurfaces } from '../cli/written.ts';
import { ACTIVITY_PAGE, filterActivity, originSuffix } from '../core/activity.ts';
import { filterEntries, formatEntries } from '../core/ledger.ts';
import type { LedgerFilter } from '../core/ledger.ts';
import { historyMarkdown, specHistory } from '../core/specHistory.ts';
import { Store } from '../core/store.ts';
import type { Origin } from '../core/store.ts';
import type { GitHub } from '../github/gh.ts';
import type { Langfuse } from '../langfuse.ts';
import type { LangfuseReader } from '../langfuse-read.ts';
import { createApp, runAndReport } from '../server.ts';
import type { ActionReport, App } from '../server.ts';
import { SESSION_TOOLS } from './session.ts';

const PREFIX = 'agent_mut_';

const NO_WORKSPACE = 'There is no workspace yet in this project (no .agent-mut/). A change, such as agent_mut_spec_new, makes one.';

/** The change tools that are one action of the registry. */
const DIRECT: Record<string, string> = {
  spec_new: 'spec.create',
  spec_save: 'spec.save',
  spec_move: 'spec.move',
  sync: 'sync.run',
  run_start: 'run.start',
  run_stop: 'run.stop',
};

export interface Tool {
  name: string;
  description: string;
  inputSchema: ActionDef['input'];
}

/** The input of a tool that is an action: without the fields that only the web app's forms send. */
function toolInput(input: ActionDef['input']): ActionDef['input'] {
  const fields = Object.entries(input.properties ?? {});
  if (!fields.some(([, schema]) => schema.internal)) return input;
  return { ...input, properties: Object.fromEntries(fields.filter(([, schema]) => !schema.internal)) };
}

/** What `tools/list` answers. Throws when a tool has no schema in the registry. */
export function toolList(actions: Record<string, ActionDef> = ACTIONS): Tool[] {
  const direct = Object.entries(DIRECT).map(([tool, action]): [string, ActionDef] => {
    const def = actions[action];
    if (!def) throw new Error(`no schema for the action ${action}`);
    return [tool, { ...def, input: toolInput(def.input) }];
  });
  const bus = Object.entries(BUS_OPS).map(([tool, op]): [string, ActionDef] => [tool, op.def]);
  return [...Object.entries(TOOL_DEFS), ...direct, ...bus].map(([tool, def]) => ({ name: `${PREFIX}${tool}`, description: def.description, inputSchema: def.input }));
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: true;
}

const result = (text: string, structuredContent: Record<string, unknown>): ToolResult => ({ content: [{ type: 'text', text }], structuredContent });
const refused = (message: string): ToolResult => ({ ...result(message, { error: message }), isError: true });
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Why nothing was applied, or undefined for a success. A partial failure is a success: its changes are shared and the
 * caller must not send the request again. Without a failure message, a refusal is a status line with ⚠.
 */
function refusalOf({ failure, applied, status }: ActionReport): string | undefined {
  if (failure !== undefined) return applied ? undefined : failure;
  return status?.startsWith('⚠') ? status.replace(/^⚠\s*/, '') : undefined;
}

export interface ToolOptions {
  projectDir: string;
  /** Where the running workspace would listen. */
  port: number;
  github: GitHub | undefined;
  newLlm: () => Llm;
  apiKeySet: boolean;
  langfuse: Langfuse;
  reader: LangfuseReader | undefined;
  /** Shares local changes when automatic sync is on, as `act` does without a workspace. */
  share: (store: Store) => Promise<string | undefined>;
  /** The peer of this server on the bus, for the harness that connected; left out without GitHub. */
  newBus?: (harness: string) => Bus;
  /** How programs are found and how checks run; tests replace them. */
  lookup?: ProgramLookup;
  checks?: ChecksOptions;
}

export interface Tools {
  /** Undefined for a tool that does not exist. Never rejects. */
  call(name: string, args: JsonObject, origin: Origin): Promise<ToolResult> | undefined;
  /** Resolves when every change and every run started here has ended. */
  idle(): Promise<void>;
  /** Called when no more requests come: calls that only wait end. */
  inputClosed(): void;
  /** Stops the run of this process, and any that a queued change starts afterwards; `idle` still waits for the queue. */
  stop(): void;
  /** A harness connected: registers the server as a peer and keeps it alive until `close`. */
  connected(harness: string): void;
  /** Ends the heartbeat of the peer. */
  close(): void;
}

export function createTools(options: ToolOptions): Tools {
  const { projectDir, port, github, newLlm, apiKeySet, langfuse, share } = options;
  const reader = langfuse.enabled ? options.reader : undefined;
  /** The workspace of this process, kept while a run or an agent that it started still works. */
  let held: { store: Store; app: App } | undefined;
  const busy = (): boolean => held !== undefined && (held.store.running.size > 0 || runInProgress(held.app.runtime.context));
  const build = (): { store: Store; app: App } => {
    const store = new Store(projectDir);
    // Changes made here, without a running workspace, claim as the server's own peer.
    const app = createApp({ store, llm: newLlm(), apiKeySet, github, langfuse, reader, bus: busOf('unknown'), lookup: options.lookup });
    if (options.checks) app.runtime.context.checks = options.checks;
    return { store, app };
  };
  // Only a queued change calls this: a read never replaces the workspace a change is working in.
  const open = (): { store: Store; app: App } => (held && busy() ? held : (held = build()));
  const load = (): Store => (held && busy() ? held.store : new Store(projectDir, { readOnly: true }));

  /** Set by `stop`: from then on a run is stopped instead of waited for. */
  let stopping = false;

  /** Resolves when no run and no agent of the held workspace is working: an agent started by a change during a run outlives the run. */
  const settled = async (): Promise<void> => {
    while (held && busy()) {
      const { context } = held.app.runtime;
      if (!runInProgress(context)) await new Promise((resolve) => setTimeout(resolve, 100));
      else if (stopping) await runController(context).stop();
      else await runController(context).idle();
    }
  };

  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const done = queue.then(work);
    queue = done.catch(() => {});
    return done;
  };

  /** Runs one action, the way `act` does; `args` were checked against its schema. */
  async function perform(action: string, args: JsonObject, origin: Origin): Promise<ToolResult> {
    let report: ActionReport;
    let shared: string | undefined;
    const live = await liveSnapshot(port, projectDir);
    if (live) {
      const posted = await postAction(port, APP_SURFACE, action, args, origin);
      if (!posted.report) return refused(posted.error ?? 'The workspace did not answer.');
      report = posted.report;
    } else {
      const { store, app } = open();
      report = await store.withOrigin(origin, () => runAndReport(app.runtime, { name: action, context: args }));
      // As `act`: wait for the agents. A run goes on by itself, so that run_stop can reach it.
      const { context } = app.runtime;
      while (!runInProgress(context) && store.running.size > 0) await new Promise((resolve) => setTimeout(resolve, 200));
      report.running = store.running.size;
      // A run is going: the answer does not wait for it. What it and the agents started during it change is shared
      // once all of them have ended; a failure to share must not end the server.
      if (runInProgress(context)) void settled().then(() => enqueue(() => share(store))).catch(() => {});
      else if (action !== 'sync.run' && refusalOf(report) === undefined) shared = await share(store);
    }
    const refusal = refusalOf(report);
    if (refusal !== undefined) return refused(refusal);
    const { failure } = report;
    // The status line of a failure is its message with ⚠; another one (a column agent's) may have taken its place.
    const status = failure !== undefined && report.status === `⚠ ${failure}` ? failure : (report.status ?? 'Done.');
    const said = failure !== undefined && !status.includes(failure) ? `${failure}\n${status}` : status;
    const route = live ? 'the running workspace' : 'the files';
    return result(shared ? `${said}\n${shared}` : said, { action, status, route, running: report.running, ...(failure !== undefined ? { failure } : {}), ...(shared ? { shared } : {}) });
  }

  /**
   * `args` with every `{"@path": …}` filled in from the interface, as `act` does; undefined when the running workspace
   * is of an earlier version, which cannot give it.
   */
  async function resolved(args: JsonObject): Promise<JsonObject | undefined> {
    if (!JSON.stringify(args).includes('"@path"')) return args;
    const live = await liveSnapshot(port, projectDir);
    if (live && !live.open) return undefined;
    const entries = live?.open ?? open().app.state.all();
    const data = entries.find(({ id }) => id === APP_SURFACE)?.data ?? {};
    return resolveRefs(args, data) as JsonObject;
  }

  async function act(input: JsonObject): Promise<{ action: string; args: JsonObject; dry: boolean } | ToolResult> {
    const action = input.action as string;
    const def = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined;
    if (!def) {
      const close = closeNames(action);
      return refused(`${refusalMessage(`${PREFIX}act`, [{ path: 'action', problem: `got ${JSON.stringify(action)}`, expected: 'an action that agent_mut_actions lists' }])}${close.length > 0 ? `\nClose names: ${close.join(', ')}` : ''}`);
    }
    const args = await resolved((input.args ?? {}) as JsonObject);
    if (!args) return refused(OLDER_WORKSPACE);
    const problems: Problem[] = validate(def.input, args, 'args');
    if (problems.length > 0) return refused(refusalMessage(action, problems));
    return { action, args, dry: input.dry_run === true };
  }

  async function change(tool: string, input: JsonObject, origin: Origin): Promise<ToolResult> {
    if (tool === 'act') {
      const checked = await act(input);
      if ('content' in checked) return checked;
      if (!checked.dry) return await perform(checked.action, checked.args, origin);
      const outcome = await dryRun({ store: new Store(projectDir), github, llm: newLlm(), port, busy: held && busyNow(held.app.runtime.context) }, checked.action, checked.args);
      return outcome.code === 0 ? result(outcome.text, { action: checked.action, dry_run: true, message: outcome.text }) : refused(outcome.text);
    }
    // The command line does not open the editor in somebody's browser either.
    return await perform(DIRECT[tool]!, tool === 'spec_new' ? { open: false, ...input } : input, origin);
  }

  const reads: Record<string, (input: JsonObject) => ToolResult | Promise<ToolResult>> = {
    board: () => {
      const store = load();
      const columns = store.flow.columns.map((column) => ({
        id: column.id,
        title: column.title,
        ...(column.agent ? { agent: column.agent } : {}),
        cards: store
          .specs()
          .filter((spec) => spec.column === column.id)
          .map((spec) => ({ id: spec.id, ...(spec.issue === undefined ? {} : { issue: spec.issue }), title: spec.title, shared: !spec.dirty, ...(spec.humanNeeded === undefined ? {} : { humanNeeded: spec.humanNeeded }) })),
      }));
      const lines = columns.flatMap((column) => [
        `## ${column.title}${column.agent ? ` (${column.agent})` : ''}: ${column.cards.length}`,
        ...column.cards.map((card) => `- ${card.id}${card.issue === undefined ? '' : ` #${card.issue}`} ${card.title}${card.humanNeeded === undefined ? '' : ` [human needed: ${card.humanNeeded}]`}`),
      ]);
      return result(lines.join('\n'), { columns });
    },
    spec: (input) => {
      const store = load();
      const key = (input.spec as string).trim();
      const spec = store.specByRef(key);
      if (!spec) return refused(refusalMessage(`${PREFIX}spec`, [{ path: 'spec', problem: `there is no spec ${JSON.stringify(key)}`, expected: 'an issue number (6 or #6) or a card id (s3)' }]));
      const comments = store.comments(spec.id);
      const history = specHistory(store.steps(), spec.id);
      const pullRequests = spec.pullRequests ?? [];
      const text = [
        `# ${spec.title}`,
        `${spec.id}${spec.issue === undefined ? '' : ` · #${spec.issue}`} · column ${spec.column}${spec.humanNeeded === undefined ? '' : ` · human needed: ${spec.humanNeeded}`}`,
        spec.body,
        '## Comments',
        ...(comments.length > 0 ? comments.map((comment) => `**${comment.author}** (${comment.createdAt}):\n${comment.body}`) : ['None.']),
        '## History',
        historyMarkdown(history),
        '## Pull requests',
        ...(pullRequests.length > 0 ? pullRequests.map((pr) => `#${pr.number} ${pr.open ? 'open' : 'closed'} ${pr.url}`) : ['None.']),
      ].join('\n\n');
      const { id, issue, url, title, column, body, humanNeeded, dependencies, archived } = spec;
      return result(text, { id, issue, url, title, column, body, humanNeeded, dependencies, archived, comments, history, pullRequests });
    },
    flow: () => {
      const { flow, rules, budgets, checks, guardrails } = configOf(load());
      const value = { flow, rules, budgets, checks, guardrails };
      return result(JSON.stringify(value, null, 2), value);
    },
    agents: () => {
      const { agents } = configOf(load());
      return result(JSON.stringify(agents, null, 2), { agents });
    },
    config: (input) => {
      const found = lookup(configOf(load()), input.path as string | undefined);
      if (!found.found) return refused(refusalMessage(`${PREFIX}config`, [{ path: 'path', problem: found.error, expected: 'a path into the configuration' }]));
      return result(JSON.stringify(found.value, null, 2), { value: found.value });
    },
    steps: (input) => {
      const entries = filterEntries(load().steps(), input as LedgerFilter);
      return result(formatEntries(entries), { entries });
    },
    activity: (input) => {
      const filter = { agent: input.agent as string | undefined, text: input.text as string | undefined };
      const entries = filterActivity(load().activity(), filter).slice(0, (input.limit as number | undefined) ?? ACTIVITY_PAGE);
      const lines = entries.map((entry) => `${entry.time}  ${entry.agent}  ${entry.message}${originSuffix(entry)}`);
      return result(lines.join('\n') || 'No activity.', { entries });
    },
    render: async (input) => {
      let shown = await liveWorkspace(port, projectDir);
      if (!shown) {
        // Without the web app a read writes nothing: the workspace is opened read-only, and none is made.
        if (!(held && busy()) && !existsSync(join(projectDir, '.agent-mut'))) {
          return result(NO_WORKSPACE, { markdown: NO_WORKSPACE });
        }
        const app = held && busy() ? held.app : createApp({ store: load(), llm: newLlm(), apiKeySet, github, langfuse, reader });
        shown = { open: app.state.all(), view: app.view() };
      }
      if (!shown.open || !shown.view) return refused(OLDER_WORKSPACE);
      const surface = input.surface as string | undefined;
      const tab = input.tab as string | undefined;
      const rendered = writtenSurfaces(shown.open, shown.view, { tab, only: surface === undefined ? undefined : [surface] });
      if (rendered.length === 0) {
        const path = tab === undefined ? 'surface' : 'tab';
        return refused(refusalMessage(`${PREFIX}render`, [{ path, problem: `there is no such ${path}`, expected: `an open ${path}` }]));
      }
      const markdown = rendered.map((item) => item.markdown).join('\n\n');
      return result(markdown, { markdown });
    },
    actions: (input) => {
      const name = input.name as string | undefined;
      if (name === undefined) {
        const actions = actionNames().map((known) => ({ name: known, description: ACTIONS[known]!.description }));
        return result(actions.map((a) => `${a.name}: ${a.description}`).join('\n'), { actions });
      }
      const def = Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : undefined;
      if (!def) return refused(refusalMessage(`${PREFIX}actions`, [{ path: 'name', problem: `there is no action ${JSON.stringify(name)}`, expected: `an action, such as ${closeNames(name).join(', ') || 'spec.move'}` }]));
      const value = { name, description: def.description, input: jsonSchemaOf(name, def), example: def.example };
      return result(JSON.stringify(value, null, 2), value);
    },
  };

  /** One peer for the life of the server. */
  let peer: Bus | undefined;
  let endHeartbeat: (() => void) | undefined;
  const busOf = (harness: string): Bus | undefined => (peer ??= options.newBus?.(harness));

  const schemas = new Map(toolList().map((tool) => [tool.name, tool.inputSchema]));
  return {
    connected(harness) {
      const bus = busOf(harness);
      // Without GitHub now, the next beat or tool call registers; stderr is not part of the protocol.
      if (bus) endHeartbeat ??= startHeartbeat(bus, (error) => process.stderr.write(`agent-mut could not refresh its peer: ${messageOf(error)}\n`));
    },
    inputClosed() {
      peer?.stopWaiting();
    },
    close() {
      endHeartbeat?.();
      endHeartbeat = undefined;
    },
    call(name, args, origin) {
      const schema = schemas.get(name);
      if (!schema) return undefined;
      const problems = validate(schema, args);
      if (problems.length > 0) return Promise.resolve(refused(refusalMessage(name, problems)));
      const tool = name.slice(PREFIX.length);
      // Not queued: an inbox that waits must not hold up the changes.
      if (Object.hasOwn(BUS_OPS, tool)) {
        return runBusOp(busOf('unknown'), tool, args).then(
          ({ text, data }) => result(text, data),
          (error: unknown) => refused(messageOf(error)),
        );
      }
      // Queued like a change: they claim on GitHub and make a checkout.
      const session = async (): Promise<ToolResult> => {
        const { store, app } = open();
        const { text, data } = await store.withOrigin(origin, () => SESSION_TOOLS[tool]!(app.runtime.context, args, () => share(store)));
        return result(text, data);
      };
      const work = async (): Promise<ToolResult> => {
        if (Object.hasOwn(SESSION_TOOLS, tool)) return await session();
        return Object.hasOwn(reads, tool) ? await reads[tool]!(args) : await change(tool, args, origin);
      };
      // A change is queued here, before anything waits, so that changes run in the order received.
      const done = Object.hasOwn(reads, tool) ? work() : enqueue(work);
      return done.catch((error: unknown) => refused(messageOf(error)));
    },
    async idle() {
      // Until the queue is drained and nothing works: an agent that ends may queue a share, and a share may be the last thing.
      for (;;) {
        const seen = queue;
        await seen;
        await settled();
        if (seen === queue && !busy()) return;
      }
    },
    stop() {
      stopping = true;
      // At once, also while a queued change waits; a failure to stop must not end the server before the queue is done.
      if (held && runInProgress(held.app.runtime.context)) void runController(held.app.runtime.context).stop().catch(() => {});
    },
  };
}
