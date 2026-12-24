// The command line's client of the workspace running for this project: reads its surfaces and its step ledger,
// posts actions to it, and prints its board. Also the piped standard input that some commands read.

import { realpathSync } from 'node:fs';
import type { ActionReport } from '../server.ts';
import { surfacesOf } from '../a2ui/markdown.ts';
import { getPointer } from '../a2ui/protocol.ts';
import type { Json, ServerMessage } from '../a2ui/protocol.ts';
import { APP_SURFACE } from '../agents/dashboard.ts';
import type { LedgerEntry } from '../core/ledger.ts';
import type { Origin } from '../core/store.ts';

/** The surfaces of the workspace running for this project on `port`, if there is one. */
export async function liveSnapshot(port: number, projectDir: string): Promise<ServerMessage[] | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/a2ui/snapshot`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { project?: unknown; messages?: unknown };
    // Another project's workspace may be listening on this port.
    if (typeof body.project !== 'string' || realpathSync(body.project) !== realpathSync(projectDir)) return undefined;
    return Array.isArray(body.messages) ? (body.messages as ServerMessage[]) : undefined;
  } catch {
    return undefined;
  }
}

/** The step ledger of the workspace running for this project on `port`, if there is one. */
export async function liveSteps(port: number, projectDir: string): Promise<LedgerEntry[] | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/steps`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { project?: unknown; entries?: unknown };
    if (typeof body.project !== 'string' || realpathSync(body.project) !== realpathSync(projectDir)) return undefined;
    return Array.isArray(body.entries) ? (body.entries as LedgerEntry[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Posts an action to the workspace on `port` and waits for its report; `error` is set when the workspace refuses it. */
export async function postAction(port: number, surfaceId: string, name: string, context: Json, origin: Origin = 'cli'): Promise<{ report?: ActionReport; error?: string }> {
  let response: Response;
  try {
    // Every action sent this way says where from: the workspace writes it in the Activity log.
    response = await fetch(`http://127.0.0.1:${port}/a2ui/message?wait=1&origin=${encodeURIComponent(origin)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.0', action: { name, surfaceId, context } }),
    });
  } catch (error) {
    return { error: `The workspace on port ${port} stopped answering (${error instanceof Error ? error.message : String(error)}). Nothing was changed.` };
  }
  const answer = (await response.json().catch(() => ({}))) as ActionReport & { error?: string };
  if (!response.ok) return { error: answer.error ?? `The workspace answered ${response.status}` };
  return { report: answer };
}

interface BoardLine {
  column: string;
  agent?: string;
  /** `progress`: what the agent of a working spec is doing now, as its board card shows it; only the running workspace knows it. */
  specs: Array<{ ref: string; title: string; dirty: boolean; working?: boolean; waiting?: string; progress?: string }>;
}

export function printBoard(lines: BoardLine[]): void {
  for (const line of lines) {
    process.stdout.write(`${line.column}${line.agent ? ` (${line.agent})` : ''}: ${line.specs.length}\n`);
    for (const spec of line.specs) {
      process.stdout.write(`  ${spec.ref}  ${spec.title}${spec.working ? '  [agent working]' : spec.waiting ? `  [${spec.waiting}]` : spec.dirty ? '  [not shared]' : ''}\n`);
      if (spec.working && spec.progress) process.stdout.write(`      ${spec.progress}\n`);
    }
  }
}

/** One line per spec an agent works on, with what it is doing now: `  #12  builder · call-model · request 7 · 3 min`. */
export function workingLines(lines: BoardLine[]): string[] {
  return lines.flatMap((line) => line.specs.filter((spec) => spec.working && spec.progress).map((spec) => `  ${spec.ref}  ${spec.progress}`));
}

/** The board as the running workspace shows it. */
export function liveBoard(live: ServerMessage[]): BoardLine[] {
  const data = surfacesOf(live).find((view) => view.surfaceId === APP_SURFACE)?.dataModel ?? {};
  const columns = getPointer(data, '/flow/columns');
  const board = getPointer(data, '/board');
  const cardsOf = (id: string): Json[] => {
    const cards = board && typeof board === 'object' && !Array.isArray(board) ? board[id] : undefined;
    return Array.isArray(cards) ? cards : [];
  };
  const text = (value: Json | undefined): string => (typeof value === 'string' ? value : '');
  return (Array.isArray(columns) ? columns : []).map((column) => {
    const c = column as { [key: string]: Json };
    const selected = Array.isArray(c.agentSel) ? text(c.agentSel[0]) : '';
    return {
      column: text(c.title),
      agent: selected && selected !== 'none' ? selected : undefined,
      specs: cardsOf(text(c.id)).map((card) => {
        const k = card as { [key: string]: Json };
        const state = text(k.state);
        return {
          ref: text(k.ref),
          title: text(k.title),
          dirty: state === 'not shared',
          working: state === 'agent working',
          waiting: state.startsWith('human needed') ? state : undefined,
          ...(text(k.progress) ? { progress: text(k.progress) } : {}),
        };
      }),
    };
  });
}

export async function stdinText(): Promise<string> {
  if (process.stdin.isTTY) return '';
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.trim();
}
