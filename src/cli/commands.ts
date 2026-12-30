// The commands of the agent-mut command line, one function each. `bin/agent-mut.ts` parses the arguments, does the
// set-up they share, and calls the function of the command from its `switch`; each function returns the exit code.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { parseArgs } from 'node:util';
import { runSetup } from './setup.ts';
import { inputRefusal } from '../agents/action-registry.ts';
import { runController, runInProgress } from '../agents/builtin.ts';
import { Bus, cliPeerId, isAgentName, newPeerId, startHeartbeat } from '../bus/bus.ts';
import { BUS_OPS, runBusOp } from '../bus/ops.ts';
import type { ClaudeCli } from '../agents/llm.ts';
import { describeRun } from '../agents/run.ts';
import { renderReport, runReportData } from '../agents/run-report.ts';
import { ACTIVITY_PAGE, activityLines, parseActivity } from '../core/activity.ts';
import { endIteration, iterationStatus, startIteration } from '../core/iteration.ts';
import { filterEntries, formatEntries, parseWhole } from '../core/ledger.ts';
import { DEFAULT_STEPS_FILTER, STEPS_EMPTY, STEPS_NO_MATCH, STEPS_PAGE, buildStepsView } from '../core/stepsView.ts';
import type { LedgerFilter } from '../core/ledger.ts';
import { recordedSince, specHistory } from '../core/specHistory.ts';
import { historyTableMarkdown } from '../markdown/spec.ts';
import { stepsTableMarkdown } from '../markdown/tabs.ts';
import { insightsJson } from '../core/insights.ts';
import { insightsText } from '../agents/views/insights.ts';
import { namedFlow, sessionColumns, switchedOff } from '../agents/views/state.ts';
import { isActiveColumn } from '../core/flow.ts';
import { Store } from '../core/store.ts';
import { stripLocalPaths, useProjectPaths } from '../core/local-paths.ts';
import { GitHubRateLimitError } from '../github/gh.ts';
import type { GitHub } from '../github/gh.ts';
import { PlainRefusal, Refusal, UnsettledRefusal } from '../core/refusal.ts';
import { connectProject, describeReport, syncAll } from '../github/sync.ts';
import { flushOutbox } from '../github/outbox.ts';
import { createApp, runAndReport } from '../server.ts';
import type { ActionReport, App } from '../server.ts';
import { getPointer, resolveRefs } from '../core/json.ts';
import type { Json, JsonObject } from '../core/json.ts';
import type { OpenEntry } from '../agents/open-state.ts';
import { ANSWER_SURFACE, APP_SURFACE, CHAT_SURFACE, EDITOR_SURFACE, HEALTH_SURFACE, LANGFUSE_SURFACE } from '../agents/dashboard.ts';
import { showHealth } from '../agents/actions/doctor.ts';
import { openLangfusePanel } from '../agents/actions/langfuse.ts';
import { pushPrompts, promptStatus } from '../agents/prompts.ts';
import { instructionsCopy } from '../agents/instructions.ts';
import { stepRecorder } from '../agents/step-trace.ts';
import type { Langfuse } from '../langfuse.ts';
import type { LangfuseReader } from '../langfuse-read.ts';
import { showCommand, tracesCommand, webCommand } from '../langfuse-commands.ts';
import type { CommandResult } from '../langfuse-commands.ts';
import type { OPTIONS } from './help.ts';
import { anthropicApi } from './connect.ts';
import { OLDER_WORKSPACE, UNREAD_WORKSPACE, liveBoard, liveSnapshot, liveSteps, postAction, printBoard, readLiveSnapshot, readLiveWorkspace, sendAction, stdinText, workingLines } from './live.ts';
import type { LiveWorkspace } from './live.ts';
import { writtenSurfaces } from './written.ts';
import { closeNames } from './actions.ts';
import { fail, failError, failedStatus, inputReason, printStatus, refuse, showDetail } from './report.ts';
import { logDetail, refusedRequest, unexpectedFailure } from '../core/failures.ts';
import { applyChange, dryRun } from './change.ts';
import { onStopSignal } from './signals.ts';
import { serveMcp } from '../mcp/server.ts';
import { createTools } from '../mcp/tools.ts';
import { SESSION_TOOLS } from '../mcp/session.ts';
import type { Words } from '../mcp/session.ts';
import { configOf, lookup, plan } from './config.ts';

/** What `main` hands to every command: the parsed arguments and the shared set-up. */
export interface CommandContext {
  /** The options, as `parseArgs` returns them for `OPTIONS`. */
  values: ReturnType<typeof parseArgs<{ allowPositionals: true; options: typeof OPTIONS }>>['values'];
  /** The positionals; the first one is the command. */
  positionals: string[];
  /** `--port` as a number, not checked yet. */
  port: number;
  store: Store;
  /** The GitHub connection; undefined when working locally. */
  github: GitHub | undefined;
  langfuse: Langfuse;
  /** Reads traces back from Langfuse; undefined when Langfuse is off. */
  langfuseReader: LangfuseReader | undefined;
  /** The language model of the commands. */
  newLlm: (model: string | undefined) => ClaudeCli;
  /** The Langfuse client that tells a failure once on stderr. */
  safeLangfuse: () => Langfuse;
  /** Sends the traces that are still waiting and ends the connection. */
  closeLangfuse: () => Promise<void>;
  /** Shares local changes when automatic sync is on; returns what to tell the user. */
  shareNow: () => Promise<string | undefined>;
}

