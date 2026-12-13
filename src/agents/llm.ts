// The language model behind the agents. It runs through the local `claude` CLI in
// headless mode; this is the Claude Code adapter, and harness.ts routes an agent
// that runs on another harness to its own adapter. By default every tool is switched off: an agent can only return
// JSON, and agent-mut decides what to do with it. An agent that was granted tools
// gets file tools inside one directory, and nothing else.

import { tmpdir } from 'node:os';
import { run } from '../github/gh.ts';
import type { HarnessId } from '../core/store.ts';

export interface LlmRequest {
  system: string;
  prompt: string;
  /** JSON Schema of the answer. */
  schema: Record<string, unknown>;
  /** The harness the agent runs on; unset means Claude Code. Used by HarnessLlm. */
  harness?: HarnessId;
  /** The model the agent asks for; unset means the default of the harness. */
  model?: string;
  /** Ends the request early: the model process is stopped and the call fails. */
  signal?: AbortSignal;
}

export interface WorkRequest extends LlmRequest {
  /** The directory the model works in. It cannot read or write outside it. */
  cwd: string;
  /** `read`: read and search files. `edit`: also create and change files. */
  tools: 'read' | 'edit';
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
}

interface CliOutput {
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
  permission_denials?: Array<{ tool_name?: string; tool_input?: { file_path?: string } }>;
}

export class ClaudeCli implements Llm {
  readonly name: string;
  private readonly model: string;

  constructor(model = process.env.AGENT_MUT_MODEL ?? 'sonnet') {
    this.model = model;
    this.name = `claude (${model})`;
  }

  async json(request: LlmRequest): Promise<unknown> {
    // No tools; the working directory is neutral so that no project files are picked up.
    return (await this.invoke(request, ['--tools', ''], tmpdir(), 300_000)).structured_output;
  }

  async work(request: WorkRequest): Promise<WorkResult> {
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
    return output;
  }
}
