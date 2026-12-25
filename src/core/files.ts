// The Markdown files of the project, for the Files tab and `agent-mut render`: the list and one file. This is the only
// code that reads a file a user names, so every rule about which files may be read is here, and it is applied to each
// path on every request: a Markdown file, really inside the project (symlinks followed), not ignored by Git (agent
// files under `.agent-mut/agents/` excepted), and not inside `.git` or `node_modules`.

import { spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep, win32 } from 'node:path';

/** The largest file that is shown, in bytes. */
export const MAX_FILE_BYTES = 1_000_000;

export const FILE_REFUSED = 'That file cannot be opened.';
export const FILE_MISSING = 'There is no such file.';
export const FILE_TOO_LARGE = 'The file is larger than 1 MB.';
export const FILE_UNREADABLE = 'The file cannot be read.';
export const LIST_UNREADABLE = 'The files cannot be listed: Git could not check which files are ignored.';

/** Why there is no content or no list; the message is short and holds nothing of a file. */
export class FileProblem extends Error {}

const MARKDOWN = /\.(md|markdown)$/i;
const AGENT_FILES = '.agent-mut/agents/';
const skippedDir = (name: string): boolean => ['.git', 'node_modules'].includes(name.toLowerCase());
const hasSkippedDir = (path: string): boolean => path.split('/').some(skippedDir);

/** Whether the directory or one above it holds `.git`: only then do ignore rules apply. */
function inGitProject(dir: string): boolean {
  if (existsSync(join(dir, '.git'))) return true;
  const parent = dirname(dir);
  return parent !== dir && inGitProject(parent);
}

/**
 * Those of `paths` (relative to `root`, with `/`) that Git ignores, asked in one call without a shell; agent files are
 * never among them. Undefined when the project is a Git project and Git could not answer.
 */
function ignoredPaths(root: string, paths: string[]): Set<string> | undefined {
  const asked = paths.filter((path) => !path.startsWith(AGENT_FILES));
  if (asked.length === 0 || !inGitProject(root)) return new Set();
  const env = { ...process.env };
  // Set inside a Git hook: they would make Git read the rules of another repository.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[name];
  const result = spawnSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], {
    cwd: root,
    env,
    // `./` keeps a name that starts with `:` from being read as pathspec magic.
    input: asked.map((path) => `./${path}\0`).join(''),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20_000,
  });
  // 0: some are ignored; 1: none is.
  if (result.error || (result.status !== 0 && result.status !== 1)) return undefined;
  return new Set(result.stdout.split('\0').filter(Boolean).map((path) => path.slice(2)));
}

/**
 * The real path of `path` (relative, inside `root`) when it is an allowed regular file, before the ignore rules: the
 * requested path and its target must both be Markdown files outside `.git` and `node_modules`.
 */
function targetOf(root: string, path: string): { real: string; target: string } {
  if (!MARKDOWN.test(path) || hasSkippedDir(path)) throw new FileProblem(FILE_REFUSED);
  let real: string;
  let isFile: boolean;
  try {
    // `native` gives the spelling on disk, also on a file system that ignores case.
    real = realpathSync.native(join(root, path));
    isFile = statSync(real).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new FileProblem(code === 'ENOENT' || code === 'ENOTDIR' ? FILE_MISSING : FILE_UNREADABLE);
  }
  const inside = relative(root, real);
  const target = inside.split(sep).join('/');
  if (!inside || isAbsolute(inside) || target === '..' || target.startsWith('../')) throw new FileProblem(FILE_REFUSED);
  if (!isFile || !MARKDOWN.test(target) || hasSkippedDir(target)) throw new FileProblem(FILE_REFUSED);
  return { real, target };
}

const rootOf = (projectDir: string): string => realpathSync.native(projectDir);

/** The content of one Markdown file, checked as it is read. Throws a `FileProblem`. */
export function readMarkdownFile(projectDir: string, requested: string): string {
  if (!requested || requested.includes('\0') || isAbsolute(requested) || win32.isAbsolute(requested) || requested.split(/[\\/]/).includes('..')) {
    throw new FileProblem(FILE_REFUSED);
  }
  const path = requested.split('/').filter((part) => part !== '' && part !== '.').join('/');
  const root = rootOf(projectDir);
  const { real, target } = targetOf(root, path);
  const ignored = ignoredPaths(root, [...new Set([path, target])]);
  if (!ignored || ignored.size > 0) throw new FileProblem(FILE_REFUSED);
  let file: number | undefined;
  try {
    // The checked real path: a link put in its place since then is not followed.
    file = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(file).isFile()) throw new FileProblem(FILE_REFUSED);
    // One byte more than the limit tells a file that is too large.
    const buffer = Buffer.alloc(Math.min(fstatSync(file).size, MAX_FILE_BYTES) + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(file, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_FILE_BYTES || fstatSync(file).size > MAX_FILE_BYTES) throw new FileProblem(FILE_TOO_LARGE);
    return buffer.toString('utf8', 0, length).replace(/^\uFEFF/, '');
  } catch (error) {
    throw error instanceof FileProblem ? error : new FileProblem(FILE_UNREADABLE);
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

/**
 * The paths of the Markdown files that may be opened, sorted. Symlinked directories are not entered, so there is no
 * loop; what they hold is listed under its real path. A directory that cannot be read is left out.
 */
export function listMarkdownFiles(projectDir: string): string[] {
  const root = rootOf(projectDir);
  const found: Array<{ path: string; target: string }> = [];
  const pending = [''];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!skippedDir(entry.name)) pending.push(path);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && MARKDOWN.test(entry.name)) {
        try {
          found.push({ path, target: targetOf(root, path).target });
        } catch {
          // Not allowed, or a link that leads nowhere: not listed.
        }
      }
    }
  }
  const ignored = ignoredPaths(root, [...new Set(found.flatMap(({ path, target }) => [path, target]))]);
  if (!ignored) throw new FileProblem(LIST_UNREADABLE);
  return found
    .filter(({ path, target }) => !ignored.has(path) && !ignored.has(target))
    .map(({ path }) => path)
    .sort();
}
