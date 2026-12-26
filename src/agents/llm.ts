// The language model behind the agents. It runs through the local `claude` CLI in
// headless mode; an agent on Pi runs through `pi`, always without tools; an agent on Google Antigravity runs
// through `agy`, in its `plan` mode (or `accept-edits` with the `edit` tool) inside its sandbox. By default every tool is switched off: an agent can only return
// JSON, and agent-mut decides what to do with it. An agent that was granted tools
// gets file tools inside one directory, and nothing else.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FailureError, traceServerFailed } from '../core/failures.ts';
import { cutText } from '../core/local-paths.ts';
import { run } from '../github/gh.ts';
import { DEFAULT_API_MODEL } from './anthropic-api.ts';
import { API_KEY_MISSING, HarnessError, classifyAnswer, classifyFailure, harnessById } from './harness.ts';
import { callTraceTool, openTraceBridge } from './trace-bridge.ts';
import type { TraceBridge } from './trace-bridge.ts';
import { TRACE_SERVER, TRACE_SOCKET_ENV, TRACE_TOKEN_ENV } from './trace-definitions.ts';
import type { TraceTools } from './trace-tools.ts';

export interface LlmRequest {
  system: string;
  prompt: string;
  /** JSON Schema of the answer. */
  schema: Record<string, unknown>;
  /** Ends the request early: the model process is stopped and the call fails. */
  signal?: AbortSignal;
  /** The harness to run on: `claude` (the default), `pi`, `agy` or `anthropic-api`. */
  harness?: string;
  /** The model, passed to the harness as it is. */
  model?: string;
  /** Called with what the harness reported about the call (model, tokens, cost) once it answered. Pi reports none. */
  onMeta?: (meta: LlmMeta) => void;
}

/** What the `claude` CLI reports about one model call. Every part is optional. */
export interface LlmMeta {
  /** The full model name, e.g. the key of `modelUsage`. */
  model?: string;
  usage?: {
    input?: number;
    output?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  /** Cost in US dollars. */
  cost?: number;
}

export interface WorkRequest extends LlmRequest {
  /** The directory the model works in. It cannot read or write outside it. */
  cwd: string;
  /** `read`: read and search files. `edit`: also create and change files. */
  tools: 'read' | 'edit';
  /** The Langfuse tools of an agent granted `traces`. The Anthropic API and Claude Code offer them; the others ignore them. */
  traceTools?: TraceTools;
  /**
   * Called with what the tool loop is doing: `request N` at each request, `request N · tool path` at each tool call
   * (see `toolDetail`). The Anthropic API reports all of it; Claude Code only the trace reads, numbered in order.
   */
  onProgress?: (detail: string) => void;
}

export interface WorkResult {
  answer: unknown;
  /** Tool calls that were refused because they went beyond the permissions. */
  denied: string[];
}

export interface Llm {
  readonly name: string;
  json(request: LlmRequest): Promise<unknown>;
  /** Like json(), but the model can use file tools inside `cwd` while it works. */
  work(request: WorkRequest): Promise<WorkResult>;
  /** The model a request on `harness` gets when it names none, for display. */
  defaultModel?(harness: string): string;
}

export interface CliOutput {
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
  permission_denials?: Array<{ tool_name?: string; tool_input?: { file_path?: string } }>;
  usage?: { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown };
  total_cost_usd?: unknown;
  modelUsage?: Record<string, unknown>;
}

/** The model, tokens and cost from the CLI's JSON output; what is missing or not a number is left out. */
export function metaOf(output: CliOutput): LlmMeta {
  const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
  const usage = {
    input: count(output.usage?.input_tokens),
    output: count(output.usage?.output_tokens),
    cache_read_input_tokens: count(output.usage?.cache_read_input_tokens),
    cache_creation_input_tokens: count(output.usage?.cache_creation_input_tokens),
  };
  const known = Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== undefined));
  const model = output.modelUsage && typeof output.modelUsage === 'object' ? Object.keys(output.modelUsage)[0] : undefined;
  const cost = count(output.total_cost_usd);
  return { ...(model ? { model } : {}), ...(Object.keys(known).length > 0 ? { usage: known } : {}), ...(cost !== undefined ? { cost } : {}) };
}