export async function serve(ctx: CommandContext): Promise<number> {
  const { values, port, store, github, langfuse, langfuseReader, newLlm, closeLangfuse } = ctx;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return refuse(`Invalid port: ${values.port}.`);
  const interval = Number(values['sync-interval']);
  if (!Number.isFinite(interval) || interval < 15) return refuse(`Invalid --sync-interval: ${values['sync-interval']} (seconds, at least 15).`);
  // The web app is one peer for as long as it serves.
  const peer = github && busFor(store, github, { id: newPeerId(), harness: 'web', agent: process.env.AGENT_MUT_AGENT });
  const app = createApp({
    store,
    bus: peer,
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
    process.exit(error.code === 'EADDRINUSE' ? refuse(`agent-mut could not start: port ${port} is already in use; choose another with --port.`) : failError(error, { changed: { outcome: 'nothing' } }));
  });
  // Loopback only: the workspace is for this machine.
  app.server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`agent-mut is running at http://127.0.0.1:${port}\n`);
    const auto = app.autoSync?.on ? `, syncing on its own every ${interval} seconds` : ', syncing only when asked';
    process.stdout.write(github ? `Sharing through issues of ${github.repo}${auto}\n` : 'No GitHub repository found: working locally\n');
    app.autoSync?.start();
    if (peer) startHeartbeat(peer, (error) => process.stderr.write(`agent-mut could not refresh its peer: ${error instanceof Error ? error.message : String(error)}\n`));
  });
  // The workspace stops on a signal: the traces still waiting are sent first.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void closeLangfuse().finally(() => process.exit(0)));
  }
  return await new Promise<number>(() => {});
}

/** `agent-mut mcp serve`: the MCP server over stdio, until the harness closes its input or a signal stops it. */
export async function mcp(ctx: CommandContext, share: (store: Store) => Promise<string | undefined>): Promise<number> {
  const { values, positionals, port, store, github, langfuse, langfuseReader, newLlm } = ctx;
  if (positionals[1] !== 'serve') return refuse(undefined, { help: 'Usage: agent-mut mcp serve [--project <dir>] | mcp install|uninstall [--harness <id>] [--global] [--dry-run]' });
  // stdout carries the protocol only: whatever else would be printed there goes to stderr.
  const stdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  const newBus = github && ((harness: string) => busFor(store, github, { id: newPeerId(), harness, agent: process.env.AGENT_MUT_AGENT }));
  const tools = createTools({ projectDir: store.projectDir, port, github, newLlm: () => newLlm(values.model), apiKeySet: anthropicApi !== undefined, langfuse, reader: langfuseReader, share, newBus });
  // A signal stops the run of this process as Ctrl-C stops `run start`; the queued changes are finished either way.
  const stop = new AbortController();
  onStopSignal(['SIGINT', 'SIGTERM'], () => {
    tools.stop();
    stop.abort();
  });
  await serveMcp(process.stdin, (line) => void stdout(line), tools, stop.signal);
  // The last answers leave before the process ends.
  await new Promise<void>((resolve) => stdout('', () => resolve()));
  return 0;
}

const NO_REPOSITORY = 'No GitHub repository was found. Run inside a repository that `gh` can reach, or pass --repo.';

const BAD_AGENT ='AGENT_MUT_AGENT is not an agent name (lower-case letters, digits and "-", and not "all").';

function busFor(store: Store, github: GitHub, peer: { id: string; harness: string; agent?: string }): Bus {
  // A server or a run goes on without the name, and says so; `agent-mut bus` refuses it before this.
  if (peer.agent && !isAgentName(peer.agent)) process.stderr.write(`agent-mut: ${BAD_AGENT} This session has no agent name.\n`);
  return new Bus({ github, dir: store.dir, isAgent: (name) => store.getAgent(name) !== undefined, ...peer });
}

