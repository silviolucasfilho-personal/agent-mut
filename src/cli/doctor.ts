// `agent-mut doctor`: checks, before a run, that this machine and this workspace can do what the flow asks, and says
// what to do about each problem. Every check takes what it inspects as an argument (`DoctorDeps`), so that the tests
// pass fakes and never start a program, reach the network or touch the disk. Nothing here writes: no file, no issue,
// no setting. What cannot be determined is `unknown`, with the reason, and the other checks still run.

import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { PROVIDER_NAMES } from '../agents/assistant-setting.ts';
import { HARNESSES, ensureInstalled, harnessById, harnessList, onPath } from '../agents/harness.ts';
import type { ProgramLookup } from '../agents/harness.ts';
import { LEDGER_FILE } from '../core/ledger.ts';
import { Store } from '../core/store.ts';
import type { AgentDef, Tool } from '../core/store.ts';
import { createGitHub, lacksProjectScope, run } from '../github/gh.ts';
import { useProjectPaths } from '../core/local-paths.ts';
import { projectProblem } from '../github/project.ts';
import type { Role } from '../github/roles.ts';
import { unsharedState } from '../github/unshared.ts';
import type { KindState } from '../github/unshared.ts';
import { hostOf, langfuseConfig, scrubSecrets } from '../langfuse.ts';
import { formOf } from '../mcp/entry.ts';
import type { Launch } from '../mcp/harnesses.ts';
import { OlderWorkspace, liveSnapshot } from './live.ts';
import { mcpRegistrations } from './mcp-install.ts';

export type Level = 'ok' | 'warn' | 'fail' | 'unknown';

/** One line of the report. `todo` says what to do; it is set whenever the level is not `ok`. */
export interface Check {
  name: string;
  level: Level;
  found: string;
  todo?: string;
}

/** What the checks read of the store: a `Store` outside the tests. */
export type DoctorStore = Pick<Store, 'flow' | 'getAgent' | 'assistantSetting' | 'autoSync' | 'unshared'>;

/** The GitHub repository as doctor sees it: one read tells whether it can be reached and the user's role. */
export interface DoctorGitHub {
  readonly repo: string;
  role(signal: AbortSignal): Promise<Role>;
  /** Reads the GitHub Project with this number; left out, the project is not checked. */
  project?(number: number): Promise<unknown>;
  /** The scopes of the token, undefined when GitHub does not name them; left out, they are not reported. */
  tokenScopes?(signal: AbortSignal): Promise<string[] | undefined>;
}

/** Reads `.agent-mut/`. `read` gives undefined for a file that does not exist; both throw when it cannot be read. */
export interface StateReader {
  list(dir: string): string[];
  read(path: string): string | undefined;
}

export type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

export interface DoctorDeps {
  store: DoctorStore;
  /** Whether a program is on the PATH. */
  has: ProgramLookup;
  env: Record<string, string | undefined>;
  /** Null without GitHub: no repository configured, or `--no-github`. */
  github: DoctorGitHub | null;
  state: StateReader;
  platform: NodeJS.Platform;
  /** As `process.versions.node`. */
  nodeVersion: string;
  gitRepo: () => Promise<boolean>;
  fetch: Fetch;
  workspace: { port: number; running: () => Promise<boolean> };
  /** The limit of one network read; 5 seconds when left out. */
  timeoutMs?: number;
  /** Set when the checks run inside the workspace (its Health panel): the workspace check then says "this workspace" without asking the port. */
  insideWorkspace?: boolean;
  /** The project and home directories whose harness files are read for the MCP registration; no such check without them. */
  mcp?: { cwd: string; home: string };
  /** What of each kind of state is only on this machine; no rebuild check without it. */
  unshared?: (repo: string) => KindState[];
  /** Why the store could not be loaded; set together with a `store` that throws this on every read. */
  storeProblem?: string;
}

/** The parts of the dependencies for a store that cannot be loaded: what needs it is unknown, with the reason. */
export function unloadedStore(problem: string): Pick<DoctorDeps, 'store' | 'unshared' | 'storeProblem'> {
  const fail = (): never => {
    throw new Error(`.agent-mut/ cannot be read: ${problem}`);
  };
  return { store: new Proxy({} as DoctorStore, { get: fail }), unshared: fail, storeProblem: problem };
}

