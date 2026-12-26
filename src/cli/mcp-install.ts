// `agent-mut mcp install | uninstall [--harness <id>] [--global] [--dry-run]`: registers the MCP server with the coding
// harnesses, or removes it, by editing their configuration files. Only agent-mut's own entry changes. Also what
// `agent-mut doctor` reads to say where the server is registered.

import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { HARNESSES, onPath } from '../agents/harness.ts';
import type { ProgramLookup } from '../agents/harness.ts';
import { refusedRequest } from '../core/failures.ts';
import { describeForm, entryFor } from '../mcp/entry.ts';
import { MCP_HARNESSES, targetOf } from '../mcp/harnesses.ts';
import type { Edit, Launch, McpHarness } from '../mcp/harnesses.ts';

export interface McpInstallOptions {
  cwd: string;
  home: string;
  harness?: string;
  global: boolean;
  dryRun: boolean;
  /** Whether a program is on the PATH. */
  has?: ProgramLookup;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** The text of a file, its byte order mark set apart; no text when there is no file. Throws when it is not UTF-8. */
function readConfig(path: string): { bom: string; text?: string } {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if (isMissing(error)) return { bom: '' };
    throw error;
  }
  // Bytes that are not UTF-8 would be changed by writing the text back.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  return text.startsWith('\ufeff') ? { bom: '\ufeff', text: text.slice(1) } : { bom: '', text };
}

/** The file that a write goes to: the target of a symlink, so that the link stays. */
function targetFile(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
    // No file, or a link to a file that does not exist yet.
    return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? resolve(dirname(path), readlinkSync(path)) : path;
  }
}

/** Writes through a temporary file and a rename, and keeps the file's mode. */
function writeConfig(path: string, text: string): void {
  const target = targetFile(path);
  mkdirSync(dirname(target), { recursive: true });
  const mode = statSync(target, { throwIfNoEntry: false })?.mode;
  const temporary = `${target}.agent-mut-${process.pid}`;
  try {
    // A file with a mode to keep is private until it has that mode.
    writeFileSync(temporary, text, { flag: 'wx', mode: mode === undefined ? 0o666 : 0o600 });
    if (mode !== undefined) chmodSync(temporary, mode & 0o7777);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Reads a file and runs the editor on it; a file that cannot be read or edited gives a refusal. */
function editFile(path: string, harness: McpHarness, launch?: Launch): Edit & { bom?: string; source?: string } {
  try {
    const { bom, text } = readConfig(path);
    return { ...harness.edit(text, launch), bom, source: text };
  } catch (error) {
    return { refusal: messageOf(error) };
  }
}

const DONE = { add: 'added to', replace: 'replaced in', remove: 'removed from' };
const WOULD = { add: 'would be added to', replace: 'would be replaced in', remove: 'would be removed from' };

export function mcpInstall(action: 'install' | 'uninstall', options: McpInstallOptions): { code: number; stdout: string; stderr: string } {
  const { harness, has = onPath } = options;
  if (harness !== undefined && !HARNESSES.some((known) => known.id === harness)) {
    const { text } = refusedRequest({ outcome: 'nothing' }, { reason: `There is no harness "${harness}".` });
    return { code: 1, stdout: '', stderr: `${text}\nValid ids: ${HARNESSES.map((known) => known.id).join(', ')}\n` };
  }
  // `uninstall` looks at every harness, so that the entry of a harness that was removed goes too.
  const selected = HARNESSES.filter((known) => (harness !== undefined ? known.id === harness : action === 'uninstall' || (known.kind === 'cli' && has(known.program))));
  if (selected.length === 0) return { code: 0, stdout: 'No harness was found on the PATH: nothing written. Name one with --harness <id>.\n', stderr: '' };
  const out: string[] = [];
  const errors: string[] = [];
  // Which form of the command was written, or would be; unset while no entry was.
  let written: 'path' | 'node' | undefined;
  for (const { id, name } of selected) {
    const label = `${id} (${name})`;
    const known = MCP_HARNESSES[id];
    if (!known) {
      out.push(`${label}: no known MCP configuration, nothing written`);
      continue;
    }
    const { path, args } = targetOf(known, options);
    const entry = action === 'install' ? entryFor(args, has) : undefined;
    const edit = editFile(path, known, entry);
    if ('refusal' in edit) {
      errors.push(`${label}: ${path} was not changed: ${edit.refusal}`);
    } else if (edit.change === 'none') {
      out.push(`${label}: no agent-mut entry in ${path}`);
    } else if (options.dryRun) {
      out.push(`${label}: the entry ${WOULD[edit.change]} ${path}`, edit.entry!.replace(/^/gm, '    '));
      written = entry?.form;
    } else {
      try {
        // The editor's own check: what is about to be written can be edited again.
        const check = known.edit(edit.text);
        if ('refusal' in check || (check.change === 'none') !== (action === 'uninstall')) throw new Error('the result did not pass the check');
        writeConfig(path, edit.bom + edit.text);
        out.push(`${label}: ${DONE[edit.change]} ${path}`);
        written = entry?.form;
      } catch (error) {
        errors.push(`${label}: ${path} was not changed: ${messageOf(error)}`);
      }
    }
  }
  if (written) out.push(describeForm(written, options.dryRun));
  const lines = (list: string[]): string => list.map((line) => `${line}\n`).join('');
  return { code: errors.length > 0 ? 1 : 0, stdout: lines(out), stderr: lines(errors) };
}

export interface Registration {
  id: string;
  /** The files that hold the entry, each with `(project)` or `(user)`. */
  found: string[];
  /** The files that cannot be read, with the reason. */
  unreadable: string[];
  /** What the entry of each file in `found` starts. */
  entries: Array<{ path: string; launch: Launch | undefined }>;
}

/** Where the server is registered, per harness with an MCP configuration. Reads only. */
export function mcpRegistrations(cwd: string, home: string): Registration[] {
  return Object.entries(MCP_HARNESSES).map(([id, harness]) => {
    const files = [...(harness.project ? [{ path: join(cwd, harness.project), scope: 'project' }] : []), { path: join(home, harness.user), scope: 'user' }];
    const registration: Registration = { id, found: [], unreadable: [], entries: [] };
    for (const { path, scope } of files) {
      // Asking the editor to remove the entry tells whether there is one; nothing is written.
      const edit = editFile(path, harness);
      if ('refusal' in edit) registration.unreadable.push(`${path}: ${edit.refusal}`);
      else if (edit.change === 'remove') {
        registration.found.push(`${path} (${scope})`);
        registration.entries.push({ path, launch: harness.launchOf(edit.source!) });
      }
    }
    return registration;
  });
}
