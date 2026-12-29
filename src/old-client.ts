// A command line, an `agent-mut mcp serve` or a page of an earlier version still requests the `/a2ui/` paths. Each
// gets the refusal in the one shape it shows its user, and nothing else: nothing is read, run or kept open.

import type { ServerResponse } from 'node:http';
import { olderClient } from './core/failures.ts';

export const OLD_CLIENT = olderClient().text;

/** The snapshot path of an earlier version: the command line also asks it of an app that is too old to have `/api/`. */
export const OLD_SNAPSHOT = '/a2ui/snapshot';

export const OLD_PATHS: ReadonlySet<string> = new Set(['/a2ui/message', OLD_SNAPSHOT, '/a2ui/stream']);

/**
 * The screen that says to restart, as the messages an earlier command reads from a snapshot. `GET /api/snapshot` gives
 * them too: a command of the version before this one reads that path, and would otherwise print nothing.
 */
export function restartMessages(): unknown[] {
  const surface = { surfaceId: 'restart', catalogId: 'urn:agent-mut:catalog:v1', components: [{ id: 'root', component: 'Text', text: OLD_CLIENT }], dataModel: {} };
  return [{ version: '1.0', createSurface: surface }];
}

/**
 * The snapshot as an earlier command reads it. It takes anything but a 2xx with its `project` and a list of messages
 * for "not running", and would then act on the files itself: so the refusal is a screen that holds its text. With
 * `?view=1`, `render` writes that screen and `status` prints the board, whose one column is the text.
 */
function oldSnapshot(projectDir: string, view: boolean): unknown {
  return {
    project: projectDir,
    messages: restartMessages(),
    ...(view ? { view: { apiKeySet: false, panels: [], board: { columns: [{ title: OLD_CLIENT, cards: [] }] } } } : {}),
  };
}

/** Answers a request for one of `OLD_PATHS`, whatever its method. */
export function refuseOldClient(response: ServerResponse, url: URL, projectDir: string): void {
  const answer = (status: number, type: string, body: string): void => {
    response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    response.end(body);
  };
  if (url.pathname === OLD_SNAPSHOT) return answer(200, 'application/json', JSON.stringify(oldSnapshot(projectDir, url.searchParams.get('view') === '1')));
  // An earlier `act` opens the stream first and sends nothing when that fails: it is ended at once, not refused, so
  // that the action is posted and its answer shows the text. A page takes the end for a lost stream and recovers.
  if (url.pathname === '/a2ui/stream') return answer(200, 'text/event-stream', `: ${OLD_CLIENT}\n\n`);
  answer(410, 'application/json', JSON.stringify({ error: OLD_CLIENT }));
}
