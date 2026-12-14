// `agent-mut langfuse push` and `agent-mut langfuse status`: the agents' instructions as Langfuse prompts.

import type { Store } from '../core/store.ts';
import { describeSource, promptName, resolveInstructions } from '../langfuse.ts';
import type { Langfuse } from '../langfuse.ts';

/** Creates the prompt of every agent that has none. A prompt that exists is never overwritten. */
export async function pushPrompts(store: Store, langfuse: Langfuse): Promise<string> {
  if (!langfuse.enabled) return 'Langfuse is off: set LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL.';
  const lines: string[] = [];
  for (const agent of store.agents()) {
    const name = promptName(agent.name);
    const found = await resolveInstructions(langfuse, agent.name, agent.instructions);
    if (found.unreachable) {
      lines.push(`${name}: skipped, Langfuse could not be reached, so it is not known whether the prompt exists`);
      continue;
    }
    if (found.source === 'langfuse') {
      lines.push(`${name}: exists (v${found.version}), left as it is`);
      continue;
    }
    await langfuse.createPrompt(name, agent.instructions);
    lines.push(`${name}: created`);
  }
  return lines.length > 0 ? lines.join('\n') : 'There are no agents.';
}

/** Per agent: the prompt name and the version in use, or that the local instructions are used. */
export async function promptStatus(store: Store, langfuse: Langfuse): Promise<string> {
  if (!langfuse.enabled) return 'Langfuse is off: every agent uses its local instructions.';
  const lines: string[] = [];
  for (const agent of store.agents()) {
    const found = await resolveInstructions(langfuse, agent.name, agent.instructions, { text: agent.langfuseInstructions, version: agent.langfuseVersion });
    lines.push(`${agent.name}: ${describeSource(agent.name, found.version)}${found.source === 'local' ? ' instructions' : ''}${found.unreachable ? ' (Langfuse could not be reached)' : ''}`);
  }
  return lines.length > 0 ? lines.join('\n') : 'There are no agents.';
}
