// The last step of every answer, event and error of the JSON API: it takes secret values and local absolute paths out of
// every string, keys included, before the JSON is encoded. Numbers and booleans are not touched. In this order: values of
// secret-named variables and settings, other environment values (both become `[redacted]`), then local paths (relative
// under the workspace, `[path]` anywhere else).

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { localRoots } from '../core/local-paths.ts';
import { decodeDoc } from '../core/store.ts';

export const REDACTED = '[redacted]';
export const PATH_MARK = '[path]';

/** Stored free text (of a spec, a file, a chat and the like): every string below it is free text. */
export class Free {
  readonly value: unknown;
  constructor(value: unknown) {
    this.value = value;
  }
}

export const free = (value: unknown): Free => new Free(value);

const SECRET_LAST = new Set(['TOKEN', 'SECRET', 'PASSWORD', 'PASSWD', 'CREDENTIAL', 'CREDENTIALS', 'AUTH', 'COOKIE', 'APIKEY', 'ACCESSKEY', 'PRIVATEKEY']);
const BEFORE_KEY = new Set(['API', 'ACCESS', 'SECRET', 'PRIVATE', 'SIGNING', 'ENCRYPTION', 'SSH']);
/** Variables whose value is ordinary; `npm_package_*` is what `npm start` sets, such as the project's own name. */
const ORDINARY = /^(PATH|HOME|PWD|OLDPWD|TMPDIR|LANG|LANGUAGE|LC_.*|TERM.*|COLORTERM|TZ|NODE_ENV|SHELL|EDITOR|USER|LOGNAME|GIT_AUTHOR_.*|GIT_COMMITTER_.*|npm_package_.*)$/;
/** Parts of the configuration files whose keys are ids, not the names of settings, or which hold no setting. */
const NOT_SETTINGS = new Set(['rules', 'refusedAgents', 'projectOptions', 'interface']);

/** Whether the last word of a name says that it holds a secret; for a variable any last word `KEY` does. */
export function isSecretName(name: string, variable = false): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[_\-. ]+/)
    .filter(Boolean)
    .map((word) => word.toUpperCase());
  const last = words.at(-1) ?? '';
  return SECRET_LAST.has(last) || (last === 'KEY' && (variable || BEFORE_KEY.has(words.at(-2) ?? '')));
}

/** A value that is an absolute path or a `:` list of them: the path rule handles it, so that it stays readable. */
function pathsOf(value: string): string[] | undefined {
  if (isAbsolute(value) && existsSync(value)) return [value];
  const entries = value.split(':').filter(Boolean);
  return entries.length > 0 && entries.every((entry) => isAbsolute(entry)) ? entries : undefined;
}

interface Values {
  secret: Set<string>;
  other: Set<string>;
}

function addValue(values: Values, name: string, value: string, secret: boolean, variable: boolean): void {
  if (secret) {
    if (value.length < 4 || /^(true|false|none)$/i.test(value) || /^\d{1,7}$/.test(value)) return;
    if (pathsOf(value)?.every((entry) => existsSync(entry))) return;
    values.secret.add(value);
  } else if (variable) {
    if (ORDINARY.test(name) || value.length < 8 || /^\d+$/.test(value) || pathsOf(value)) return;
    values.other.add(value);
  }
}

function readSettings(values: Values, value: unknown, name: string, secret: boolean, inEnv: boolean): void {
  if (typeof value === 'string' || typeof value === 'number') {
    addValue(values, name, String(value), secret, inEnv);
  } else if (Array.isArray(value)) {
    for (const item of value) readSettings(values, item, name, secret, inEnv);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (NOT_SETTINGS.has(key)) continue;
      readSettings(values, item, key, secret || isSecretName(key, inEnv), inEnv || /^(env|environment)$/i.test(key));
    }
  }
}

