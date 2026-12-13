// The coding harnesses an agent can run on. Only a harness whose own tools can be
// switched off completely is offered (Claude Code and Pi). The others are known by
// id and name, so they can be shown and refused with a reason.

import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { Tool } from '../core/store.ts';

export interface Harness {
  id: string;
  name: string;
  /** The program that is started. */
  program: string;
  /** Set when the harness cannot be chosen: why. */
  unavailable?: string;
}

const CANNOT_SWITCH_OFF = 'not available yet: its tools cannot be switched off';

export const HARNESSES: Harness[] = [
  { id: 'claude', name: 'Claude Code', program: 'claude' },
  { id: 'pi', name: 'Pi', program: 'pi' },
  { id: 'codex', name: 'Codex CLI', program: 'codex', unavailable: CANNOT_SWITCH_OFF },
  { id: 'agy', name: 'Google Antigravity', program: 'agy', unavailable: CANNOT_SWITCH_OFF },
  { id: 'opencode', name: 'OpenCode', program: 'opencode', unavailable: CANNOT_SWITCH_OFF },
  { id: 'grok', name: 'Grok', program: 'grok', unavailable: CANNOT_SWITCH_OFF },
  { id: 'muse', name: 'Muse Code', program: 'muse', unavailable: CANNOT_SWITCH_OFF },
  { id: 'cursor-agent', name: 'Cursor CLI', program: 'cursor-agent', unavailable: CANNOT_SWITCH_OFF },
];

export const DEFAULT_HARNESS = 'claude';

export function harnessById(id: string): Harness | undefined {
  return HARNESSES.find((harness) => harness.id === id);
}

/** Looks a program up on the PATH. Injected in tests, so they do not need the real programs. */
export type ProgramLookup = (program: string) => boolean;

export const onPath: ProgramLookup = (program) => {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD').split(';') : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      try {
        accessSync(join(dir, program + extension), constants.X_OK);
        return true;
      } catch {
        // Not in this directory.
      }
    }
  }
  return false;
};

/** Throws, naming the harness, when its program is not on the PATH. */
export function ensureInstalled(harnessId: string, lookup: ProgramLookup = onPath): void {
  const harness = harnessById(harnessId);
  if (!harness) throw new Error(`Unknown harness "${harnessId}".`);
  if (!lookup(harness.program)) throw new Error(`${harness.name} is not installed: the \`${harness.program}\` program was not found on the PATH.`);
}

/** The checks of saving an agent, in order: the harness is offered, tools fit it, its program is installed. Called once per save. */
export function checkAgentSave(agent: { harness?: string; tools: Tool[] }, lookup: ProgramLookup = onPath): void {
  const id = agent.harness ?? DEFAULT_HARNESS;
  const harness = harnessById(id);
  if (!harness) throw new Error(`Unknown harness "${id}".`);
  if (harness.unavailable) throw new Error(`${harness.name} is ${harness.unavailable}.`);
  if (harness.id !== 'claude' && agent.tools.length > 0) {
    throw new Error(`${harness.name} cannot have tools: tools are Claude Code only for now.`);
  }
  ensureInstalled(harness.id, lookup);
}
