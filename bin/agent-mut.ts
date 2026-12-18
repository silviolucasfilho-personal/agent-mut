#!/usr/bin/env node
// agent-mut command line.

import { parseArgs } from 'node:util';
import { runController, runInProgress } from '../src/agents/builtin.ts';
import type { ApiClient } from '../src/agents/anthropic-api.ts';
import { ClaudeCli } from '../src/agents/llm.ts';
import type { Llm } from '../src/agents/llm.ts';
import { describeRun } from '../src/agents/run.ts';
import { endIteration, iterationStatus, startIteration } from '../src/core/iteration.ts';
import { Store } from '../src/core/store.ts';
import { GhCli } from '../src/github/gh.ts';
import type { GitHub } from '../src/github/gh.ts';
import { describeReport, syncAll } from '../src/github/sync.ts';
import { createApp, runAndReport } from '../src/server.ts';
import type { ActionReport, App } from '../src/server.ts';
import { renderMarkdown, resolveRefs, surfacesOf } from '../src/a2ui/markdown.ts';
import type { SurfaceView } from '../src/a2ui/markdown.ts';
import { getPointer } from '../src/a2ui/protocol.ts';
import type { Json, JsonObject, ServerMessage } from '../src/a2ui/protocol.ts';
import { ANSWER_SURFACE, APP_SURFACE, CHAT_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { realpathSync } from 'node:fs';
import { pushPrompts, promptStatus } from '../src/agents/prompts.ts';
import { stepRecorder } from '../src/agents/step-trace.ts';
import { guarded, langfuseConfig, noopLangfuse, scrubSecrets } from '../src/langfuse.ts';
import type { Langfuse } from '../src/langfuse.ts';
import { contentModeOf } from '../src/trace-content.ts';
import { createLangfuseReader } from '../src/langfuse-read.ts';
import type { LangfuseReader } from '../src/langfuse-read.ts';
import { showCommand, tracesCommand, webCommand } from '../src/langfuse-commands.ts';
import type { CommandResult } from '../src/langfuse-commands.ts';
import { spawn } from 'node:child_process';
import { basename } from 'node:path';

const HELP = `agent-mut - spec-driven flows on GitHub issues, with agent-generated interfaces

Usage:
  agent-mut [serve]              Start the local workspace and print its address
  agent-mut sync                 Share and pull specs, the flow and the agents through GitHub issues
  agent-mut spec new <title>     Create a spec in the first column (reads the body from stdin when piped)
  agent-mut status               Print the board
  agent-mut render               Print the interface as Markdown (from the running workspace when there is one)
  agent-mut act <action> [json]  Send an action, as a button of the interface would (context from the argument or stdin)
  agent-mut iteration start <title> | end | status  Track work done outside the board as an issue labelled "iteration"
  agent-mut run [start|stop|status]  Let the agents work through the board on their own; stop it; show where it is
  agent-mut langfuse push | status  Create the Langfuse prompt of every agent that has none; show where each agent's instructions come from
  agent-mut langfuse traces [--issue N | --card sN] [--step NAME] [--run ID] [--outcome X] [--actor X] [-n LIMIT]
                                 List the traces, newest first (20 by default)
  agent-mut langfuse show --trace ID | --issue N --step NAME [--last]  Print the observation tree of one trace
  agent-mut langfuse web [--issue N | --trace ID | --run ID] [--open]  Print (and open) the Langfuse page

Options:
  --max-specs <n>    run start: most specs in one run (default 10)
  --max-rounds <n>   run start: most build-and-review rounds per spec (default 3)
  --max-parallel <n> run start: most specs worked on at the same time (default 1)
  --port <number>    Port for serve (default 4747)
  --repo <owner/name>  GitHub repository (default: the repository of the current directory)
  --no-github        Work without GitHub
  --no-auto-sync     Do not sync on its own in this run (serve, act, spec new)
  --sync-interval <seconds>  serve: time between automatic syncs (default 60, at least 15)
  --model <name>     Claude Code model for the agents (default: sonnet, or $AGENT_MUT_MODEL);
                     an agent that names its own model, or runs on Pi, uses that
  --tab <title>      render: only this tab (Board, Flow, Agents, Activity)
  --spec <id|issue>  render: only this spec, opened in the editor (the answer form when it waits for a person)
  --surface <id>     render: only this surface; act: the surface whose data {"@path": …} refers to (default app)
  --actions          render: show the action behind every button, card and column
  --data <pointer>   render: print the data at this JSON Pointer instead, as JSON
  --outcome <text>   iteration end: what the work achieved, one paragraph; langfuse traces: only this outcome
  --issue, --card, --step, --run, --actor, --trace, -n, --last, --open  langfuse traces | show | web: see above
  -h, --help         Show this help

Langfuse is on when LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL are set and
AGENT_MUT_LANGFUSE is not "off": every model call is traced and agents read their instructions from
the Langfuse prompt agent-mut/<name>. The keys are read from the environment only.
AGENT_MUT_TRACE_CONTENT=metadata sends no spec text, prompt, answer or output, only names, times,
models, usage, cost, ids and outcomes (default: full).

Agents can run through the Anthropic API when ANTHROPIC_API_KEY is set (model: the agent's own,
else $AGENT_MUT_API_MODEL, else claude-opus-5-5). The key is read from the environment only.
`;

// The only place that reads the environment for Langfuse. Every other module receives the client.
let langfuse: Langfuse = noopLangfuse;
/** Reads traces back for `langfuse traces | show | web` and the Spec panel's link; undefined when Langfuse is off. */
let langfuseReader: LangfuseReader | undefined;

async function connectLangfuse(): Promise<void> {
  const config = langfuseConfig(process.env);
  if (!config) return;
  // Plain HTTP: it needs none of the SDK.
  langfuseReader = createLangfuseReader(config);
  // The SDK prints a long error for every prompt that does not exist yet; agent-mut reports it in one line.
  process.env.LANGFUSE_LOG_LEVEL ??= 'NONE';
  // Read once per process, so an unknown value is warned about once.
  const content = contentModeOf(process.env.AGENT_MUT_TRACE_CONTENT);
  if (content.warning) process.stderr.write(`${content.warning}\n`);
  try {
    // Loaded only now, so that start-up without keys does not pay for the SDK.
    const { createRealLangfuse } = await import('../src/langfuse-real.ts');
    langfuse = await createRealLangfuse(config, content.mode);
  } catch (error) {
    process.stderr.write(`Langfuse is not available, going on without it: ${scrubSecrets(error instanceof Error ? error.message : String(error), [config.secretKey, config.publicKey])}\n`);
  }
}

// The only place that reads the environment for the Anthropic API. Every other module receives the client.
let anthropicApi: Llm | undefined;

async function connectAnthropic(): Promise<void> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return;
  try {
    // Loaded only now: without the key nothing of the SDK is imported.
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const { AnthropicApi } = await import('../src/agents/anthropic-api.ts');
    anthropicApi = new AnthropicApi(new Anthropic({ apiKey }) as unknown as ApiClient, Anthropic, process.env.AGENT_MUT_API_MODEL || undefined);
  } catch (error) {
    process.stderr.write(`The Anthropic API is not available, going on without it: ${scrubSecrets(error instanceof Error ? error.message : String(error), [apiKey])}\n`);
  }
}

