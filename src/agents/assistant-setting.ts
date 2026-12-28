// The provider of every model call that is not a column agent's step: the Ask box, an agent draft
// and the actions of a user-built agent's screen. One choice of this machine, kept in
// `.agent-mut/meta.json`; column agents keep their own harness.

import { Refusal } from '../core/refusal.ts';
import type { AssistantHarness, Store } from '../core/store.ts';
import type { Llm, LlmRequest } from './llm.ts';

export const ASSISTANT_HARNESSES: AssistantHarness[] = ['claude', 'anthropic-api'];

/** The names the settings screen and the status line use. */
export const PROVIDER_NAMES: Record<AssistantHarness, string> = { claude: 'Claude Code (CLI)', 'anthropic-api': 'Anthropic API' };

export const MAX_MODEL_LENGTH = 100;

/** The providers to choose from; `unavailableReason` says why the Anthropic API cannot be chosen without its key. */
export const providerChoices = (apiKeySet: boolean, unavailableReason: string): Array<{ id: AssistantHarness; name: string; available: boolean; unavailable: string | null }> =>
  ASSISTANT_HARNESSES.map((id) => {
    const available = id !== 'anthropic-api' || apiKeySet;
    return { id, name: PROVIDER_NAMES[id], available, unavailable: available ? null : unavailableReason };
  });

/** The choice that applies: the saved harness, else the API when its key is set, else the CLI. No model means the provider's default. */
export function effectiveAssistant(store: Store, apiKeySet: boolean): { harness: AssistantHarness; model?: string } {
  const saved = store.assistantSetting();
  return { harness: saved.harness ?? (apiKeySet ? 'anthropic-api' : 'claude'), ...(saved.model ? { model: saved.model } : {}) };
}

/** The request with the harness and model of the setting. Every call that is not a column agent's step goes through here. */
export function assistantRequest(context: { store: Store; apiKeySet?: boolean }, request: LlmRequest): LlmRequest {
  const { harness, model } = effectiveAssistant(context.store, context.apiKeySet === true);
  return { ...request, harness, ...(model ? { model } : {}) };
}

/** A valid choice from untrusted input; a picker sends the harness as a one-item list. Throws one sentence. */
export function readAssistantChoice(input: Record<string, unknown>): { harness: AssistantHarness; model: string } {
  const picked = Array.isArray(input.harness) ? input.harness[0] : input.harness;
  const harness = ASSISTANT_HARNESSES.find((id) => id === picked);
  if (!harness) throw new Refusal('The provider must be "claude" (Claude Code CLI) or "anthropic-api" (Anthropic API).');
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (model.length > MAX_MODEL_LENGTH) throw new Refusal(`The model name is at most ${MAX_MODEL_LENGTH} characters.`);
  if (/\s/.test(model)) throw new Refusal('The model name cannot contain spaces.');
  return { harness, model };
}

/** "Anthropic API · claude-opus-5-5": the provider and the model it uses, its default when none is chosen. */
export function describeAssistant(llm: Llm, harness: AssistantHarness, model: string | undefined): string {
  return `${PROVIDER_NAMES[harness]} · ${model || llm.defaultModel?.(harness) || 'its default model'}`;
}
