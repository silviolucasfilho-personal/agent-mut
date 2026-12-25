// The connections of the command line to the Anthropic API and GitHub. It reads the API key from the environment
// for `bin/agent-mut.ts`, loads the SDK only when the key is set, and holds the client that `bin/agent-mut.ts`
// passes on to every other module.

import type { ApiClient } from '../agents/anthropic-api.ts';
import type { Llm } from '../agents/llm.ts';
import { useProjectPaths } from '../core/local-paths.ts';
import type { Store } from '../core/store.ts';
import { createGitHub, detectRepo } from '../github/gh.ts';
import type { GitHub } from '../github/gh.ts';
import { scrubSecrets } from '../langfuse.ts';

// The only place that reads the environment for the Anthropic API. Every other module receives the client.
export let anthropicApi: Llm | undefined;

export async function connectAnthropic(): Promise<void> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return;
  try {
    // Loaded only now: without the key nothing of the SDK is imported.
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const { AnthropicApi } = await import('../agents/anthropic-api.ts');
    anthropicApi = new AnthropicApi(new Anthropic({ apiKey }) as unknown as ApiClient, Anthropic, process.env.AGENT_MUT_API_MODEL || undefined);
  } catch (error) {
    process.stderr.write(`The Anthropic API is not available, going on without it: ${scrubSecrets(error instanceof Error ? error.message : String(error), [apiKey])}\n`);
  }
}

/** `save` false (for `mcp serve`, whose reads write nothing) does not keep the repository in the workspace. */
export async function connect(store: Store, repoOption: string | undefined, enabled: boolean, save = true): Promise<GitHub | undefined> {
  // Before any return: a text cut while working without GitHub may be posted by a later sync.
  useProjectPaths(store.projectDir);
  if (!enabled) return undefined;
  const repo = repoOption ?? (await detectRepo(process.cwd())) ?? store.repo;
  if (!repo) return undefined;
  if (save && repo !== store.repo) store.setRepo(repo);
  return createGitHub(repo, store.projectDir);
}