const check = (name: string, level: Level, found: string, todo?: string): Check => ({ name, level, found, ...(todo !== undefined && level !== 'ok' ? { todo } : {}) });

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The work, given up with an error when it has not answered within `ms`. */
async function withLimit<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stop.abort();
      reject(new Error(`no answer within ${ms / 1000} seconds`));
    }, ms);
  });
  try {
    return await Promise.race([work(stop.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** The agents named by the columns of the flow, once each, in column order: the ones a run hands specs to. */
function columnAgents(store: DoctorStore): AgentDef[] {
  const names = new Set(store.flow.columns.map((column) => column.agent).filter((name): name is string => name !== undefined));
  return [...names].map((name) => store.getAgent(name)).filter((agent): agent is AgentDef => agent !== undefined);
}

const withTool = (agents: AgentDef[], tool: Tool): AgentDef[] => agents.filter((agent) => agent.tools.includes(tool));
const namesOf = (agents: AgentDef[]): string => agents.map((agent) => agent.name).join(', ');

/** Why the harness cannot be used on this machine (its program, or the API key), or undefined when it can. Never the key's value. */
function providerProblem(harnessId: string, deps: DoctorDeps): string | undefined {
  if (harnessById(harnessId)?.kind === 'api') return deps.env.ANTHROPIC_API_KEY?.trim() ? undefined : 'ANTHROPIC_API_KEY is not set.';
  try {
    ensureInstalled(harnessId, deps.has);
    return undefined;
  } catch (error) {
    return message(error);
  }
}

export async function checkNodeAndGit(deps: DoctorDeps): Promise<Check[]> {
  const [major = 0, minor = 0] = deps.nodeVersion.replace(/^v/, '').split('.').map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 18);
  return [
    nodeOk
      ? check('node', 'ok', `Node ${deps.nodeVersion}`)
      : check('node', 'fail', `Node ${deps.nodeVersion} is older than 22.18`, 'Install Node 22.18 or newer: agent-mut runs its TypeScript sources directly.'),
    (await deps.gitRepo())
      ? check('git', 'ok', 'the project is a git repository')
      : check('git', 'fail', 'the project is not a git repository', 'Run agent-mut in a clone of the repository: agents with tools work on branches of it.'),
  ];
}

export async function checkGitHub(deps: DoctorDeps): Promise<Check> {
  const { github } = deps;
  if (!github) {
    return check('github', 'warn', 'working locally: no GitHub repository is configured, or --no-github', 'To share through issues, run in a clone that `gh` can reach, or pass --repo <owner/name>.');
  }
  const todo = 'Install gh (https://cli.github.com) and run `gh auth login`, or check the repository name and the network; --no-github works locally.';
  if (!deps.has('gh')) return check('github', 'fail', `${github.repo} is configured, but \`gh\` is not installed`, todo);
  try {
    const role = await withLimit(deps.timeoutMs ?? 5000, (signal) => github.role(signal));
    return check('github', 'ok', `${github.repo} can be reached; your role: ${role}`);
  } catch (error) {
    return check('github', 'fail', `${github.repo} cannot be reached: ${message(error)}`, todo);
  }
}

/** The GitHub Project that shows the board; everything else works without one, so a problem only warns. */
export async function checkProject(deps: DoctorDeps): Promise<Check[]> {
  const { github } = deps;
  if (!github) return [check('project', 'unknown', 'no GitHub repository is configured, or --no-github', 'Run in a clone that `gh` can reach, or pass --repo <owner/name>.')];
  if (!github.project) return [];
  const number = deps.store.flow.project?.number;
  if (number === undefined) return [check('project', 'warn', 'no GitHub Project is connected', 'To see the board on GitHub, run `agent-mut project connect`.')];
  try {
    await withLimit(deps.timeoutMs ?? 5000, () => github.project!(number));
    return [check('project', 'ok', `GitHub Project #${number} can be reached`)];
  } catch (error) {
    const todo = lacksProjectScope(error) ? 'Run `gh auth refresh -s project`.' : 'Check the number and your access, or run `agent-mut project connect <number>`.';
    return [check('project', 'unknown', `GitHub Project #${number}: ${projectProblem(error)}`, todo)];
  }
}

/** The scopes of the token, never the token. An empty list is a token without scopes; no list at all is unknown. */
export async function checkToken(deps: DoctorDeps): Promise<Check[]> {
  const { github } = deps;
  const todo = 'Sign in with `gh auth login`; `gh auth status` shows what the token may do.';
  if (!github) return [check('token', 'unknown', 'no GitHub repository is configured, or --no-github', todo)];
  if (!github.tokenScopes) return [];
  if (!deps.has('gh')) return [check('token', 'unknown', '`gh` is not installed', todo)];
  const scopes = await withLimit(deps.timeoutMs ?? 5000, (signal) => github.tokenScopes!(signal));
  if (!scopes) return [check('token', 'unknown', 'GitHub does not say the scopes of this token, as for fine-grained and app tokens', todo)];
  if (scopes.length === 0) return [check('token', 'warn', 'the token has no scopes', 'Run `gh auth refresh -s repo,project`.')];
  return [check('token', 'ok', `token scopes: ${scopes.join(', ')}`)];
}

/** Which of the supported harnesses this machine has, whether or not an agent uses them. */
export function checkInstalled(deps: DoctorDeps): Check {
  const named = HARNESSES.map((harness) => ({ name: harness.name, found: providerProblem(harness.id, deps) === undefined }));
  const list = (found: boolean): string => named.filter((one) => one.found === found).map((one) => one.name).join(', ') || 'none';
  return check('harnesses', 'ok', `installed: ${list(true)}; not found: ${list(false)}`);
}

/** Whether everything on this machine that GitHub should hold is there, so that `agent-mut rebuild` brings it back. */
export function checkRebuild(deps: DoctorDeps): Check[] {
  if (!deps.unshared) return [];
  if (!deps.github) {
    return [check('rebuild', 'warn', 'the workspace cannot be rebuilt: no GitHub repository is configured, or --no-github', 'Run in a clone that `gh` can reach, then `agent-mut sync`.')];
  }
  const kinds = deps.unshared(deps.github.repo);
  const unshared = kinds.filter((kind) => kind.items.length > 0).map((kind) => `${kind.kind}: ${kind.items.join(', ')}`);
  const unread = kinds.filter((kind) => kind.problem !== undefined).map((kind) => `${kind.kind} cannot be checked: ${kind.problem}`);
  // A file that cannot be read may hold something that is not shared.
  const state = checkState(deps);
  if (state.level === 'fail') unread.push(state.found);
  if (unshared.length > 0) {
    const todo = 'Run `agent-mut sync`; old records need `agent-mut rebuild --push-history`, with the workspace stopped.';
    return [check('rebuild', 'warn', `the workspace cannot be fully rebuilt; not shared yet: ${[...unshared, ...unread].join('; ')}`, todo)];
  }
  if (unread.length > 0) return [check('rebuild', 'unknown', `cannot tell whether the workspace can be fully rebuilt: ${unread.join('; ')}`, 'Repair or remove what cannot be read, then run doctor again.')];
  return [check('rebuild', 'ok', 'the workspace can be fully rebuilt from GitHub: nothing is waiting to be shared')];
}

/** One check per harness that the agents of the columns use. */
export function checkHarnesses(deps: DoctorDeps): Check[] {
  const users = new Map<string, AgentDef[]>();
  // agent-mut starts no harness of an external agent, so none has to be here.
  for (const agent of columnAgents(deps.store).filter((one) => !one.external)) {
    for (const id of harnessList(agent)) users.set(id, [...(users.get(id) ?? []), agent]);
  }
  if (users.size === 0) return [check('harness', 'ok', 'no column has an agent')];
  return [...users].map(([id, agents]) => {
    const harness = harnessById(id);
    const api = harness?.kind === 'api';
    const problem = providerProblem(id, deps);
    if (!problem) return check(`harness ${id}`, 'ok', `${api ? 'ANTHROPIC_API_KEY is set' : `\`${harness?.program}\` is on the PATH`}; used by ${namesOf(agents)}`);
    const todo = api ? 'Set ANTHROPIC_API_KEY in the environment, or give these agents another harness.' : `Install ${harness?.name ?? id}, or give these agents another harness.`;
    // Only a warning when every agent that lists it has another harness that can be used.
    const covered = agents.every((agent) => harnessList(agent).some((other) => !providerProblem(other, deps)));
    return check(`harness ${id}`, covered ? 'warn' : 'fail', `${problem} Used by ${namesOf(agents)}.`, todo);
  });
}

/** The provider of the Ask box and the chat; runs work without it, so a missing one only warns. */
export function checkAssistant(deps: DoctorDeps): Check {
  const harness = deps.store.assistantSetting().harness ?? (deps.env.ANTHROPIC_API_KEY?.trim() ? 'anthropic-api' : 'claude');
  const problem = providerProblem(harness, deps);
  if (!problem) return check('ask box and chat', 'ok', `${PROVIDER_NAMES[harness]} is available`);
  return check('ask box and chat', 'warn', `${PROVIDER_NAMES[harness]}: ${problem}`, 'Install Claude Code, or set ANTHROPIC_API_KEY, or pick another provider in the settings. Runs work without it.');
}

export function checkColumns(deps: DoctorDeps): Check {
  const { columns } = deps.store.flow;
  const missing = columns.filter((column) => column.agent !== undefined && !deps.store.getAgent(column.agent));
  if (missing.length === 0) return check('columns', 'ok', `${columns.length} columns, ${columns.filter((column) => column.agent).length} with an agent`);
  return check(
    'columns',
    'fail',
    missing.map((column) => `${column.title} names the agent ${column.agent}, which does not exist`).join('; '),
    'Create the agent in the Agents tab, or pick another agent for the column in the Flow tab.',
  );
}

/** Whether the flow can work end to end: one warning per gap. */
export function checkFlow(deps: DoctorDeps): Check[] {
  const agents = columnAgents(deps.store);
  const builders = withTool(agents, 'edit');
  const reviewers = withTool(agents, 'review');
  const unpublished = builders.filter((agent) => !agent.tools.includes('publish'));
  const unmerged = reviewers.filter((agent) => !agent.tools.includes('merge'));
  const gaps: Check[] = [];
  if (builders.length === 0) gaps.push(check('flow', 'warn', 'no agent in a column has change files: nothing is built', 'Grant "Change files on a branch" to an agent and put it in a column.'));
  if (unpublished.length > 0) {
    gaps.push(check('flow', 'warn', `${namesOf(unpublished)} builds but has no publish: no pull request is opened`, `Grant "Push the branch and open a pull request" to ${namesOf(unpublished)}.`));
  }
  if (reviewers.length === 0) gaps.push(check('flow', 'warn', 'no agent in a column has review: no pull request is reviewed', 'Grant "Review the spec\'s pull request" to an agent and put it in a column.'));
  if (unmerged.length > 0) {
    gaps.push(check('flow', 'warn', `${namesOf(unmerged)} reviews but has no merge: a person must merge`, `Grant "Merge a pull request it approved" to ${namesOf(unmerged)}, or merge the approved pull requests yourself.`));
  }
  return gaps.length > 0 ? gaps : [check('flow', 'ok', `${namesOf(builders)} builds and publishes; ${namesOf(reviewers)} reviews and merges`)];
}

/** The sandbox program of each platform; the checks never run without one. */
const SANDBOX: Partial<Record<NodeJS.Platform, string>> = { darwin: 'sandbox-exec', linux: 'bwrap' };

export function checkSandbox(deps: DoctorDeps): Check {
  const checks = deps.store.flow.checks;
  const count = (checks?.install.length ?? 0) + (checks?.commands.length ?? 0);
  const runners = withTool(columnAgents(deps.store), 'run');
  if (count === 0) {
    if (runners.length === 0) return check('checks', 'ok', 'no checks declared');
    return check('checks', 'warn', `${namesOf(runners)} has the run tool, but the flow declares no checks`, 'Declare the checks in the Flow tab, or take the run tool away.');
  }
  const program = SANDBOX[deps.platform];
  if (program && deps.has(program)) return check('checks', 'ok', `${count} checks declared; sandbox \`${program}\` is installed`);
  const todo =
    program === 'bwrap'
      ? 'Install bubblewrap (`bwrap`), e.g. `sudo apt install bubblewrap`: the checks never run without a sandbox.'
      : program
        ? '`sandbox-exec` comes with macOS: make sure /usr/bin is on the PATH.'
        : 'Run the agents on macOS (`sandbox-exec`) or Linux (`bwrap`): the checks never run without a sandbox.';
  return check('checks', 'fail', `${count} checks declared, but ${program ? `\`${program}\` is not installed` : `there is no sandbox program on ${deps.platform}`}`, todo);
}

export async function checkLangfuse(deps: DoctorDeps): Promise<Check> {
  const config = langfuseConfig(deps.env);
  if (!config) return check('langfuse', 'ok', 'off');
  const host = hostOf(config.baseUrl) ?? 'Langfuse';
  try {
    const auth = Buffer.from(`${config.publicKey}:${config.secretKey}`).toString('base64');
    const url = `${config.baseUrl.replace(/\/+$/, '')}/api/public/projects`;
    const response = await withLimit(deps.timeoutMs ?? 5000, (signal) => deps.fetch(url, { headers: { authorization: `Basic ${auth}` }, signal }));
    if (!response.ok) throw new Error(`it answered ${response.status}`);
    return check('langfuse', 'ok', `connected to ${host}`);
  } catch (error) {
    return check('langfuse', 'warn', `${host} cannot be reached: ${message(error)}`, 'Check LANGFUSE_BASE_URL, the Langfuse keys and the network. Runs go on without traces.');
  }
}

/** Always ok: a stopped workspace or changes not shared do not block a run. */
export async function checkWorkspace(deps: DoctorDeps): Promise<Check> {
  // Inside the workspace, running the check proves that it runs: the port is not asked.
  const where = deps.insideWorkspace
    ? 'this workspace'
    : `${(await deps.workspace.running().catch(() => false)) ? 'running' : 'not running'} on port ${deps.workspace.port}`;
  const unshared = deps.store.unshared().split('\n').filter(Boolean).length;
  return check('workspace', 'ok', `${where}; automatic sync ${deps.store.autoSync ? 'on' : 'off'}; ${unshared} ${unshared === 1 ? 'change' : 'changes'} not shared`);
}

/** The state files at the top of `.agent-mut/`, the step ledger included. */
const STATE_FILES = ['meta.json', 'flow.json', 'usage.json', 'usage-carry.json', 'activity.jsonl', LEDGER_FILE];
const STATE_DIRS = ['specs', 'agents', 'runs', 'comments', 'chats'];

export function checkState(deps: DoctorDeps): Check {
  let count = 0;
  let ledger = false;
  const problems: string[] = [];
  const readOne = (path: string): void => {
    try {
      const text = deps.state.read(path);
      if (text === undefined) return;
      // A bad line of a `.jsonl` file is skipped by the store and the ledger, which go on: only the reading counts there.
      if (path.endsWith('.json')) JSON.parse(text);
      count++;
      if (path === LEDGER_FILE) ledger = true;
    } catch (error) {
      // A parse error quotes the text: it is left out.
      problems.push(error instanceof SyntaxError ? `${path} is not valid JSON` : `${path} cannot be read: ${message(error)}`);
    }
  };
  for (const file of STATE_FILES) readOne(file);
  for (const dir of STATE_DIRS) {
    try {
      for (const file of deps.state.list(dir)) if (file.endsWith('.md') || file.endsWith('.json')) readOne(`${dir}/${file}`);
    } catch (error) {
      problems.push(`${dir}/ cannot be read: ${message(error)}`);
    }
  }
  if (problems.length > 0) {
    return check('state', 'fail', `in .agent-mut/: ${problems.join('; ')}`, 'Check the permissions of these files, or restore them from a backup: agent-mut cannot use them as they are.');
  }
  if (count === 0) return check('state', 'ok', 'no state yet in .agent-mut/');
  return check('state', 'ok', `${count} ${count === 1 ? 'file' : 'files'} in .agent-mut/ can be read; ${ledger ? `the step ledger ${LEDGER_FILE} included` : 'no step ledger yet'}`);
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Why an entry cannot be run on this machine, or undefined when it can. Looks at files and the PATH; starts nothing. */
function launchProblem(launch: Launch | undefined, has: ProgramLookup, cwd: string): string | undefined {
  if (!launch) return 'it has no command';
  const { command, args } = launch;
  if (command.includes('/') || command.includes(sep)) {
    if (!isExecutable(resolve(cwd, command))) return `${command} does not exist or cannot be executed`;
  } else if (!has(command)) return `\`${command}\` is not on the PATH`;
  if (formOf(launch) === 'node' && !existsSync(resolve(cwd, args[0]!))) return `${args[0]} does not exist`;
  return undefined;
}

/**
 * Where the MCP server is registered, one line per harness. A missing registration is fine; an unreadable file or an
 * entry that cannot be run warns.
 */
export function checkMcp(deps: DoctorDeps): Check[] {
  if (!deps.mcp) return [];
  const { cwd, home } = deps.mcp;
  return mcpRegistrations(cwd, home).map(({ id, found, unreadable, entries }) => {
    const where = found.length > 0 ? `registered in ${found.join(' and ')}` : 'not registered';
    const broken = entries.flatMap(({ path, launch }) => {
      const problem = launchProblem(launch, deps.has, cwd);
      return problem ? [`the entry in ${path} cannot be run: ${problem}`] : [];
    });
    const problems = [...broken, ...(unreadable.length > 0 ? [`cannot read ${unreadable.join('; ')}`] : [])];
    if (problems.length === 0) return check(`mcp ${id}`, 'ok', where);
    const todo = [
      ...(broken.length > 0 ? [`Run \`agent-mut mcp install --harness ${id}\` again (with --global for the entry of a user file that was installed that way).`] : []),
      ...(unreadable.length > 0 ? ['Fix the file: agent-mut cannot tell or change what it registers.'] : []),
    ];
    // A file that cannot be read leaves open where the server is registered.
    return check(`mcp ${id}`, broken.length > 0 ? 'warn' : 'unknown', [where, ...problems].join('; '), todo.join(' '));
  });
}

/** Environment variables whose values never reach the output. */
const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD/i;

/** A GitHub token by its form: `gh` keeps its own, which no environment variable names. */
const GITHUB_TOKEN = /\b(?:gh[pousr]_|github_pat_)\w{10,}/g;

/** The checks of one item; when they fail, the item is unknown with the reason, and the others still run. */
async function item(name: string, work: () => Check[] | Promise<Check[]>): Promise<Check[]> {
  try {
    return await work();
  } catch (error) {
    return [check(name, 'unknown', message(error), 'Fix what the reason names, then run doctor again.')];
  }
}

/** Every check, in the order of the report. */
export async function runDoctor(deps: DoctorDeps): Promise<Check[]> {
  const state = (): Check =>
    deps.storeProblem === undefined
      ? checkState(deps)
      : check('state', 'fail', `.agent-mut/ cannot be read: ${deps.storeProblem}`, 'Check the permissions of the files in .agent-mut/, or restore them from a backup.');
  const checks = [
    ...(await checkNodeAndGit(deps)),
    await checkGitHub(deps),
    ...(await item('token', () => checkToken(deps))),
    ...(await item('project', () => checkProject(deps))),
    ...(await item('harnesses', () => [checkInstalled(deps)])),
    ...(await item('harness', () => checkHarnesses(deps))),
    ...(await item('ask box and chat', () => [checkAssistant(deps)])),
    ...(await item('columns', () => [checkColumns(deps)])),
    ...(await item('flow', () => checkFlow(deps))),
    ...(await item('checks', () => [checkSandbox(deps)])),
    await checkLangfuse(deps),
    ...(await item('workspace', async () => [await checkWorkspace(deps)])),
    state(),
    ...(await item('mcp', () => checkMcp(deps))),
    ...(await item('rebuild', () => checkRebuild(deps))),
  ];
  // The texts are built from names only; an error message that quotes a key is cleaned all the same.
  const secrets = Object.entries(deps.env)
    .filter(([name, value]) => SECRET_NAME.test(name) && value !== undefined && value.trim().length >= 8)
    .map(([, value]) => value!.trim());
  const clean = (text: string): string => scrubSecrets(text, secrets).replace(GITHUB_TOKEN, '[hidden]');
  return checks.map((c) => check(c.name, c.level, clean(c.found), c.todo === undefined ? undefined : clean(c.todo)));
}

/** One line per check; when the level is not ok, a second, indented line says what to do. */
export function formatText(checks: Check[]): string {
  return checks.map((c) => `${c.level.padEnd(4)}  ${c.name}: ${c.found}\n${c.level !== 'ok' && c.todo ? `      ${c.todo}\n` : ''}`).join('');
}

export const formatJson = (checks: Check[]): string => `${JSON.stringify(checks, null, 2)}\n`;

/** 1 when a check fails; warnings alone give 0. */
export const exitCode = (checks: Check[]): number => (checks.some((c) => c.level === 'fail') ? 1 : 0);

/** The state files of `.agent-mut/` in `dir`, read only. */
export function stateReader(dir: string): StateReader {
  return {
    list: (sub) => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)) : []),
    read: (path) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : undefined),
  };
}

