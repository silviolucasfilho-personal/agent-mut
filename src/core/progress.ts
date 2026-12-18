// What the agent of a running spec is doing now: the phase of its step (the names of the step's trace observations)
// and a short detail, kept in memory by the store and shown as one line on the board, in the Spec panel, by
// `agent-mut status` and `agent-mut run status`, and in the chat's digest. Never written to a file, never shared.

/** The progress of one running spec. `since` is when the current phase began, `updated` the time of the last report (ms). */
export interface Progress {
  /** The configured name of the agent, e.g. `builder`. */
  agent: string;
  /** The part of the step that runs now, e.g. `call-model`; absent until the step names one. */
  phase?: string;
  /** What the phase is doing, e.g. `request 7 · edit_file src/agents/chat.ts` or the check command. */
  detail?: string;
  since: number;
  updated: number;
}

/** A path, pattern or command in a detail is cut at this many characters, the `…` included. */
export const DETAIL_LIMIT = 120;

/** The text on one line (control characters become spaces), cut at `max` characters with `…` as the last one. */
export function cutText(text: string, max = DETAIL_LIMIT): string {
  const points = [...text.replace(/[\x00-\x1f\x7f]/g, ' ')];
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : points.join('');
}

/**
 * The detail of a model request of the tool loop: `request N`, `request N · tool`, or `request N · tool target`, where
 * the target is the `path` or else the `pattern` argument of the call. No other argument is read: they may hold file
 * content, and the text of the model is never part of a detail.
 */
export function toolDetail(request: number, tool?: string, input?: unknown): string {
  const head = `request ${request}`;
  if (!tool) return head;
  const args = input !== null && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const target = typeof args.path === 'string' ? args.path : typeof args.pattern === 'string' ? args.pattern : '';
  return `${head} · ${cutText(tool)}${target ? ` ${cutText(target)}` : ''}`;
}

/** The line of a running spec: `agent · phase · detail · N min`, the whole minutes since the phase began; phase and detail only when known. */
export function progressLine(progress: Progress, now: number): string {
  const minutes = Math.max(0, Math.floor((now - progress.since) / 60_000));
  return [progress.agent, progress.phase, progress.detail, `${minutes} min`].filter(Boolean).join(' · ');
}

/** The line of a spec, or '' when no agent reports on it. */
export function specProgress(store: { progressOf(specId: string): Progress | undefined }, specId: string, now = Date.now()): string {
  const progress = store.progressOf(specId);
  return progress ? progressLine(progress, now) : '';
}
