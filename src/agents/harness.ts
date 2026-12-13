// The coding harnesses an agent can run on. Every harness gives agent-mut the same
// result: a structured answer and the list of refused tool calls. Claude Code is the
// first adapter (`ClaudeCli` in llm.ts); the others are described here, one entry each,
// so that the flags of a harness live in one place.
//
// The tools mean the same everywhere: `read` and `edit` reach files inside the checkout
// only. A harness that cannot enforce that itself runs in the checkout, and agent-mut
// checks the changed files afterwards and refuses the ones it should not have touched.
// A harness that is not installed is an error that names it; nothing replaces it.

import { accessSync, constants, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { run } from '../github/gh.ts';
import { DEFAULT_HARNESS } from '../core/store.ts';
import type { HarnessId } from '../core/store.ts';
import type { Llm, LlmRequest, WorkRequest, WorkResult } from './llm.ts';

/** The binary of each harness. */
export const HARNESS_BINARIES: Record<HarnessId, string> = {
  claude: 'claude',
  codex: 'codex',
  agy: 'agy',
  opencode: 'opencode',
  grok: 'grok',
  pi: 'pi',
  muse: 'muse',
  'cursor-agent': 'cursor-agent',
};

const NAMES: Record<HarnessId, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  agy: 'Google Antigravity',
  opencode: 'OpenCode',
  grok: 'Grok',
  pi: 'Pi',
  muse: 'Muse Code',
  'cursor-agent': 'Cursor CLI',
};

/** What every harness returns: a structured answer and the tool calls that were refused. */
export interface HarnessResult {
  answer: unknown;
  refusedCalls: string[];
}

export interface HarnessRequest {
  system: string;
  prompt: string;
  schema: Record<string, unknown>;
  model?: string;
  /** The directory the harness works in. */
  cwd: string;
  /** No tools when undefined. */
  tools?: 'read' | 'edit';
  timeoutMs: number;
  signal?: AbortSignal;
}

/** The common interface: one adapter per harness. */
export interface Harness {
  readonly id: HarnessId;
  run(request: HarnessRequest): Promise<HarnessResult>;
}

/** Whether a program of that name is an executable file in a directory of `pathEnv`. */
export function isOnPath(binary: string, pathEnv: string | undefined = process.env.PATH): boolean {
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, binary);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      // Not here; try the next directory.
    }
  }
  return false;
}

/** The message for a harness that is not installed. It names the harness. */
export function missingHarnessMessage(id: HarnessId): string {
  return `The harness "${id}" (${NAMES[id]}) is not installed on this machine: no \`${HARNESS_BINARIES[id]}\` was found on PATH. Install it, or set the agent to another harness.`;
}

/** Throws when the harness is not installed. There is no fallback to another harness. */
export function assertInstalled(id: HarnessId, pathEnv: string | undefined = process.env.PATH): void {
  if (!isOnPath(HARNESS_BINARIES[id], pathEnv)) throw new Error(missingHarnessMessage(id));
}

/** The harness an agent runs on: Claude Code unless it says otherwise. */
export const harnessOf = (agent: { harness?: HarnessId }): HarnessId => agent.harness ?? DEFAULT_HARNESS;

/** Splits paths into the ones inside the checkout and the ones outside it, also through symlinks. */
export function confine(checkout: string, paths: string[]): { inside: string[]; outside: string[] } {
  const root = realpathSync(checkout);
  const inside: string[] = [];
  const outside: string[] = [];
  for (const path of paths) {
    const absolute = isAbsolute(path) ? path : resolve(root, path);
    let real = absolute;
    try {
      real = realpathSync(absolute);
    } catch {
      // A path that does not exist (a removed file) is judged by its name.
    }
    const rel = relative(root, real);
    (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? outside : inside).push(path);
  }
  return { inside, outside };
}