/** The repository through `gh`: one read of `repos/<repo>`, whose answer holds the signed-in user's permissions. */
export function ghDoctorClient(repo: string): DoctorGitHub {
  return {
    repo,
    project: (number) => createGitHub(repo, process.cwd()).getProject(number),
    tokenScopes: (signal) => createGitHub(repo, process.cwd()).tokenScopes(signal),
    async role(signal) {
      // `gh api` takes no -R: the repository is part of the path.
      const result = await run('gh', ['api', `repos/${repo}`, '--jq', '.permissions'], { signal });
      if (result.code !== 0) throw new Error(result.stderr.trim().split('\n')[0] || `gh api exited with ${result.code}`);
      const permissions = JSON.parse(result.stdout.trim() || '{}') as Record<string, unknown>;
      return permissions.admin === true || permissions.maintain === true ? 'admin' : 'member';
    },
  };
}

/** The `owner/name` of a GitHub remote URL (`git@github.com:o/n.git`, `https://github.com/o/n`, `ssh://git@github.com/o/n.git`), or undefined. */
export function repoOfRemote(url: string): string | undefined {
  return /^(?:git@github\.com:|(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];
}

/**
 * The repository of the clone from the output of `git remote -v`, without a network call: of the GitHub remotes,
 * `upstream`, then `github`, then `origin` (the order `gh` uses), then the first one. Undefined when there is none.
 */
export function repoOfRemotes(remotes: string): string | undefined {
  const found = new Map<string, string>();
  for (const line of remotes.split('\n')) {
    const [name, url] = line.trim().split(/\s+/);
    const repo = url === undefined ? undefined : repoOfRemote(url);
    if (name && repo && !found.has(name)) found.set(name, repo);
  }
  return found.get('upstream') ?? found.get('github') ?? found.get('origin') ?? [...found.values()][0];
}

/** The output of `git remote -v` in `cwd`; empty when git cannot tell. A local read: no network. */
async function gitRemotes(cwd: string): Promise<string> {
  try {
    const result = await run('git', ['remote', '-v'], { cwd, timeoutMs: 5000 });
    return result.code === 0 ? result.stdout : '';
  } catch {
    return '';
  }
}

/** Whether `cwd` is inside a git work tree; false when git cannot tell. A local read: no network. */
export async function gitRepoAt(cwd: string): Promise<boolean> {
  try {
    const result = await run('git', ['rev-parse', '--is-inside-work-tree'], { cwd, timeoutMs: 5000 });
    return result.code === 0 && result.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * The command: builds the real dependencies without creating anything, prints the report and returns the exit code.
 * `overrides` replaces dependencies, for the tests.
 */
export async function doctor(options: { cwd: string; port: number; repo?: string; noGithub: boolean; json: boolean }, overrides: Partial<DoctorDeps> = {}): Promise<number> {
  let store: Store | undefined;
  let problem = '';
  // What is not shared yet is compared as it would be posted.
  useProjectPaths(options.cwd);
  try {
    store = new Store(options.cwd, { readOnly: true });
  } catch (error) {
    // A parse error quotes the text: it is left out.
    problem = error instanceof SyntaxError ? 'a file in it is not valid JSON' : message(error);
  }
  // As the other commands find it, without saving it: --repo, else the repository of the clone, else the saved one.
  // The clone's is read from its git remotes, not with `gh repo view`: the reach of `repos/<repo>` stays the only GitHub read.
  const repo = options.noGithub ? undefined : (options.repo ?? repoOfRemotes(await gitRemotes(options.cwd)) ?? store?.repo);
  const deps: DoctorDeps = {
    ...(store ? { store, unshared: (name: string) => unsharedState(store, name) } : unloadedStore(problem)),
    has: onPath,
    env: process.env,
    github: repo ? ghDoctorClient(repo) : null,
    state: stateReader(join(options.cwd, '.agent-mut')),
    platform: process.platform,
    nodeVersion: process.versions.node,
    gitRepo: () => gitRepoAt(options.cwd),
    fetch: (url, init) => fetch(url, init),
    // A workspace of an earlier version runs too.
    workspace: {
      port: options.port,
      running: async () =>
        await liveSnapshot(options.port, options.cwd).then(
          (messages) => messages !== undefined,
          (error: unknown) => error instanceof OlderWorkspace,
        ),
    },
    mcp: { cwd: options.cwd, home: homedir() },
    ...overrides,
  };
  const checks = await runDoctor(deps);
  process.stdout.write(options.json ? formatJson(checks) : formatText(checks));
  return exitCode(checks);
}
