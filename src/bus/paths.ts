// The paths of a file lease: repository-relative paths and globs (`*`, `**`, `?`), whether two of them can name the same
// file, and the `## Files` section of a plan that lists them.

import { PlainRefusal } from '../core/refusal.ts';

/** An entry as a lease keeps it: `./` and empty parts dropped, a trailing `/` is the whole directory. Throws for a path outside the repository. */
export function repoPath(entry: string): string {
  const text = entry.trim();
  if (/^([/~\\]|[A-Za-z]:)/.test(text) || text.split(/[/\\]/).includes('..')) throw new PlainRefusal(`"${entry}" is not a path inside the repository: it must be relative and without "..".`);
  const parts = text.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || /[\r\n]/.test(text)) throw new PlainRefusal(`"${entry}" is not a path or glob of the repository.`);
  return [...parts, ...(text.endsWith('/') ? ['**'] : [])].join('/');
}

/** Whether two parts of a path, each with `*` and `?`, can be the same name. */
function samePart(a: string, b: string): boolean {
  const failed = new Set<number>();
  const from = (i: number, j: number): boolean => {
    if (i === a.length && j === b.length) return true;
    const key = i * (b.length + 1) + j;
    if (failed.has(key)) return false;
    let found: boolean;
    if (a[i] === '*') found = from(i + 1, j) || (j < b.length && from(i, j + 1));
    else if (b[j] === '*') found = from(i, j + 1) || (i < a.length && from(i + 1, j));
    else found = i < a.length && j < b.length && (a[i] === '?' || b[j] === '?' || a[i] === b[j]) && from(i + 1, j + 1);
    if (!found) failed.add(key);
    return found;
  };
  return from(0, 0);
}

/** Whether a path without wildcards may be a directory that holds what the other entry names. */
function mayHold(directory: string[], other: string[]): boolean {
  return !directory.some((part) => /[*?]/.test(part)) && other.length > directory.length && directory.every((part, i) => samePart(part, other[i]!));
}

/**
 * Whether two entries (as `repoPath` gives them) can name the same file. It answers yes when it cannot prove that they
 * do not: for `**` inside a part (`a**`), and for a path without wildcards that may be a directory of the other.
 */
export function globsOverlap(one: string, two: string): boolean {
  const a = one.split('/');
  const b = two.split('/');
  if (mayHold(a, b) || mayHold(b, a)) return true;
  // A path that reads like a directory (`src/bus`) also stands for everything below it, however deep the other goes.
  return walk(a, b) || (directoryLike(a) && walk([...a, '**'], b)) || (directoryLike(b) && walk(a, [...b, '**']));
}

/** Whether a path has no wildcard and its last part no extension (the dot of `.github` is none). */
function directoryLike(parts: string[]): boolean {
  return !parts.some((part) => /[*?]/.test(part)) && !parts.at(-1)!.slice(1).includes('.');
}

/** Whether the two lists of parts can match the same path. */
function walk(a: string[], b: string[]): boolean {
  const failed = new Set<number>();
  const from = (i: number, j: number): boolean => {
    if (i === a.length && j === b.length) return true;
    const key = i * (b.length + 1) + j;
    if (failed.has(key)) return false;
    const x = a[i];
    const y = b[j];
    let found: boolean;
    if (x === '**') found = from(i + 1, j) || (y !== undefined && from(i, j + 1));
    else if (y === '**') found = from(i, j + 1) || (x !== undefined && from(i + 1, j));
    else if (x?.includes('**') || y?.includes('**')) found = true;
    else found = x !== undefined && y !== undefined && samePart(x, y) && from(i + 1, j + 1);
    if (!found) failed.add(key);
    return found;
  };
  return from(0, 0);
}

/**
 * The files a plan names: in its `## Files` section, the first text in backticks of each bullet. Code blocks and the
 * rest of the text are not read. Throws for an entry outside the repository.
 */
export function planFiles(body: string): string[] {
  const found = new Set<string>();
  let fence: string | undefined;
  let inside = false;
  for (const line of body.split(/\r?\n/)) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (mark && (fence === undefined || fence === mark)) {
      fence = fence === undefined ? mark : undefined;
      continue;
    }
    if (fence !== undefined) continue;
    if (/^#{1,2}\s/.test(line)) inside = /^##\s+Files\s*$/.test(line);
    else if (inside) {
      const entry = /^\s*[-*+]\s[^`]*`([^`]+)`/.exec(line)?.[1];
      if (entry) found.add(repoPath(entry));
    }
  }
  return [...found];
}
