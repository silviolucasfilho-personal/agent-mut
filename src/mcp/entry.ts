// The command of agent-mut's MCP entry, in one of two forms: `agent-mut`, when that is on the PATH, else the Node that
// runs now with this checkout's `bin/agent-mut.ts`. `mcp install` writes it and `doctor` reads it back.

import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onPath } from '../agents/harness.ts';
import type { ProgramLookup } from '../agents/harness.ts';
import { SERVER_NAME } from './harnesses.ts';
import type { Launch } from './harnesses.ts';

export type Form = 'path' | 'node';

/** The script of this checkout, found from this module and not from the current directory. */
export const BIN = fileURLToPath(new URL('../../bin/agent-mut.ts', import.meta.url));

/** The entry that runs agent-mut with `args`; "on the PATH" means the PATH of this process. */
export function entryFor(args: string[], has: ProgramLookup = onPath): Launch & { form: Form } {
  return has(SERVER_NAME) ? { command: SERVER_NAME, args, form: 'path' } : { command: process.execPath, args: [BIN, ...args], form: 'node' };
}

/** Which form an entry has, also one of another or a moved checkout; undefined for any other command. */
export function formOf({ command, args }: Launch): Form | undefined {
  if (command === SERVER_NAME) return 'path';
  return /^node(js)?(\.exe)?$/i.test(basename(command)) && /[\\/]bin[\\/]agent-mut\.ts$/.test(args[0] ?? '') ? 'node' : undefined;
}

/** One sentence that says which form was written, or would be. */
export function describeForm(form: Form, dryRun: boolean): string {
  const start = `The entry command ${dryRun ? 'would be' : 'is'}`;
  return form === 'path' ? `${start} \`${SERVER_NAME}\`, which is on the PATH.` : `${start} Node (${process.execPath}) with ${BIN}, because \`${SERVER_NAME}\` is not on the PATH.`;
}