type Spawn = (
  command: string,
  args: string[],
  options: { input?: string; cwd?: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string>; cleanEnv?: boolean },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * `env` without the Langfuse keys, which never enter a harness's process tree: their variables, and any other that
 * holds one of them, plain or as the Basic credential of a header. Undefined when there is nothing to remove.
 */
function withoutLangfuseKeys(env: NodeJS.ProcessEnv): Record<string, string> | undefined {
  const names = ['LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY'];
  const [publicKey, secretKey] = names.map((name) => env[name]?.trim() ?? '');
  const secrets = [publicKey!, secretKey!, ...(publicKey && secretKey ? [Buffer.from(`${publicKey}:${secretKey}`).toString('base64')] : [])]
    // A value this short is no key, and would be found in unrelated variables.
    .filter((secret) => secret.length >= 8);
  const all = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  const kept = all.filter(([name, value]) => !names.includes(name) && !secrets.some((secret) => value.includes(secret)));
  return kept.length === all.length ? undefined : Object.fromEntries(kept);
}

/** The arguments that give `claude` the trace server of this step and allow its tools, by their exact names. */
function traceArgs(bridge: TraceBridge, traces: TraceTools): string[] {
  const config = {
    mcpServers: {
      [TRACE_SERVER]: {
        type: 'stdio',
        command: process.execPath,
        args: [fileURLToPath(new URL('./trace-server.ts', import.meta.url))],
        env: { [TRACE_SOCKET_ENV]: bridge.socketPath, [TRACE_TOKEN_ENV]: bridge.token },
      },
    },
  };
  return ['--allowedTools', traces.tools.map((tool) => `mcp__${TRACE_SERVER}__${tool.name}`).join(','), '--mcp-config', JSON.stringify(config)];
}

/** The arguments of Pi: exactly these, plus `--model` when the agent names one. */
export function piArgs(prompt: string, model?: string): string[] {
  return ['--print', prompt, '--mode', 'json', '--no-tools', '--no-extensions', '--no-skills', '--no-mcp', '--no-session', ...(model ? ['--model', model] : [])];
}

// Terminal control sequences: CSI, OSC, other escapes, and control characters but not newline and tab.
const CONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]|[\x00-\x08\x0b-\x1f\x7f]/g;

/**
 * Pi's answer: its output is one JSON event per line. The text is the `text` parts of the last
 * assistant `message_end`; the answer is the last fenced `json` block of that text.
 */
