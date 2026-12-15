// What a trace may carry to Langfuse. `full` (the default) sends the text of every step: spec text,
// prompts, answers, tool input and output, command output and comments. `metadata` sends none of it,
// only names, times, models, usage, cost, ids, outcomes and reasons. Traces leave the machine, so an
// unknown value fails safe to `metadata`. The entry point reads AGENT_MUT_TRACE_CONTENT and passes it here.

export type ContentMode = 'full' | 'metadata';

export const DEFAULT_CONTENT_MODE: ContentMode = 'full';

/** The mode for a value of AGENT_MUT_TRACE_CONTENT; `warning` is set, once per value read, when the value is unknown. */
export function contentModeOf(value: string | undefined): { mode: ContentMode; warning?: string } {
  const wanted = value?.trim().toLowerCase();
  if (!wanted || wanted === 'full') return { mode: 'full' };
  if (wanted === 'metadata') return { mode: 'metadata' };
  return {
    mode: 'metadata',
    warning: `AGENT_MUT_TRACE_CONTENT is "${value!.trim().slice(0, 40)}", which is neither "full" nor "metadata": traces carry metadata only.`,
  };
}

/** A content value (an input or an output) as the mode allows it: unchanged under `full`, left out under `metadata`. */
export const allowedContent = (mode: ContentMode, value: unknown): unknown => (mode === 'full' ? value : undefined);

/** What the header says about the mode. */
export const describeContentMode = (mode: ContentMode): string => `trace content: ${mode}`;