async function changedFiles(cwd: string): Promise<Array<{ file: string; untracked: boolean }>> {
  const result = await run('git', ['-c', 'core.hooksPath=/dev/null', 'status', '--porcelain', '-z', '--untracked-files=all'], { cwd, timeoutMs: 60_000 });
  if (result.code !== 0) return [];
  // Entries are `XY path`; a rename carries a second path entry, which is skipped.
  return result.stdout
    .split('\0')
    .filter((entry) => entry.length > 3)
    .map((entry) => ({ file: entry.slice(3), untracked: entry.startsWith('??') }));
}

/**
 * Checks a run of a harness that cannot confine itself. An agent that may only read
 * must have changed nothing; one that may edit must not have left a path that leads
 * outside the checkout. Those changes are undone and returned as refused calls.
 */
export async function enforceTools(cwd: string, tools: 'read' | 'edit' | undefined): Promise<string[]> {
  if (tools === undefined) return [];
  const changed = await changedFiles(cwd);
  const outside = new Set(confine(cwd, changed.map((c) => join(cwd, c.file))).outside);
  const refused = tools === 'read' ? changed : changed.filter((c) => outside.has(join(cwd, c.file)));
  for (const { file, untracked } of refused) {
    // Only the file or link itself is removed, never what a link points to.
    if (untracked || tools === 'edit') rmSync(join(cwd, file), { force: true, recursive: untracked });
    else await run('git', ['checkout', '--', file], { cwd, timeoutMs: 60_000 }).catch(() => {});
  }
  return refused.map(({ file }) => `${tools === 'read' ? 'write' : 'edit'} ${file}`);
}

/** The JSON object in the final message of a harness: the whole text, a fenced block, or the outermost braces. */
export function parseAnswer(text: string): unknown {
  const candidates = [text.trim()];
  const fenced = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/.exec(text);
  if (fenced) candidates.push(fenced[1]!.trim());
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value !== null && typeof value === 'object') return value;
    } catch {
      // Try the next reading.
    }
  }
  return undefined;
}

/** Calls the harness reports as denied, from lines such as `denied: edit /etc/hosts`. */
export function deniedFrom(output: string): string[] {
  const refused: string[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(?:permission\s+)?(?:denied|refused|rejected)\s*[:\-]\s*(.+?)\s*$/i.exec(line);
    if (match) refused.push(match[1]!);
  }
  return refused;
}

/** One harness: how its command line is built. The rest (running, parsing, enforcing) is shared. */
interface CliSpec {
  id: Exclude<HarnessId, 'claude'>;
  /** The arguments for a request; `text` is the whole prompt. */
  args(request: HarnessRequest, text: string): string[];
  /** Whether the harness reads the prompt from stdin; otherwise it is an argument. */
  stdin: boolean;
  env?(request: HarnessRequest): Record<string, string>;
  /**
   * Whether the harness confines its own file access to the checkout with the flags it
   * gets. When it does not, agent-mut runs it in an operating system sandbox that only
   * lets it write in the checkout (and only for `edit`), and refuses to run it without one.
   */
  native: boolean;
}

/** The message for a harness that cannot be confined to its checkout here. It names the harness. */
export function unconfinedMessage(id: HarnessId): string {
  return `The harness "${id}" cannot confine file access to the checkout by itself, and no sandbox (\`sandbox-exec\` on macOS, \`bwrap\` on Linux) was found, so agent-mut will not run it. Install the sandbox, or use another harness for this agent.`;
}

/** The directories a sandboxed harness may write: its own scratch, its config directories in the home directory, and the checkout for `edit`. */
export function writableRoots(cwd: string, scratch: string, writeCheckout: boolean, home = homedir()): string[] {
  const checkout = realpathSync(cwd);
  const roots = new Set<string>([realpathSync(scratch)]);
  const candidates = [join(home, 'Library', 'Caches'), join(home, 'Library', 'Application Support'), join(home, 'Library', 'Logs')];
  try {
    for (const name of readdirSync(home)) if (name.startsWith('.')) candidates.push(join(home, name));
  } catch {
    // No readable home directory: only the scratch directory is writable.
  }
  for (const candidate of candidates) {
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    // A directory that holds the checkout (such as ~/.agent-mut) would open other checkouts.
    if (checkout === real || checkout.startsWith(`${real}${sep}`)) continue;
    roots.add(real);
  }
  if (writeCheckout) roots.add(checkout);
  return [...roots];
}

