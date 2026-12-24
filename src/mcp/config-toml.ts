// Adds, replaces or removes one table of a TOML file, and leaves every other line as it is. This is not a TOML parser:
// it splits the text into statements (table headers, key and value, comment, blank line), following strings, comments
// and brackets so that only real headers count, and refuses what it cannot follow.

import type { Edit } from './harnesses.ts';

interface Statement {
  kind: 'header' | 'value' | 'comment' | 'blank';
  /** The position of its first character and the one after its line ending. */
  start: number;
  end: number;
  /** The key of a header or of a value. */
  key: string[];
  /** Set on a header of an array of tables, `[[x]]`. */
  array?: boolean;
}

class Refusal extends Error {}

/** The position after the string that starts at `i`: basic or literal, on one line or several. */
function skipString(text: string, i: number): number {
  const quote = text[i]!;
  const long = text.startsWith(quote.repeat(3), i);
  const close = quote.repeat(long ? 3 : 1);
  for (i += close.length; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') i++;
    else if (text.startsWith(close, i)) {
      // A long string may end with up to two quotes of its own.
      while (long && text[i + 3] === quote) i++;
      return i + close.length;
    } else if (!long && text[i] === '\n') break;
  }
  throw new Refusal('a string is not closed');
}

const skipBlanks = (text: string, i: number): number => {
  while (text[i] === ' ' || text[i] === '\t' || text[i] === '\r') i++;
  return i;
};

const lineEnd = (text: string, i: number): number => {
  const found = text.indexOf('\n', i);
  return found < 0 ? text.length : found;
};

/** A dotted key at `i`: its parts and the position after it. */
function keyAt(text: string, i: number): { key: string[]; next: number } {
  const key: string[] = [];
  for (;;) {
    i = skipBlanks(text, i);
    if (text[i] === '"' || text[i] === "'") {
      const end = skipString(text, i);
      try {
        key.push(text[i] === '"' ? (JSON.parse(text.slice(i, end)) as string) : text.slice(i + 1, end - 1));
      } catch {
        throw new Refusal('a quoted key cannot be read');
      }
      i = end;
    } else {
      const bare = /[A-Za-z0-9_-]+/y;
      bare.lastIndex = i;
      const found = bare.exec(text)?.[0];
      if (!found) throw new Refusal('a line is neither a table, a key with a value nor a comment');
      key.push(found);
      i += found.length;
    }
    i = skipBlanks(text, i);
    if (text[i] !== '.') return { key, next: i };
    i++;
  }
}

/** The position of the line ending (or the end of the text) after the value that starts at `i`. */
function skipValue(text: string, i: number): number {
  let depth = 0;
  let empty = true;
  while (i < text.length && (depth > 0 || text[i] !== '\n')) {
    const c = text[i]!;
    if (c === '#') {
      i = lineEnd(text, i);
      continue;
    }
    if (!/\s/.test(c)) empty = false;
    if (c === '"' || c === "'") i = skipString(text, i);
    else {
      if (c === '[' || c === '{') depth++;
      if ((c === ']' || c === '}') && --depth < 0) throw new Refusal('a bracket is closed that was not opened');
      i++;
    }
  }
  if (depth > 0 || empty) throw new Refusal('a value is not complete');
  return i;
}

function statementsOf(text: string): Statement[] {
  const statements: Statement[] = [];
  let start = 0;
  while (start < text.length) {
    let i = skipBlanks(text, start);
    let statement: Pick<Statement, 'kind' | 'key' | 'array'>;
    if (i >= text.length || text[i] === '\n') statement = { kind: 'blank', key: [] };
    else if (text[i] === '#') {
      statement = { kind: 'comment', key: [] };
      i = lineEnd(text, i);
    } else if (text[i] === '[') {
      const array = text[i + 1] === '[';
      const { key, next } = keyAt(text, i + (array ? 2 : 1));
      const close = array ? ']]' : ']';
      if (!text.startsWith(close, next)) throw new Refusal('a table header is not closed');
      i = skipBlanks(text, next + close.length);
      if (i < text.length && text[i] !== '\n' && text[i] !== '#') throw new Refusal('a table header is followed by text');
      i = lineEnd(text, i);
      statement = { kind: 'header', key, array };
    } else {
      const { key, next } = keyAt(text, i);
      if (text[next] !== '=') throw new Refusal('a key has no value');
      i = skipValue(text, next + 1);
      statement = { kind: 'value', key };
    }
    const end = Math.min(i + 1, text.length);
    statements.push({ ...statement, start, end });
    start = end;
  }
  return statements;
}

const startsWith = (key: string[], prefix: string[]): boolean => prefix.every((part, i) => key[i] === part);

/**
 * The statements of the table `path` and of its sub-tables: each from its header to its last value, so that the
 * comments and blank lines before the next header stay. `main` is the table itself.
 */
