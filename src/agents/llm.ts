// The language model behind the agents. It runs through the local `claude` CLI in
// headless mode; an agent on Pi runs through `pi`, always without tools. By default every tool is switched off: an agent can only return
// JSON, and agent-mut decides what to do with it. An agent that was granted tools
// gets file tools inside one directory, and nothing else.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../github/gh.ts';
import { DEFAULT_API_MODEL } from './anthropic-api.ts';
import { API_KEY_MISSING, harnessById } from './harness.ts';
import type { TraceTools } from './trace-tools.ts';

export interface LlmRequest {
  system: string;
  prompt: string;
  /** JSON Schema of the answer. */
  schema: Record<string, unknown>;
  /** Ends the request early: the model process is stopped and the call fails. */
  signal?: AbortSignal;
  /** The harness to run on: `claude` (the default), `pi` or `anthropic-api`. */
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
  /** The Langfuse tools of an agent granted `traces`. Only the Anthropic API offers them; the CLIs ignore them. */
  traceTools?: TraceTools;
  /**
   * Called with what the tool loop is doing: `request N` at each request, `request N · tool path` at each tool call
   * (see `toolDetail`). Only the Anthropic API reports; the CLIs ignore it.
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

type Spawn = (command: string, args: string[], options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }) => Promise<{ code: number; stdout: string; stderr: string }>;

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
      const detail = result.stderr.trim().slice(0, 300);
      throw new Error(`The language model failed: ${(error as Error).message}${detail ? ` ${detail}` : ''}`);
    }
  } catch (error) {
    const message = (error as Error).message;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('The language model is not available: Pi is not installed');
    throw error instanceof Error && message.startsWith('The language model') ? error : new Error(`The language model is not available: ${message}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
    if (!this.api) throw new Error(`${harness.name} is ${API_KEY_MISSING}`);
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
    // No tools; the working directory is neutral so that no project files are picked up.
    return (await this.invoke(request, ['--tools', ''], tmpdir(), 300_000)).structured_output;
  }

  async work(request: WorkRequest): Promise<WorkResult> {
    const api = this.apiFor(request);
    if (api) return api.work(request);
    // Only file tools: no shell, no network. In headless mode the CLI refuses every
    // path outside the working directory, also through symlinks.
    const args =
      request.tools === 'edit'
        ? ['--tools', 'Read,Glob,Grep,Edit,Write', '--permission-mode', 'acceptEdits']
        : ['--tools', 'Read,Glob,Grep'];
    const output = await this.invoke(request, args, request.cwd, 1_800_000);
    const denied = (output.permission_denials ?? []).map((d) => `${d.tool_name ?? 'tool'} ${d.tool_input?.file_path ?? ''}`.trim());
    return { answer: output.structured_output, denied };
  }

  private async invoke(request: LlmRequest, toolArgs: string[], cwd: string, timeoutMs: number): Promise<CliOutput> {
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
      result = await run('claude', args, { input: request.prompt, cwd, timeoutMs, signal: request.signal });
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'the `claude` CLI is not installed' : (error as Error).message;
      throw new Error(`The language model is not available: ${reason}`);
    }
    let output: CliOutput;
    try {
      output = JSON.parse(result.stdout);
    } catch {
      throw new Error(`The language model gave no readable answer: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
    }
    if (output.is_error || output.structured_output === undefined || output.structured_output === null) {
      throw new Error(`The language model failed: ${String(output.result ?? 'no structured answer').slice(0, 300)}`);
    }
    request.onMeta?.(metaOf(output));
    return output;
  }
}
