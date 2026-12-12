// The language model behind the agents. It runs through the local `claude` CLI in
// headless mode with every tool switched off: an agent can only return JSON, and
// agent-mut decides what to do with it.

import { tmpdir } from 'node:os';
import { run } from '../github/gh.ts';

export interface LlmRequest {
  system: string;
  prompt: string;
  /** JSON Schema of the answer. */
  schema: Record<string, unknown>;
}

export interface Llm {
  readonly name: string;
  json(request: LlmRequest): Promise<unknown>;
}

export class ClaudeCli implements Llm {
  readonly name: string;
  private readonly model: string;

  constructor(model = process.env.AGENT_MUT_MODEL ?? 'sonnet') {
    this.model = model;
    this.name = `claude (${model})`;
  }

  async json(request: LlmRequest): Promise<unknown> {
    const args = [
      '-p',
      '--output-format', 'json',
      '--model', this.model,
      '--system-prompt', request.system,
      '--json-schema', JSON.stringify(request.schema),
      '--tools', '',
      '--strict-mcp-config',
      '--setting-sources', '',
    ];
    let result;
    try {
      // The prompt goes through stdin; the working directory is neutral so that no project files are picked up.
      result = await run('claude', args, { input: request.prompt, cwd: tmpdir(), timeoutMs: 300_000 });
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'the `claude` CLI is not installed' : (error as Error).message;
      throw new Error(`The language model is not available: ${reason}`);
    }
    let output: { is_error?: boolean; result?: unknown; structured_output?: unknown };
    try {
      output = JSON.parse(result.stdout);
    } catch {
      throw new Error(`The language model gave no readable answer: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
    }
    if (output.is_error || output.structured_output === undefined || output.structured_output === null) {
      throw new Error(`The language model failed: ${String(output.result ?? 'no structured answer').slice(0, 300)}`);
    }
    return output.structured_output;
  }
}