/** Wraps a command so that it can write only in `roots`. Undefined when this machine has no sandbox. */
export function sandboxCommand(
  roots: string[],
  cwd: string,
  command: string,
  args: string[],
  platform: string = process.platform,
  pathEnv: string | undefined = process.env.PATH,
): { command: string; args: string[] } | undefined {
  if (platform === 'darwin' && isOnPath('sandbox-exec', pathEnv)) {
    const allowed = ['/dev', ...roots].map((root) => `(subpath ${JSON.stringify(root)})`).join(' ');
    const profile = `(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* ${allowed})\n`;
    return { command: 'sandbox-exec', args: ['-p', profile, command, ...args] };
  }
  if (platform === 'linux' && isOnPath('bwrap', pathEnv)) {
    const binds = roots.flatMap((root) => ['--bind', root, root]);
    return { command: 'bwrap', args: ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', ...binds, '--chdir', cwd, '--', command, ...args] };
  }
  return undefined;
}

const model = (request: HarnessRequest, flag = '--model'): string[] => (request.model ? [flag, request.model] : []);

// The flags of each harness are kept here and nowhere else. They follow agent-mux's
// knowledge of each CLI; the contract test (test/harness.test.ts) is what tells when a flag changed.
const SPECS: CliSpec[] = [
  {
    id: 'codex',
    stdin: true,
    // Its sandbox confines writes to the working directory, and is read-only otherwise.
    native: true,
    args: (r) => [
      'exec', '--skip-git-repo-check', '--ephemeral',
      '--sandbox', r.tools === 'edit' ? 'workspace-write' : 'read-only',
      '-C', r.cwd, ...model(r, '-m'), '-',
    ],
  },
  {
    id: 'opencode',
    stdin: false,
    args: (r, text) => ['run', ...model(r), text],
    // File permissions go through its config: no shell, no network, and nothing outside
    // the working directory. An agent without tools may not read either.
    native: true,
    env: (r) => ({
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        permission: {
          edit: r.tools === 'edit' ? 'allow' : 'deny',
          read: r.tools === undefined ? 'deny' : 'allow',
          bash: 'deny',
          webfetch: 'deny',
          external_directory: 'deny',
        },
      }),
    }),
  },
  {
    id: 'cursor-agent',
    stdin: false,
    // Without `--force` the CLI proposes changes and does not write them; only `edit` gets it.
    // It cannot confine paths itself, so the sandbox does.
    native: false,
    args: (r, text) => ['-p', '--output-format', 'text', ...(r.tools === 'edit' ? ['--force'] : []), ...model(r), text],
  },
  // The flags of agy, grok and muse are only the headless prompt flag: none of them has a
  // known way to confine paths, so the sandbox does. The contract test shows whether an
  // edit run really writes with these flags; add the flag that allows it here when it does not.
  { id: 'agy', stdin: false, native: false, args: (r, text) => ['-p', ...model(r), text] },
  { id: 'grok', stdin: false, native: false, args: (r, text) => ['-p', text, ...model(r)] },
  {
    id: 'pi',
    stdin: false,
    native: false,
    args: (r, text) => [
      '-p',
      ...(r.tools === undefined ? ['--no-tools'] : ['--tools', r.tools === 'edit' ? 'read,grep,find,ls,edit,write' : 'read,grep,find,ls']),
      ...model(r),
      text,
    ],
  },
  { id: 'muse', stdin: false, native: false, args: (r, text) => ['-p', ...model(r), text] },
];

