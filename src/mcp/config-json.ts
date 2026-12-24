// Edits one member of one object of a JSON file in place, so that every other byte stays as it is. The text is checked
// with `JSON.parse` first; the positions are then found in the text, and only the span of the member and its
// separators change.

import type { Edit } from './harnesses.ts';

interface Member {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
}

/** An object of the text: the positions of its braces and its members. */
interface Span {
  open: number;
  close: number;
  members: Member[];
}

const skipSpace = (text: string, i: number): number => {
  while (/[ \t\r\n]/.test(text[i] ?? '')) i++;
  return i;
};

/** The position after the string that starts at `i`. */
const skipString = (text: string, i: number): number => {
  for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++;
  return i + 1;
};

/** The position after the value that starts at `i`, in text that is valid JSON. */
function skipValue(text: string, i: number): number {
  let depth = 0;
  do {
    const c = text[i]!;
    if (c === '"') i = skipString(text, i);
    else if (c === '{' || c === '[') (depth++, i++);
    else if (c === '}' || c === ']') (depth--, i++);
    else if (depth > 0) i++;
    else while (i < text.length && !/[,}\] \t\r\n]/.test(text[i]!)) i++;
  } while (depth > 0);
  return i;
}

function objectAt(text: string, open: number): Span {
  const members: Member[] = [];
  let i = skipSpace(text, open + 1);
  while (text[i] !== '}') {
    const keyStart = i;
    const keyEnd = skipString(text, i);
    const valueStart = skipSpace(text, skipSpace(text, keyEnd) + 1);
    const valueEnd = skipValue(text, valueStart);
    members.push({ key: JSON.parse(text.slice(keyStart, keyEnd)) as string, keyStart, valueStart, valueEnd });
    i = skipSpace(text, valueEnd);
    if (text[i] === ',') i = skipSpace(text, i + 1);
  }
  return { open, close: i, members };
}

const splice = (text: string, from: number, to: number, insert: string): string => text.slice(0, from) + insert + text.slice(to);

/** The whitespace that starts the line of position `i`. */
const indentOf = (text: string, i: number): string => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', i) + 1))![0];

/** How a value is written inside `span`: on several lines when the object is, or when it is empty. */
function styleOf(text: string, span: Span): { multiline: boolean; render: (value: unknown, indent: string) => string } {
  const unit = /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const multiline = span.members.length === 0 || text.slice(span.open, span.close).includes('\n');
  return { multiline, render: (value, indent) => (multiline ? JSON.stringify(value, null, unit).replaceAll('\n', newline + indent) : JSON.stringify(value)) };
}

/** `text` with the member `key: value` added at the end of the object `span`. */
function addMember(text: string, span: Span, key: string, value: unknown): string {
  const { multiline, render } = styleOf(text, span);
  const unit = /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const base = indentOf(text, span.open);
  const last = span.members.at(-1);
  const ownLine = last && text.slice(text.lastIndexOf('\n', last.keyStart) + 1, last.keyStart).trim() === '';
  const indent = ownLine ? indentOf(text, last!.keyStart) : base + unit;
  const member = `${JSON.stringify(key)}: ${render(value, indent)}`;
  if (last) return splice(text, last.valueEnd, last.valueEnd, `,${multiline ? newline + indent : ' '}${member}`);
  return splice(text, span.open + 1, span.close, `${newline}${indent}${member}${newline}${base}`);
}

function removeMember(text: string, span: Span, index: number): string {
  const { members } = span;
  if (members.length === 1) return splice(text, span.open + 1, span.close, '');
  if (index === 0) return splice(text, members[0]!.keyStart, members[1]!.keyStart, '');
  return splice(text, members[index - 1]!.valueEnd, members[index]!.valueEnd, '');
}

/** The index of the only member `key`, -1 without one, or undefined when there are several. */
function only(span: Span, key: string): number | undefined {
  const found = span.members.flatMap((member, i) => (member.key === key ? [i] : []));
  return found.length > 1 ? undefined : (found[0] ?? -1);
}

/** Adds or replaces `root[mapKey][name]` with `value`; removes it when `value` is left out. */
export function editJson(text: string | undefined, mapKey: string, name: string, value: object | undefined): Edit {
  const blank = text === undefined || text.trim() === '';
  if (blank && value === undefined) return { text: text ?? '', change: 'none' };
  const source = blank ? '{}\n' : text;
  let root: unknown;
  try {
    root = JSON.parse(source);
  } catch {
    // The error of the parser quotes the file, which may hold secrets: it is left out.
    return { refusal: 'it is not valid JSON (comments are not supported)' };
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) return { refusal: 'its top level is not an object' };
  const top = objectAt(source, skipSpace(source, 0));
  const mapIndex = only(top, mapKey);
  if (mapIndex === undefined) return { refusal: `"${mapKey}" is there more than once` };
  const mapMember = top.members[mapIndex];
  if (!mapMember) {
    if (value === undefined) return { text: source, change: 'none' };
    return { text: addMember(source, top, mapKey, { [name]: value }), change: 'add', entry: JSON.stringify({ [name]: value }, null, 2) };
  }
  if (source[mapMember.valueStart] !== '{') return { refusal: `"${mapKey}" is not an object` };
  const map = objectAt(source, mapMember.valueStart);
  const index = only(map, name);
  if (index === undefined) return { refusal: `"${mapKey}" has "${name}" more than once` };
  const member = map.members[index];
  if (value === undefined) {
    if (!member) return { text: source, change: 'none' };
    return { text: removeMember(source, map, index), change: 'remove', entry: `"${name}": ${source.slice(member.valueStart, member.valueEnd)}` };
  }
  const entry = JSON.stringify({ [name]: value }, null, 2);
  if (!member) return { text: addMember(source, map, name, value), change: 'add', entry };
  const written = styleOf(source, map).render(value, indentOf(source, member.keyStart));
  return { text: splice(source, member.valueStart, member.valueEnd, written), change: 'replace', entry };
}