function sectionsOf(statements: Statement[], path: string[]): Array<{ from: number; to: number; main: boolean }> {
  const sections: Array<{ from: number; to: number; main: boolean }> = [];
  let table: string[] = [];
  let open: (typeof sections)[number] | undefined;
  statements.forEach((statement, i) => {
    if (statement.kind === 'header') {
      table = statement.key;
      open = undefined;
      // `[[mcp_servers]]`, or the table itself written as an array, leaves no place for the table.
      if (statement.array && table.length <= path.length && startsWith(path, table)) throw new Refusal(`${table.join('.')} is an array of tables`);
      if (!startsWith(table, path)) return;
      const main = table.length === path.length;
      if (main && sections.some((section) => section.main)) throw new Refusal(`[${path.join('.')}] is there more than once`);
      open = { from: i, to: i, main };
      sections.push(open);
    } else if (statement.kind === 'value') {
      if (open) {
        open.to = i;
        return;
      }
      const full = [...table, ...statement.key];
      // Dotted keys or an inline table outside the table's own header: adding the header would define it twice.
      const inline = full.length < path.length && startsWith(path, full);
      if (inline || startsWith(full, path)) throw new Refusal(`${full.join('.')} is set with an inline table or dotted keys`);
    }
  });
  return sections;
}

/** The strings of a value, comments left out. Throws on an escape that cannot be read. */
function stringsOf(value: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < value.length; ) {
    const c = value[i]!;
    if (c === '#') i = lineEnd(value, i);
    else if (c === '"' || c === "'") {
      const end = skipString(value, i);
      const quotes = value.startsWith(c.repeat(3), i) ? 3 : 1;
      found.push(c === "'" ? value.slice(i + quotes, end - quotes) : (JSON.parse(value.slice(i, end)) as string));
      i = end;
    } else i++;
  }
  return found;
}

/** `command` and `args` of the table `path`; undefined without a command that can be read. */
export function readToml(text: string, path: string[]): { command: string; args: string[] } | undefined {
  try {
    const statements = statementsOf(text);
    const main = sectionsOf(statements, path).find((section) => section.main);
    if (!main) return undefined;
    const values = new Map<string, string[]>();
    for (const { kind, key, start, end } of statements.slice(main.from, main.to + 1)) {
      const source = text.slice(start, end);
      if (kind === 'value' && key.length === 1) values.set(key[0]!, stringsOf(source.slice(source.indexOf('=') + 1)));
    }
    const command = values.get('command')?.[0];
    return command === undefined ? undefined : { command, args: values.get('args') ?? [] };
  } catch {
    return undefined;
  }
}

/** A TOML basic string: as JSON writes it, and DEL escaped as TOML asks. */
const quoted = (value: string): string => JSON.stringify(value).replaceAll('\u007f', '\\u007F');

/** Adds or replaces the table `path` with `command` and `args`; removes it and its sub-tables when `entry` is left out. */
export function editToml(text: string | undefined, path: string[], entry: { command: string; args: string[] } | undefined): Edit {
  const source = text ?? '';
  try {
    const statements = statementsOf(source);
    const sections = sectionsOf(statements, path);
    const textOf = (from: number, to: number): string => source.slice(statements[from]!.start, statements[to]!.end);
    if (!entry) {
      if (sections.length === 0) return { text: source, change: 'none' };
      const dropped = new Set<number>();
      for (const { from, to } of [...sections].reverse()) {
        for (let i = from; i <= to; i++) dropped.add(i);
        let after = to + 1;
        while (dropped.has(after)) after++;
        // The blank line that set the table apart goes with it.
        if (statements[from - 1]?.kind === 'blank' && (!statements[after] || statements[after]!.kind === 'blank')) dropped.add(from - 1);
      }
      const rest = statements.filter((_, i) => !dropped.has(i)).map((s) => source.slice(s.start, s.end)).join('');
      return { text: rest, change: 'remove', entry: sections.map((s) => textOf(s.from, s.to).trimEnd()).join('\n') };
    }
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const lines = [`[${path.join('.')}]`, `command = ${quoted(entry.command)}`, `args = [${entry.args.map(quoted).join(', ')}]`];
    const block = lines.map((line) => line + newline).join('');
    const main = sections.find((section) => section.main);
    if (main) {
      const replaced = source.slice(0, statements[main.from]!.start) + block + source.slice(statements[main.to]!.end);
      return { text: replaced, change: 'replace', entry: lines.join('\n') };
    }
    const before = source === '' ? '' : `${source}${source.endsWith('\n') ? '' : newline}${newline}`;
    return { text: before + block, change: 'add', entry: lines.join('\n') };
  } catch (error) {
    if (error instanceof Refusal) return { refusal: `its TOML cannot be edited safely: ${error.message}` };
    throw error;
  }
}
