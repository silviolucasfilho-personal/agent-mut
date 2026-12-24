// Filtering the activity log: the one matching function of the Activity tab and of `agent-mut activity`, so that
// both show the same lines. The filter text is data: it is compared as plain text, never as a pattern.

import type { LogEntry, Origin } from './store.ts';

/** What the activity log is filtered on. An empty text matches every line; no agent matches every agent. */
export interface ActivityFilter {
  text?: string;
  agent?: string;
}

/** The lines the Activity tab shows at first, and what `agent-mut activity` prints without `-n`. */
export const ACTIVITY_PAGE = 60;

/**
 * Whether a line of the log matches: written by the agent (when one is given, compared exactly) and holding the text,
 * case ignored, in the agent's name, the message or the trace id (when the line has one).
 */
export function matchesActivity(entry: LogEntry, filter: ActivityFilter): boolean {
  if (filter.agent && entry.agent !== filter.agent) return false;
  const text = (filter.text ?? '').trim().toLowerCase();
  if (!text) return true;
  return [entry.agent, entry.message, entry.traceId].some((part) => typeof part === 'string' && part.toLowerCase().includes(text));
}

/** The lines that match, newest first. The log itself is oldest first and is not changed. */
export function filterActivity<T extends LogEntry>(entries: readonly T[], filter: ActivityFilter): T[] {
  return entries.filter((entry) => matchesActivity(entry, filter)).reverse();
}

/** The names of the agents that wrote lines of the log, each once, sorted. */
export function agentNames(entries: readonly LogEntry[]): string[] {
  const names = new Set(entries.map((entry) => entry.agent).filter((agent) => typeof agent === 'string' && agent !== ''));
  return [...names].sort((a, b) => a.localeCompare(b));
}

const NUMBER = new Intl.NumberFormat('en-US');

/** The line under the Activity tab's list: "60 of 1,240 lines", the lines shown and the lines that match. */
export function formatCount(shown: number, total: number): string {
  return `${NUMBER.format(shown)} of ${NUMBER.format(total)} line${total === 1 ? '' : 's'}`;
}

/**
 * The origin of a change made over MCP by the client that named itself `client` in `initialize`. The name is untrusted
 * and ends up in a Markdown line, so only plain characters are kept; without a name it is "unknown".
 */
export function mcpOrigin(client: unknown): Origin {
  const name = typeof client === 'string' ? client.replace(/[^\p{L}\p{N} ._/+-]/gu, '').trim().slice(0, 60) : '';
  return `mcp:${name || 'unknown'}`;
}

/** A stored or received origin, or undefined when it is none. */
export function originOf(value: unknown): Origin | undefined {
  if (value === 'cli') return value;
  return typeof value === 'string' && value.startsWith('mcp:') ? mcpOrigin(value.slice(4)) : undefined;
}

/**
 * ` · from the command line` or ` · from <harness> over MCP`; empty for a change made in the web app, which has no
 * origin and no label.
 */
export const originSuffix = (entry: LogEntry): string =>
  !entry.origin ? '' : entry.origin === 'cli' ? ' · from the command line' : ` · from ${entry.origin.slice(4)} over MCP`;

/** A line of `.agent-mut/activity.jsonl`: the entry, and the line as it is stored. */
export type StoredActivity = LogEntry & { stored: string };

/** The entries of `.agent-mut/activity.jsonl`, oldest first. A line that does not parse as an entry (one being written, say) is skipped. */
export function parseActivity(text: string): StoredActivity[] {
  const entries: StoredActivity[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const { time, agent, message, traceId, origin } = value as Record<string, unknown>;
    if (typeof time !== 'string' || typeof agent !== 'string' || typeof message !== 'string') continue;
    const from = originOf(origin);
    entries.push({ time, agent, message, ...(typeof traceId === 'string' && traceId ? { traceId } : {}), ...(from ? { origin: from } : {}), stored: line });
  }
  return entries;
}

/**
 * What `agent-mut activity` prints: the matching lines, newest first, at most `limit`. With `json` each line as it is
 * stored; otherwise time, agent, message and the trace id when there is one, on one line.
 */
export function activityLines(entries: readonly StoredActivity[], options: ActivityFilter & { limit: number; json: boolean }): string[] {
  return filterActivity(entries, options)
    .slice(0, options.limit)
    .map((entry) => {
      if (options.json) return entry.stored;
      // A step's message ends with its trace id already; it is printed once, at the end.
      const suffix = entry.traceId ? ` · trace ${entry.traceId}` : '';
      const message = suffix && entry.message.endsWith(suffix) ? entry.message.slice(0, -suffix.length) : entry.message;
      const line = `${entry.time}  ${entry.agent}  ${message.replace(/\s*\n\s*/g, ' ')}${originSuffix(entry)}`;
      return entry.traceId ? `${line}  trace ${entry.traceId}` : line;
    });
}
