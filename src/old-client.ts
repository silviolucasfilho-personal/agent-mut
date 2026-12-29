// A command line, an `agent-mut mcp serve` or a page of an earlier version still requests the `/a2ui/` paths. Each
// gets the refusal in the one shape it shows its user, and nothing else: nothing is read or run.

import type { ServerResponse } from 'node:http';
import { olderClient } from './core/failures.ts';

export const OLD_CLIENT = olderClient().text;

/** Which start of which project the app is (`GET /api/state`). */
type AppState = { startId: string; repo: string };

/** The snapshot path of an earlier version: the command line also asks it of an app that is too old to have `/api/`. */
export const OLD_SNAPSHOT = '/a2ui/snapshot';

export const OLD_PATHS: ReadonlySet<string> = new Set(['/a2ui/message', OLD_SNAPSHOT, '/a2ui/stream']);

/** The tabs an earlier version had: its `render --tab` says there is no such tab unless the screen has it. */
const OLD_TABS = ['Board', 'Dependencies', 'Archived', 'Flow', 'Agents', 'Activity', 'Steps', 'Insights', 'Files', 'Screens'];

/** How long the old stream is held open for a client that does not close it itself. */
const STREAM_HOLD_MS = 30_000;

/**
 * The screen that says to restart, as the messages an earlier command reads from a snapshot: the text, and every old
 * tab holding it too. `GET /api/snapshot` gives them too: a command of the version before this one reads that path, and
 * would otherwise print nothing.
 */
export function restartMessages(): unknown[] {
  const tabs = OLD_TABS.map((title) => ({ title, child: `${title.toLowerCase()}_tab` }));
  const components = [
    { id: 'root', component: 'Column', children: ['restart_text', 'tabs'] },
    { id: 'restart_text', component: 'Text', text: OLD_CLIENT },
    { id: 'tabs', component: 'Tabs', tabs },
    ...tabs.map(({ child }) => ({ id: child, component: 'Text', text: OLD_CLIENT })),
  ];
  return [{ version: '1.0', createSurface: { surfaceId: 'restart', catalogId: 'urn:agent-mut:catalog:v1', components, dataModel: {} } }];
}

/**
 * The snapshot as an earlier command reads it. It takes anything but a 2xx with its `project` and a list of messages
 * for "not running", and would then act on the files itself: so the refusal is a screen that holds its text. With
 * `?view=1`, `render` writes that screen and `status` prints the board, whose one column is the text.
 *
 * `state` is what `GET /api/state` gives. An earlier page asks for it, then for this snapshot, and asks for both again
 * at once, without end, until the two have the same `startId`.
 */
function oldSnapshot(projectDir: string, state: AppState, view: boolean): unknown {
  return {
    project: projectDir,
    ...state,
    messages: restartMessages(),
    ...(view ? { view: { apiKeySet: false, panels: [], board: { columns: [{ title: OLD_CLIENT, cards: [] }] } } } : {}),
  };
}

/** Answers a request for one of `OLD_PATHS`, whatever its method. */
export function refuseOldClient(response: ServerResponse, url: URL, projectDir: string, state: AppState): void {
  const head = (status: number, type: string): void => {
    response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  };
  const json = (status: number, body: unknown): void => {
    head(status, 'application/json');
    response.end(JSON.stringify(body));
  };
  if (url.pathname === OLD_SNAPSHOT) return json(200, oldSnapshot(projectDir, state, url.searchParams.get('view') === '1'));
  if (url.pathname !== '/a2ui/stream') return json(410, { error: OLD_CLIENT });
  // An earlier `act` opens the stream, posts the action, and takes a stream that ends before the answer of the post for
  // a lost connection. So the stream is neither refused nor ended: the client closes it once it has read the refusal.
  head(200, 'text/event-stream');
  response.write(`: ${OLD_CLIENT}\n\n`);
  const limit = setTimeout(() => response.end(), STREAM_HOLD_MS);
  response.on('close', () => clearTimeout(limit));
}
