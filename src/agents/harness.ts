// The coding harnesses an agent can run on. Only harnesses whose own tools can be
// switched off completely are offered (Claude Code and Pi). The others are known by id
// and name, so an issue that names one is understood, but they cannot be chosen: without
// a sandbox of agent-mut's own, an agent meant to rewrite text could read files on the
// machine, and its answer is posted to a public issue.

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { DEFAULT_HARNESS } from '../core/store.ts';
import type { HarnessId } from '../core/store.ts';

export interface HarnessInfo {
  id: HarnessId;
  name: string;
  /** The program that is started; also the id. */
  program: string;
  /** Why the harness cannot be chosen; unset for an offered harness. */
  unavailable?: string;
}

const NO_SWITCH = 'its tools cannot be switched off';

/** Every harness agent-mut knows. The first two are offered. */
export const HARNESSES: HarnessInfo[] = [
  { id: 'claude', name: 'Claude Code', program: 'claude' },
  { id: 'pi', name: 'Pi', program: 'pi' },
  { id: 'codex', name: 'Codex CLI', program: 'codex', unavailable: NO_SWITCH },
  { id: 'agy', name: 'Google Antigravity', program: 'agy', unavailable: NO_SWITCH },
  { id: 'opencode', name: 'OpenCode', program: 'opencode', unavailable: NO_SWITCH },
  { id: 'grok', name: 'Grok', program: 'grok', unavailable: NO_SWITCH },
  { id: 'muse', name: 'Muse Code', program: 'muse', unavailable: NO_SWITCH },
  { id: 'cursor-agent', name: 'Cursor CLI', program: 'cursor-agent', unavailable: NO_SWITCH },
];

export const infoOf = (id: HarnessId): HarnessInfo => HARNESSES.find((h) => h.id === id)!;

/** The harness an agent runs on: Claude Code unless it says otherwise. */
export const harnessOf = (agent: { harness?: HarnessId }): HarnessId => agent.harness ?? DEFAULT_HARNESS;

/** Refuses a harness that cannot be chosen, with the reason. */
export function assertAvailable(id: HarnessId): void {
  const info = infoOf(id);
  if (info.unavailable) throw new Error(`The harness "${id}" (${info.name}) is not available yet: ${info.unavailable}.`);
}

export const PI_TOOLS_MESSAGE = 'Tools are Claude Code only for now: an agent on Pi has no tools. Remove the tools or choose Claude Code.';

/** Whether a program of that name is an executable file in a directory of PATH. */
export function onPath(program: string, pathEnv: string | undefined = process.env.PATH): boolean {
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, program);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      // Not here; try the next directory.
    }
  }
  return false;
}

export type ProgramLookup = (program: string) => boolean;

let defaultLookup: ProgramLookup = (program) => onPath(program);

/** Replaces the PATH lookup everywhere it is not given explicitly; for tests. Returns the one it replaced. */
export function setProgramLookup(lookup: ProgramLookup): ProgramLookup {
  const previous = defaultLookup;
  defaultLookup = lookup;
  return previous;
}

/** Throws an error that names the harness when its program is not on the PATH. */
export function ensureInstalled(id: HarnessId, lookup: ProgramLookup = defaultLookup): void {
  const info = infoOf(id);
  if (!lookup(info.program)) {
    throw new Error(`The harness "${id}" (${info.name}) is not installed: no \`${info.program}\` was found on the PATH.`);
  }
}

/** Strips terminal control sequences (colours, cursor moves, bells and other control characters). */
export function stripControl(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

interface PiEvent {
  type?: string;
  message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
}

/**
 * Reads Pi's output (one JSON event per line): the text of the last assistant
 * `message_end`, whose last fenced `json` block is the answer. An assistant message
 * that stopped with `error` fails with Pi's own message.
 */
export function parsePiOutput(output: string): unknown {
  let last: PiEvent['message'];
  for (const line of output.split('\n')) {
    let event: PiEvent;
    try {
      event = JSON.parse(line.trim());
    } catch {
      continue;
    }
    if (event && event.type === 'message_end' && event.message?.role === 'assistant') last = event.message;
  }
  if (!last) throw new Error('Pi gave no answer: its output has no assistant message.');
  if (last.stopReason === 'error') throw new Error(`Pi failed: ${String(last.errorMessage ?? 'unknown error').slice(0, 300)}`);
  const parts = Array.isArray(last.content) ? last.content : [];
  const text = stripControl(
    parts
      .map((part) => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' ? String((part as { text?: unknown }).text ?? '') : ''))
      .join(''),
  );
  const blocks = [...text.matchAll(/```json[ \t]*\r?\n([\s\S]*?)\r?\n?```/g)];
  const block = blocks.at(-1);
  if (!block) throw new Error(`Pi gave no JSON answer: ${text.trim().slice(0, 300)}`);
  try {
    return JSON.parse(block[1]!);
  } catch {
    throw new Error(`Pi gave an answer that is not valid JSON: ${block[1]!.trim().slice(0, 300)}`);
  }
}

/** The arguments Pi is started with: exactly these, plus the model when the agent names one. */
export function piArgs(prompt: string, model?: string): string[] {
  return ['--print', prompt, '--mode', 'json', '--no-tools', '--no-extensions', '--no-skills', '--no-mcp', '--no-session', ...(model ? ['--model', model] : [])];
}

/** The prompt for Pi, which has no system prompt flag or schema flag: both go into the text. */
export function piPrompt(system: string, prompt: string, schema: Record<string, unknown>): string {
  return [
    system,
    '',
    'Your final message must end with the answer as one fenced ```json block holding one JSON object that matches this JSON Schema:',
    JSON.stringify(schema),
    '',
    prompt,
  ].join('\n');
}