/** `agent-mut bus <operation> [json]`: the operations of the MCP tools (`BUS_OPS`), as the peer saved in the workspace. */
export async function bus(
  ctx: Pick<CommandContext, 'values' | 'positionals' | 'store' | 'github'> & { port?: number },
  env: Record<string, string | undefined> = process.env,
  out: (text: string) => void = (text) => void process.stdout.write(text),
  err: (text: string) => void = (text) => void process.stderr.write(text),
): Promise<number> {
  const { values, positionals, port, store, github } = ctx;
  const name = positionals[1] ?? '';
  const help = `Usage: agent-mut bus ${Object.keys(BUS_OPS).join('|')} [json] [--json]`;
  if (!Object.hasOwn(BUS_OPS, name)) return refuse(undefined, { help, err });
  let args: unknown;
  try {
    args = JSON.parse(positionals[2] ?? ((name === 'send' ? await stdinText() : '') || '{}'));
  } catch {
    return refuse('The input is not valid JSON.', { help, err });
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return refuse('The input must be a JSON object.', { help, err });
  try {
    if (env.AGENT_MUT_AGENT && !isAgentName(env.AGENT_MUT_AGENT)) throw new PlainRefusal(BAD_AGENT);
    const peer = github && busFor(store, github, { id: cliPeerId(store.dir, env), harness: 'cli', agent: env.AGENT_MUT_AGENT });
    let { text, data } = await runBusOp(peer, name, args as JsonObject);
    // A move made while a workspace runs is claimed by the workspace: it is asked to release the claim of its peer.
    if (name === 'release' && data.released === false && port !== undefined && (await liveSnapshot(port, store.projectDir))) {
      const { report, error } = await postAction(port, APP_SURFACE, 'spec.release', { id: String(data.spec) });
      const failed = report ? failedStatus(report.status) : error;
      // The public text already: printed as it is.
      if (!report || failed !== undefined) {
        err(`${failed}\n`);
        showDetail(err);
        return 1;
      }
      text = report.status ?? 'Done.';
      data = { ...data, released: text.startsWith('Released') };
    }
    out(`${values.json ? JSON.stringify(data, null, 2) : text}\n`);
    return 0;
  } catch (error) {
    // The bus words its own refusals itself; anything else follows the standard.
    if (error instanceof PlainRefusal) return refuse(inputReason(error.message), { err, changed: { outcome: error instanceof UnsettledRefusal ? 'unknown' : 'nothing' } });
    // The limit may be reached after some writes, and the error holds what `gh` printed.
    if (error instanceof GitHubRateLimitError) {
      logDetail('cli', error);
      return refuse("GitHub's rate limit is reached; try again later.", { err, changed: { outcome: 'unknown' } });
    }
    return failError(error, { err });
  }
}

const WORK_HELP =
  'Usage: agent-mut work next [--in-session] | take <spec> [--in-session] | hand-in <spec> --claim <id> --summary <text> [--text-file <path>] [--in-session [--verdict approve|changes] [--critics-file <path>]] | give-up <spec> --claim <id> --reason <text>  [--json]';

/** How the answers of `agent-mut work` name its commands and options. */
const WORK_WORDS: Words = { handIn: 'agent-mut work hand-in', giveUp: 'agent-mut work give-up', text: '--text-file', verdict: '--verdict', critics: '--critics-file' };

/** The MCP names in a refusal as the commands that do the same. */
const asCommands = (message: string): string =>
  message
    .replaceAll('agent_mut_next_work', 'agent-mut work next')
    .replaceAll('agent_mut_take', 'agent-mut work take')
    .replaceAll('agent_mut_hand_in', 'agent-mut work hand-in')
    .replaceAll('agent_mut_give_up', 'agent-mut work give-up')
    .replaceAll('agent_mut_release', 'agent-mut bus release')
    .replaceAll('agent_mut_sync', 'agent-mut sync');

/**
 * `agent-mut work next|take|hand-in|give-up`: what the MCP tools of a session do, through the same code, as the peer
 * saved in the workspace, so that the claim of a take holds for the next command.
 */
export async function work(
  ctx: Pick<CommandContext, 'values' | 'positionals' | 'store' | 'github' | 'langfuse' | 'newLlm' | 'shareNow'>,
  env: Record<string, string | undefined> = process.env,
  out: (text: string) => void = (text) => void process.stdout.write(text),
  err: (text: string) => void = (text) => void process.stderr.write(text),
): Promise<number> {
  const { values, positionals, store, github, langfuse, newLlm, shareNow } = ctx;
  const [, verb = '', spec] = positionals;
  const usage = (reason?: string): number => refuse(reason, { help: WORK_HELP, err });
  const tool = { next: 'next_work', take: 'take', 'hand-in': 'hand_in', 'give-up': 'give_up' }[verb];
  if (!tool || (verb !== 'next' && !spec) || positionals.length > (verb === 'next' ? 2 : 3)) return usage();
  const input: JsonObject = verb === 'next' ? {} : { spec: spec! };
  if (values['in-session'] && verb !== 'give-up') input.inSession = true;
  if (verb === 'hand-in' || verb === 'give-up') {
    const more = verb === 'hand-in' ? 'summary' : 'reason';
    const claim = values.claim?.trim();
    const said = values[more]?.trim();
    if (!claim || !said) return usage(`work ${verb} needs --claim and --${more}.`);
    input.claim = claim;
    input[more] = said;
  }
  if (verb === 'hand-in') {
    if (values.verdict !== undefined) input.verdict = values.verdict;
    for (const [option, field] of [['text-file', 'text'], ['critics-file', 'critics']] as const) {
      const path = values[option];
      if (path === undefined) continue;
      let content: string;
      try {
        content = readFileSync(path, 'utf8');
      } catch {
        return usage(`The file of --${option} cannot be read: ${path}.`);
      }
      try {
        input[field] = field === 'text' ? content : (JSON.parse(content) as Json);
      } catch {
        return usage(`The file of --${option} is not valid JSON.`);
      }
    }
  }
  try {
    const peer = github && busFor(store, github, { id: cliPeerId(store.dir, env), harness: 'cli', agent: env.AGENT_MUT_AGENT });
    const app = createApp({ store, llm: newLlm(values.model), apiKeySet: anthropicApi !== undefined, github, langfuse, bus: peer });
    const { text, data } = await store.withOrigin('cli', () => SESSION_TOOLS[tool]!(app.runtime.context, input, shareNow, WORK_WORDS));
    out(`${values.json ? JSON.stringify(data, null, 2) : text}\n`);
    return 0;
  } catch (error) {
    if (error instanceof Refusal || error instanceof PlainRefusal) {
      return refuse(asCommands(error.message), { err, changed: { outcome: error instanceof UnsettledRefusal ? 'unknown' : 'nothing' } });
    }
    return failError(error, { err });
  }
}

/** `--dry-run` of a command that is an action: the checks, what would change, and no change. */
async function dryRunCommand(ctx: CommandContext, name: string, input: JsonObject): Promise<number> {
  const outcome = await dryRun({ store: ctx.store, github: ctx.github, llm: ctx.newLlm(ctx.values.model), port: ctx.port }, name, input);
  (outcome.code === 0 ? process.stdout : process.stderr).write(`${outcome.text}\n`);
  if (outcome.code !== 0) showDetail();
  return outcome.code;
}

/**
 * `agent-mut config get [path]` prints the configuration (or the part at `path`) as JSON, without a secret.
 * `agent-mut config set <path> <json> [--dry-run]` changes one part through the checks of the web app.
 */
export async function config(ctx: CommandContext): Promise<number> {
  const { values, positionals, port, store, github, newLlm } = ctx;
  const verb = positionals[1];
  if (verb === 'get') {
    const found = lookup(configOf(store), positionals[2]);
    if (!found.found) return refuse(found.error);
    process.stdout.write(`${JSON.stringify(found.value, null, 2)}\n`);
    return 0;
  }
  if (verb !== 'set' || positionals[2] === undefined || positionals[3] === undefined) return refuse(undefined, { help: 'Usage: agent-mut config get [path] | config set <path> <json> [--dry-run]' });
  let value: unknown;
  try {
    value = JSON.parse(positionals[3]);
  } catch {
    return refuse(`The value is not valid JSON: ${positionals[3]}.`);
  }
  const planned = plan(positionals[2], value);
  if ('refusal' in planned) return refuse(inputReason(planned.refusal));
  const { name, input } = planned.plan;
  if (values['dry-run']) return await dryRunCommand(ctx, name, input as JsonObject);
  const outcome = await applyChange({ store, github, llm: newLlm(values.model), port }, name, input as JsonObject);
  if (outcome.code === 0) {
    // A partial failure: its message on stderr, the change that was made on stdout.
    if (outcome.failure !== undefined) {
      process.stderr.write(`${outcome.failure}\n`);
      showDetail();
    }
    process.stdout.write(`${outcome.text} (through ${outcome.route}; run \`agent-mut sync\` to share it)\n`);
  } else {
    const text = outcome.text.replace(/^⚠\s*/, '');
    process.stderr.write(`${text}${text.includes('Nothing was changed') ? '' : '\nNothing was changed.'}\n`);
    showDetail();
  }
  return outcome.code;
}

export async function sync(ctx: CommandContext): Promise<number> {
  const { port, store, github } = ctx;
  if (ctx.values['dry-run']) return await dryRunCommand(ctx, 'sync.run', {});
  if (await liveSnapshot(port, store.projectDir)) {
    const { report, error } = await postAction(port, APP_SURFACE, 'sync.run', {});
    if (!report) {
      process.stderr.write(`${error}\n`);
      return 1;
    }
    return printStatus(report);
  }
  if (!github) return refuse(NO_REPOSITORY);
  return await syncHere(ctx, github);
}

/** A sync in this process, with its report printed. */
async function syncHere(ctx: CommandContext, github: GitHub, options: { restore?: boolean } = {}): Promise<number> {
  const { store, langfuse } = ctx;
  const report = await syncAll(store, github, { ...options, record: stepRecorder({ store, github, langfuse }), instructions: instructionsCopy(store, ctx.safeLangfuse()) });
  process.stdout.write(`${describeReport(report)}\n`);
  return report.notes.length > 0 ? 1 : 0;
}

/**
 * `agent-mut rebuild`: recreates the workspace from GitHub, as the first sync of an empty project does. It adds to and
 * updates `.agent-mut/` and clears nothing, so what is only there stays. With `--push-history`, the old step and run
 * records are posted afterwards, when the specs of this workspace have their issues.
 */
export async function rebuild(ctx: CommandContext): Promise<number> {
  const { values, positionals, port, store, github } = ctx;
  if (values['dry-run'] || positionals.length > 1) return refuse(undefined, { help: 'Usage: agent-mut rebuild [--push-history] [--repo <owner/name>]' });
  // A running workspace holds its state in memory and would not see the files written here.
  if (await liveSnapshot(port, store.projectDir)) return refuse('The workspace is running: stop it, then run `agent-mut rebuild`.');
  if (!github) return refuse(NO_REPOSITORY);
  const code = await syncHere(ctx, github, { restore: true });
  if (!values['push-history']) return code;
  const { history, problem } = await flushOutbox(store, github, { history: true });
  const { runs, steps, skipped } = history!;
  const posted = `History: posted ${runs} old run record${runs === 1 ? '' : 's'} and ${steps} old step record${steps === 1 ? '' : 's'}.`;
  if (problem) {
    process.stdout.write(`${posted} Not all was posted: ${problem}. Run it again.\n`);
    return 1;
  }
  process.stdout.write(`${posted}${skipped > 0 ? ` Skipped ${skipped} with no spec issue and no run issue.` : ''}\n`);
  return code;
}

/**
 * `agent-mut local-paths`: the comments and reviews already on the repository's issues and pull requests that hold a
 * local path of this machine, one link a line. It changes nothing on GitHub.
 */
export async function localPaths(
  ctx: Pick<CommandContext, 'store' | 'github'>,
  out: (text: string) => void = (text) => void process.stdout.write(text),
  err: (text: string) => void = (text) => void process.stderr.write(text),
): Promise<number> {
  const { store, github } = ctx;
  if (!github) return refuse(NO_REPOSITORY, { err });
  useProjectPaths(store.projectDir);
  try {
    const found = (await github.listPostedComments()).filter((comment) => stripLocalPaths(comment.body) !== comment.body);
    const count = `${found.length} comment${found.length === 1 ? ' holds' : 's hold'} a local path of this machine`;
    out(found.length === 0 ? 'No comment holds a local path of this machine.\n' : `${count}:\n${found.map((comment) => comment.url).join('\n')}\n`);
    return 0;
  } catch (error) {
    return failError(error, { changed: { outcome: 'nothing' }, err });
  }
}

/** `agent-mut project connect [number]`. A running workspace gets the link from the flow issue at its next sync. */
export async function project(ctx: CommandContext): Promise<number> {
  const { values, positionals, store, github } = ctx;
  const given = positionals[2];
  const number = given === undefined ? undefined : Number(given.replace(/^#/, ''));
  if (positionals[1] !== 'connect' || values['dry-run'] || (number !== undefined && !(Number.isInteger(number) && number > 0))) return refuse(undefined, { help: 'Usage: agent-mut project connect [number]' });
  if (!github) return refuse(NO_REPOSITORY);
  try {
    process.stdout.write(`${await connectProject(store, github, number)}\n`);
    return 0;
  } catch (error) {
    // A refusal of agent-mut says what to do in its own words; anything else, also a member's refusal, follows the standard.
    if (error instanceof PlainRefusal) return refuse(error.message, { changed: { outcome: error instanceof UnsettledRefusal ? 'unknown' : 'nothing' } });
    return failError(error);
  }
}

export async function specNew(ctx: CommandContext): Promise<number> {
  const { values, positionals, port, store, shareNow } = ctx;
  const title = positionals.slice(2).join(' ').trim();
  if (positionals[1] !== 'new' || !title) return refuse(undefined, { help: 'Usage: agent-mut spec new <title>' });
  const body = await stdinText();
  if (values['dry-run']) return await dryRunCommand(ctx, 'spec.create', { title, body, open: false });
  if (await liveSnapshot(port, store.projectDir)) {
    // The running workspace owns the state: it creates the spec, saves it and shows it.
    const { report, error } = await postAction(port, APP_SURFACE, 'spec.create', { title, body, open: false });
    if (!report) {
      process.stderr.write(`${error}\n`);
      return 1;
    }
    return printStatus(report);
  }
  const spec = store.createSpec({ title, body });
  process.stdout.write(`Created ${spec.id} "${spec.title}" in ${store.flow.columns[0]!.title}.\n`);
  const shared = await shareNow();
  process.stdout.write(shared ? `${shared}\n` : 'Run `agent-mut sync` to share it.\n');
  return 0;
}

export async function render(ctx: CommandContext): Promise<number> {
  const { values, port, store, github, langfuse, langfuseReader, newLlm } = ctx;
  const local = (): App => createApp({ store, llm: newLlm(values.model), apiKeySet: anthropicApi !== undefined, github, langfuse });
  const read = (app: App): LiveWorkspace => ({ open: app.state.all(), view: app.view() });
  let shown: LiveWorkspace;
  // The surfaces that are printed (all without it).
  let only: string[] | undefined;
  let source: string;
  let history: string | undefined;
  // `--file` shows one Markdown file in the Files tab, so it is that tab.
  let tab = values.tab;
  if (values.file !== undefined && (values.spec !== undefined || (tab !== undefined && tab.trim().toLowerCase() !== 'files'))) {
    return refuse('--file shows a file in the Files tab: it cannot be combined with --spec or another --tab.');
  }
  if (values.spec !== undefined) {
    // A spec is read from the files (the running workspace saves every change), so
    // that looking at one does not open a panel in somebody's browser.
    const spec = store.specByRef(values.spec);
    if (!spec) return refuse(`There is no spec "${values.spec}". Use its issue number (6, or '#6' in quotes) or, on this machine, its id (s3).`);
    const app = local();
    app.runtime.context.dashboard.openSpec(spec.id);
    shown = read(app);
    only = [EDITOR_SURFACE, ANSWER_SURFACE];
    // The History section is printed as a table after the panel, from the same rows, instead of as the panel draws it.
    shown.view!.panels = shown.view!.panels.map((panel) => (panel.view === 'spec' ? { ...panel, state: { ...panel.state, history: undefined } } : panel));
    history = historyTableMarkdown(specHistory(store.steps(), spec.id));
    source = `spec ${spec.id}, read from .agent-mut`;
  } else if (values.file !== undefined || (values.tab?.trim().toLowerCase() === 'files' && values.surface === undefined)) {
    // The files are read here, with the checks of the web app, so that no file opens in somebody's browser.
    const app = local();
    const { dashboard } = app.runtime.context;
    const problem = values.file !== undefined ? dashboard.openFile(values.file) : dashboard.listFiles();
    if (problem) return refuse(problem);
    tab ??= 'Files';
    shown = read(app);
    only = [APP_SURFACE];
    source = values.file !== undefined ? 'the file, read from the project' : 'the files of the project';
  } else if (values.tab?.trim().toLowerCase() === 'steps' && values.data === undefined && values.surface === undefined) {
    // The filters are the workspace's, in memory: here none, and the first 50 rows, as a table.
    const view = buildStepsView(store.steps(), DEFAULT_STEPS_FILTER, STEPS_PAGE);
    process.stdout.write(`${stepsTableMarkdown(view)}\n\n_read from .agent-mut, with no filters_\n`);
    return 0;
  } else {
    const found = await readLiveWorkspace(port, store.projectDir);
    shown = found.kind === 'ok' ? found.live : read(local());
    source = found.kind === 'ok' ? `live from http://127.0.0.1:${port}` : found.kind === 'not-running' ? 'read from .agent-mut (the workspace is not running)' : UNREAD_WORKSPACE[found.kind];
    // A workspace that was not read is told of, also under a panel that is made here.
    const unread = found.kind === 'slow' || found.kind === 'failed';
    const madeHere = (text: string): void => {
      if (!unread) source = text;
    };
    only = values.surface === undefined ? undefined : [values.surface];
    // Before anything is looked up in it: a workspace of an earlier version gives nothing to print.
    if (!shown.open || !shown.view) return refuse(OLDER_WORKSPACE);
    const has = (): boolean => (shown.open ?? []).some(({ id }) => only === undefined || only.includes(id));
    // The chat is read from the files when its panel is not open, so that looking at it opens no panel in a browser.
    if (!has() && values.surface === CHAT_SURFACE) {
      const app = local();
      app.runtime.context.dashboard.openChat();
      shown = read(app);
      madeHere('the current conversation, read from .agent-mut');
    }
    // The Health panel when it is not open: its empty state, with *Check again*. Nothing is checked and no panel opens in a browser.
    if (!has() && values.surface === HEALTH_SURFACE) {
      const app = local();
      showHealth(app.runtime.context, true);
      shown = read(app);
      madeHere('the Health panel is not open; `agent-mut act doctor.run` runs the checks');
    }
    // The Langfuse panel when it is not open: as it opens, with the prompt status and the links read; no trace is read.
    if (!has() && values.surface === LANGFUSE_SURFACE) {
      const app = createApp({ store, llm: newLlm(values.model), apiKeySet: anthropicApi !== undefined, github, langfuse, reader: langfuse.enabled ? langfuseReader : undefined });
      await openLangfusePanel(app.runtime.context);
      shown = read(app);
      madeHere('the Langfuse panel is not open; `agent-mut act langfuse.traces \'{"issue":"N"}\'` searches the traces');
    }
    if (!has()) return refuse(`There is no surface "${values.surface}".`);
  }
  if (!shown.open || !shown.view) return refuse(OLDER_WORKSPACE);
  if (values.data !== undefined) {
    const first = shown.open.find(({ id }) => only === undefined || only.includes(id))!;
    const value = getPointer(first.data, values.data);
    if (value === undefined) return refuse(`There is no data at ${values.data}.`);
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    return 0;
  }
  // With a tab asked for, the panels beside the main surface are left out.
  const written = writtenSurfaces(shown.open, shown.view, { tab, actions: values.actions, only });
  if (tab !== undefined && written.length === 0) return refuse(`There is no tab "${tab}".`);
  const parts = written.map((item) => (item.surface === APP_SURFACE || written.length === 1 ? item.markdown : `---\n\n**Panel \`${item.surface}\`**\n\n${item.markdown}`));
  if (history !== undefined) parts.push(history);
  process.stdout.write(`${parts.join('\n\n')}\n\n_${source}_\n`);
  return 0;
}

export async function act(ctx: CommandContext): Promise<number> {
  const { values, positionals, port, store, github, langfuse, langfuseReader, newLlm, shareNow } = ctx;
  const name = positionals[1];
  const raw = positionals[2] ?? (await stdinText());
  const help = 'Usage: agent-mut act <action> [json context]';
  if (!name) return refuse(undefined, { help });
  let context: Json;
  try {
    context = raw ? (JSON.parse(raw) as Json) : {};
  } catch {
    return refuse('The context is not valid JSON.', { help });
  }
  if (context === null || typeof context !== 'object' || Array.isArray(context)) return refuse('The context must be a JSON object.', { help });
  const surfaceId = values.surface ?? APP_SURFACE;
  const dataOf = (open: OpenEntry[] | undefined): Json => open?.find(({ id }) => id === surfaceId)?.data ?? {};
  const live = await liveSnapshot(port, store.projectDir);
  // A `{"@path": …}` cannot be filled in from a workspace of an earlier version: it is not sent empty.
  if (live && !live.open && JSON.stringify(context).includes('"@path"')) return refuse(OLDER_WORKSPACE);
  if (values['dry-run']) {
    // `{"@path": …}` is filled in as for the real action: from the running workspace, or from the files when there is none.
    const open = live ? live.open : createApp({ store, llm: newLlm(values.model), github }).state.all();
    return await dryRunCommand(ctx, name, resolveRefs(context, dataOf(open)) as JsonObject);
  }
  let report: ActionReport;
  let applied: boolean;
  let failure: string | undefined;
  let shared: string | undefined;
  const unknownAction = (): number => {
    const close = closeNames(name);
    return fail(refusedRequest({ outcome: 'nothing' }, { unknownAction: true }), { help: `You asked for "${name}".\n${close.length > 0 ? `Close names: ${close.join(', ')}\n` : ''}agent-mut actions lists them all.` });
  };
  if (live) {
    const resolved = resolveRefs(context, dataOf(live.open));
    const refusal = inputRefusal(name, resolved);
    if (refusal) return refuse(inputReason(refusal));
    const sent = await sendAction(port, surfaceId, name, resolved);
    if (sent.end === 'lost') {
      logDetail('cli', sent.detail);
      return fail(unexpectedFailure({ outcome: sent.sent ? 'unknown' : 'nothing' }, { cause: 'lost connection' }));
    }
    if (sent.end === 'refused') {
      if (sent.status === 404 && sent.error?.startsWith('unknown action')) return unknownAction();
      // The server's message when the answer has one.
      if (sent.error) {
        process.stderr.write(`${sent.error}\n`);
        return 1;
      }
      logDetail('cli', sent.detail ?? `the workspace answered ${sent.status}`);
      return fail(unexpectedFailure({ outcome: 'unknown' }));
    }
    if (sent.end === 'no answer') return fail(unexpectedFailure({ outcome: 'unknown' }));
    ({ report, applied, failure } = sent);
  } else {
    // The reader serves the Traces section and the `traces` tools of the agents this action starts.
    // Moves and steps claim as the command line's saved peer, so that `bus release` can release them.
    const peer = github && busFor(store, github, { id: cliPeerId(store.dir, process.env), harness: 'cli', agent: process.env.AGENT_MUT_AGENT });
    const app = createApp({ store, llm: newLlm(values.model), apiKeySet: anthropicApi !== undefined, github, langfuse, reader: langfuse.enabled ? langfuseReader : undefined, bus: peer });
    if (!app.runtime.has(name)) return unknownAction();
    const resolved = resolveRefs(context, dataOf(app.state.all()));
    const refusal = inputRefusal(name, resolved);
    if (refusal) return refuse(inputReason(refusal));
    // The action's result, as the stream of a workspace would carry it; the first one counts.
    const results: Array<{ applied: boolean; failure: string | undefined }> = [];
    report = await store.withOrigin('cli', () =>
      runAndReport(app.runtime, { name, context: resolved as never }, (wasApplied, message, line) => {
        results.push({ applied: wasApplied, failure: message ?? line });
      }),
    );
    // Nobody is left to finish the work once this process ends, so wait for the agents.
    while (store.running.size > 0 || runInProgress(app.runtime.context)) await new Promise((resolve) => setTimeout(resolve, 200));
    report.running = 0;
    const result = results[0];
    if (!result) return fail(unexpectedFailure({ outcome: 'unknown' }));
    ({ applied, failure } = result);
    // A running workspace would share the change on its own; here it is done at once.
    if (name !== 'sync.run' && (report.applied || (report.failure === undefined && !report.status?.startsWith('⚠')))) shared = await shareNow();
  }
  const working = report.running > 0 ? ` An agent is still working on ${report.running} spec${report.running === 1 ? '' : 's'}; render again to see the result.` : '';
  // An action that says it failed in the status line only.
  const onlyStatus = failure === undefined && applied ? failedStatus(report.status) : undefined;
  // A failure message goes to stderr; a silent failure still gets one.
  const message = failure ?? onlyStatus ?? (applied ? undefined : unexpectedFailure({ outcome: 'nothing' }).text);
  if (message !== undefined) process.stderr.write(`${message}\n`);
  // The result goes to stdout: not the status line that only repeats the failure, and no "Done." for nothing done.
  const status = message !== undefined && report.status === `⚠ ${message}` ? undefined : (report.status ?? (applied ? 'Done.' : undefined));
  if (status !== undefined) process.stdout.write(`${status}${working}${shared ? `\n${shared}` : ''}\n`);
  showDetail();
  return applied && onlyStatus === undefined ? 0 : 1;
}

export async function run(ctx: CommandContext): Promise<number> {
  const { values, positionals, port, store, github, langfuse, langfuseReader, newLlm } = ctx;
  const verb = positionals[1] ?? 'status';
  if (verb === 'report') return runReportCommand(store, positionals[2], values.json === true);
  if (!['start', 'stop', 'status'].includes(verb)) {
    return refuse(undefined, { help: 'Usage: agent-mut run [start|stop|status] [--max-specs <n>] [--max-rounds <n>] [--max-parallel <n>] | run report [id] [--json]' });
  }
  const context: JsonObject = {};
  if (verb === 'start') {
    if (values['max-specs'] !== undefined) context.maxSpecs = Number(values['max-specs']);
    if (values['max-rounds'] !== undefined) context.maxRounds = Number(values['max-rounds']);
    if (values['max-parallel'] !== undefined) context.maxParallelBuilds = Number(values['max-parallel']);
  }
  // `--max-specs abc` is refused here, naming the field, as `act run.start` would.
  const refusal = inputRefusal(`run.${verb}`, context);
  if (refusal) return refuse(inputReason(refusal));
  if (values['dry-run'] && verb !== 'status') return await dryRunCommand(ctx, `run.${verb}`, context);
  // Only `status` prints from the view, which takes longer to build: `start` and `stop` do not read it.
  const found = verb === 'status' ? await readLiveWorkspace(port, store.projectDir) : await readLiveSnapshot(port, store.projectDir);
  if (verb === 'status' && (found.kind === 'slow' || found.kind === 'failed')) {
    // The workspace may hold a run: only what the files record is told, and nothing is written.
    process.stdout.write(`${describeRun(store.runs().at(-1), store, 8, 'No run is recorded in .agent-mut.')}\n${UNREAD_WORKSPACE[found.kind]}\n`);
    return 0;
  }
  const live = found.kind === 'ok' ? found.live : undefined;
  if (live) {
    // The running workspace owns the run: start, stop and status are its actions.
    const { report, error } = await postAction(port, APP_SURFACE, `run.${verb}`, context);
    if (!report) {
      process.stderr.write(`${error}\n`);
      return 1;
    }
    const code = printStatus(report);
    // What each working agent is doing now, from the board as the workspace shows it: only it knows.
    if (verb === 'status' && live.view) for (const line of workingLines(liveBoard(live.view.board))) process.stdout.write(`${line}\n`);
    return code;
  }
  // `status` came with a store that writes nothing; with no workspace running it works on the files as the others do.
  const owned = verb === 'status' ? new Store(store.projectDir) : store;
  if (github && verb === 'status' && github.repo !== owned.repo) owned.setRepo(github.repo);
  // A run is a peer of its own.
  const peer = verb === 'start' && github ? busFor(owned, github, { id: newPeerId(), harness: 'run', agent: process.env.AGENT_MUT_AGENT }) : undefined;
  const app = createApp({ store: owned, llm: newLlm(values.model), apiKeySet: anthropicApi !== undefined, github, langfuse, reader: langfuse.enabled ? langfuseReader : undefined, bus: peer });
  const report = await owned.withOrigin('cli', () => runAndReport(app.runtime, { name: `run.${verb}`, context }));
  if (printStatus(report) !== 0) return 1;
  if (verb === 'start') {
    // Nobody else owns the run: this process works until it ends, and Ctrl-C stops it cleanly.
    const controller = runController(app.runtime.context);
    onStopSignal(['SIGINT'], () => void controller.stop());
    const stopHeartbeat = peer && startHeartbeat(peer);
    await controller.idle();
    stopHeartbeat?.();
    process.stdout.write(`${describeRun(controller.current, store, 12)}\n`);
  }
  return 0;
}

/**
 * `agent-mut run report [id] [--json]`: the report of a run (the newest start without an id), built from its record in
 * `.agent-mut/runs/` and the step ledger. A running workspace writes both files, so they are read directly.
 */
function runReportCommand(store: Store, id: string | undefined, json: boolean): number {
  const run = id === undefined ? store.latestRuns(1)[0] : store.getRun(id);
  if (!run) return refuse(id === undefined ? 'No run yet.' : `No run ${id}.`);
  const data = runReportData(run, store.steps(), store.allSpecs(), store.flow);
  process.stdout.write(`${json ? JSON.stringify(data, null, 2) : renderReport(data)}\n`);
  return 0;
}

export async function langfuse(ctx: CommandContext): Promise<number> {
  const { values, positionals, store, github, langfuseReader, safeLangfuse } = ctx;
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
      return refuse(error instanceof Error ? error.message : String(error));
    }
    // The sessions are named after `<owner>/<repo>`, as the traces are (see `traceRepo`).
    const repo = github?.repo ?? store.repo ?? basename(store.projectDir);
    let result: CommandResult;
    if (verb === 'traces') {
      result = await tracesCommand(langfuseReader, repo, { issue, card: values.card, step: values.step, run: values.run, outcome: values.outcome, actor: values.actor, limit }, { cost: values.cost });
    } else if (verb === 'show') {
      result = await showCommand(langfuseReader, repo, { trace: values.trace, issue, step: values.step, last: values.last });
    } else {
      result = await webCommand(langfuseReader, repo, { issue, trace: values.trace, run: values.run });
    }
    // Code 2 of these commands is a usage line.
    if (result.code === 2) return refuse(undefined, { help: result.text });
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
  if (verb !== 'push' && verb !== 'status') return refuse(undefined, { help: 'Usage: agent-mut langfuse push | status | traces | show | web' });
  if (verb === 'push' && values['dry-run']) return await dryRunCommand(ctx, 'langfuse.push', {});
  const safe = safeLangfuse();
  process.stdout.write(`${verb === 'push' ? await pushPrompts(store, safe) : await promptStatus(store, safe)}\n`);
  return 0;
}

export async function iteration(ctx: CommandContext): Promise<number> {
  const { values, positionals, port, store, github } = ctx;
  const verb = positionals[1];
  const title = positionals.slice(2).join(' ').trim();
  if (verb !== 'status' && verb !== 'end' && !(verb === 'start' && title)) return refuse(undefined, { help: 'Usage: agent-mut iteration start <title> | end [--outcome <text>] | status' });
  if (values['dry-run'] && verb !== 'status') return await dryRunCommand(ctx, `iteration.${verb}`, verb === 'start' ? { title } : { outcome: values.outcome ?? '' });
  const live = await liveSnapshot(port, store.projectDir);
  if (verb === 'status') {
    // The running workspace's row, when there is one: it is the one that keeps the open iteration.
    const shown = live ? getPointer(live.open?.find(({ id }) => id === APP_SURFACE)?.data ?? {}, '/iteration/status') : undefined;
    process.stdout.write(`${typeof shown === 'string' ? shown : iterationStatus(store)}\n`);
    return 0;
  }
  if (live) {
    // The running workspace owns the open iteration: it starts or ends it and shows it in the Board tab's row at once.
    const context: JsonObject = verb === 'start' ? { title } : { outcome: values.outcome ?? '' };
    const { report, error } = await postAction(port, APP_SURFACE, `iteration.${verb}`, context);
    if (!report) {
      process.stderr.write(`${error}\n`);
      return 1;
    }
    return printStatus(report);
  }
  // No workspace runs: the files are the state.
  const result = verb === 'start' ? await startIteration(store, github, title) : await endIteration(store, github, values.outcome);
  if (!result.ok) return refuse(result.message);
  process.stdout.write(`${result.message}\n`);
  return 0;
}

/**
 * `agent-mut activity`: the lines of `.agent-mut/activity.jsonl`, newest first, matched as the Activity tab matches
 * them. The running workspace writes every line to that file, so it is read directly.
 */
export async function activity(ctx: CommandContext): Promise<number> {
  const { values, store } = ctx;
  const raw = values.limit ?? String(ACTIVITY_PAGE);
  const limit = Number(raw);
  if (!/^\d+$/.test(raw) || limit < 1) return refuse(`-n must be a whole number above 0, not "${raw}".`);
  let text: string;
  try {
    text = readFileSync(join(store.dir, 'activity.jsonl'), 'utf8');
  } catch (error) {
    // No line was written yet: nothing to print.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const lines = activityLines(parseActivity(text), { agent: values.agent, text: values.grep, limit, json: values.json === true });
  if (lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

export async function steps(ctx: CommandContext): Promise<number> {
  const { values, port, store } = ctx;
  // The same parser as the Steps tab's Spec field.
  const whole = (value: string | undefined, name: string): number | undefined => (value === undefined ? undefined : parseWhole(value, name));
  let filter: LedgerFilter;
  try {
    filter = { issue: whole(values.issue, '--issue'), card: values.card, agent: values.agent, run: values.run, outcome: values.outcome, limit: whole(values.limit, '-n') };
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  // Through the running workspace when there is one, like `status`; otherwise the files.
  const entries = (await liveSteps(port, store.projectDir)) ?? store.steps();
  const selected = filterEntries(entries, filter);
  if (values.json) {
    process.stdout.write(`${JSON.stringify(selected, null, 2)}\n`);
    return 0;
  }
  // The sentences and the "Recorded since" line of the Steps tab, so that an empty ledger is not taken for lost work.
  const body = entries.length === 0 ? STEPS_EMPTY : selected.length === 0 ? STEPS_NO_MATCH : formatEntries(selected);
  const since = recordedSince(entries);
  process.stdout.write(`${since ? `${since}\n\n${body}` : body}\n`);
  return 0;
}

/**
 * `agent-mut insights [--days N] [--json]`: the figures of the Insights tab for the last N days (7 by default), from the
 * ledger, the cached steps of other workspaces and the specs on disk; no running workspace is needed. `--json` prints the object of `insights()`, with
 * each spec's title added.
 */
export async function insightsCommand(ctx: CommandContext): Promise<number> {
  const { values, store } = ctx;
  const raw = values.days ?? '7';
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return refuse(`--days must be a whole number above 0, not "${raw}".`);
  const title = (issue: number): string | undefined => store.specByIssue(issue)?.title;
  const json = insightsJson(store.steps(), Number(raw), Date.now(), title);
  process.stdout.write(`${values.json ? JSON.stringify(json, null, 2) : insightsText(json, title)}\n`);
  return 0;
}

/** `agent-mut setup` on the real terminal and stdin (see `setup.ts`). */
export async function setup(ctx: CommandContext): Promise<number> {
  // Opened at the first question only, so that `--yes` leaves stdin to the JSON.
  let lines: ReturnType<typeof createInterface> | undefined;
  const typed: string[] = [];
  let closed = false;
  let wake: () => void = () => {};
  const ask = async (question: string): Promise<string | undefined> => {
    if (!lines) {
      lines = createInterface({ input: process.stdin, output: process.stdout });
      lines.on('line', (line: string) => {
        typed.push(line);
        wake();
      });
      lines.on('close', () => {
        closed = true;
        wake();
      });
      // Ctrl-C ends the questions like the end of input.
      lines.on('SIGINT', () => lines?.close());
    }
    if (!closed) {
      lines.setPrompt(question);
      lines.prompt();
    }
    while (typed.length === 0 && !closed) {
      await new Promise<void>((resolve) => {
        wake = () => resolve();
      });
    }
    return typed.shift();
  };
  try {
    return await runSetup(ctx, {
      ask,
      terminal: process.stdin.isTTY === true,
      stdin: stdinText,
      out: (text) => void process.stdout.write(text),
      err: (text) => void process.stderr.write(text),
    });
  } finally {
    lines?.close();
  }
}

export async function status(ctx: CommandContext): Promise<number> {
  const { port, store } = ctx;
  const found = await readLiveWorkspace(port, store.projectDir);
  if (found.kind === 'ok') {
    const { live } = found;
    if (!live.view) return refuse(OLDER_WORKSPACE);
    printBoard(liveBoard(live.view.board), live.view.board.switchedOff, live.view.board.sessionColumns, live.view.board.flow);
    return 0;
  }
  printBoard(
    store.flow.columns.map((column) => ({
      column: column.title,
      agent: column.agent,
      off: !isActiveColumn(store.flow, column),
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
    switchedOff(store),
    sessionColumns(store),
    namedFlow(store),
  );
  if (found.kind !== 'not-running') process.stdout.write(`${UNREAD_WORKSPACE[found.kind]}\n`);
  return 0;
}