/** The configuration as the files of the state directory hold it, with what the program does not read. */
export function configurationOf(stateDir: string): unknown[] {
  const found: unknown[] = [];
  for (const file of ['flow.json', 'meta.json']) {
    try {
      found.push(JSON.parse(readFileSync(join(stateDir, file), 'utf8')));
    } catch {
      // A missing or unreadable file holds no setting.
    }
  }
  try {
    for (const file of readdirSync(join(stateDir, 'agents'))) {
      if (file.endsWith('.md')) found.push(decodeDoc(readFileSync(join(stateDir, 'agents', file), 'utf8')).meta);
    }
  } catch {
    // No agents.
  }
  return found;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function alternation(values: Iterable<string>): RegExp | undefined {
  const sorted = [...values].sort((a, b) => b.length - a.length);
  return sorted.length > 0 ? new RegExp(sorted.map(escape).join('|'), 'g') : undefined;
}

/** Web URLs (left as they are), `file://` URLs, drive-letter paths and `/…` paths. */
const PATHS = /(\b(?!file:)[A-Za-z][A-Za-z0-9+.-]+:\/\/[^\s"'`<>()[\]]*)|(file:\/\/[^\s"'`<>()[\]]*)|((?<![A-Za-z0-9])[A-Za-z]:(?:\\|\/(?!\/))[^\s"'`<>()[\]|]*)|((?<![^\s"'`([{=:,;|*])\/(?!\/)[^\s"'`<>()[\]{}|,;:*]+)/g;

export interface RedactorOptions {
  projectDir: string;
  env?: NodeJS.ProcessEnv;
}

/** A function that returns a copy of an answer with everything secret or local taken out; build one for each answer. */
export function createRedactor({ projectDir, env = process.env }: RedactorOptions): (value: unknown) => unknown {
  const values: Values = { secret: new Set(), other: new Set() };
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) addValue(values, name, value, isSecretName(name, true), true);
  }
  for (const config of configurationOf(join(projectDir, '.agent-mut'))) readSettings(values, config, '', false, false);
  const secrets = [alternation(values.secret), alternation(values.other)].filter((pattern) => pattern !== undefined);

  const roots = localRoots([projectDir], { home: [], temp: [] })
    .filter((root) => !root.worktrees)
    .map((root) => root.path)
    .sort((a, b) => b.length - a.length);
  const inRoot =
    roots.length > 0
      ? new RegExp(`(?<![\\p{L}\\p{N}_\\-.~/])(?:file://(?:localhost)?)?(?:${roots.map(escape).join('|')})(?![\\p{L}\\p{N}\\p{M}_\\-~+@%$]|\\.+[\\p{L}\\p{N}_\\-])(/+(?=[^\\s"'\`\\\\/:,;|<>)\\]}]))?`, 'gu')
      : undefined;
  // Home and the temporary directories are matched as a whole first: their names may hold spaces.
  const others = localRoots([], { home: [homedir(), env.HOME], temp: [tmpdir(), '/tmp'] }).map((root) => root.path);
  const known = others.length > 0 ? new RegExp(`(?<![\\p{L}\\p{N}_\\-.~/])(?:file://(?:localhost)?)?(?:${others.sort((a, b) => b.length - a.length).map(escape).join('|')})(?=/|(?![\\p{L}\\p{N}_\\-.]))(?:/[^\\s"'\`<>()\\[\\]|,;:*]*)?`, 'gu') : undefined;
  let top: Set<string>;
  try {
    top = new Set(readdirSync('/'));
  } catch {
    top = new Set();
  }

  const replacePaths = (text: string, isFree: boolean): string => {
    let result = inRoot ? text.replace(inRoot, (_all, slash: string | undefined) => (slash === undefined ? '.' : '')) : text;
    if (known) result = result.replace(known, (found) => PATH_MARK + (/[.!?]+$/.exec(found)?.[0] ?? ''));
    return result.replace(PATHS, (found: string, web: string | undefined, _file: string | undefined, _drive: string | undefined, posix: string | undefined, at: number, whole: string) => {
      if (web !== undefined) return found;
      // A sentence's end is not part of the path.
      const end = /[.!?]+$/.exec(found)?.[0] ?? '';
      // In free text a `/…` string is a path of this machine when its first segment is in `/`: `/api/board` is not.
      // The same after `*`, where it is otherwise part of a glob such as `**/package.json`.
      if (posix !== undefined && (isFree || whole[at - 1] === '*') && !top.has(posix.slice(1, posix.length - end.length).split('/')[0]!)) return found;
      return PATH_MARK + end;
    });
  };

  const text = (value: string, isFree: boolean): string => replacePaths(secrets.reduce((done, pattern) => done.replace(pattern, REDACTED), value), isFree);

  /** `changed`: free text below this value (not below an object, which is marked itself) was changed. */
  const walk = (value: unknown, isFree: boolean): { value: unknown; changed: boolean } => {
    if (value instanceof Free) return walk(value.value, true);
    if (typeof value === 'string') {
      const done = text(value, isFree);
      return { value: done, changed: isFree && done !== value };
    }
    if (Array.isArray(value)) {
      const items = value.map((item) => walk(item, isFree));
      return { value: items.map((item) => item.value), changed: items.some((item) => item.changed) };
    }
    if (value === null || typeof value !== 'object') return { value, changed: false };
    let changed = false;
    const entries = Object.entries(value).map(([key, item]) => {
      const done = walk(item, isFree);
      changed ||= done.changed;
      return [text(key, isFree), done.value] as const;
    });
    return { value: { ...Object.fromEntries(entries), ...(changed ? { redacted: true } : {}) }, changed: false };
  };

  return (value) => walk(value, false).value;
}
