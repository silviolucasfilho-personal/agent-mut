// Local paths of this machine in text that goes to GitHub: a path inside the project or one of its worktrees becomes
// relative, one under the home directory `~/...`, one under the temporary directory `<tmp>/...`. Nothing else of a text
// is changed, and applying the replacement twice gives the same as once.
//
// `replaceLocalPaths` is pure. The rest works with the roots of the projects this process posts for (`useProjectPaths`,
// called where the GitHub client is made): until one is named, nothing is replaced. What is on this machine keeps the
// full text; only what is sent, and what is compared with what GitHub holds, is replaced.

import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface Root {
  /** Absolute, without a trailing slash. */
  path: string;
  to: '.' | '~' | '<tmp>';
  /** The root is not `path` itself but any worktree or session checkout that agent-mut makes below it. */
  worktrees?: true;
}

const WORKTREE = '/\\.agent-mut/(?:worktrees|sessions)/[A-Za-z0-9_-]+';
/** What the length of a worktree root counts as, beyond its project: longest first puts it before the project. */
const WORKTREE_LENGTH = '/.agent-mut/sessions/x'.length;

const realOf = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

/** A directory in its written and its resolved form; `/` and relative paths are no roots. */
function forms(path: string | undefined): string[] {
  const written = path?.replace(/\/+$/, '');
  if (!written || !isAbsolute(written)) return [];
  const found = new Set([written]);
  const real = realOf(written);
  if (real) found.add(real);
  // macOS: `/private/tmp` and `/private/var` are also reached as `/tmp` and `/var`.
  for (const form of [...found]) {
    const short = /^\/private(\/(?:tmp|var)(?:\/.*)?)$/.exec(form)?.[1];
    if (short && realOf(short) === form) found.add(short);
  }
  found.delete('/');
  return [...found];
}

