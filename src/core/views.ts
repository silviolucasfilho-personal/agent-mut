// Views: what the user saved of the interface, kept in `.agent-mut/views/` and shown without the model. A saved
// screen is a generated screen (the Ask box's `showSurface`, the chat's `screen`) stored under a name, one JSON file
// per screen in `.agent-mut/views/screens/`. Sync shares the views through one issue (see `github/views-issue.ts`).
//
// A stored view is not trusted: every read checks it again with the check of a generated screen (`screen-check.ts`).
// A file that fails gives a one-line note instead of the screen, and is written to the log once;
// a bad file never throws past this store.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Component } from '../a2ui/protocol.ts';
import { validateChanges } from './customize.ts';
import type { Change } from './customize.ts';
import { FailureError, invalidScreen, missingItem, refusedRequest, reportFailure, storedFailure, translateReason } from './failures.ts';
import type { Failure } from './failures.ts';
import { cutText } from './local-paths.ts';
import { screenMessage, screenProblems } from './screen-check.ts';

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Where a saved screen came from: the Ask box or the chat. */
export type ScreenSource = 'ask' | 'chat';
/** The longest name of a saved screen, in characters, after trimming. */
export const SCREEN_NAME_MAX = 60;
/** Why a name is refused; the message of the refusal holds the sentence. */
export const SCREEN_NAME_EMPTY = 'A screen needs a name.';
export const SCREEN_NAME_LONG = `A screen name has at most ${SCREEN_NAME_MAX} characters.`;
export const screenNameTaken = (name: string): string => `There is already a screen named "${name}".`;

const nameRefused = (reason: string): FailureError => new FailureError(refusedRequest({ outcome: 'nothing' }, { reason }));
/** A saved screen that is not there; `name` is the one a person asked for. */
export const noSavedScreen = (name?: string): FailureError => new FailureError(missingItem({ outcome: 'nothing' }, 'screen', name));

/** The message of a saved screen that cannot be opened; `refusal` is its note or `cannot be opened: …`. */
export function unopenableFailure(name: string, refusal: string): Failure {
  const first = refusal.replace(/^cannot be opened: /, '').split('; ')[0]!.replace(/[.\s]+$/, '');
  return invalidScreen({ outcome: 'nothing' }, { name, reason: translateReason(first).sentence });
}

/** The error of opening such a screen; `refusal` itself goes to the server log. */
export function unopenableScreen(name: string, refusal: string): FailureError {
  return new FailureError(unopenableFailure(name, refusal), `the saved screen "${name}" ${refusal}`);
}

/** The folder of the views of a workspace whose state is in `stateDir` (`.agent-mut`). */
export const viewsDir = (stateDir: string): string => join(stateDir, 'views');

/**
 * One saved screen as the store reads it. `components` is there only when the file passed the checks; otherwise
 * `note` says in one line why it cannot be opened, and `name` is the file's name when the file names none.
 */
export interface ScreenEntry {
  id: string;
  name: string;
  source: ScreenSource | '';
  /** ISO 8601 UTC; '' when the file does not say. */
  savedAt: string;
  components?: Component[];
  note?: string;
}

const SAFE_ID = /^[a-z0-9-]+$/;
/** The key of a shared view: a saved screen or a customization, by the name of its file. */
export const VIEW_KEY = /^(screen|custom)\/([a-z0-9-]+)$/;

/** How the Screens tab and `agent-mut screens` name a source. */
export const sourceLabel = (source: ScreenSource | ''): string => (source === 'ask' ? 'the Ask box' : source === 'chat' ? 'the chat' : 'unknown');

