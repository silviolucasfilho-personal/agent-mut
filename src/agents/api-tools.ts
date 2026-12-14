// The file tools of an agent that runs through an API. Through the CLI they come from Claude Code;
// here agent-mut supplies and confines them. One duty: files inside one directory. There is no
// shell, no command execution and no network tool.

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';

export type FileTool = Anthropic.Beta.BetaTool;

export interface ToolResult {
  text: string;
  isError: boolean;
  /** Set when the call went beyond the permissions: `<tool> <path>`. */
  denied?: string;
}

/** A call that goes beyond the permissions or outside the directory. */
export class Refused extends Error {}
/** A call that is allowed but cannot work (no match, too large, not valid input). */
class ToolError extends Error {}

export const LIMITS = { lines: 2000, readBytes: 256 * 1024, fileBytes: 8 * 1024 * 1024, list: 1000, matches: 200, write: 1024 * 1024, visited: 100_000, searchFile: 1024 * 1024 };
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const SKIPPED = new Set(['.git', 'node_modules']);

/**
 * The absolute path of `rel` inside `cwd`, or Refused. All confinement is here: no empty, absolute or
 * escaping path, nothing under `.git`, the real path of the deepest existing part stays inside the
 * real `cwd`, and a write never goes through a symlink.
 */
export function resolveInside(cwd: string, rel: unknown, options: { write: boolean }): string {
  if (typeof rel !== 'string' || rel.trim() === '' || rel.includes('\0')) throw new Refused('the path is empty');
  if (isAbsolute(rel) || win32.isAbsolute(rel)) throw new Refused('absolute paths are not allowed');
  const root = realpathSync(cwd);
  const within = relative(root, resolve(root, rel));
  if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) throw new Refused('the path leaves the directory');
  const parts = within === '' ? [] : within.split(sep);
  if (parts.some((part) => part.toLowerCase() === '.git')) throw new Refused('.git is not accessible');
  // The deepest part that exists; a symlink on the way is refused for a write.
  let existing = root;
  let depth = 0;
  for (const part of parts) {
    const next = join(existing, part);
    let stat;
    try {
      stat = lstatSync(next);
    } catch {
      break;
    }
    if (stat.isSymbolicLink() && options.write) throw new Refused('a write does not go through a symlink');
    existing = next;
    depth++;
  }
  let real: string;
  try {
    real = realpathSync(existing);
  } catch {
    throw new Refused('the path cannot be resolved');
  }
  if (real !== root && !real.startsWith(root + sep)) throw new Refused('the path leaves the directory');
  // A symlink inside the directory may point at .git: check the resolved path too.
  if (relative(root, real).split(sep).some((part) => part.toLowerCase() === '.git')) throw new Refused('.git is not accessible');
  return join(real, ...parts.slice(depth));
}

/** A glob as a RegExp over `/`-separated relative paths. Without a `/` it matches at any depth. */
export function globToRegExp(pattern: string): RegExp {
  const glob = pattern.includes('/') ? pattern.replace(/^\.\//, '') : `**/${pattern}`;
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        source += '(?:.*/)?';
        i += 2;
      } else {
        source += '.*';
        i += 1;
      }
    } else if (c === '*') source += '[^/]*';
    else if (c === '?') source += '[^/]';
    else source += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

/** The regular files below `root` that match. Symlinks, `.git` and `node_modules` are skipped. */
function* walk(root: string, match: RegExp): Generator<string> {
  const stack = [''];
  let visited = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++visited > LIMITS.visited) return;
      if (SKIPPED.has(entry.name)) continue;
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile() && match.test(path)) yield path;
    }
  }
}

/** The bytes of a regular file; refuses what is too large or binary (a NUL byte in its first 8 KB). */
function readRegular(path: string, maxBytes: number): Buffer {
  if (!lstatSync(path).isFile()) throw new ToolError('it is not a regular file');
  const fd = openSync(path, constants.O_RDONLY | NO_FOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new ToolError('it is not a regular file');
    if (stat.size > maxBytes) throw new ToolError(`the file is larger than ${maxBytes} bytes`);
    const buffer = readFileSync(fd);
    if (buffer.subarray(0, 8192).includes(0)) throw new ToolError('it is a binary file and is not returned');
    return buffer;
  } finally {
    closeSync(fd);
  }
}

function writeRegular(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NO_FOLLOW, 0o644);
  try {
    if (!fstatSync(fd).isFile()) throw new ToolError('it is not a regular file');
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

type Kind = 'string' | 'integer';

interface Spec {
  description: string;
  props: Record<string, Kind>;
  write: boolean;
}

const SPECS: Record<string, Spec> = {
  read_file: {
    description: `Read a text file. path is relative to the project directory; offset is the first line to return (1 is the first); limit is the number of lines (at most ${LIMITS.lines}). At most ${LIMITS.readBytes / 1024} KB are returned.`,
    props: { path: 'string', offset: 'integer', limit: 'integer' },
    write: false,
  },
  list_files: {
    description: `List files whose path matches a glob (* ? **), relative to the project directory, at most ${LIMITS.list}. A pattern without / matches at any depth.`,
    props: { pattern: 'string' },
    write: false,
  },
  search_files: {
    description: `Find lines that contain a literal text (not a regular expression) in the files that match glob (use ** for all files), at most ${LIMITS.matches} matches.`,
    props: { text: 'string', glob: 'string' },
    write: false,
  },
  write_file: {
    description: `Create a file or replace its content. path is relative to the project directory; content is at most ${LIMITS.write / 1024 / 1024} MB.`,
    props: { path: 'string', content: 'string' },
    write: true,
  },
  edit_file: {
    description: 'Replace old_text by new_text in a file. It fails unless old_text occurs exactly once.',
    props: { path: 'string', old_text: 'string', new_text: 'string' },
    write: true,
  },
};

/** The error of an input that does not fit the schema, or undefined. */
function invalid(spec: Spec, input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return 'the input must be an object';
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!(key in spec.props)) return `unknown property "${key}"`;
  for (const [key, kind] of Object.entries(spec.props)) {
    const value = record[key];
    if (kind === 'string' ? typeof value !== 'string' : !Number.isInteger(value)) return `"${key}" must be ${kind === 'string' ? 'a string' : 'an integer'}`;
  }
  return undefined;
}

