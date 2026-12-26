// The project's checks for an agent with the `run` tool. agent-mut, not the model, runs the
// commands that an admin declared in the flow. They run in a copy of the committed files, outside
// the project, inside an operating-system sandbox, with an environment built from nothing.
//
// Two steps, because the sandbox programs cannot filter network access by host name:
//   install  with network (HTTPS and name lookup); only the declared install commands run, which
//            should not run project code (e.g. `npm ci --ignore-scripts`)
//   check    without any network beyond loopback; this is where code written by the model runs

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { Checks } from '../core/flow.ts';
import { run } from '../github/gh.ts';
import type { RunResult } from '../github/gh.ts';
import { onPath } from './harness.ts';
import type { ProgramLookup } from './harness.ts';

export type Step = 'install' | 'check';

/** The three directories a command may write to. */
export interface SandboxPaths {
  checkout: string;
  home: string;
  tmp: string;
}

export const OUTPUT_LINES = 200;
export const CHECK_RESULTS_HEADING = '## Check results';

/** A path that goes into a sandbox profile: absolute, and with nothing that could end a quoted string. */
export function validatePath(path: string): string {
  if (typeof path !== 'string' || !isAbsolute(path) || /["\\\r\n\0]/.test(path)) {
    throw new Error(`The path ${JSON.stringify(path)} cannot go into a sandbox profile: it must be absolute and hold no quote, backslash or line break.`);
  }
  return path;
}

/** The environment of a command, built from nothing: no variable of agent-mut's own environment is passed on. */
export function buildEnv(paths: Pick<SandboxPaths, 'home' | 'tmp'>, nodePath: string = process.execPath): Record<string, string> {
  return {
    // Tells a test that it runs inside the sandbox, where `sandbox-exec` cannot be nested.
    AGENT_MUT_SANDBOX: '1',
    PATH: [dirname(nodePath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    HOME: paths.home,
    TMPDIR: paths.tmp,
    npm_config_cache: join(paths.home, '.npm'),
  };
}

/** Where the system's programs live; the profile lets a command read them. */
const READABLE_ROOTS = ['/usr', '/bin', '/sbin', '/System', '/Library', '/opt', '/private/etc', '/private/var/db', '/dev'];

/**
 * The sandbox-exec profile (verified on macOS). A Node program outside the readable roots (nvm,
 * for example) is added as a readable path, after the same check as every other path.
 */
export function macProfile(paths: SandboxPaths, step: Step, nodePath: string = process.execPath, developerDir?: string): string {
  const checkout = validatePath(paths.checkout);
  const home = validatePath(paths.home);
  const tmp = validatePath(paths.tmp);
  const nodeRoot = validatePath(dirname(dirname(nodePath)));
  const inRoots = (path: string): boolean => READABLE_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
  const extra = inRoots(nodeRoot) ? [] : [nodeRoot];
  // /usr/bin/git loads the real git from the developer directory: make it readable.
  if (developerDir) {
    const bundle = /^\/Applications\/[^/]+\.app(?=\/|$)/.exec(developerDir)?.[0];
    const readable = validatePath(bundle ?? developerDir);
    if (!inRoots(readable) && !extra.includes(readable)) extra.push(readable);
  }
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    '(allow process-exec)',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow ipc-posix-shm)',
    '(allow file-read-metadata)',
    '(allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/opt") (subpath "/private/etc") (subpath "/private/var/db") (subpath "/dev") (literal "/") (literal "/private") (literal "/private/tmp") (literal "/private/var") (literal "/etc") (literal "/tmp") (literal "/var"))',
    ...extra.map((path) => `(allow file-read* (subpath "${path}"))`),
    `(allow file-read* file-write* (subpath "${checkout}") (subpath "${home}") (subpath "${tmp}") (literal "/dev/null") (literal "/dev/tty") (subpath "/dev/fd"))`,
    '(allow network* (local ip "localhost:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
  ];
  if (step === 'install') {
    lines.push('(allow network-outbound (remote tcp "*:443"))', '(allow network-outbound (literal "/private/var/run/mDNSResponder"))');
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The bwrap arguments (Linux): the root file system read-only, the three directories writable,
 * the real home directory and the project directory hidden, no network in the check step.
 */
export function bwrapArgs(paths: SandboxPaths, step: Step, command: string[], hidden: string[] = [homedir()]): string[] {
  const checkout = validatePath(paths.checkout);
  const home = validatePath(paths.home);
  const tmp = validatePath(paths.tmp);
  return [
    '--die-with-parent',
    ...(step === 'check' ? ['--unshare-net'] : []),
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    ...hidden.flatMap((path) => ['--tmpfs', path]),
    '--bind', checkout, checkout,
    '--bind', home, home,
    '--bind', tmp, tmp,
    '--chdir', checkout,
    '--',
    ...command,
  ];
}

export type Sandbox = { kind: 'sandbox-exec' } | { kind: 'bwrap' };

/** The sandbox this machine offers: `sandbox-exec` first, then `bwrap`; a reason when neither is installed. */
export function detectSandbox(lookup: ProgramLookup = onPath): Sandbox | { reason: string } {
  if (lookup('sandbox-exec')) return { kind: 'sandbox-exec' };
  if (lookup('bwrap')) return { kind: 'bwrap' };
  return { reason: 'Neither `sandbox-exec` (macOS) nor `bwrap` (Linux) is installed, and the checks never run without a sandbox, so nothing was published.' };
}

/** The program and arguments that run `command` inside the sandbox. */
export function sandboxed(sandbox: Sandbox, paths: SandboxPaths, step: Step, command: string[], nodePath: string, hidden?: string[], developerDir?: string): { program: string; args: string[] } {
  if (sandbox.kind === 'sandbox-exec') return { program: '/usr/bin/sandbox-exec', args: ['-p', macProfile(paths, step, nodePath, developerDir), ...command] };
  return { program: 'bwrap', args: bwrapArgs(paths, step, command, hidden) };
}

export interface CheckStep {
  step: Step;
  command: string[];
  status: 'passed' | 'failed' | 'timeout' | 'error';
  exitCode?: number;
  /** The last lines of the output. */
  output: string;
}

export type CheckRun =
  | { status: 'none' }
  /** `reason` may be shown; `detail` is the raw text of an error, for the server log only. */
  | { status: 'cannot'; reason: string; detail?: string }
  | { status: 'done'; commit: string; passed: boolean; steps: CheckStep[]; failed?: CheckStep };

/** What `runChecks` needs of a checkout. */
export interface ArchiveSource {
  /** Copies the committed files into an existing empty directory and returns the commit. */
  archiveTo(dir: string): Promise<string>;
}

export type Execute = (program: string, args: string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number }) => Promise<RunResult>;

const execute: Execute = (program, args, options) => run(program, args, { ...options, cleanEnv: true, killGroup: true });

export interface ChecksOptions {
  lookup?: ProgramLookup;
  execute?: Execute;
  nodePath?: string;
  /** Directories that a Linux sandbox hides (the real home directory and the project). */
  hidden?: string[];
  /** Where the copy, the home and the temporary directory are made; outside the project. */
  baseDir?: string;
  /** The active developer directory (`xcode-select -p`); read once when not given. macOS only. */
  developerDir?: string | null;
  /** Called as each command starts; the function it returns gets the command's result. The step's trace uses it. */
  onCommand?: (step: Step, command: string[]) => (result: CheckStep) => void;
}

/** The output of `xcode-select -p`, or undefined when the command fails. */
export function readDeveloperDir(): string | undefined {
  try {
    const text = execFileSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/** The last `lines` lines of text. */
export function tail(text: string, lines = OUTPUT_LINES): string {
  const all = text.replace(/\s+$/, '').split('\n');
  return all.slice(-lines).join('\n');
}

/**
 * Runs the install commands and then the check commands of `checks` on the committed files of
 * `source`, each one in the sandbox. Stops at the first command that does not end with exit code 0.
 */
export async function runChecks(source: ArchiveSource, checks: Checks, options: ChecksOptions = {}): Promise<CheckRun> {
  if (checks.install.length === 0 && checks.commands.length === 0) return { status: 'none' };
  const sandbox = detectSandbox(options.lookup);
  if ('reason' in sandbox) return { status: 'cannot', reason: sandbox.reason };
  const nodePath = options.nodePath ?? process.execPath;
  const exec = options.execute ?? execute;
  let base: string | undefined;
  try {
    // The real path: a profile names real directories, not the symbolic links that lead to them.
    const parent = validatePath(realpathSync(options.baseDir ?? tmpdir()));
    base = mkdtempSync(join(parent, 'agent-mut-checks-'));
    const paths: SandboxPaths = { checkout: join(base, 'copy'), home: join(base, 'home'), tmp: join(base, 'tmp') };
    for (const dir of Object.values(paths)) mkdirSync(dir);
    const env = buildEnv(paths, nodePath);
    // Refused before anything runs, whatever the step.
    const developerDir =
      options.developerDir !== undefined ? options.developerDir ?? undefined : sandbox.kind === 'sandbox-exec' ? readDeveloperDir() : undefined;
    macProfile(paths, 'check', nodePath, developerDir);
    const commit = await source.archiveTo(paths.checkout);

    const steps: CheckStep[] = [];
    const queue: Array<{ step: Step; command: string[] }> = [
      ...checks.install.map((command) => ({ step: 'install' as const, command })),
      ...checks.commands.map((command) => ({ step: 'check' as const, command })),
    ];
    for (const { step, command } of queue) {
      const wrapped = sandboxed(sandbox, paths, step, command, nodePath, options.hidden, developerDir);
      const result: CheckStep = { step, command, status: 'passed', output: '' };
      const finished = options.onCommand?.(step, command);
      try {
        const done = await exec(wrapped.program, wrapped.args, { cwd: paths.checkout, env, timeoutMs: checks.timeoutSeconds * 1000 });
        result.exitCode = done.code;
        result.output = tail(`${done.stdout}${done.stderr ? `\n${done.stderr}` : ''}`);
        if (done.code !== 0) result.status = 'failed';
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const timedOut = /was stopped/.test(message);
        result.status = timedOut ? 'timeout' : 'error';
        result.output = timedOut ? `The command ran longer than ${checks.timeoutSeconds} seconds and was stopped.` : message;
      }
      finished?.(result);
      steps.push(result);
      if (result.status !== 'passed') return { status: 'done', commit, passed: false, steps, failed: result };
    }
    return { status: 'done', commit, passed: true, steps };
  } catch (error) {
    return { status: 'cannot', reason: 'The checks could not run, so nothing was published.', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    if (base) rmSync(base, { recursive: true, force: true });
  }
}

/** The command as one line, for the log and the spec. */
export const commandText = (command: string[]): string => command.join(' ');

/** Why a step failed, in a few words: "exit code 1", "timed out". */
function failureText(step: CheckStep): string {
  return step.status === 'timeout' ? 'timed out' : step.status === 'error' ? 'could not run' : `exit code ${step.exitCode}`;
}

/** The section "## Check results" for a finished run. */
export function describeCheckResults(result: Extract<CheckRun, { status: 'done' }>): string {
  const fence = (text: string): string => `\`\`\`\n${text.replace(/```/g, "'''")}\n\`\`\``;
  return [
    CHECK_RESULTS_HEADING,
    '',
    `Commit \`${result.commit.slice(0, 7)}\`: ${result.passed ? 'all checks passed' : 'a check failed'}.`,
    '',
    ...result.steps.map((step) => `- ${step.status === 'passed' ? 'pass' : 'fail'} (${step.step}): \`${commandText(step.command)}\`${step.status === 'passed' ? '' : `, ${failureText(step)}`}`),
    ...(result.failed ? ['', 'The end of its output:', '', fence(result.failed.output || '(no output)')] : []),
  ].join('\n');
}

/** A spec body with its "## Check results" section replaced, or added at the end. */
export function withCheckResults(body: string, section: string): string {
  const lines = body.split('\n');
  const start = lines.findIndex((line) => line.trim() === CHECK_RESULTS_HEADING);
  if (start < 0) return `${body.trimEnd()}\n\n${section}\n`.trimStart();
  let end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  if (end < 0) end = lines.length;
  const before = lines.slice(0, start).join('\n').trimEnd();
  const after = lines.slice(end).join('\n').trim();
  return `${before ? `${before}\n\n` : ''}${section}\n${after ? `\n${after}\n` : ''}`;
}

/** What the building agent is told when a check failed: the command, its exit code and the end of its output. */
export function failureFeedback(step: CheckStep): string {
  return [
    `The project's check \`${commandText(step.command)}\` failed on your change (${failureText(step)}). Fix the cause in the files.`,
    `The last ${OUTPUT_LINES} lines of its output:`,
    step.output || '(no output)',
  ].join('\n');
}