/** A save time as the Screens tab and `agent-mut screens` show it: `2026-01-01 12:00 UTC`; '' when there is none. */
export function savedAtLabel(savedAt: string): string {
  const time = Date.parse(savedAt);
  return Number.isNaN(time) ? '' : `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * Every problem of a screen's components in one text, or undefined when they may be stored: the check of a generated
 * screen without its bindings, which need the data and are checked when the screen is saved or opened.
 */
export function screenProblem(components: unknown): string | undefined {
  return screenProblems(components).join('; ') || undefined;
}

export class ViewStore {
  private readonly screensDir: string;
  private readonly customDir: string;
  private readonly log: (message: string) => void;
  /** The refusals already logged, by file and reason, so that reading the list again does not log them again. */
  private readonly logged = new Set<string>();

  /** `dir` is `.agent-mut/views`; `log` gets one line for each file that is refused. Nothing is created until a write. */
  constructor(dir: string, log: (message: string) => void = () => {}) {
    this.screensDir = join(dir, 'screens');
    this.customDir = join(dir, 'custom');
    this.log = log;
  }

  /** Every saved screen, the oldest first, the refused ones with their note. */
  list(): ScreenEntry[] {
    let files: string[];
    try {
      files = existsSync(this.screensDir) ? readdirSync(this.screensDir) : [];
    } catch {
      return [];
    }
    return files
      .filter((file) => file.endsWith('.json') && SAFE_ID.test(file.slice(0, -5)))
      .map((file) => this.read(file.slice(0, -5)))
      .filter((entry): entry is ScreenEntry => entry !== undefined)
      .sort((a, b) => a.savedAt.localeCompare(b.savedAt) || a.name.localeCompare(b.name));
  }

  /** The saved screen with this id, or undefined when there is no such file. */
  get(id: string): ScreenEntry | undefined {
    return SAFE_ID.test(id) ? this.read(id) : undefined;
  }

  /** The saved screen with this name (trimmed, case ignored), or undefined. */
  find(name: string): ScreenEntry | undefined {
    const wanted = name.trim().toLowerCase();
    return wanted ? this.list().find((entry) => entry.name.toLowerCase() === wanted) : undefined;
  }

  /** The names of the screens that can be opened, for the prompts of the Ask box and the chat. */
  names(): string[] {
    return this.list()
      .filter((entry) => entry.components !== undefined)
      .map((entry) => entry.name);
  }

  /**
   * Checks a name for Save and Rename: trimmed, not empty, at most 60 characters, and not the name of another saved
   * screen (case ignored; `except` is the screen being renamed). Returns the trimmed name; throws the one-line refusal.
   */
  checkName(raw: unknown, except?: string): string {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) throw nameRefused(SCREEN_NAME_EMPTY);
    if ([...name].length > SCREEN_NAME_MAX) throw nameRefused(SCREEN_NAME_LONG);
    const taken = this.list().find((entry) => entry.id !== except && entry.name.toLowerCase() === name.toLowerCase());
    if (taken) throw nameRefused(screenNameTaken(taken.name));
    return name;
  }

  /** Saves a screen under a new name; nothing is written when the name or the components are refused. */
  save(input: { name: unknown; source: ScreenSource; components: Component[] }): ScreenEntry {
    const name = this.checkName(input.name);
    const problem = screenProblem(input.components);
    if (problem) throw new Error(screenMessage([problem]));
    const entry: ScreenEntry = { id: randomUUID().slice(0, 13).toLowerCase(), name, source: input.source, savedAt: new Date().toISOString(), components: input.components };
    this.write(entry);
    return entry;
  }

  /** Overwrites the components of a saved screen (Customize on a saved screen); nothing is written when they are refused. */
  update(id: string, components: Component[]): ScreenEntry {
    const entry = this.get(id);
    if (!entry) throw noSavedScreen();
    const problem = screenProblem(components);
    if (problem) throw new FailureError(invalidScreen({ outcome: 'nothing' }, { name: entry.name, reason: translateReason(problem.split('; ')[0]!).sentence }), problem);
    const updated = { ...entry, components };
    this.write(updated);
    return updated;
  }

  /** Renames a saved screen with the rules of Save. A refused file cannot be renamed: it can only be deleted. */
  rename(id: string, raw: unknown): ScreenEntry {
    const entry = this.get(id);
    if (!entry) throw noSavedScreen();
    if (!entry.components) throw unopenableScreen(entry.name, entry.note ?? '');
    const renamed = { ...entry, name: this.checkName(raw, id) };
    this.write(renamed);
    return renamed;
  }

  /** Deletes a saved screen, also one whose file was refused. */
  delete(id: string): ScreenEntry {
    const entry = this.get(id);
    if (!entry) throw noSavedScreen();
    rmSync(join(this.screensDir, `${id}.json`), { force: true });
    return entry;
  }

  // What sync shares: the files as they are, by key. They are checked when they are read to be shown, not here.

  /** Every view as its file holds it, and the keys of the files that cannot be read. */
  shared(): { views: Map<string, Record<string, unknown>>; unreadable: string[] } {
    const views = new Map<string, Record<string, unknown>>();
    const unreadable: string[] = [];
    for (const [kind, dir] of [['screen', this.screensDir], ['custom', this.customDir]] as const) {
      // A folder that cannot be listed throws: its views must not count as deleted.
      for (const file of existsSync(dir) ? readdirSync(dir) : []) {
        const key = `${kind}/${file.slice(0, -'.json'.length)}`;
        if (!file.endsWith('.json') || !VIEW_KEY.test(key)) continue;
        try {
          const content: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
          if (!isRecord(content)) unreadable.push(key);
          // An empty customization is none.
          else if (!(kind === 'custom' && Array.isArray(content.changes) && content.changes.length === 0)) views.set(key, content);
        } catch {
          unreadable.push(key);
        }
      }
    }
    return { views, unreadable };
  }

  /** Writes the file of a shared view, or removes it when `content` is undefined. A key that names no file is ignored. */
  putShared(key: string, content: unknown): void {
    const [, kind, id] = VIEW_KEY.exec(key) ?? [];
    if (!id) return;
    const dir = kind === 'screen' ? this.screensDir : this.customDir;
    const path = join(dir, `${id}.json`);
    if (content === undefined) return rmSync(path, { force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${path}.tmp`, JSON.stringify(content, null, 2) + '\n');
    renameSync(`${path}.tmp`, path);
  }

  /** Copies the local version of a view that a sync is about to replace into `conflicts/`, which is never shared. */
  keepConflict(key: string, content: unknown): string {
    const dir = join(this.screensDir, '..', 'conflicts');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${key.replace('/', '-')}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(path, JSON.stringify(content, null, 2) + '\n', { flag: 'wx' });
    return path;
  }

  /** Reads one file; a file that is not a valid screen gives its note, and is logged once. */
  private read(id: string): ScreenEntry | undefined {
    const path = join(this.screensDir, `${id}.json`);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return this.refuse({ id, name: id, source: '', savedAt: '' }, 'the file is not valid JSON');
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return this.refuse({ id, name: id, source: '', savedAt: '' }, 'the file holds no screen');
    const fields = raw as Record<string, unknown>;
    const entry: ScreenEntry = {
      id,
      name: typeof fields.name === 'string' && fields.name.trim() ? cutText(fields.name.trim(), SCREEN_NAME_MAX) : id,
      source: fields.source === 'ask' || fields.source === 'chat' ? fields.source : '',
      savedAt: typeof fields.savedAt === 'string' ? fields.savedAt : '',
    };
    const problem = screenProblem(fields.components);
    if (problem) return this.refuse(entry, problem);
    return { ...entry, components: fields.components as Component[] };
  }

  /** Logs the message that the Screens tab shows, once; the file and the problem go to the server log. */
  private refuse(entry: ScreenEntry, problem: string): ScreenEntry {
    const note = `cannot be opened: ${problem}.`;
    const key = `${entry.id}\n${problem}`;
    if (!this.logged.has(key)) {
      this.logged.add(key);
      reportFailure({ log: (_agent, text) => void this.log(text) }, 'screens', unopenableFailure(entry.name, note), `refused the saved screen ${entry.id}.json: ${problem}`);
    }
    return { ...entry, note };
  }

  // Customizations of the built-in screens: `custom/<screen-id>.json` holds `{screenId, changes}`.

  /** The stored changes of a built-in screen; `note` says in one line why a file was not used (then `changes` is empty). */
  customization(screenId: string): { changes: Change[]; note?: string } {
    const path = this.customPath(screenId);
    if (!path || !existsSync(path)) return { changes: [] };
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return { changes: [], note: this.refuseCustomization(screenId, refusedRequest({ outcome: 'nothing' }, { reason: 'The saved customization could not be read.' }), 'the file is not valid JSON') };
    }
    const changes = isRecord(raw) ? raw.changes : undefined;
    // An empty customization is none: it is removed, and a file that cannot be removed does not fail the load.
    if (Array.isArray(changes) && changes.length === 0) {
      try {
        rmSync(path, { force: true });
      } catch {
        // Left in place; it is ignored again on the next load.
      }
      return { changes: [] };
    }
    const problem = validateChanges(changes, true)[0];
    return problem
      ? { changes: [], note: this.refuseCustomization(screenId, refusedRequest({ outcome: 'nothing' }, { reason: translateReason(problem).sentence }), problem) }
      : { changes: changes as Change[] };
  }

  /** Stores the changes of a built-in screen, replacing the file; nothing is written when they are not valid. */
  saveCustomization(screenId: string, changes: Change[]): void {
    const path = this.customPath(screenId);
    const problem = changes.length === 0 ? 'there are no changes' : validateChanges(changes, true)[0];
    if (!path || problem) {
      const reason = ['The customization cannot be saved.', ...(problem ? [translateReason(problem).sentence] : [])].join(' ');
      throw new FailureError(refusedRequest({ outcome: 'nothing' }, { reason }), problem ?? `unknown screen ${screenId}`);
    }
    mkdirSync(this.customDir, { recursive: true });
    writeFileSync(`${path}.tmp`, JSON.stringify({ screenId, changes }, null, 2) + '\n');
    renameSync(`${path}.tmp`, path);
    this.forgetReported(screenId);
  }

  /** The stored changes of every customized built-in screen, by screen id; the screens without a customization are left out. */
  customizations(): Record<string, Change[]> {
    let files: string[] = [];
    try {
      files = existsSync(this.customDir) ? readdirSync(this.customDir) : [];
    } catch {
      return {};
    }
    const found: Record<string, Change[]> = {};
    for (const file of files.filter((name) => name.endsWith('.json')).sort()) {
      const id = file.slice(0, -'.json'.length);
      const { changes } = this.customization(id);
      if (changes.length > 0) found[id] = changes;
    }
    return found;
  }

  /** Removes the customization file of a built-in screen; false when there was none. */
  deleteCustomization(screenId: string): boolean {
    const path = this.customPath(screenId);
    if (!path || !existsSync(path)) return false;
    rmSync(path, { force: true });
    this.forgetReported(screenId);
    return true;
  }

  /**
   * Reports once that a customization was not applied, and returns the note for the screen. `message` says what and
   * why; `problem` goes to the server log.
   */
  refuseCustomization(screenId: string, message: Failure, problem: string): string {
    const stored = storedFailure(message);
    this.reportOnce(screenId, stored, `custom/${screenId}.json: ${problem}`);
    return stored.text;
  }

  /** Forgets what was reported of a screen's customization, so that a failure that comes back is logged again. */
  forgetReported(screenId: string): void {
    for (const key of this.logged) if (key.startsWith(`custom/${screenId}\n`)) this.logged.delete(key);
  }

  /** Reports a failure of a stored customization: once for each different message of a screen, until it is forgotten. */
  reportOnce(screenId: string, message: Failure, detail?: string): void {
    const key = `custom/${screenId}\n${message.text}`;
    if (this.logged.has(key)) return;
    this.logged.add(key);
    reportFailure({ log: (_agent, text) => void this.log(text) }, 'screens', message, detail);
  }

  private customPath(screenId: string): string | undefined {
    return SAFE_ID.test(screenId) ? join(this.customDir, `${screenId}.json`) : undefined;
  }

  /** Writes to a temporary file and renames it into place, so that a file is never half written. */
  private write(entry: ScreenEntry): void {
    mkdirSync(this.screensDir, { recursive: true });
    const path = join(this.screensDir, `${entry.id}.json`);
    const { note: _note, ...stored } = entry;
    writeFileSync(`${path}.tmp`, JSON.stringify(stored, null, 2) + '\n');
    renameSync(`${path}.tmp`, path);
  }
}
