// The command line's client of the workspace running for this project: reads its surfaces and its step ledger,
// posts actions to it, and prints its board. Also the piped standard input that some commands read.

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { logDetail, refusedRequest, unexpectedFailure } from '../core/failures.ts';
import type { ActionReport } from '../server.ts';
import type { Json, ServerMessage } from '../a2ui/protocol.ts';
import type { BoardState } from '../agents/views/state.ts';
import type { InterfaceState } from '../markdown/interface.ts';
import type { LedgerEntry } from '../core/ledger.ts';
import type { Origin } from '../core/store.ts';

/** What a command says when the running workspace was started before it could give its state. */
export const OLDER_WORKSPACE = 'The running workspace is of an earlier version of agent-mut: restart it, then try again.';

/** The surfaces of a running workspace and, when asked for, the state of its interface. */
export interface LiveWorkspace {
  messages: ServerMessage[];
  /** Missing from a workspace of an earlier version. */
  view?: InterfaceState | undefined;
}

async function readSnapshot(port: number, projectDir: string, query: string, timeout: number): Promise<LiveWorkspace | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/a2ui/snapshot${query}`, { signal: AbortSignal.timeout(timeout) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { project?: unknown; messages?: unknown; view?: InterfaceState };
    // Another project's workspace may be listening on this port.
    if (typeof body.project !== 'string' || realpathSync(body.project) !== realpathSync(projectDir)) return undefined;
    return Array.isArray(body.messages) ? { messages: body.messages as ServerMessage[], view: body.view } : undefined;
  } catch {
    return undefined;
  }
}

/** The surfaces of the workspace running for this project on `port`, if there is one. */
export async function liveSnapshot(port: number, projectDir: string): Promise<ServerMessage[] | undefined> {
  return (await readSnapshot(port, projectDir, '', 1500))?.messages;
}

/** As `liveSnapshot`, with the state of the interface, which takes longer to build on a large board. */
export async function liveWorkspace(port: number, projectDir: string): Promise<LiveWorkspace | undefined> {
  return await readSnapshot(port, projectDir, '?view=1', 5000);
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

/** How an action sent by `sendAction` ended. */
export type ActEnd =
  /** `actionResult` arrived. */
  | { end: 'result'; report: ActionReport; applied: boolean; failure?: string }
  /** The run ended and the workspace sent no result. */
  | { end: 'no answer' }
  /** The connection dropped before the result; `sent` is false when the action never left. */
  | { end: 'lost'; sent: boolean; detail: unknown }
  /** The workspace did not take the request. */
  | { end: 'refused'; status: number; error?: string; detail?: string };

/** A request without a time limit of its own (`fetch` has one), so that a long action is not taken for a lost one. */
function exchange(port: number, path: string, body?: string, signal?: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const sent = request({ host: '127.0.0.1', port, path, signal, method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : { 'content-type': 'application/json' } }, resolve);
    sent.on('error', reject);
    sent.end(body);
  });
}

/** The `actionResult` of `id` on the stream, or undefined when the stream ends without it. */
async function resultOn(stream: IncomingMessage, id: string): Promise<{ applied: boolean; failure?: string } | undefined> {
  let buffer = '';
  stream.setEncoding('utf8');
  try {
    for await (const chunk of stream) {
      buffer += chunk;
      const events = buffer.split('\n\n');
      buffer = events.pop()!;
      for (const event of events) {
        if (!event.startsWith('data: ')) continue;
        const { actionResult } = JSON.parse(event.slice('data: '.length)) as { actionResult?: { id: string; applied: boolean; failure?: string } };
        if (actionResult?.id === id) return actionResult;
      }
    }
  } catch {
    // A dropped or unreadable stream has no result.
  }
  return undefined;
}

/** Sends an action of `act` to the workspace on `port` and waits for its `actionResult` on the stream. */
export async function sendAction(port: number, surfaceId: string, name: string, context: Json): Promise<ActEnd> {
  const id = `cli:${randomUUID()}`;
  const closing = new AbortController();
  try {
    let stream: IncomingMessage;
    try {
      // Listening before the action is sent, so that a result that comes at once is not missed.
      stream = await exchange(port, '/a2ui/stream', undefined, closing.signal);
    } catch (error) {
      return { end: 'lost', sent: false, detail: error };
    }
    const result = resultOn(stream, id);
    const ended = new Promise<undefined>((resolve) => void result.then((found) => found ?? resolve(undefined)));
    const answer = (async () => {
      const response = await exchange(port, '/a2ui/message?wait=1&origin=cli', JSON.stringify({ version: '1.0', action: { id, name, surfaceId, context } }), closing.signal);
      let text = '';
      response.setEncoding('utf8');
      for await (const chunk of response) text += chunk;
      return { status: response.statusCode ?? 0, text };
    })();
    let response: { status: number; text: string } | undefined;
    try {
      response = await Promise.race([answer, ended]);
    } catch (error) {
      return { end: 'lost', sent: true, detail: error };
    }
    // The aborted request rejects later: nobody waits for it any more.
    answer.catch(() => {});
    if (!response) return { end: 'lost', sent: true, detail: 'the stream ended before the result' };
    let report: ActionReport & { error?: string; answered?: boolean };
    try {
      report = JSON.parse(response.text) as typeof report;
    } catch {
      // Not a message of the server: for the log only.
      return { end: 'refused', status: response.status, detail: response.text.slice(0, 500) };
    }
    if (response.status < 200 || response.status >= 300) return { end: 'refused', status: response.status, error: report.error };
    if (!report.answered) return { end: 'no answer' };
    const found = await result;
    if (!found) return { end: 'lost', sent: true, detail: 'the stream ended before the result' };
    return { end: 'result', report, applied: found.applied, ...(found.failure ? { failure: found.failure } : {}) };
  } finally {
    closing.abort();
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
    logDetail('cli', error);
    return { error: unexpectedFailure({ outcome: 'unknown' }, { cause: 'lost connection' }).text };
  }
  const answer = (await response.json().catch(() => ({}))) as ActionReport & { error?: string };
  if (!response.ok) {
    logDetail('cli', answer.error ?? `the workspace answered ${response.status}`);
    const unknown = response.status === 404 && answer.error?.startsWith('unknown action');
    if (unknown) return { error: refusedRequest({ outcome: 'nothing' }, { unknownAction: true }).text };
    // The server's message when the answer has one.
    return { error: answer.error || unexpectedFailure({ outcome: 'unknown' }).text };
  }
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

/** The board as the running workspace shows it, with its filter of the Done column. */
export function liveBoard(board: BoardState): BoardLine[] {
  return board.columns.map((column) => ({
    column: column.title,
    agent: column.agent || undefined,
    specs: column.cards.map(({ ref, title, state, progress }) => ({
      ref,
      title,
      dirty: state === 'not shared',
      working: state === 'agent working',
      waiting: state.startsWith('human needed') ? state : undefined,
      ...(progress ? { progress } : {}),
    })),
  }));
}

export async function stdinText(): Promise<string> {
  if (process.stdin.isTTY) return '';
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.trim();
}
