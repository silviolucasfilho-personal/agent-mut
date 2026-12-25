// An agent's instructions and their copy in Langfuse. The agent's issue is the truth: steps run on its instructions.
// Langfuse gets a copy when they change, told by the hash of what was last copied (kept in the hidden block of the
// issue, so every workspace knows it), and a `production` prompt that says something else is only reported.

import { createHash } from 'node:crypto';
import { cutText } from '../core/local-paths.ts';
import type { AgentDef, Store } from '../core/store.ts';
import type { InstructionsCopy } from '../github/sync.ts';
import { MAX_INSTRUCTIONS, promptName } from '../langfuse.ts';
import type { Langfuse } from '../langfuse.ts';

const normalized = (text: string): string => text.replace(/\r\n/g, '\n').trim();

export const instructionsHash = (text: string): string => createHash('sha256').update(normalized(text)).digest('hex').slice(0, 16);

/** The `production` prompt of an agent beside its instructions. `unknown`: unreachable, or not a text to compare. */
export type PromptState =
  | { kind: 'unknown'; unreachable?: boolean }
  | { kind: 'missing' }
  | { kind: 'same'; version: number; handle?: unknown }
  | { kind: 'differs'; version: number; text: string };

export async function checkPrompt(langfuse: Langfuse, agent: AgentDef): Promise<PromptState> {
  if (!langfuse.enabled) return { kind: 'unknown' };
  const prompt = await langfuse.getPrompt(promptName(agent.name), agent.instructions);
  if (prompt.unreachable) return { kind: 'unknown', unreachable: true };
  if (prompt.isFallback) return { kind: 'missing' };
  if (prompt.type !== 'text' || typeof prompt.text !== 'string' || !prompt.text.trim()) return { kind: 'unknown' };
  if (normalized(prompt.text) === normalized(agent.instructions)) return { kind: 'same', version: prompt.version, handle: prompt.handle };
  return { kind: 'differs', version: prompt.version, text: prompt.text };
}

/**
 * Keeps what the Activity tab offers to copy, and logs a difference once per distinct prompt. A prompt that says what
 * the agent says also shows that Langfuse has these instructions. The agent is never marked as changed.
 */
export function notePrompt(store: Store, name: string, state: PromptState): void {
  const agent = store.getAgent(name);
  if (!agent || state.kind === 'unknown') return;
  if (state.kind !== 'differs') {
    const hash = state.kind === 'same' ? instructionsHash(agent.instructions) : agent.langfuseHash;
    if (agent.langfusePrompt || agent.langfuseHash !== hash) store.saveAgent({ ...agent, langfusePrompt: undefined, langfuseHash: hash });
    return;
  }
  const hash = instructionsHash(state.text);
  if (agent.langfusePrompt?.hash === hash) return;
  store.saveAgent({ ...agent, langfusePrompt: { version: state.version, hash, text: cutText(state.text, MAX_INSTRUCTIONS) } });
  store.log(
    'langfuse',
    `the Langfuse prompt ${promptName(name)} (v${state.version}) differs from the instructions of "${name}", which stay in use; to take the prompt, use "Copy into ${name}" in the Activity tab`,
  );
}

/** What a sync is given to copy instructions with; nothing when Langfuse is off. */
export const instructionsCopy = (store: Store, langfuse: Langfuse): InstructionsCopy | undefined =>
  langfuse.enabled ? (name, mayWrite) => copyInstructions(store, langfuse, name, mayWrite) : undefined;

/**
 * Gives Langfuse the instructions of an agent when they changed since the last copy, or when it has no prompt for it.
 * With no copy on record, an existing prompt is never overwritten. `mayWrite` is asked only before a write. Returns the
 * hash to keep as the last copy, or undefined when there is nothing to keep (not reachable, refused or failed).
 */
export async function copyInstructions(store: Store, langfuse: Langfuse, name: string, mayWrite: (missing: boolean) => Promise<boolean>): Promise<string | undefined> {
  const agent = store.getAgent(name);
  if (!agent || !langfuse.enabled) return undefined;
  const current = instructionsHash(agent.instructions);
  const state = await checkPrompt(langfuse, agent);
  if (state.kind === 'unknown') return undefined;
  const changed = agent.langfuseHash !== undefined && agent.langfuseHash !== current;
  if (state.kind === 'missing' || (state.kind === 'differs' && changed)) {
    if (!(await mayWrite(state.kind === 'missing'))) {
      notePrompt(store, name, state);
      return undefined;
    }
    try {
      // The guarded client answers false for a failure, which it has reported.
      if ((await langfuse.createPrompt(promptName(name), agent.instructions)) === false) return undefined;
    } catch {
      return undefined;
    }
    const saved = store.getAgent(name);
    if (saved?.langfusePrompt) store.saveAgent({ ...saved, langfusePrompt: undefined });
    store.log('langfuse', `saved the instructions of "${name}" as a new version of the prompt ${promptName(name)}`);
    return current;
  }
  notePrompt(store, name, state);
  return current;
}
