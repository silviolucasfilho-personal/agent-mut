// `agent-mut langfuse push` and `agent-mut langfuse status`: the agents' instructions as Langfuse prompts.

import type { Store } from '../core/store.ts';
import { describeDifference, promptName } from '../langfuse.ts';
import type { Langfuse } from '../langfuse.ts';
import { checkPrompt, notePrompt } from './instructions.ts';

/** Creates the prompt of every agent that has none. A prompt that exists is never overwritten. */
export async function pushPrompts(store: Store, langfuse: Langfuse): Promise<string> {
  if (!langfuse.enabled) return 'Langfuse is off: set LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL.';
  const lines: string[] = [];
  for (const agent of store.agents()) {
    const name = promptName(agent.name);
    const found = await checkPrompt(langfuse, agent);
    if (found.kind === 'unknown' && found.unreachable) {
      lines.push(`${name}: skipped, Langfuse could not be reached, so it is not known whether the prompt exists`);
      continue;
    }
    if (found.kind !== 'missing') {
      notePrompt(store, agent.name, found);
      lines.push(`${name}: exists${found.kind === 'unknown' ? '' : ` (v${found.version})`}, left as it is`);
      continue;
    }
    if ((await langfuse.createPrompt(name, agent.instructions)) === false) {
      lines.push(`${name}: not created, Langfuse did not take it`);
      continue;
    }
    // Langfuse has these instructions now: a later change of them is copied.
    notePrompt(store, agent.name, { kind: 'same', version: 1 });
    lines.push(`${name}: created`);
  }
  return lines.length > 0 ? lines.join('\n') : 'There are no agents.';
}

/** Per agent: that its own instructions are in use, and whether its Langfuse prompt is a copy of them or differs. */
export async function promptStatus(store: Store, langfuse: Langfuse): Promise<string> {
  if (!langfuse.enabled) return 'Langfuse is off: every agent uses its local instructions.';
  const lines: string[] = [];
  for (const agent of store.agents()) {
    const found = await checkPrompt(langfuse, agent);
    const source =
      found.kind === 'same'
        ? `Langfuse ${promptName(agent.name)} v${found.version}`
        : found.kind === 'differs'
          ? `local instructions (${describeDifference(agent.name, found.version)})`
          : `local instructions${found.kind === 'unknown' && found.unreachable ? ' (Langfuse could not be reached)' : ''}`;
    lines.push(`${agent.name}: ${source}`);
  }
  return lines.length > 0 ? lines.join('\n') : 'There are no agents.';
}
