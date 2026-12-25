// The step record of a spec in a column: what a hand-in is compared with. It is one comment on the spec's issue, with a
// marker of the bus, that is edited; it survives the claim, its end and the loss of `.agent-mut/`. Only the holder of the
// spec writes it, and it holds commit ids and hashes, never text.

import { createHash, randomBytes } from 'node:crypto';
import { stripLocalPaths } from '../core/local-paths.ts';
import type { GitHub } from '../github/gh.ts';
import { encodeComment, markersOf } from './marker.ts';
import type { Marker } from './marker.ts';

export interface StepBaseline {
  /** The commit that new work is measured from: the head at the first take, then the last judged head. */
  head?: string;
  /** The hash of the spec text that the last taker read, or that agent-mut wrote since. */
  specHash?: string;
  /** The hash of the last judged submission. */
  judged?: string;
  /** The hash of the rewrite that agent-mut last saved here, which may not be shared yet. */
  written?: string;
  /** How many judged rounds asked for changes: what the round limit of the column counts. */
  rounds?: number;
}

export interface RecordContext {
  github: GitHub;
  isWriter: (login: string) => Promise<boolean>;
  /** Who is named in the header of the comment. */
  sender: string;
}

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
const normalized = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trimEnd();

/**
 * The hash of a spec text or a submission; line endings and trailing whitespace make no difference, nor do local paths,
 * which GitHub holds replaced.
 */
export const specHash = (text: string): string => hashOf(stripLocalPaths(normalized(text)));

/** Whether a text has this hash; one stored before local paths were replaced is of the unreplaced text. */
export const hasSpecHash = (text: string, hash: string | undefined): boolean => hash !== undefined && (specHash(text) === hash || hashOf(normalized(text)) === hash);

/** The records of a column that are not cleared, the oldest first. */
async function records({ github, isWriter }: RecordContext, issue: number, column: string) {
  const markers = await markersOf((await github.readComments({ issue })).comments, isWriter);
  return markers
    .filter(({ marker }) => marker.type === 'baseline' && !marker.ended && marker.column === column)
    .sort((a, b) => a.comment.id - b.comment.id);
}

const fieldsOf = ({ head, specHash: hash, judged, written, rounds }: Marker | StepBaseline): StepBaseline => ({
  ...(typeof head === 'string' ? { head } : {}),
  ...(typeof hash === 'string' ? { specHash: hash } : {}),
  ...(typeof judged === 'string' ? { judged } : {}),
  ...(typeof written === 'string' ? { written } : {}),
  ...(typeof rounds === 'number' ? { rounds } : {}),
});

const body = (sender: string, issue: number, marker: Marker): string => encodeComment(sender, `${marker.ended ? 'cleared the step record' : 'step record'} of #${issue}`, marker);

/** Writes the record of a column: `change` gets what is there now and returns what is to be there. */
async function write(context: RecordContext, issue: number, column: string, change: (known: StepBaseline) => StepBaseline): Promise<StepBaseline> {
  const found = (await records(context, issue, column))[0];
  const next = change(found ? fieldsOf(found.marker) : {});
  const marker: Marker = { v: 1, type: 'baseline', id: found?.marker.id ?? `b-${randomBytes(6).toString('hex')}`, column, ...fieldsOf(next) };
  const text = body(context.sender, issue, marker);
  if (found) await context.github.editComment(found.comment.id, text);
  else await context.github.createComment(issue, text);
  return next;
}

export async function readBaseline(context: RecordContext, issue: number, column: string): Promise<StepBaseline | undefined> {
  const found = (await records(context, issue, column))[0];
  return found && fieldsOf(found.marker);
}

/**
 * What a take writes, once it holds the spec: the head and the judged submission of the record are inherited, so work
 * that an earlier taker committed and nobody judged still counts; the spec hash is always that of this taker.
 */
export function startBaseline(context: RecordContext, issue: number, column: string, taken: { head?: string; specHash: string }): Promise<StepBaseline> {
  return write(context, issue, column, (known) => ({ ...known, head: known.head ?? taken.head, specHash: taken.specHash }));
}

/** What a judged round writes; what is not given stays. */
export async function judgeBaseline(context: RecordContext, issue: number, column: string, judged: StepBaseline): Promise<void> {
  await write(context, issue, column, (known) => ({ ...known, ...fieldsOf(judged) }));
}

/** Ends the record of a column, once the card moved or waits for a person. */
export async function clearBaseline(context: RecordContext, issue: number, column: string): Promise<void> {
  for (const { comment, marker } of await records(context, issue, column)) {
    await context.github.editComment(comment.id, body(context.sender, issue, { ...marker, ended: true }));
  }
}
