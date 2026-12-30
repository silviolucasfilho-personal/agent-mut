#!/usr/bin/env node
// agent-mut command line.

import { parseArgs } from 'node:util';
import { ClaudeCli } from '../src/agents/llm.ts';
import { Store } from '../src/core/store.ts';
import { describeReport, syncAll } from '../src/github/sync.ts';
import { instructionsCopy } from '../src/agents/instructions.ts';
import { stepRecorder } from '../src/agents/step-trace.ts';
import { guarded, langfuseConfig, noopLangfuse, scrubSecrets } from '../src/langfuse.ts';
import type { Langfuse } from '../src/langfuse.ts';
import { contentModeOf } from '../src/trace-content.ts';
import { createLangfuseReader } from '../src/langfuse-read.ts';
import type { LangfuseReader } from '../src/langfuse-read.ts';
import { HELP, OPTIONS } from '../src/cli/help.ts';
import { anthropicApi, connect, connectAnthropic } from '../src/cli/connect.ts';
import * as commands from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { chat } from '../src/cli/chat.ts';
import { doctor } from '../src/cli/doctor.ts';
import { actionsCommand } from '../src/cli/actions.ts';
import { skillInstall } from '../src/cli/skill.ts';
import { setupHint } from '../src/cli/setup.ts';
import { mcpInstall } from '../src/cli/mcp-install.ts';
import { homedir } from 'node:os';
import { failError, holdDetail, refuse, showDetail } from '../src/cli/report.ts';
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

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: OPTIONS,
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const command = positionals[0] ?? 'serve';
  // The stderr of a running server is its log; any other command keeps the raw detail of a failure back.
  if (command !== 'serve' && !(command === 'mcp' && positionals[1] === 'serve')) holdDetail();
  // Before the shared set-up, which may create `.agent-mut/` and save the repository: doctor only reads.
  if (command === 'doctor') {
    return await doctor({ cwd: process.cwd(), port: Number(values.port), repo: values.repo, noGithub: values['no-github'], json: values.json });
  }
  // The list of the actions is the registry; it needs no workspace, no GitHub and no Langfuse.
  if (command === 'actions') {
    const result = actionsCommand(positionals[1], values.json === true);
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.code;
  }
  // The skill is generated from the registry too; it needs no workspace.
  if (command === 'skill') {
    if (positionals[1] !== 'install') return refuse(undefined, { help: 'Usage: agent-mut skill install [--harness <id>] [--global]' });
    const result = skillInstall({ cwd: process.cwd(), home: homedir(), harness: values.harness, global: values.global === true });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.code;
  }
  // Registering the server edits the harnesses' files only: no workspace either.
  if (command === 'mcp' && (positionals[1] === 'install' || positionals[1] === 'uninstall')) {
    const result = mcpInstall(positionals[1], { cwd: process.cwd(), home: homedir(), harness: values.harness, global: values.global === true, dryRun: values['dry-run'] === true });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.code;
  }
  // A harness that starts the server elsewhere names the project; everything below then works in it.
  if (command === 'mcp' && values.project !== undefined) process.chdir(values.project);
  await connectLangfuse();
  await connectAnthropic();
  const port = Number(values.port);
  // Before the workspace is opened, which creates `.agent-mut/`.
  const hint = command === 'serve' || command === 'status' ? setupHint(process.cwd()) : undefined;
  // `serve` says it first, as it keeps running; `status` says it last, after the board.
  if (hint && command === 'serve') process.stdout.write(`${hint}\n`);
  // The MCP server creates nothing until a change asks for it: its tools open the workspace themselves. `setup` writes
  // nothing unless something changes. `run status` writes nothing while a workspace may be running: it opens the files
  // to write only when none is.
  const reading = command === 'mcp' || command === 'setup' || (command === 'run' && (positionals[1] ?? 'status') === 'status');
  const store = new Store(process.cwd(), { readOnly: reading });
  const github = await connect(store, values.repo, !values['no-github'], !reading);

  /** Shares local changes when automatic sync is on; returns what to tell the user. */
  const share = async (target: Store): Promise<string | undefined> => {
    if (!github || values['no-auto-sync'] || !target.autoSync || !target.unshared()) return undefined;
    try {
      return describeReport(await syncAll(target, github, { record: stepRecorder({ store: target, github, langfuse }), instructions: instructionsCopy(target, safeLangfuse()) }));
    } catch (error) {
      return `Not shared yet, GitHub could not be reached: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
  const shareNow = (): Promise<string | undefined> => share(store);

  const ctx: CommandContext = { values, positionals, port, store, github, langfuse, langfuseReader, newLlm, safeLangfuse, closeLangfuse, shareNow };
  switch (command) {
    case 'serve':
      return await commands.serve(ctx);
    case 'sync':
      return await commands.sync(ctx);
    case 'rebuild':
      return await commands.rebuild(ctx);
    case 'project':
      return await commands.project(ctx);
    case 'local-paths':
      return await commands.localPaths(ctx);
    case 'spec':
      return await commands.specNew(ctx);
    case 'render':
      return await commands.render(ctx);
    case 'config':
      return await commands.config(ctx);
    case 'act':
      return await commands.act(ctx);
    case 'mcp':
      return await commands.mcp(ctx, share);
    case 'bus':
      return await commands.bus(ctx);
    case 'work':
      return await commands.work(ctx);
    case 'chat':
      return await chat(ctx);
    case 'run':
      return await commands.run(ctx);
    case 'langfuse':
      return await commands.langfuse(ctx);
    case 'iteration':
      return await commands.iteration(ctx);
    case 'activity':
      return await commands.activity(ctx);
    case 'status': {
      const code = await commands.status(ctx);
      if (hint && code === 0) process.stdout.write(`${hint}\n`);
      return code;
    }
    case 'setup':
      return await commands.setup(ctx);
    case 'steps':
      return await commands.steps(ctx);
    case 'insights':
      return await commands.insightsCommand(ctx);
    default:
      return refuse(`Unknown command: ${command}.`, { help: `\n${HELP}` });
  }
}

/** What `parseArgs` says about a wrong option, in agent-mut's words; any other message is kept. */
function optionReason(message: string): string {
  const unknown = /^Unknown option '([^']*)'/.exec(message)?.[1];
  if (unknown !== undefined) return `Unknown option ${unknown}.`;
  const [, name, problem] = /^Option '(?:-\w, )?(--[\w-]+)(?: <value>)?' (argument missing|does not take an argument)/.exec(message) ?? [];
  if (name === undefined) return message;
  return problem === 'argument missing' ? `The option ${name} needs a value.` : `The option ${name} takes no value.`;
}

/** An error that nothing caught: wrong options are a refused request, anything else an unexpected failure. */
function uncaught(error: unknown): void {
  const code = (error as { code?: unknown } | null)?.code;
  const exit =
    typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS')
      ? refuse(optionReason((error as Error).message),{ help: 'agent-mut --help lists the commands and their options.' })
      : failError(error);
  void closeLangfuse().finally(() => process.exit(exit));
}

// Also for what is thrown outside `main`'s own promise.
process.on('uncaughtException', uncaught);
process.on('unhandledRejection', uncaught);

// The traces still waiting are sent before a one-shot command exits.
main().then((code) => {
  showDetail();
  return closeLangfuse().finally(() => process.exit(code));
}, uncaught);