export interface FileTools {
  tools: FileTool[];
  /** Runs one call; it never throws. A refused call has `denied` set. */
  execute(name: string, input: unknown): ToolResult;
}

/** The tools for `permission`, and the function that runs them inside `cwd`. With `read` the writing tools are not offered and a call of one is refused. */
export function createFileTools(cwd: string, permission: 'read' | 'edit'): FileTools {
  const allowed = Object.entries(SPECS).filter(([, spec]) => !spec.write || permission === 'edit');
  const tools: FileTool[] = allowed.map(([name, spec]) => ({
    name,
    description: spec.description,
    strict: true,
    input_schema: {
      type: 'object',
      properties: Object.fromEntries(Object.entries(spec.props).map(([key, type]) => [key, { type }])),
      required: Object.keys(spec.props),
      additionalProperties: false,
    },
  }));

  const run = (name: string, input: Record<string, any>): string => {
    switch (name) {
      case 'read_file': {
        const buffer = readRegular(resolveInside(cwd, input.path, { write: false }), LIMITS.fileBytes);
        const start = Math.max(1, input.offset);
        const count = input.limit < 1 || input.limit > LIMITS.lines ? LIMITS.lines : input.limit;
        const lines = buffer.toString('utf8').split('\n');
        const chosen = lines.slice(start - 1, start - 1 + count);
        let text = chosen.join('\n');
        let note = start - 1 + count < lines.length ? `\n[more lines follow: ${lines.length} in total]` : '';
        if (Buffer.byteLength(text) > LIMITS.readBytes) {
          text = Buffer.from(text).subarray(0, LIMITS.readBytes).toString('utf8');
          note = `\n[cut at ${LIMITS.readBytes / 1024} KB; read on with a larger offset]`;
        }
        return text + note;
      }
      case 'list_files': {
        const found: string[] = [];
        for (const path of walk(realpathSync(cwd), globToRegExp(input.pattern))) {
          found.push(path);
          if (found.length >= LIMITS.list) break;
        }
        return found.length > 0 ? found.join('\n') : 'no files match';
      }
      case 'search_files': {
        if (input.text === '') throw new ToolError('text is empty');
        const found: string[] = [];
        const root = realpathSync(cwd);
        search: for (const path of walk(root, globToRegExp(input.glob || '**'))) {
          let lines: string[];
          try {
            lines = readRegular(join(root, path), LIMITS.searchFile).toString('utf8').split('\n');
          } catch {
            continue;
          }
          for (let i = 0; i < lines.length; i++) {
            if (!lines[i]!.includes(input.text)) continue;
            found.push(`${path}:${i + 1}: ${lines[i]!.slice(0, 300)}`);
            if (found.length >= LIMITS.matches) break search;
          }
        }
        return found.length > 0 ? found.join('\n') : 'no matches';
      }
      case 'write_file': {
        if (Buffer.byteLength(input.content) > LIMITS.write) throw new ToolError(`content is larger than ${LIMITS.write} bytes`);
        writeRegular(resolveInside(cwd, input.path, { write: true }), input.content);
        return `wrote ${input.path}`;
      }
      default: {
        // edit_file
        const path = resolveInside(cwd, input.path, { write: true });
        if (input.old_text === '') throw new ToolError('old_text is empty');
        const content = readRegular(path, LIMITS.fileBytes).toString('utf8');
        const parts = content.split(input.old_text);
        if (parts.length !== 2) throw new ToolError(`old_text occurs ${parts.length - 1} times; it must occur exactly once`);
        writeRegular(path, parts[0] + input.new_text + parts[1]);
        return `edited ${input.path}`;
      }
    }
  };

  return {
    tools,
    execute(name, input) {
      const spec = SPECS[name];
      const shown = typeof (input as { path?: unknown } | null)?.path === 'string' ? ` ${(input as { path: string }).path}` : '';
      if (!spec) return { text: `unknown tool ${name}`, isError: true, denied: `${name}${shown}`.trim() };
      if (spec.write && permission !== 'edit') return { text: `${name} is not allowed: this agent can only read`, isError: true, denied: `${name}${shown}`.trim() };
      const problem = invalid(spec, input);
      if (problem) return { text: `invalid input: ${problem}`, isError: true };
      try {
        return { text: run(name, input as Record<string, any>), isError: false };
      } catch (error) {
        if (error instanceof Refused) return { text: `refused: ${error.message}`, isError: true, denied: `${name}${shown}`.trim() };
        if (error instanceof ToolError) return { text: `failed: ${error.message}`, isError: true };
        return { text: `failed: ${(error as NodeJS.ErrnoException).code ?? 'the file could not be used'}`, isError: true };
      }
    },
  };
}
