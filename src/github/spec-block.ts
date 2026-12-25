// The hidden block of a spec's issue: an HTML comment at the end of the body that holds what is not the spec's text,
// as versioned JSON.
//
//   <text>
//
//   <!-- agent-mut:spec
//   {"version":1,"humanNeeded":null,"questions":null,"dependencies":[12],"completedAt":null}
//   -->
//
// A block has no blank lines, and every `>` of its JSON is written as `\u003e`, so that `-->` cannot occur inside.
// Pure functions: nothing here reads or writes a file or GitHub.

import { encodeJson } from '../core/local-paths.ts';
import { readStoredQuestions } from '../core/questions.ts';
import type { HumanQuestions } from '../core/questions.ts';

export const BLOCK_MARKER = '<!-- agent-mut:spec';
export const BLOCK_VERSION = 1;

/** What the block carries; a field that is left out is empty. */
export interface BlockFields {
  humanNeeded?: string;
  questions?: HumanQuestions;
  /** Issue numbers. */
  dependencies?: number[];
  /** ISO 8601 UTC. */
  completedAt?: string;
}

/** The block of a body. A damaged one (also an unknown version) keeps its content as it was, to be put back. */
export type Block = { state: 'absent' } | { state: 'valid'; fields: BlockFields } | { state: 'damaged'; raw: string };

const MARKER_LINE = /^<!-- agent-mut:spec(?=[ \t]|-->|$)/;
const LIST_ITEM = /^( *)(?:[-*+]|\d{1,9}[.)]) +/;
const QUOTE = /^(?: {0,3}> ?)+/;

interface Line {
  /** Where the line starts in the body. */
  start: number;
  /** Without its line end. */
  text: string;
}

/** A fence that opens a code block, and the blockquote depth and list item column it is inside of. */
interface Opener {
  fence: string;
  quote: number;
  column: number;
}

function linesOf(body: string): Line[] {
  let start = 0;
  return body.split('\n').map((raw) => {
    const line = { start, text: raw.replace(/\r$/, '') };
    start += raw.length + 1;
    return line;
  });
}

/** The content column of the list item that holds line `at`, indented by `indent`; 0 when none does. */
function listColumn(lines: Line[], at: number, indent: number): number {
  for (let i = at - 1; i >= 0; i--) {
    const text = lines[i]!.text;
    if (text.trim() === '') continue;
    const item = LIST_ITEM.exec(text);
    if (item && item[0].length <= indent) return item[0].length;
    if (item ? item[1] === '' : !text.startsWith(' ')) return 0;
  }
  return 0;
}

function openerAt(lines: Line[], at: number): Opener | undefined {
  let rest = lines[at]!.text;
  const quoted = QUOTE.exec(rest)?.[0] ?? '';
  const quote = quoted.split('>').length - 1;
  rest = rest.slice(quoted.length);
  const item = LIST_ITEM.exec(rest);
  const indent = rest.length - rest.trimStart().length;
  const column = item ? item[0].length : quote === 0 && indent > 0 ? listColumn(lines, at, indent) : 0;
  const fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(rest.slice(column))?.[1];
  return fence ? { fence, quote, column } : undefined;
}

/** The line without the containers of the fence; undefined when the line is outside them, which ends the fence. */
function inside(text: string, { quote, column }: Opener): string | undefined {
  if (quote > 0) {
    const prefix = new RegExp(`^(?: {0,3}> ?){${quote}}`).exec(text);
    if (!prefix) return undefined;
    text = text.slice(prefix[0].length);
  }
  if (column === 0 || text.trim() === '') return text;
  return text.length - text.trimStart().length < column ? undefined : text.slice(column);
}