/** The language model of the commands: Claude Code, Pi, and the Anthropic API when its key is set. */
const newLlm = (model: string | undefined): ClaudeCli => new ClaudeCli(model, undefined, anthropicApi);

/** The client for the commands that talk to Langfuse themselves: a failure is told once on stderr. */
const safeLangfuse = (): Langfuse => guarded(langfuse, (message) => process.stderr.write(`${message}\n`));

/** Sends the traces that are still waiting and ends the connection. */
async function closeLangfuse(): Promise<void> {
  const safe = safeLangfuse();
  await safe.flush();
  await safe.shutdown?.();
}

async function connect(store: Store, repoOption: string | undefined, enabled: boolean): Promise<GitHub | undefined> {
  if (!enabled) return undefined;
  const repo = repoOption ?? (await GhCli.detectRepo(process.cwd())) ?? store.repo;
  if (!repo) return undefined;
  if (repo !== store.repo) store.setRepo(repo);
  return new GhCli(repo);
}

/** The surfaces of the workspace running for this project on `port`, if there is one. */
async function liveSnapshot(port: number, projectDir: string): Promise<ServerMessage[] | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/a2ui/snapshot`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { project?: unknown; messages?: unknown };
    // Another project's workspace may be listening on this port.
    if (typeof body.project !== 'string' || realpathSync(body.project) !== realpathSync(projectDir)) return undefined;
    return Array.isArray(body.messages) ? (body.messages as ServerMessage[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Posts an action to the workspace on `port` and waits for its report; `error` is set when the workspace refuses it. */
async function postAction(port: number, surfaceId: string, name: string, context: Json): Promise<{ report?: ActionReport; error?: string }> {
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/a2ui/message?wait=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.0', action: { name, surfaceId, context } }),
    });
  } catch (error) {
    return { error: `The workspace on port ${port} stopped answering (${error instanceof Error ? error.message : String(error)}). Nothing was changed.` };
  }
  const answer = (await response.json().catch(() => ({}))) as ActionReport & { error?: string };
  if (!response.ok) return { error: answer.error ?? `The workspace answered ${response.status}` };
  return { report: answer };
}

interface BoardLine {
  column: string;
  agent?: string;
  specs: Array<{ ref: string; title: string; dirty: boolean; working?: boolean; waiting?: string }>;
}

function printBoard(lines: BoardLine[]): void {
  for (const line of lines) {
    process.stdout.write(`${line.column}${line.agent ? ` (${line.agent})` : ''}: ${line.specs.length}\n`);
    for (const spec of line.specs) process.stdout.write(`  ${spec.ref}  ${spec.title}${spec.working ? '  [agent working]' : spec.waiting ? `  [${spec.waiting}]` : spec.dirty ? '  [not shared]' : ''}\n`);
  }
}

/** The board as the running workspace shows it. */
function liveBoard(live: ServerMessage[]): BoardLine[] {
  const data = surfacesOf(live).find((view) => view.surfaceId === APP_SURFACE)?.dataModel ?? {};
  const columns = getPointer(data, '/flow/columns');
  const board = getPointer(data, '/board');
  const cardsOf = (id: string): Json[] => {
    const cards = board && typeof board === 'object' && !Array.isArray(board) ? board[id] : undefined;
    return Array.isArray(cards) ? cards : [];
  };
  const text = (value: Json | undefined): string => (typeof value === 'string' ? value : '');
  return (Array.isArray(columns) ? columns : []).map((column) => {
    const c = column as { [key: string]: Json };
    const selected = Array.isArray(c.agentSel) ? text(c.agentSel[0]) : '';
    return {
      column: text(c.title),
      agent: selected && selected !== 'none' ? selected : undefined,
      specs: cardsOf(text(c.id)).map((card) => {
        const k = card as { [key: string]: Json };
        const state = text(k.state);
        return { ref: text(k.ref), title: text(k.title), dirty: state === 'not shared', working: state === 'agent working', waiting: state.startsWith('human needed') ? state : undefined };
      }),
    };
  });
}

async function stdinText(): Promise<string> {
  if (process.stdin.isTTY) return '';
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.trim();
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string', default: '4747' },
      repo: { type: 'string' },
      'no-github': { type: 'boolean', default: false },
      'no-auto-sync': { type: 'boolean', default: false },
      'sync-interval': { type: 'string', default: '60' },
      model: { type: 'string' },
      'max-specs': { type: 'string' },
      'max-rounds': { type: 'string' },
      'max-parallel': { type: 'string' },
      tab: { type: 'string' },
      spec: { type: 'string' },
      surface: { type: 'string' },
      actions: { type: 'boolean', default: false },
      data: { type: 'string' },
      outcome: { type: 'string' },
      issue: { type: 'string' },
      card: { type: 'string' },
      step: { type: 'string' },
      run: { type: 'string' },
      actor: { type: 'string' },
      trace: { type: 'string' },
      limit: { type: 'string', short: 'n' },
      last: { type: 'boolean', default: false },
      open: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const command = positionals[0] ?? 'serve';
  await connectLangfuse();
  await connectAnthropic();
  const port = Number(values.port);
  const store = new Store(process.cwd());
  const github = await connect(store, values.repo, !values['no-github']);

  /** Shares local changes when automatic sync is on; returns what to tell the user. */
  const shareNow = async (): Promise<string | undefined> => {
    if (!github || values['no-auto-sync'] || !store.autoSync || !store.unshared()) return undefined;
    try {
      return describeReport(await syncAll(store, github, { record: stepRecorder({ store, github, langfuse }) }));
    } catch (error) {
      return `Not shared yet, GitHub could not be reached: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  switch (command) {
    case 'serve': {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        process.stderr.write(`Invalid port: ${values.port}\n`);
        return 2;
      }
      const interval = Number(values['sync-interval']);
      if (!Number.isFinite(interval) || interval < 15) {
        process.stderr.write(`Invalid --sync-interval: ${values['sync-interval']} (seconds, at least 15)\n`);
        return 2;
      }
      const app = createApp({
        store,
        llm: newLlm(values.model),
        apiKeySet: anthropicApi !== undefined,
        github,
        langfuse,
        // The Spec panel links to an issue's traces once the reader knows the project id, and lists them in its Traces section.
        reader: langfuse.enabled ? langfuseReader : undefined,
        // The flag switches it off for this run only; the saved choice stays as it is.
        autoSync: { intervalMs: interval * 1000, ...(values['no-auto-sync'] ? { enabled: false } : {}) },
      });
      app.server.on('error', (error: NodeJS.ErrnoException) => {
        const reason = error.code === 'EADDRINUSE' ? `port ${port} is already in use; choose another with --port` : error.message;
        process.stderr.write(`agent-mut could not start: ${reason}\n`);
        process.exit(1);
      });
      // Loopback only: the workspace is for this machine.
      app.server.listen(port, '127.0.0.1', () => {
        process.stdout.write(`agent-mut is running at http://127.0.0.1:${port}\n`);
        const auto = app.autoSync?.on ? `, syncing on its own every ${interval} seconds` : ', syncing only when asked';
        process.stdout.write(github ? `Sharing through issues of ${github.repo}${auto}\n` : 'No GitHub repository found: working locally\n');
        app.autoSync?.start();
      });
      // The workspace stops on a signal: the traces still waiting are sent first.
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => void closeLangfuse().finally(() => process.exit(0)));
      }
      return await new Promise<number>(() => {});
    }
    case 'sync': {
      if (await liveSnapshot(port, store.projectDir)) {
        const { report, error } = await postAction(port, APP_SURFACE, 'sync.run', {});
        if (!report) {
          process.stderr.write(`${error}\n`);
          return 1;
        }
        process.stdout.write(`${report.status ?? 'Done.'}\n`);
        return report.status?.startsWith('⚠') ? 1 : 0;
      }
      if (!github) {
        process.stderr.write('No GitHub repository was found. Run inside a repository that `gh` can reach, or pass --repo.\n');
        return 1;
      }
      const report = await syncAll(store, github, { record: stepRecorder({ store, github, langfuse }) });
      process.stdout.write(`${describeReport(report)}\n`);
      return report.notes.length > 0 ? 1 : 0;
    }
    case 'spec': {
      const title = positionals.slice(2).join(' ').trim();
      if (positionals[1] !== 'new' || !title) {
        process.stderr.write('Usage: agent-mut spec new <title>\n');
        return 2;
      }
      const body = await stdinText();
      if (await liveSnapshot(port, store.projectDir)) {
        // The running workspace owns the state: it creates the spec, saves it and shows it.
        const { report, error } = await postAction(port, APP_SURFACE, 'spec.create', { title, body, open: false });
        if (!report || report.status?.startsWith('⚠')) {
          process.stderr.write(`${error ?? report?.status}\n`);
          return 1;
        }
        process.stdout.write(`${report.status ?? 'Done.'}\n`);
        return 0;
      }
      const spec = store.createSpec({ title, body });
      process.stdout.write(`Created ${spec.id} "${spec.title}" in ${store.flow.columns[0]!.title}.\n`);
      const shared = await shareNow();
      process.stdout.write(shared ? `${shared}\n` : 'Run `agent-mut sync` to share it.\n');
      return 0;
    }
    case 'render': {
      const local = (): App => createApp({ store, llm: newLlm(values.model), apiKeySet: anthropicApi !== undefined, github, langfuse });
      let views: SurfaceView[];
      let source: string;
      if (values.spec !== undefined) {
        // A spec is read from the files (the running workspace saves every change), so
        // that looking at one does not open a panel in somebody's browser.
        const key = values.spec.trim().replace(/^#/, '');
        const spec = /^\d+$/.test(key) ? store.specByIssue(Number(key)) : store.getSpec(key);
        if (!spec) {
          process.stderr.write(`There is no spec "${values.spec}". Use its id (s3) or its issue number (6).\n`);
          return 1;
        }
        const app = local();
        app.runtime.context.dashboard.openSpec(spec.id);
        views = surfacesOf(app.surfaces.snapshot()).filter((view) => view.surfaceId === EDITOR_SURFACE || view.surfaceId === ANSWER_SURFACE);
        source = `spec ${spec.id}, read from .agent-mut`;
      } else {
        const live = await liveSnapshot(port, store.projectDir);
        views = surfacesOf(live ?? local().surfaces.snapshot());
        source = live ? `live from http://127.0.0.1:${port}` : 'read from .agent-mut (the workspace is not running)';
        if (values.surface !== undefined) views = views.filter((view) => view.surfaceId === values.surface);
        // The chat is read from the files when its panel is not open, so that looking at it opens no panel in a browser.
        if (views.length === 0 && values.surface === CHAT_SURFACE) {
          const app = local();
          app.runtime.context.dashboard.openChat();
          views = surfacesOf(app.surfaces.snapshot()).filter((view) => view.surfaceId === CHAT_SURFACE);
          source = 'the current conversation, read from .agent-mut';
        }
        if (views.length === 0) {
          process.stderr.write(`There is no surface "${values.surface}".\n`);
          return 1;
        }
      }
      if (values.data !== undefined) {
        const value = getPointer(views[0]!.dataModel, values.data);
        if (value === undefined) {
          process.stderr.write(`There is no data at ${values.data}.\n`);
          return 1;
        }
        process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
        return 0;
      }
      const rendered = views.map((view) => ({ view, ...renderMarkdown(view, { tab: values.tab, actions: values.actions }) }));
      if (values.tab !== undefined && !rendered.some((item) => item.tabFound)) {
        process.stderr.write(`There is no tab "${values.tab}".\n`);
        return 1;
      }
      // With a tab asked for, the panels beside the main surface are left out.
      const shown = values.tab === undefined ? rendered : rendered.filter((item) => item.tabFound);
      const parts = shown.map((item) =>
        item.view.surfaceId === APP_SURFACE || shown.length === 1 ? item.markdown : `---\n\n**Panel \`${item.view.surfaceId}\`**\n\n${item.markdown}`,
      );
      process.stdout.write(`${parts.join('\n\n')}\n\n_${source}_\n`);
      return 0;
    }
    case 'act': {
      const name = positionals[1];
      const raw = positionals[2] ?? (await stdinText());
      if (!name) {
        process.stderr.write('Usage: agent-mut act <action> [json context]\n');
        return 2;
      }
      let context: Json;
      try {
        context = raw ? (JSON.parse(raw) as Json) : {};
      } catch {
        process.stderr.write('The context is not valid JSON.\n');
        return 2;
      }
      if (context === null || typeof context !== 'object' || Array.isArray(context)) {
        process.stderr.write('The context must be a JSON object.\n');
        return 2;
      }
      const surfaceId = values.surface ?? APP_SURFACE;
      const dataOf = (views: SurfaceView[]): Json => views.find((view) => view.surfaceId === surfaceId)?.dataModel ?? {};
      const live = await liveSnapshot(port, store.projectDir);
      let report: ActionReport;
      let shared: string | undefined;
      if (live) {
        const posted = await postAction(port, surfaceId, name, resolveRefs(context, dataOf(surfacesOf(live))));
        if (!posted.report) {
          process.stderr.write(`${posted.error}\n`);
          return 1;
        }
        report = posted.report;
      } else {
        // The reader serves the Traces section and the `traces` tools of the agents this action starts.
        const app = createApp({ store, llm: newLlm(values.model), apiKeySet: anthropicApi !== undefined, github, langfuse, reader: langfuse.enabled ? langfuseReader : undefined });
        if (!app.runtime.has(name)) {
          process.stderr.write(`unknown action: ${name}\n`);
          return 1;
        }
        const resolved = resolveRefs(context, dataOf(surfacesOf(app.surfaces.snapshot())));
        report = await runAndReport(app.runtime, { name, context: resolved as never });
        // Nobody is left to finish the work once this process ends, so wait for the agents.
        while (store.running.size > 0 || runInProgress(app.runtime.context)) await new Promise((resolve) => setTimeout(resolve, 200));
        report.running = 0;
        // A running workspace would share the change on its own; here it is done at once.
        if (name !== 'sync.run' && !report.status?.startsWith('⚠')) shared = await shareNow();
      }
      const working = report.running > 0 ? ` An agent is still working on ${report.running} spec${report.running === 1 ? '' : 's'}; render again to see the result.` : '';
      process.stdout.write(`${report.status ?? 'Done.'}${working}${shared ? `\n${shared}` : ''}\n`);
      return report.status?.startsWith('⚠') ? 1 : 0;
    }
    case 'run': {
      const verb = positionals[1] ?? 'status';
      if (!['start', 'stop', 'status'].includes(verb)) {
        process.stderr.write('Usage: agent-mut run [start|stop|status] [--max-specs <n>] [--max-rounds <n>] [--max-parallel <n>]\n');
        return 2;
      }
      const context: JsonObject = {};
      if (verb === 'start') {
        if (values['max-specs'] !== undefined) context.maxSpecs = Number(values['max-specs']);
        if (values['max-rounds'] !== undefined) context.maxRounds = Number(values['max-rounds']);
        if (values['max-parallel'] !== undefined) context.maxParallelBuilds = Number(values['max-parallel']);
      }
      if (await liveSnapshot(port, store.projectDir)) {
        // The running workspace owns the run: start, stop and status are its actions.
        const { report, error } = await postAction(port, APP_SURFACE, `run.${verb}`, context);
        if (!report) {
          process.stderr.write(`${error}\n`);
          return 1;
        }
        process.stdout.write(`${report.status ?? 'Done.'}\n`);
        return report.status?.startsWith('⚠') ? 1 : 0;
      }
      const app = createApp({ store, llm: newLlm(values.model), apiKeySet: anthropicApi !== undefined, github, langfuse, reader: langfuse.enabled ? langfuseReader : undefined });
      const report = await runAndReport(app.runtime, { name: `run.${verb}`, context });
      process.stdout.write(`${report.status ?? 'Done.'}\n`);
      if (report.status?.startsWith('⚠')) return 1;
      if (verb === 'start') {
        // Nobody else owns the run: this process works until it ends, and Ctrl-C stops it cleanly.
        const controller = runController(app.runtime.context);
        process.once('SIGINT', () => void controller.stop());
        await controller.idle();
        process.stdout.write(`${describeRun(controller.current, store, 12)}\n`);
      }
      return 0;
    }
    case 'langfuse': {
      const verb = positionals[1];
      if (verb === 'traces' || verb === 'show' || verb === 'web') {
        const whole = (value: string | undefined, name: string): number | undefined => {
          if (value === undefined) return undefined;
          const parsed = Number(value.replace(/^#/, ''));
          if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a whole number above 0, not "${value}".`);
          return parsed;
        };
        let issue: number | undefined;
        let limit: number | undefined;
        try {
          issue = whole(values.issue, '--issue');
          limit = whole(values.limit, '-n');
        } catch (error) {
          process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
          return 2;
        }
        // The sessions are named after `<owner>/<repo>`, as the traces are (see `traceRepo`).
        const repo = github?.repo ?? store.repo ?? basename(store.projectDir);
        let result: CommandResult;
        if (verb === 'traces') {
          result = await tracesCommand(langfuseReader, repo, { issue, card: values.card, step: values.step, run: values.run, outcome: values.outcome, actor: values.actor, limit });
        } else if (verb === 'show') {
          result = await showCommand(langfuseReader, repo, { trace: values.trace, issue, step: values.step, last: values.last });
        } else {
          result = await webCommand(langfuseReader, repo, { issue, trace: values.trace, run: values.run });
        }
        (result.code === 0 ? process.stdout : process.stderr).write(`${result.text}\n`);
        if (result.code === 0 && result.url && values.open) {
          // The system's own opener; the link is printed either way.
          const [program, args]: [string, string[]] =
            process.platform === 'darwin' ? ['open', [result.url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', result.url]] : ['xdg-open', [result.url]];
          const opener = spawn(program, args, { stdio: 'ignore', detached: true });
          opener.on('error', () => process.stderr.write(`Could not open the page with ${program}.\n`));
          opener.unref();
        }
        return result.code;
      }
      if (verb !== 'push' && verb !== 'status') {
        process.stderr.write('Usage: agent-mut langfuse push | status | traces | show | web\n');
        return 2;
      }
      const safe = safeLangfuse();
      process.stdout.write(`${verb === 'push' ? await pushPrompts(store, safe) : await promptStatus(store, safe)}\n`);
      return 0;
    }
    case 'iteration': {
      const verb = positionals[1];
      if (verb === 'status') {
        process.stdout.write(`${iterationStatus(store)}\n`);
        return 0;
      }
      const title = positionals.slice(2).join(' ').trim();
      if (verb === 'start' && title) {
        const result = await startIteration(store, github, title);
        process.stdout.write(`${result.message}\n`);
        return result.ok ? 0 : 1;
      }
      if (verb === 'end') {
        const result = await endIteration(store, github, values.outcome);
        process.stdout.write(`${result.message}\n`);
        return result.ok ? 0 : 1;
      }
      process.stderr.write('Usage: agent-mut iteration start <title> | end [--outcome <text>] | status\n');
      return 2;
    }
    case 'status': {
      const live = await liveSnapshot(port, store.projectDir);
      if (live) {
        printBoard(liveBoard(live));
        return 0;
      }
      printBoard(
        store.flow.columns.map((column) => ({
          column: column.title,
          agent: column.agent,
          specs: store
            .specs()
            .filter((spec) => spec.column === column.id)
            .map((spec) => ({
              ref: spec.issue === undefined ? 'local' : `#${spec.issue}`,
              title: spec.title,
              dirty: spec.dirty === true,
              waiting: spec.humanNeeded === undefined ? undefined : `human needed: ${spec.humanNeeded}`,
            })),
        })),
      );
      return 0;
    }
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}

// The traces still waiting are sent before a one-shot command exits.
main().then(
  (code) => closeLangfuse().finally(() => process.exit(code)),
  (error) => {
    process.stderr.write(`agent-mut failed: ${error instanceof Error ? error.message : String(error)}\n`);
    closeLangfuse().finally(() => process.exit(1));
  },
);
