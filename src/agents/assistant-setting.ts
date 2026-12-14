// The provider of the model calls that are not a column agent's step: the Ask box, an agent draft and the
// actions of a user-built agent's interface. One choice per machine, kept in `.agent-mut/meta.json`; column
// agents keep their own harness.

import type { AssistantSetting } from '../core/store.ts';
import type { LlmRequest } from './llm.ts';
import type { Context } from './runtime.ts';

export const ASSISTANT_HARNESSES = ['claude', 'anthropic-api'] as const;
export type AssistantHarness = (typeof ASSISTANT_HARNESSES)[number];

/** How the two providers are named on the screen. */
export const PROVIDER_NAMES: Record<AssistantHarness, string> = { claude: 'Claude Code (CLI)', 'anthropic-api': 'Anthropic API' };

export interface AssistantChoice {
  harness: AssistantHarness;
  /** Absent: the provider's default model. */
  model?: string;
}

/** What answers: the saved harness, else the API when its key is set, else the CLI. A saved choice is kept as it is, also without a key. */
export function effectiveAssistant(setting: AssistantSetting, apiKeySet: boolean): AssistantChoice {
  return { harness: setting.harness ?? (apiKeySet ? 'anthropic-api' : 'claude'), ...(setting.model ? { model: setting.model } : {}) };
}

/** The request with the harness and model of the setting. Every model call outside a column agent's step goes through here. */
export function assistantRequest<R extends LlmRequest>(context: Context, request: R): R {
  return { ...request, ...effectiveAssistant(context.store.assistantSetting(), context.apiKeySet === true) };
}

/** "Anthropic API · claude-opus-5-5", or "· default model" when none is chosen. */
export const describeAssistant = (choice: AssistantChoice): string => `${PROVIDER_NAMES[choice.harness]} · ${choice.model ?? 'default model'}`;

/**
 * The choice sent by the settings panel, a generated screen or the assistant. The harness is one of the
 * two (a picker sends a list); the model is trimmed, at most 100 characters and without spaces. Throws one sentence.
 */
export function readAssistantChoice(input: Record<string, unknown>): AssistantChoice {
  const picked = Array.isArray(input.harness) ? input.harness[0] : input.harness;
  const harness = ASSISTANT_HARNESSES.find((id) => id === picked);
  if (!harness) throw new Error('The provider must be "claude" (Claude Code CLI) or "anthropic-api" (Anthropic API).');
  if (input.model !== undefined && input.model !== null && typeof input.model !== 'string') throw new Error('The model must be text.');
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (model.length > 100) throw new Error('The model name is at most 100 characters.');
  if (/\s/.test(model)) throw new Error('The model name cannot contain spaces.');
  return { harness, ...(model ? { model } : {}) };
}