function closes(content: string, fence: string): boolean {
  const found = /^ {0,3}(`+|~+)[ \t]*$/.exec(content)?.[1];
  return found !== undefined && found[0] === fence[0] && found.length >= fence.length;
}

/**
 * Which lines are in fenced code, and the first fence outside a list item or blockquote that is never closed. Such a
 * fence does not count as one, so that it cannot swallow the block appended after it.
 */
function scanFences(lines: Line[]): { fenced: boolean[]; open?: string } {
  const fenced = lines.map(() => false);
  let open: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const opener = openerAt(lines, i);
    if (!opener) continue;
    let end: number | undefined;
    for (let j = i + 1; j < lines.length && end === undefined; j++) {
      const content = inside(lines[j]!.text, opener);
      if (content === undefined) end = j - 1;
      else if (closes(content, opener.fence)) end = j;
    }
    if (end === undefined) {
      if (opener.quote === 0 && opener.column === 0) {
        open ??= opener.fence;
        continue;
      }
      end = lines.length - 1;
    }
    fenced.fill(true, i, end + 1);
    i = end;
  }
  return { fenced, open };
}

/**
 * The last marked comment that starts a line outside fenced code. It ends at the first `-->` before the first blank
 * line; without one it is not closed, and ends before that blank line or at the end of the body.
 */
function findBlock(body: string): { start: number; end: number; closed: boolean } | undefined {
  const lines = linesOf(body);
  const { fenced } = scanFences(lines);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (fenced[i] || !MARKER_LINE.test(lines[i]!.text)) continue;
    let last = i;
    while (last + 1 < lines.length && lines[last + 1]!.text.trim() !== '') last++;
    const start = lines[i]!.start;
    const stop = lines[last]!.start + lines[last]!.text.length;
    const arrow = body.indexOf('-->', start + BLOCK_MARKER.length);
    const closed = arrow >= 0 && arrow + 3 <= stop;
    return { start, end: closed ? arrow + 3 : stop, closed };
  }
  return undefined;
}

const toLf = (text: string): string => text.replace(/\r\n/g, '\n');

/** The text before a block, without the blank line that separates them. */
const withoutSeparator = (before: string): string => toLf(before).replace(/\n{1,2}$/, '');

/** The fields and the recorded closing fence of a closed block; undefined when it is damaged or of another version. */
function parseBlock(raw: string): { fields: BlockFields; fence?: string } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw.slice(BLOCK_MARKER.length, -3));
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object') return undefined;
  const { version, fence } = value as Record<string, unknown>;
  if (version !== BLOCK_VERSION) return undefined;
  const fields = readBlockFields(value);
  return fields && { fields, ...(typeof fence === 'string' ? { fence } : {}) };
}

/** Block fields from untrusted input, where `null` means "not set"; undefined when a field is not what it should be. */
export function readBlockFields(value: unknown): BlockFields | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const { humanNeeded, questions, dependencies, completedAt } = value as Record<string, unknown>;
  const optionalText = (field: unknown): boolean => field === undefined || field === null || typeof field === 'string';
  if (!optionalText(humanNeeded) || !optionalText(completedAt)) return undefined;
  const asked = readStoredQuestions(questions);
  if (questions !== undefined && questions !== null && !asked) return undefined;
  if (dependencies !== undefined && dependencies !== null && !(Array.isArray(dependencies) && dependencies.every((n) => Number.isInteger(n) && n > 0))) return undefined;
  return {
    ...(typeof humanNeeded === 'string' ? { humanNeeded } : {}),
    ...(asked ? { questions: asked } : {}),
    ...(Array.isArray(dependencies) && dependencies.length > 0 ? { dependencies: dependencies as number[] } : {}),
    ...(typeof completedAt === 'string' ? { completedAt } : {}),
  };
}

/** Splits an issue body into the spec text, with LF line ends, and its block. */
export function splitIssueBody(body: string): { text: string; block: Block } {
  const found = findBlock(body);
  if (!found) return { text: toLf(body), block: { state: 'absent' } };
  const raw = body.slice(found.start, found.end);
  const parsed = found.closed ? parseBlock(raw) : undefined;
  let head = withoutSeparator(body.slice(0, found.start));
  // Text typed after the block stays text.
  const tail = toLf(body.slice(found.end)).replace(/^(?:[ \t]*\n)+/, '');
  const after = tail.trim() === '' ? '' : tail;
  // The closing fence that the join added goes again.
  if (parsed?.fence && !after && head.endsWith(`\n${parsed.fence}`)) head = head.slice(0, -(parsed.fence.length + 1));
  const text = head && after ? `${head}\n\n${after}` : head || after;
  return { text, block: parsed ? { state: 'valid', fields: parsed.fields } : { state: 'damaged', raw } };
}

/** Appends a block to the text, first closing a fence that the text leaves open, so that GitHub does not show the block. */
function append(text: string, block: (fence: string | undefined) => string): string {
  const lf = toLf(text);
  const { open } = scanFences(linesOf(lf));
  const closed = open ? `${lf}\n${open}` : lf;
  return closed ? `${closed}\n\n${block(open)}` : block(open);
}

/**
 * The issue body of a text and its block fields. `onIssue`: the issue has a block already, which is then written even
 * when every field is empty, so that a removal reaches other machines. Otherwise empty fields add no block.
 */
export function joinIssueBody(text: string, fields: BlockFields, onIssue: boolean): string {
  const { humanNeeded, questions, dependencies, completedAt } = fields;
  if (!onIssue && !humanNeeded && !questions && !dependencies?.length && !completedAt) return toLf(text);
  return append(text, (fence) => {
    const value = {
      version: BLOCK_VERSION,
      humanNeeded: humanNeeded ?? null,
      questions: questions ?? null,
      dependencies: dependencies ?? [],
      completedAt: completedAt ?? null,
      ...(fence ? { fence } : {}),
    };
    return `${BLOCK_MARKER}\n${encodeJson(value).replaceAll('>', '\\u003e')}\n-->`;
  });
}

/** The issue body of a text and a damaged block, whose content is put back as it was. */
export const joinDamagedBody = (text: string, raw: string): string => append(text, () => raw);

/** The text of an editor or an agent without a marked comment at its very end, closed or not. */
export function dropTrailingBlock(text: string): string {
  let kept = text;
  for (let found = findBlock(kept); found && kept.slice(found.end).trim() === ''; found = findBlock(kept)) {
    kept = withoutSeparator(kept.slice(0, found.start));
  }
  return kept;
}
