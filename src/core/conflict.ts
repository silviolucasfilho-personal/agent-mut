// Conflicts between a spec and its issue. A sync compares both with what was last seen of each, so that an edit on one
// side never overwrites an edit on the other: when both changed and differ, the spec is marked "conflict" (`theirs` is
// set) and no title or body is written until a person chooses a side or the two no longer conflict.

import { createHash } from 'node:crypto';
import { BLOCK_FIELDS } from '../github/block-merge.ts';
import type { BlockField } from '../github/block-merge.ts';
import { readBlockFields } from '../github/spec-block.ts';
import type { BlockFields } from '../github/spec-block.ts';
import { stripLocalPaths } from './local-paths.ts';
import type { Spec, Store } from './store.ts';

export interface Text {
  title: string;
  body: string;
}

/** A version of a title and body: the hash that is compared, and the text. */
export interface Stamp extends Text {
  hash: string;
}

/** The mark "conflict": the issue's text and, when block fields changed on both sides, which ones and the issue's values. */
export interface Mark extends Stamp {
  fields?: BlockField[];
  block?: BlockFields;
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

/** The hash of a text as it is written: for two texts of this machine, where a changed path is an edit. */
export const rawTextHash = ({ title, body }: Text): string => createHash('sha256').update(JSON.stringify([lf(title), lf(body)])).digest('hex');

/** The hash of a text as GitHub gets it: what is compared with an issue, whose text holds no local path. */
export const textHash = ({ title, body }: Text): string => rawTextHash({ title: stripLocalPaths(lf(title)), body: stripLocalPaths(lf(body)) });

/**
 * Whether a text is the one of a stored version. A hash stored before local paths were replaced is of the unreplaced
 * text; and an issue that held full paths then may hold the replaced ones now.
 */
export const sameAsStamp = (text: Text, seen: Stamp): boolean => textHash(text) === seen.hash || rawTextHash(text) === seen.hash || textHash(text) === textHash(seen);

export const stamp = ({ title, body }: Text): Stamp => ({ hash: textHash({ title, body }), title, body: lf(body) });

/** Both sides hold `text`, as after a pull. */
export const seenAs = (text: Text): Seen => ({ local: stamp(text), issue: stamp(text) });

/** After a push: the text that was sent, and the text GitHub stored. */
export const pushedAs = (sent: Text, stored: Text): Seen => ({ local: stamp(sent), issue: stamp(stored) });

/**
 * The issue's title and body as a pull takes them over `local`, and what is then seen: a field that differs only by the
 * replaced paths stays as it is here.
 */
export function pulledOver(local: Text, issue: Text): Text & { seen: Seen } {
  const field = (mine: string, theirs: string): string => (stripLocalPaths(lf(mine)) === stripLocalPaths(lf(theirs)) ? mine : theirs);
  const text = { title: field(local.title, issue.title), body: field(local.body, issue.body) };
  return { ...text, seen: pushedAs(text, issue) };
}

/** What a sync does with the title and body, taken together as one version. */
export function compare(seen: Seen, local: Text, issue: Text): Verdict {
  const mine = textHash(local);
  const theirs = textHash(issue);
  const localChanged = !sameAsStamp(local, seen.local);
  const issueChanged = !sameAsStamp(issue, seen.issue);
  if (mine === theirs) return localChanged || issueChanged ? 'record' : 'none';
  if (localChanged && issueChanged) return 'conflict';
  if (localChanged) return 'push';
  return issueChanged ? 'pull' : 'none';
}

export const conflictRefusal = (spec: Pick<Spec, 'title'>): string => `"${spec.title}" is in conflict with its issue. Resolve the conflict first (Keep mine or Take theirs).`;

/** Whether a title or body rewrite that started on `then` must be discarded: the spec is marked, or was marked since. */
export const markedSince = (latest: Spec, then: Spec): boolean => latest.theirs !== undefined || (latest.conflicts ?? 0) !== (then.conflicts ?? 0);

const sameMark = (a: Mark | undefined, b: Mark): boolean => a !== undefined && JSON.stringify([a.hash, a.fields, a.block]) === JSON.stringify([b.hash, b.fields, b.block]);

/** Marks the spec, or refreshes "theirs" of a marked one. The Activity log gets one line when the mark is made. */
export function mark(store: Store, spec: Spec, theirs: Mark): void {
  if (sameMark(spec.theirs, theirs)) return;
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
  // A conflict of block fields is not the text's to clear.
  const block = spec.theirs?.fields ? { fields: spec.theirs.fields, block: spec.theirs.block } : undefined;
  const theirs = block ? { ...stamp(issue), ...block } : undefined;
  if (verdict === 'conflict') mark(store, spec, { ...stamp(issue), ...block });
  else if (verdict === 'record') store.saveSpec({ ...spec, theirs, seen: { local: stamp(spec), issue: stamp(issue) } });
  else if (spec.theirs && !(theirs && sameMark(spec.theirs, theirs))) store.saveSpec({ ...spec, theirs });
  // Unchanged, with a hash from before local paths were replaced: only the copy here is brought up to date.
  else if (verdict === 'none' && (spec.seen!.local.hash !== textHash(spec) || spec.seen!.issue.hash !== textHash(issue))) {
    const current = { local: stamp(spec), issue: stamp(issue) };
    if (current.local.hash !== spec.seen!.local.hash || current.issue.hash !== spec.seen!.issue.hash) store.saveSpec({ ...spec, seen: current });
  }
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
  if (spec.theirs) {
    // A mark for block fields only says nothing about the text: the typed text still counts as typed over what was
    // loaded, so that neither choice writes it over a newer text of the issue unasked.
    const fieldsOnly = spec.theirs.fields !== undefined && spec.theirs.hash === spec.seen.issue.hash;
    if (fieldsOnly) store.saveSpec({ ...spec, seen: seenAs(loaded) });
    return true;
  }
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

/** A stored mark, or undefined when it is not one. */
export function readMark(raw: unknown): Mark | undefined {
  const found = readStamp(raw);
  if (!found) return undefined;
  const { fields, block } = raw as Record<string, unknown>;
  const names = Array.isArray(fields) ? BLOCK_FIELDS.filter((field) => fields.includes(field)) : [];
  return names.length > 0 ? { ...found, fields: names, block: readBlockFields(block) ?? {} } : found;
}

/** A stored "last seen", or undefined when it is not one. */
export function readSeen(raw: unknown): Seen | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const local = readStamp((raw as Record<string, unknown>).local);
  const issue = readStamp((raw as Record<string, unknown>).issue);
  return local && issue ? { local, issue } : undefined;
}
