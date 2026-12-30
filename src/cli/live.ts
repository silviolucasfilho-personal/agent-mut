// The command line's client of the workspace running for this project: reads what it has open and its step ledger,
// posts actions to it, and prints its board. Also the piped standard input that some commands read.

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { FailureError, logDetail, refusedRequest, unexpectedFailure } from '../core/failures.ts';
import { OLD_SNAPSHOT } from '../old-client.ts';
import type { ActionReport } from '../server.ts';
import type { OpenEntry } from '../agents/open-state.ts';
import type { Busy } from '../agents/runtime.ts';
import type { Json } from '../core/json.ts';
import { sessionColumnsText, switchedOffText } from '../agents/views/state.ts';
import type { BoardState, SwitchedOff } from '../agents/views/state.ts';
import type { InterfaceState } from '../markdown/interface.ts';
import type { LedgerEntry } from '../core/ledger.ts';
import type { Origin } from '../core/store.ts';

/** What a command says when the running workspace was started before it could give its state. */
export const OLDER_WORKSPACE = 'The running workspace is of an earlier version of agent-mut: restart it, then try again.';

/**
 * The workspace running for this project was started before it had the paths the command line reads. It is not stopped:
 * a command must not go on as if there were none.
 */
export class OlderWorkspace extends FailureError {
  constructor() {
    super(refusedRequest({ outcome: 'nothing' }, { reason: OLDER_WORKSPACE }));
  }
}

/** What a running workspace has open and, when asked for, the state of its interface. */
export interface LiveWorkspace {
  /** Missing from a workspace of an earlier version. */
  open?: OpenEntry[] | undefined;
  /** Missing from a workspace of an earlier version. */
  view?: InterfaceState | undefined;
  /** Set while a run is going or an agent works. */
  busy?: Busy | undefined;
}

/** How a read of the workspace on the port ended. `slow` and `failed`: something listens there and was not read. */
export type WorkspaceRead = { kind: 'ok'; live: LiveWorkspace } | { kind: 'not-running' | 'slow' | 'failed' };

/** What to do after a read that was slow or failed. */
export const UNREAD_NEXT = 'Run the command again; if this keeps happening, restart the workspace.';

/** What a command says in place of "the workspace is not running" when it shows the files after such a read. */
export const UNREAD_WORKSPACE = {
  slow: `read from .agent-mut: the running workspace did not answer within 5 seconds. ${UNREAD_NEXT}`,
  failed: `read from .agent-mut: reading the running workspace failed. ${UNREAD_NEXT}`,
};

/** Whether `project`, as a running workspace names it, is this project: another one's may be listening on the port. */
const sameProject = (project: unknown, projectDir: string): boolean => {
  if (typeof project !== 'string') return false;
  try {
    return realpathSync(project) === realpathSync(projectDir);
  } catch {
    // A folder that is not there is not this project.
    return false;
  }
};

/** Whether `fetch` failed because no workspace can be there: the connection was refused, or `fetch` never uses the port. */
function nothingListens(error: unknown): boolean {
  type Cause = { code?: string; message?: string; errors?: Cause[] } | undefined;
  const cause = (error as { cause?: Cause }).cause;
  // `errors`: one for each address that was tried.
  return cause?.message === 'bad port' || (cause?.errors ?? [cause]).every((each) => each?.code === 'ECONNREFUSED');
}

/** Whether what listens on `port` is a version of this project's workspace from before it had a step ledger. */
async function oldestWorkspace(port: number, projectDir: string): Promise<boolean> {
  const response = await fetch(`http://127.0.0.1:${port}${OLD_SNAPSHOT}`, { signal: AbortSignal.timeout(1500) });
  if (!response.ok) return false;
  const body = (await response.json()) as { project?: unknown; messages?: unknown };
  return sameProject(body.project, projectDir) && Array.isArray(body.messages);
}

/** Whether what listens on `port` is an earlier version of another project's workspace: it has no `/api/snapshot`. */
async function anotherEarlierWorkspace(port: number, projectDir: string): Promise<boolean> {
  for (const path of ['/api/steps', OLD_SNAPSHOT]) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(1500) });
      if (!response.ok) continue;
      const { project } = (await response.json()) as { project?: unknown };
      if (typeof project === 'string' && !sameProject(project, projectDir)) return true;
    } catch {
      // This path does not say whose it is.
    }
  }
  return false;
}

