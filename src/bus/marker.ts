// The hidden markers of the bus: what agent-mut shares between peers is a comment whose first line is
// `<!-- agent-mut:bus {json} -->`. A marker anywhere else (quoted, inside the text of a message, or in an agent's step
// comment, which begins with the agent's header) is plain text. Markers count only from authors with write access.

import { encodeJson } from '../core/local-paths.ts';
import { GitHubNotFoundError } from '../github/gh.ts';
import type { GitHub, IssueComment } from '../github/gh.ts';

export const BUS_LABEL = 'agent-mut:bus';
/** The sub-issues of a split spec. They are not specs. */
export const TASK_LABEL = 'agent-mut:task';

export interface Marker {
  v: 1;
  /** `peer`, `message`, `claim`, `lease`, `baseline` (a step record), `hand-in` (one in progress), `split`, `task` (a claim of one) or `task-issue` (in an issue's body). */
  type: string;
  id: string;
  /** A marker that was withdrawn or released: it is edited, never deleted. */
  ended?: true;
  [field: string]: string | number | boolean | string[] | undefined;
}

// The marker comes first: the text of a model follows the header of a step comment, so it can never be in that place.
// The header after it is that of an agent's comment (see `isAgentComment`), so it is never taken for a person's answer.
const COMMENT = /^<!-- agent-mut:bus (\{[^\n]*\}) -->(?:\n\*\*[^*\n]+\*\* \(agent-mut agent\):[^\n]*)?(?:\n\n?([\s\S]*))?$/;

// `<` and `>` are escaped, so that no value ends the HTML comment.
export const hidden = (value: unknown): string => encodeJson(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

/** The body of a comment with a marker: the marker, the header of `sender`, and the text. */
export function encodeComment(sender: string, title: string, marker: Marker, text?: string): string {
  const json = hidden(marker);
  return `<!-- agent-mut:bus ${json} -->\n**${sender}** (agent-mut agent): ${title}${text === undefined ? '' : `\n\n${text}`}`;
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

// A finished step is a kind of its own, with its own tag: the bus never reads it, and a step reader never reads the bus's.
// It is the marker and one readable line, nothing else.
const STEP = /^<!-- agent-mut:step (\{[^\n]*\}) -->\n\*\*[^*\n]+\*\* \(agent-mut agent\):[^\n]*$/;

/** A ledger record as a step marker carries it. */
export interface StepMarker {
  v: 1;
  id: string;
  agent: string;
  [field: string]: unknown;
}

/** `1500` as `1.5k`, for the readable line. */
const short = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** The body of the comment of a finished step: the hidden record, and one line for people. */
export function encodeStepComment(record: StepMarker): string {
  const { agent, column, outcome, verdict, seconds, modelCalls, tokens, cost } = record as StepMarker & {
    column?: string;
    outcome?: string;
    verdict?: string;
    seconds?: number;
    modelCalls?: number;
    tokens?: { input?: number; output?: number };
    cost?: number;
  };
  const parts = [
    `${column ?? 'a'} step ${outcome ?? 'ended'}`,
    ...(verdict ? [`verdict ${verdict}`] : []),
    ...(typeof seconds === 'number' ? [`${seconds} s`] : []),
    ...(typeof modelCalls === 'number' ? [`${modelCalls} model call${modelCalls === 1 ? '' : 's'}`] : []),
    ...(tokens ? [`${short(tokens.input ?? 0)} tokens in / ${short(tokens.output ?? 0)} out`] : []),
    ...(typeof cost === 'number' ? [`$${cost.toFixed(4)}`] : []),
  ];
  // A record of budget use is no step, and its line says what it does.
  const { kind, reset, stopped } = record;
  const said = kind !== 'usage' ? parts.join(' · ') : reset ? 'the budget count starts again' : stopped ? `budget reached, ${String(stopped)}` : 'budget use recorded';
  // The line stays one line whatever a name holds.
  const line = `**${agent}** (agent-mut agent): ${said}`.replace(/[\r\n]+/g, ' ');
  return `<!-- agent-mut:step ${hidden(record)} -->\n${line}`;
}

export function parseStepComment(body: string): StepMarker | undefined {
  const match = STEP.exec(body.replace(/\r\n/g, '\n').trimEnd());
  if (!match) return undefined;
  try {
    const record = JSON.parse(match[1]!) as StepMarker;
    return record?.v === 1 && typeof record.id === 'string' && typeof record.agent === 'string' ? record : undefined;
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

/** The step records of the comments whose author has write access. */
export async function stepsOf(comments: IssueComment[], isWriter: (login: string) => Promise<boolean>): Promise<StepMarker[]> {
  const found: StepMarker[] = [];
  for (const comment of comments) {
    const record = parseStepComment(comment.body);
    if (record && (await isWriter(comment.author))) found.push(record);
  }
  return found;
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
