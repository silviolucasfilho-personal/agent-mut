// The hidden markers of the bus: what agent-mut shares between peers is a comment that begins with
// `<!-- agent-mut:bus {json} -->`, after at most one visible header line. A marker anywhere else (quoted, or inside the
// text of a message) is plain text. Markers count only from authors with write access to the repository.

import { GitHubNotFoundError } from '../github/gh.ts';
import type { GitHub, IssueComment } from '../github/gh.ts';

export const BUS_LABEL = 'agent-mut:bus';

export interface Marker {
  v: 1;
  /** `peer` or `message`. */
  type: string;
  id: string;
  /** A marker that was withdrawn or released: it is edited, never deleted. */
  ended?: true;
  [field: string]: string | number | boolean | undefined;
}

// The header is that of an agent's comment (see `isAgentComment`), so it is never taken for a person's answer.
const COMMENT = /^(?:\*\*[^*\n]+\*\* \(agent-mut agent\):[^\n]*\n)?<!-- agent-mut:bus (\{[^\n]*\}) -->(?:\n\n?([\s\S]*))?$/;

/** The body of a comment with a marker: the header of `sender`, the marker, and the text. */
export function encodeComment(sender: string, title: string, marker: Marker, text?: string): string {
  // `<` and `>` are escaped, so that no value ends the HTML comment.
  const json = JSON.stringify(marker).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `**${sender}** (agent-mut agent): ${title}\n<!-- agent-mut:bus ${json} -->${text === undefined ? '' : `\n\n${text}`}`;
}

export function parseComment(body: string): { marker: Marker; text: string } | undefined {
  const match = COMMENT.exec(body.replace(/\r\n/g, '\n'));
  if (!match) return undefined;
  try {
    const marker = JSON.parse(match[1]!) as Marker;
    if (marker?.v !== 1 || typeof marker.type !== 'string' || typeof marker.id !== 'string') return undefined;
    return { marker, text: match[2] ?? '' };
  } catch {
    return undefined;
  }
}

const TRUSTED = new Set(['admin', 'maintain', 'write']);
const CACHE_MS = 60_000;

/** Whether a login may write to the repository, asked of GitHub and kept for a minute. */
export function writerCheck(github: GitHub, clock: () => number): (login: string) => Promise<boolean> {
  const known = new Map<string, { writer: boolean; at: number }>();
  return async (login) => {
    const cached = known.get(login);
    if (cached && clock() - cached.at < CACHE_MS) return cached.writer;
    let writer: boolean;
    try {
      writer = TRUSTED.has(await github.permissionOf(login));
    } catch (error) {
      // No such collaborator. Any other failure is raised: nothing is decided without an answer.
      if (!(error instanceof GitHubNotFoundError)) throw error;
      writer = false;
    }
    known.set(login, { writer, at: clock() });
    return writer;
  };
}

/** The comments with a marker whose author has write access, parsed. */
export async function markersOf<T extends IssueComment>(comments: T[], isWriter: (login: string) => Promise<boolean>): Promise<Array<{ comment: T; marker: Marker; text: string }>> {
  const found: Array<{ comment: T; marker: Marker; text: string }> = [];
  for (const comment of comments) {
    const parsed = parseComment(comment.body);
    if (parsed && (await isWriter(comment.author))) found.push({ comment, ...parsed });
  }
  return found;
}