async function readSnapshot(port: number, projectDir: string, query: string, timeout: number): Promise<WorkspaceRead> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { kind: 'not-running' };
  const signal = AbortSignal.timeout(timeout);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/snapshot${query}`, { signal });
    // An earlier version has no such path: its step ledger, or else its old snapshot, still says whose workspace it is.
    if (response.status === 404) {
      if ((await liveSteps(port, projectDir)) || (await oldestWorkspace(port, projectDir))) throw new OlderWorkspace();
      if (await anotherEarlierWorkspace(port, projectDir)) return { kind: 'not-running' };
    }
    if (!response.ok) return { kind: 'failed' };
    const body = (await response.json()) as { project?: unknown; open?: unknown; messages?: unknown; view?: InterfaceState; busy?: Busy };
    if (typeof body.project !== 'string') return { kind: 'failed' };
    if (!sameProject(body.project, projectDir)) return { kind: 'not-running' };
    if (Array.isArray(body.open)) return { kind: 'ok', live: { open: body.open as OpenEntry[], view: body.view, busy: body.busy } };
    // An earlier version gives `messages` only: it is running, and what it holds cannot be read.
    return Array.isArray(body.messages) ? { kind: 'ok', live: {} } : { kind: 'failed' };
  } catch (error) {
    if (error instanceof OlderWorkspace) throw error;
    // Also when the time ran out while the body was read.
    if (signal.aborted) return { kind: 'slow' };
    return { kind: nothingListens(error) ? 'not-running' : 'failed' };
  }
}

/** Reads what the workspace running for this project on `port` has open, and says how that ended. */
export async function readLiveSnapshot(port: number, projectDir: string): Promise<WorkspaceRead> {
  return await readSnapshot(port, projectDir, '', 1500);
}

/** As `readLiveSnapshot`, with the state of the interface, which takes longer to build on a large board. */
export async function readLiveWorkspace(port: number, projectDir: string): Promise<WorkspaceRead> {
  return await readSnapshot(port, projectDir, '?view=1', 5000);
}

/** What the workspace running for this project on `port` has open, if there is one that can be read. */
export async function liveSnapshot(port: number, projectDir: string): Promise<LiveWorkspace | undefined> {
  const read = await readLiveSnapshot(port, projectDir);
  return read.kind === 'ok' ? read.live : undefined;
}

/** As `liveSnapshot`, with the state of the interface. */
export async function liveWorkspace(port: number, projectDir: string): Promise<LiveWorkspace | undefined> {
  const read = await readLiveWorkspace(port, projectDir);
  return read.kind === 'ok' ? read.live : undefined;
}

/** The step ledger of the workspace running for this project on `port`, if there is one. */
export async function liveSteps(port: number, projectDir: string): Promise<LedgerEntry[] | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/steps`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { project?: unknown; entries?: unknown };
    if (!sameProject(body.project, projectDir)) return undefined;
    return Array.isArray(body.entries) ? (body.entries as LedgerEntry[]) : undefined;
  } catch {
    return undefined;
  }
}

/** How an action sent by `sendAction` ended. */
export type ActEnd =
  /** The answer holds the action's result. */
  | { end: 'result'; report: ActionReport; applied: boolean; failure?: string }
  /** The run ended and the workspace sent no result. */
  | { end: 'no answer' }
  /** The connection dropped before the answer; `sent` is false when the action never left. */
  | { end: 'lost'; sent: boolean; detail: unknown }
  /** The workspace did not take the request. */
  | { end: 'refused'; status: number; error?: string; detail?: string };

/** A request without a time limit of its own (`fetch` has one), so that a long action is not taken for a lost one. */
function exchange(port: number, path: string, body: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const sent = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json' } }, resolve);
    sent.on('error', reject);
    sent.end(body);
  });
}

/** Sends an action of `act` to the workspace on `port` and waits for the answer, which holds the action's result. */
export async function sendAction(port: number, surfaceId: string, name: string, context: Json): Promise<ActEnd> {
  const id = `cli:${randomUUID()}`;
  let status: number;
  let text = '';
  try {
    const response = await exchange(port, '/api/message?wait=1&origin=cli', JSON.stringify({ version: '1.0', action: { id, name, surfaceId, context } }));
    status = response.statusCode ?? 0;
    response.setEncoding('utf8');
    for await (const chunk of response) text += chunk;
  } catch (error) {
    return { end: 'lost', sent: (error as NodeJS.ErrnoException).code !== 'ECONNREFUSED', detail: error };
  }
  let report: ActionReport & { error?: string; result?: { applied: boolean; failure?: string } };
  try {
    report = JSON.parse(text) as typeof report;
  } catch {
    // Not a message of the server: for the log only.
    return { end: 'refused', status, detail: text.slice(0, 500) };
  }
  if (status < 200 || status >= 300) return { end: 'refused', status, error: report.error };
  const found = report.result;
  if (!found) return { end: 'no answer' };
  return { end: 'result', report, applied: found.applied, ...(found.failure ? { failure: found.failure } : {}) };
}

/** Posts an action to the workspace on `port` and waits for its report; `error` is set when the workspace refuses it. */
export async function postAction(port: number, surfaceId: string, name: string, context: Json, origin: Origin = 'cli'): Promise<{ report?: ActionReport; error?: string }> {
  let response: Response;
  try {
    // Every action sent this way says where from: the workspace writes it in the Activity log.
    response = await fetch(`http://127.0.0.1:${port}/api/message?wait=1&origin=${encodeURIComponent(origin)}`, {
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
  /** The column is switched off. */
  off?: boolean;
  /** `progress`: what the agent of a working spec is doing now, as its board card shows it; only the running workspace knows it. */
  specs: Array<{ ref: string; title: string; dirty: boolean; working?: boolean; waiting?: string; progress?: string }>;
}

export function printBoard(lines: BoardLine[], switchedOff?: SwitchedOff, sessions?: string[], flow?: string): void {
  if (flow) process.stdout.write(`Flow: ${flow}\n`);
  for (const line of lines) {
    // A switched-off column is left out once it is empty.
    if (line.off && line.specs.length === 0) continue;
    process.stdout.write(`${line.column}${line.agent ? ` (${line.agent})` : ''}${line.off ? ' [switched off]' : ''}: ${line.specs.length}\n`);
    for (const spec of line.specs) {
      process.stdout.write(`  ${spec.ref}  ${spec.title}${spec.working ? '  [agent working]' : spec.waiting ? `  [${spec.waiting}]` : spec.dirty ? '  [not shared]' : ''}\n`);
      if (spec.working && spec.progress) process.stdout.write(`      ${spec.progress}\n`);
    }
  }
  if (switchedOff) process.stdout.write(`${switchedOffText(switchedOff)}\n`);
  if (sessions) process.stdout.write(`${sessionColumnsText(sessions)}\n`);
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
    ...(column.off ? { off: true } : {}),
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
