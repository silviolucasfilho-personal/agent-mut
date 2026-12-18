// The coding harnesses an agent can run on. Only a harness whose own tools can be
// switched off completely is offered (Claude Code, Pi and Google Antigravity, whose
// `--mode plan --sandbox` switches off its write tools). The others are known by
// id and name, so they can be shown and refused with a reason.

import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { Tool } from '../core/store.ts';

export interface Harness {
  id: string;
  name: string;
  /** `cli`: a program on the PATH. `api`: a provider's API, called by agent-mut itself. */
  kind: 'cli' | 'api';
  /** The program that is started. An `api` harness has none. */
  program: string;
  /** Set when the harness cannot be chosen: why. */
  unavailable?: string;
}

const CANNOT_SWITCH_OFF = 'not available yet: its tools cannot be switched off';

/** Why the Anthropic API cannot be used right now; not part of the entry, because it depends on the environment. */
export const API_KEY_MISSING = 'not available: ANTHROPIC_API_KEY is not set';

export const HARNESSES: Harness[] = [
  { id: 'claude', name: 'Claude Code', kind: 'cli', program: 'claude' },
  { id: 'pi', name: 'Pi', kind: 'cli', program: 'pi' },
  { id: 'anthropic-api', name: 'Anthropic API', kind: 'api', program: '' },
  { id: 'codex', name: 'Codex CLI', kind: 'cli', program: 'codex', unavailable: CANNOT_SWITCH_OFF },
  { id: 'agy', name: 'Google Antigravity', kind: 'cli', program: 'agy' },
  { id: 'opencode', name: 'OpenCode', kind: 'cli', program: 'opencode', unavailable: CANNOT_SWITCH_OFF },
  { id: 'grok', name: 'Grok', kind: 'cli', program: 'grok', unavailable: CANNOT_SWITCH_OFF },
  { id: 'muse', name: 'Muse Code', kind: 'cli', program: 'muse', unavailable: CANNOT_SWITCH_OFF },
  { id: 'cursor-agent', name: 'Cursor CLI', kind: 'cli', program: 'cursor-agent', unavailable: CANNOT_SWITCH_OFF },
];

export const DEFAULT_HARNESS = 'claude';

/** The harnesses whose agents may have tools: Claude Code and Google Antigravity have their own, agent-mut supplies them for the API. */
export const TOOL_HARNESSES: string[] = ['claude', 'anthropic-api', 'agy'];

export function harnessById(id: string): Harness | undefined {
  return HARNESSES.find((harness) => harness.id === id);
}

/** Why the `traces` tool exists only on an `api` harness. */
export const TRACES_API_ONLY = 'agent-mut provides the tools only on the Anthropic API';

/** Why `tool` cannot be used on the harness `harnessId`, or undefined when it can. `traces` needs a harness of kind `api`. */
export function toolUnavailable(harnessId: string, tool: Tool): string | undefined {
  if (tool !== 'traces' || harnessById(harnessId)?.kind === 'api') return undefined;
  return `not available on ${harnessById(harnessId)?.name ?? harnessId}: ${TRACES_API_ONLY}`;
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
  if (harness.kind === 'api') return;
  if (!lookup(harness.program)) throw new Error(`${harness.name} is not installed: the \`${harness.program}\` program was not found on the PATH.`);
}

/** The checks of saving an agent, in order: the harness is offered, tools fit it, its program is installed. Called once per save. */
export function checkAgentSave(agent: { harness?: string; tools: Tool[] }, lookup: ProgramLookup = onPath): void {
  const id = agent.harness ?? DEFAULT_HARNESS;
  const harness = harnessById(id);
  if (!harness) throw new Error(`Unknown harness "${id}".`);
  if (harness.unavailable) throw new Error(`${harness.name} is ${harness.unavailable}.`);
  if (!TOOL_HARNESSES.includes(harness.id) && agent.tools.length > 0) {
    throw new Error(`${harness.name} cannot have tools: tools are only for Claude Code, Google Antigravity and Anthropic API.`);
  }
  const apiOnly = agent.tools.find((tool) => toolUnavailable(harness.id, tool) !== undefined);
  if (apiOnly) throw new Error(`${harness.name} cannot have the ${apiOnly} tool: ${TRACES_API_ONLY}.`);
  ensureInstalled(harness.id, lookup);
}