/** The prompt for a harness that has no system prompt flag or schema flag: both go into the text. */
function textPrompt(request: HarnessRequest): string {
  return [
    request.system,
    '',
    'Your final message must be only one JSON object that matches this JSON Schema, with no other text:',
    JSON.stringify(request.schema),
    '',
    request.prompt,
  ].join('\n');
}

function cliHarness(spec: CliSpec): Harness {
  return {
    id: spec.id,
    async run(request) {
      assertInstalled(spec.id);
      const text = textPrompt(request);
      let command = HARNESS_BINARIES[spec.id];
      let args = spec.args(request, text);
      const env: Record<string, string> = { ...spec.env?.(request) };
      const scratch = mkdtempSync(join(tmpdir(), 'agent-mut-scratch-'));
      let result;
      try {
        if (!spec.native) {
          // Writes are confined by the operating system, not by the harness's own flags.
          const roots = writableRoots(request.cwd, scratch, request.tools === 'edit');
          const wrapped = sandboxCommand(roots, request.cwd, command, args);
          if (!wrapped) throw new Error(unconfinedMessage(spec.id));
          ({ command, args } = wrapped);
          env.TMPDIR = scratch;
        }
        result = await run(command, args, {
          input: spec.stdin ? text : '',
          cwd: request.cwd,
          timeoutMs: request.timeoutMs,
          signal: request.signal,
          env,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(missingHarnessMessage(spec.id));
        throw error;
      } finally {
        rmSync(scratch, { force: true, recursive: true });
      }
      const answer = parseAnswer(result.stdout);
      const refusedCalls = deniedFrom(`${result.stdout}\n${result.stderr}`);
      // Always checked, also where the harness limits itself: its own report is not the only guard.
      refusedCalls.push(...(await enforceTools(request.cwd, request.tools)));
      if (result.code !== 0 || answer === undefined) {
        throw new Error(`The harness "${spec.id}" gave no structured answer: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
      }
      return { answer, refusedCalls };
    },
  };
}

const CLI_HARNESSES = new Map<HarnessId, Harness>(SPECS.map((spec) => [spec.id, cliHarness(spec)]));

/** The command line arguments an adapter builds for a request (`text` is the whole prompt). */
export function argsFor(id: HarnessId, request: HarnessRequest): string[] {
  const spec = SPECS.find((s) => s.id === id);
  if (!spec) throw new Error(`The harness "${id}" has no adapter here.`);
  return spec.args(request, textPrompt(request));
}

/** The adapter of a harness other than Claude Code. */
export function adapterFor(id: HarnessId): Harness | undefined {
  return CLI_HARNESSES.get(id);
}

/**
 * Sends each request to the harness it names (Claude Code when it names none). The
 * Claude Code adapter is the `claude` Llm it was given.
 */
export class HarnessLlm implements Llm {
  readonly name: string;
  private readonly claude: Llm;

  constructor(claude: Llm) {
    this.claude = claude;
    this.name = claude.name;
  }

  json(request: LlmRequest): Promise<unknown> {
    const id = request.harness ?? DEFAULT_HARNESS;
    const adapter = adapterFor(id);
    if (!adapter) return this.claude.json(request);
    return this.useAdapter(adapter, request, tmpdir(), undefined, 300_000).then((result) => result.answer);
  }

  work(request: WorkRequest): Promise<WorkResult> {
    const id = request.harness ?? DEFAULT_HARNESS;
    const adapter = adapterFor(id);
    if (!adapter) return this.claude.work(request);
    return this.useAdapter(adapter, request, request.cwd, request.tools, 1_800_000).then((result) => ({ answer: result.answer, denied: result.refusedCalls }));
  }

  private async useAdapter(adapter: Harness, request: LlmRequest, cwd: string, tools: 'read' | 'edit' | undefined, timeoutMs: number): Promise<HarnessResult> {
    // Checked at the start of every run, so a missing harness fails before any work.
    assertInstalled(adapter.id);
    return adapter.run({ system: request.system, prompt: request.prompt, schema: request.schema, model: request.model, cwd, tools, timeoutMs, signal: request.signal });
  }
}
