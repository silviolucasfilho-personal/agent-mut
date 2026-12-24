// The record of a hand-in in progress: one comment on the spec's issue for one claim, so that only one hand-in of it is
// judged at a time. It is ended by editing it; the record of a process that died lapses at its time limit.

import { randomBytes } from 'node:crypto';
import type { IssueComment } from '../github/gh.ts';
import type { RecordContext } from './baseline.ts';
import { encodeComment, markersOf } from './marker.ts';
import type { Marker } from './marker.ts';

export interface HandInRecord {
  issue: number;
  comment: IssueComment;
  marker: Marker;
}

const body = (sender: string, issue: number, marker: Marker): string => encodeComment(sender, `${marker.ended ? 'ended the hand-in' : 'started a hand-in'} of #${issue}`, marker);

/** The records of a claim that are not ended and within their time, the oldest first. */
export async function openHandIns({ github, isWriter }: RecordContext, issue: number, claim: string): Promise<HandInRecord[]> {
  const read = await github.readComments({ issue });
  const now = Date.parse(read.now);
  return (await markersOf(read.comments, isWriter))
    .filter(({ comment, marker }) => marker.type === 'hand-in' && !marker.ended && marker.claim === claim && now < Date.parse(comment.updatedAt) + Number(marker.minutes) * 60_000)
    .map(({ comment, marker }) => ({ issue, comment, marker }))
    .sort((a, b) => a.comment.id - b.comment.id);
}

export async function endHandIn({ github, sender }: RecordContext, { issue, comment, marker }: HandInRecord): Promise<void> {
  await github.editComment(comment.id, body(sender, issue, { ...marker, ended: true }));
}

/** Starts the time limit of an open record again; `beat` makes the edit a change, so that GitHub moves the comment's time. */
export async function renewHandIn({ github, sender }: RecordContext, { issue, comment, marker }: HandInRecord): Promise<void> {
  await github.editComment(comment.id, body(sender, issue, { ...marker, beat: Date.now() }));
}

/**
 * Appends a record and reads all back: the open one with the lowest id wins. Returns undefined, with the own record
 * ended, when another hand-in of the claim is in progress.
 */
export async function startHandIn(context: RecordContext, issue: number, claim: string, minutes: number): Promise<HandInRecord | undefined> {
  const marker: Marker = { v: 1, type: 'hand-in', id: `h-${randomBytes(6).toString('hex')}`, claim, minutes };
  const mine: HandInRecord = { issue, comment: await context.github.createComment(issue, body(context.sender, issue, marker)), marker };
  let won = false;
  try {
    won = (await openHandIns(context, issue, claim))[0]?.comment.id === mine.comment.id;
  } finally {
    if (!won) await endHandIn(context, mine).catch(() => {});
  }
  return won ? mine : undefined;
}
