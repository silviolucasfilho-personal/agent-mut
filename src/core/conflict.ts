// Conflicts between a spec and its issue. A sync compares both with what was last seen of each, so that an edit on one
// side never overwrites an edit on the other: when both changed and differ, the spec is marked "conflict" (`theirs` is
// set) and no title or body is written until a person chooses a side or the two no longer conflict.

import { createHash } from 'node:crypto';
import type { Spec, Store } from './store.ts';

export interface Text {
  title: string;
  body: string;
}

/** A version of a title and body: the hash that is compared, and the text. */
export interface Stamp extends Text {
  hash: string;
}

/**
 * What was last seen of each side. They differ after a push when GitHub stored other text than it was sent: the local
 * text is compared with `local` and the issue's with `issue`, so that neither counts as changed.
 */
export interface Seen {
  local: Stamp;
  issue: Stamp;
}

export type Verdict = 'none' | 'pull' | 'push' | 'record' | 'conflict';

/** The difference between CRLF and LF is not an edit anyone made. */
const lf = (text: string): string => text.replace(/\r\n/g, '\n');

export const textHash = ({ title, body }: Text): string => createHash('sha256').update(JSON.stringify([lf(title), lf(body)])).digest('hex');

export const stamp = ({ title, body }: Text): Stamp => ({ hash: textHash({ title, body }), title, body: lf(body) });

/** Both sides hold `text`, as after a pull. */
export const seenAs = (text: Text): Seen => ({ local: stamp(text), issue: stamp(text) });

/** After a push: the text that was sent, and the text GitHub stored. */
export const pushedAs = (sent: Text, stored: Text): Seen => ({ local: stamp(sent), issue: stamp(stored) });

/** What a sync does with the title and body, taken together as one version. */
export function compare(seen: Seen, local: Text, issue: Text): Verdict {
  const mine = textHash(local);
  const theirs = textHash(issue);
  const localChanged = mine !== seen.local.hash;
  const issueChanged = theirs !== seen.issue.hash;
  if (mine === theirs) return localChanged || issueChanged ? 'record' : 'none';
  if (localChanged && issueChanged) return 'conflict';
  if (localChanged) return 'push';
  return issueChanged ? 'pull' : 'none';
}

export const conflictRefusal = (spec: Pick<Spec, 'title'>): string => `"${spec.title}" is in conflict with its issue. Resolve the conflict first (Keep mine or Take theirs).`;

/** Whether a title or body rewrite that started on `then` must be discarded: the spec is marked, or was marked since. */
export const markedSince = (latest: Spec, then: Spec): boolean => latest.theirs !== undefined || (latest.conflicts ?? 0) !== (then.conflicts ?? 0);

/** Marks the spec, or refreshes "theirs" of a marked one. The Activity log gets one line when the mark is made. */
function mark(store: Store, spec: Spec, theirs: Stamp): void {
  if (spec.theirs?.hash === theirs.hash) return;
  store.saveSpec({ ...spec, theirs, conflicts: (spec.conflicts ?? 0) + (spec.theirs ? 0 : 1) });
  if (!spec.theirs) store.log('sync', `"${spec.title}" is in conflict: it and issue #${spec.issue} were both changed. Choose Keep mine or Take theirs.`);
}

/**
 * Compares a spec that has a "last seen" with its issue: marks a conflict, or clears a mark that no longer holds, and
 * records equal texts. The caller pulls or pushes as the verdict says.
 */
export function judge(store: Store, id: string, issue: Text): Verdict {
  const spec = store.getSpec(id)!;
  const verdict = compare(spec.seen!, spec, issue);
  if (verdict === 'conflict') mark(store, spec, stamp(issue));
  else if (verdict === 'record') store.saveSpec({ ...spec, theirs: undefined, seen: { local: stamp(spec), issue: stamp(issue) } });
  else if (spec.theirs) store.saveSpec({ ...spec, theirs: undefined });
  return verdict;
}

/**
 * Marks a spec saved from an editor that held an older text (`loaded`): the typed text is the local text now, and the
 * text it was typed over counts as the base of both sides, so that the next sync does not push it unasked. False for a
 * spec without an issue or a "last seen": there is no other side.
 */
export function markOlderSave(store: Store, id: string, loaded: Text): boolean {
  const spec = store.getSpec(id);
  if (!spec?.seen || spec.issue === undefined) return false;
  if (spec.theirs) return true;
  const theirs = spec.seen.issue;
  mark(store, { ...spec, seen: seenAs(loaded) }, theirs);
  return true;
}

/** A stored version, or undefined when it is not one. */
export function readStamp(raw: unknown): Stamp | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const { hash, title, body } = raw as Record<string, unknown>;
  return typeof hash === 'string' && typeof title === 'string' && typeof body === 'string' ? { hash, title, body } : undefined;
}

/** A stored "last seen", or undefined when it is not one. */
export function readSeen(raw: unknown): Seen | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const local = readStamp((raw as Record<string, unknown>).local);
  const issue = readStamp((raw as Record<string, unknown>).issue);
  return local && issue ? { local, issue } : undefined;
}