/** The roots of these projects, of the home directory and of the temporary directories, in both forms. */
export function localRoots(projects: string[], options: { home?: Array<string | undefined>; temp?: string[] } = {}): Root[] {
  const roots: Root[] = [];
  const shell = process.env.PWD;
  for (const project of projects) {
    const written = new Set(forms(project));
    // The working directory is resolved; the shell still knows the link that the project was reached through.
    if (shell && written.has(realOf(shell) ?? '')) for (const form of forms(shell)) written.add(form);
    for (const path of written) roots.push({ path, to: '.' }, { path, to: '.', worktrees: true });
  }
  for (const path of new Set((options.home ?? [homedir(), process.env.HOME]).flatMap(forms))) roots.push({ path, to: '~' });
  for (const path of new Set((options.temp ?? [tmpdir(), '/tmp']).flatMap(forms))) roots.push({ path, to: '<tmp>' });
  return roots;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A root as it is written, and as a URL holds it (percent encoded, with hex digits of either case). */
function patterns(path: string): string[] {
  const encoded = [pathToFileURL(path).pathname, path.split('/').map(encodeURIComponent).join('/')];
  const anyCase = (text: string): string =>
    escape(text).replace(/%([0-9A-F]{2})/g, (_all, hex: string) => `%${hex.replace(/[A-F]/g, (digit) => `[${digit}${digit.toLowerCase()}]`)}`);
  return [...new Set([escape(path), ...encoded.map(anyCase)])];
}

const compiled = new WeakMap<Root[], { pattern: RegExp; targets: Array<Root['to']> }>();

function compile(roots: Root[]): { pattern: RegExp; targets: Array<Root['to']> } {
  let found = compiled.get(roots);
  if (found) return found;
  const length = (root: Root): number => root.path.length + (root.worktrees ? WORKTREE_LENGTH : 0);
  const sorted = [...roots].sort((a, b) => length(b) - length(a));
  const groups = sorted.map((root) => `((?:${patterns(root.path).join('|')})${root.worktrees ? WORKTREE : ''})`);
  // Whole segments only: nothing that continues the name follows. A dot continues it only before more of a name.
  const end = '(?![\\p{L}\\p{N}\\p{M}_\\-~+@%$]|\\.+[\\p{L}\\p{N}_\\-])';
  // The slashes before what is below the root; a relative path does not keep them.
  const below = '(/+(?=[^\\s"\'`\\\\/:,;|<>)\\]}]))?';
  found = { pattern: new RegExp(`(file://(?:localhost)?)?(?:${groups.join('|')})${end}${below}`, 'gu'), targets: sorted.map((root) => root.to) };
  compiled.set(roots, found);
  return found;
}

/** Whether a path can start at `at`: not in the middle of a longer path or of a URL of another scheme. */
function startsAt(text: string, at: number, fileUrl: boolean): boolean {
  const before = text.slice(Math.max(0, at - 2000), at);
  if (!fileUrl && /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>()[\]\\]*$/.test(before)) return false;
  // A line break or tab written as an escape (quoted JSON), a colour code of a terminal, a flag such as `-I`.
  if (/\\[nrt]$|\x1b\[[0-9;]*m$|(?:^|\s)(?:-[A-Za-z]|_+)$/.test(before)) return true;
  return !/(?:<tmp>|[\p{L}\p{N}\p{M}_\-.~/])$/u.test(before);
}

/** The text with every path under one of the roots replaced, the longest root first. */
export function replaceLocalPaths(text: string, roots: Root[]): string {
  if (roots.length === 0) return text;
  const { pattern, targets } = compile(roots);
  return text.replace(pattern, (...match: unknown[]) => {
    const whole = match[0] as string;
    const at = match[targets.length + 3] as number;
    if (!startsAt(text, at, match[1] !== undefined)) return whole;
    const to = targets[targets.findIndex((_target, i) => match[i + 2] !== undefined)]!;
    const slash = match[targets.length + 2] as string | undefined;
    if (to === '.') return slash === undefined ? '.' : '';
    return `${to}${slash ?? ''}`;
  });
}

const projects = new Set<string>();
let registered: Root[] = [];

/** Names a project whose paths, with those of the home and temporary directories, are replaced from now on. */
export function useProjectPaths(projectDir: string): void {
  const project = resolve(projectDir);
  if (projects.has(project)) return;
  projects.add(project);
  registered = localRoots([...projects]);
}

export const stripLocalPaths = (text: string): string => replaceLocalPaths(text, registered);

/** The value with every string in it replaced; keys stay. */
export function stripValues<T>(value: T): T {
  if (typeof value === 'string') return stripLocalPaths(value) as T;
  if (Array.isArray(value)) return value.map((item) => stripValues(item)) as T;
  if (value === null || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stripValues(item)])) as T;
}

/**
 * The encoder of every payload that is serialized into posted text: each string is replaced first, so that matching
 * never depends on how the text is escaped afterwards.
 */
export const encodeJson = (value: unknown, indent?: number): string => JSON.stringify(stripValues(value), null, indent);

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * `theirs`, read from GitHub, with `mine` wherever the two differ only by the replaced paths: field by field, so that
 * an edit of one there never rewrites the full paths of another here. Entries of a list are matched by what they say,
 * then by `id`, then by place.
 */
export function keepLocal<T>(mine: unknown, theirs: T): T {
  if (mine === undefined || theirs === undefined) return theirs;
  if (encodeJson(mine) === encodeJson(theirs)) return mine as T;
  if (Array.isArray(theirs)) {
    if (!Array.isArray(mine)) return theirs;
    return theirs.map((item: unknown, i) => {
      const id = isObject(item) ? item.id : undefined;
      const same = mine.find((entry) => encodeJson(entry) === encodeJson(item)) ?? (id === undefined ? mine[i] : mine.find((entry) => isObject(entry) && entry.id === id));
      return keepLocal(same, item);
    }) as T;
  }
  if (!isObject(mine) || !isObject(theirs)) return theirs;
  return Object.fromEntries(Object.entries(theirs).map(([key, item]) => [key, keepLocal(mine[key], item)])) as T;
}

/**
 * The first `max` characters of a text that may be posted. A cut that falls inside a root moves before it, so that no
 * half of a root, which would not be replaced, gets through.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  if (registered.length > 0) {
    for (const match of text.matchAll(compile(registered).pattern)) {
      if (match.index < end && match.index + match[0].length > end) end = match.index;
    }
  }
  return text.slice(0, end);
}