export function parsePiOutput(output: string): unknown {
  let last: Record<string, any> | undefined;
  for (const line of output.split('\n')) {
    let event: any;
    try {
      event = JSON.parse(line.trim());
    } catch {
      continue;
    }
    if (event?.type === 'message_end' && event.message?.role === 'assistant') last = event.message;
  }
  if (!last) throw new Error('Pi gave no answer.');
  if (last.stopReason === 'error') throw new Error(`Pi failed: ${String(last.errorMessage ?? 'unknown error')}`);
  const parts: unknown[] = Array.isArray(last.content) ? last.content : [];
  const text = parts
    .map((part: any) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .join('')
    .replace(CONTROL, '');
  const blocks = [...text.matchAll(/```json[ \t]*\r?\n([\s\S]*?)\r?\n```/g)];
  const block = blocks[blocks.length - 1];
  if (!block) throw new Error('Pi gave no JSON answer.');
  try {
    return JSON.parse(block[1]!);
  } catch {
    throw new Error('Pi gave an answer that is not valid JSON.');
  }
}

/** Runs Pi with no tools, in an empty temporary directory that is removed afterwards. */
export async function runPi(request: LlmRequest, spawnProgram: Spawn = run, timeoutMs = 300_000): Promise<unknown> {
  const prompt = [
    request.system,
    '',
    request.prompt,
    '',
    'Answer with one fenced ```json block, and nothing after it, that matches this JSON Schema:',
    JSON.stringify(request.schema),
  ].join('\n');
  const dir = await mkdtemp(join(tmpdir(), 'agent-mut-pi-'));
  try {
    const result = await spawnProgram('pi', piArgs(prompt, request.model), { cwd: dir, timeoutMs, signal: request.signal });
    try {
      return parsePiOutput(result.stdout);
    } catch (error) {
      const detail = cutText(result.stderr.trim(), 300);
      const why = (error as Error).message;
      // Only Pi's own errors are classified: an answer without a JSON block is the model's doing.
      const said = why.startsWith('Pi failed:') ? `${why} ${detail}` : why === 'Pi gave no answer.' ? detail : '';
      throw new HarnessError(`The language model failed: ${why}${detail ? ` ${detail}` : ''}`, classifyFailure(said));
    }
  } catch (error) {
    const message = (error as Error).message;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HarnessError('The language model is not available: Pi is not installed', 'not-installed');
    throw error instanceof Error && message.startsWith('The language model') ? error : new Error(`The language model is not available: ${message}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The mode Google Antigravity runs in: `plan` cannot change files, `accept-edits` can. */
export type AgyMode = 'plan' | 'accept-edits';

/** What `agy --output-format json` prints. Every part is optional. */
export interface AgyOutput {
  status?: unknown;
  structured_output?: unknown;
  response?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown; cache_read_tokens?: unknown };
}

/**
 * The arguments of Google Antigravity: exactly these, plus `--model` when the agent names one. The prompt
 * comes last and is attached with `=`, so that `-p` never takes the next flag as its value.
 */
export function agyArgs(request: LlmRequest, mode: AgyMode): string[] {
  const prompt = request.system ? `${request.system}\n\n${request.prompt}` : request.prompt;
  return [
    '--no-server',
    '--disable-slash-commands',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(request.schema),
    '--sandbox',
    '--mode', mode,
    ...(request.model ? ['--model', request.model] : []),
    `-p=${prompt}`,
  ];
}

/** The JSON of a text: its last fenced block (```json or ```), else the whole text; undefined when there is none. */
function jsonInText(text: string): unknown {
  const blocks = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/g)];
  const block = blocks[blocks.length - 1];
  try {
    return JSON.parse(block ? block[1]! : text.trim());
  } catch {
    return undefined;
  }
}

/**
 * Google Antigravity's output, with the answer in `structured_output`. When that is missing, the answer is the
 * JSON in `response`. Fails when the output is not JSON, its `status` is not `SUCCESS`, or there is no answer.
 */
export function parseAgyOutput(stdout: string, stderr = ''): AgyOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const said = cutText((stderr || stdout).trim(), 300);
    throw new HarnessError(`The language model gave no readable answer: ${said}`, classifyFailure(said));
  }
  const output = parsed as AgyOutput;
  if (output.status !== undefined && output.status !== 'SUCCESS') {
    const detail = typeof output.response === 'string' ? ` ${cutText(output.response, 300)}` : '';
    // `response` is the model's answer, so it is read more strictly than what the harness writes to stderr.
    const answered = classifyAnswer(typeof output.response === 'string' ? output.response : '');
    const kind = answered === 'other' ? classifyFailure(stderr.slice(0, 300)) : answered;
    throw new HarnessError(`The language model failed: status ${String(output.status).slice(0, 100)}${detail}`, kind);
  }
  let answer = output.structured_output;
  if ((answer === undefined || answer === null) && typeof output.response === 'string') answer = jsonInText(output.response);
  if (answer === undefined || answer === null) throw new Error('The language model failed: no structured answer');
  return { ...output, structured_output: answer };
}

/** Runs Google Antigravity in `cwd`, reports its tokens to `onMeta`, and returns its output with the answer in `structured_output`. */
export async function runAgy(request: LlmRequest, mode: AgyMode, cwd: string, spawnProgram: Spawn, timeoutMs: number): Promise<AgyOutput> {
  let result;
  try {
    result = await spawnProgram('agy', agyArgs(request, mode), { cwd, timeoutMs, signal: request.signal });
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    const reason = missing ? 'Google Antigravity is not installed' : (error as Error).message;
    throw new HarnessError(`The language model is not available: ${reason}`, missing ? 'not-installed' : 'other');
  }
  const output = parseAgyOutput(result.stdout, result.stderr);
  if (output.usage && typeof output.usage === 'object') {
    const usage = output.usage;
    request.onMeta?.(metaOf({ usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cache_read_input_tokens: usage.cache_read_tokens } }));
  }
  return output;
}

export class ClaudeCli implements Llm {
  readonly name: string;
  private readonly model: string;
  private readonly spawnProgram: Spawn;

  /** The provider of the `api` harnesses; undefined when its key is not set. */
  private readonly api: Llm | undefined;

  constructor(model = process.env.AGENT_MUT_MODEL ?? 'sonnet', spawnProgram: Spawn = run, api?: Llm) {
    this.model = model;
    this.spawnProgram = spawnProgram;
    this.api = api;
    this.name = `claude (${model})`;
  }

  /** The API provider when the request's harness is of kind `api`; throws when there is none. */
  private apiFor(request: LlmRequest): Llm | undefined {
    const harness = request.harness === undefined ? undefined : harnessById(request.harness);
    if (harness?.kind !== 'api') return undefined;
    if (!this.api) throw new HarnessError(`${harness.name} is ${API_KEY_MISSING}`, 'not-signed-in');
    return this.api;
  }

  /** The API provider's own default for an `api` harness (DEFAULT_API_MODEL without a key), else the `--model` option. */
  defaultModel(harness: string): string {
    return harnessById(harness)?.kind === 'api' ? (this.api?.defaultModel?.(harness) ?? DEFAULT_API_MODEL) : this.model;
  }

  async json(request: LlmRequest): Promise<unknown> {
    const api = this.apiFor(request);
    if (api) return api.json(request);
    if (request.harness === 'pi') return runPi(request, this.spawnProgram);
    if (request.harness === 'agy') {
      // `plan` mode can still read files, so it runs in an empty temporary directory that is removed afterwards.
      const dir = await mkdtemp(join(tmpdir(), 'agent-mut-agy-'));
      try {
        return (await runAgy(request, 'plan', dir, this.spawnProgram, 300_000)).structured_output;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    // No tools; the working directory is neutral so that no project files are picked up.
    return (await this.invoke(request, ['--tools', ''], tmpdir(), 300_000)).structured_output;
  }

  async work(request: WorkRequest): Promise<WorkResult> {
    const api = this.apiFor(request);
    if (api) return api.work(request);
    if (request.harness === 'agy') {
      // Inside its sandbox; `plan` cannot change files. Antigravity reports no refused tool calls.
      const output = await runAgy(request, request.tools === 'edit' ? 'accept-edits' : 'plan', request.cwd, this.spawnProgram, 1_800_000);
      return { answer: output.structured_output, denied: [] };
    }
    // Only file tools: no shell, no network. In headless mode the CLI refuses every
    // path outside the working directory, also through symlinks.
    const args =
      request.tools === 'edit'
        ? ['--tools', 'Read,Glob,Grep,Edit,Write', '--permission-mode', 'acceptEdits']
        : ['--tools', 'Read,Glob,Grep'];
    const output = await this.invoke(request, args, request.cwd, 1_800_000, request.traceTools, request.onProgress);
    const denied = (output.permission_denials ?? []).map((d) => `${d.tool_name ?? 'tool'} ${d.tool_input?.file_path ?? ''}`.trim());
    return { answer: output.structured_output, denied };
  }

  /** Runs `claude`; with `traces`, the trace bridge is open for as long as it runs, however it ends. */
  private async invoke(request: LlmRequest, toolArgs: string[], cwd: string, timeoutMs: number, traces?: TraceTools, onProgress?: (detail: string) => void): Promise<CliOutput> {
    if (!traces) return this.claude(request, toolArgs, cwd, timeoutMs);
    let calls = 0;
    let bridge: TraceBridge;
    try {
      bridge = await openTraceBridge((name, input) => callTraceTool(traces, name, input, ++calls, onProgress));
    } catch (error) {
      throw new FailureError(traceServerFailed({ outcome: 'nothing' }), `the trace socket could not be opened: ${(error as Error).message}`);
    }
    try {
      return await this.claude(request, [...toolArgs, ...traceArgs(bridge, traces)], cwd, timeoutMs, bridge);
    } finally {
      await bridge.close();
    }
  }

  private async claude(request: LlmRequest, toolArgs: string[], cwd: string, timeoutMs: number, bridge?: TraceBridge): Promise<CliOutput> {
    const args = [
      '-p',
      '--output-format', 'json',
      '--model', request.model ?? this.model,
      '--system-prompt', request.system,
      '--json-schema', JSON.stringify(request.schema),
      ...toolArgs,
      '--strict-mcp-config',
      '--setting-sources', '',
    ];
    let result;
    try {
      // The prompt goes through stdin.
      const env = withoutLangfuseKeys(process.env);
      result = await this.spawnProgram('claude', args, { input: request.prompt, cwd, timeoutMs, signal: request.signal, ...(env ? { env, cleanEnv: true } : {}) });
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      const reason = missing ? 'the `claude` CLI is not installed' : (error as Error).message;
      throw new HarnessError(`The language model is not available: ${reason}`, missing ? 'not-installed' : 'other');
    }
    let output: CliOutput;
    try {
      output = JSON.parse(result.stdout);
    } catch {
      const said = cutText((result.stderr || result.stdout).trim(), 300);
      throw new HarnessError(`The language model gave no readable answer: ${said}`, classifyFailure(said));
    }
    if (output.is_error || output.structured_output === undefined || output.structured_output === null) {
      const said = cutText(String(output.result ?? 'no structured answer'), 300);
      // Without `is_error` the text is the model's own, which may well speak of signing in.
      throw new HarnessError(`The language model failed: ${said}`, output.is_error ? classifyFailure(said) : 'other', output.is_error ? 'request-failed' : 'unusable-answer');
    }
    request.onMeta?.(metaOf(output));
    // The CLI goes on without a server that failed; an agent never silently runs without a tool it was granted.
    if (bridge && !bridge.ready()) {
      const said = cutText(result.stderr.trim(), 300);
      throw new FailureError(traceServerFailed({ outcome: 'nothing' }), `claude ran without asking the trace server for its tools${said ? `: ${said}` : ''}`);
    }
    const lost = bridge?.lost();
    if (lost) throw new FailureError(traceServerFailed({ outcome: 'nothing' }), `the connection to the trace server was dropped: ${lost}`);
    return output;
  }
}
