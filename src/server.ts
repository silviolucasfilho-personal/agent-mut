// Local HTTP server. A2UI messages go to the renderer as server-sent events (one
// JSON message per event); the renderer posts user actions back.

import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { catalogDocument } from './a2ui/catalog.ts';
import type { ActionResultMessage, ActionViewMessage, PanelView, ServerMessage, UserAction } from './a2ui/protocol.ts';
import { Surfaces } from './a2ui/surfaces.ts';
import { AREAS, ApiRefusal, autoSyncLabel } from './api/areas.ts';
import type { ApiContext } from './api/areas.ts';
import { createRedactor, free } from './api/redact.ts';
import { StateStream } from './api/stream.ts';
import { healthState } from './agents/actions/doctor.ts';
import { settingsLine } from './agents/actions/settings.ts';
import { builtinAgents, changeSpec } from './agents/builtin.ts';
import type { Bus } from './bus/bus.ts';
import { describeAssistant, effectiveAssistant } from './agents/assistant-setting.ts';
import { Dashboard } from './agents/dashboard.ts';
import type { ProgramLookup } from './agents/harness.ts';
import type { Llm } from './agents/llm.ts';
import { Runtime, langfuseOf } from './agents/runtime.ts';
import { instructionsCopy } from './agents/instructions.ts';
import { noopLangfuse } from './langfuse.ts';
import type { Langfuse } from './langfuse.ts';
import { panelReads } from './langfuse-commands.ts';
import { sessionUrl, traceUrl } from './langfuse-links.ts';
import type { LangfuseReader } from './langfuse-read.ts';
import { stepRecorder, traceRepo } from './agents/step-trace.ts';
import { traceSession } from './trace-step.ts';
import { DEFAULT_CONTENT_MODE, describeContentMode } from './trace-content.ts';
import { originOf } from './core/activity.ts';
import { interfaceState } from './markdown/interface.ts';
import type { InterfaceState } from './markdown/interface.ts';
import { refusedRequest } from './core/failures.ts';
import type { ChangeKind, Spec, Store } from './core/store.ts';
import { AutoSync } from './github/autosync.ts';
import type { AutoSyncOptions } from './github/autosync.ts';
import type { GitHub } from './github/gh.ts';
import { currentStanding, describeStanding } from './github/roles.ts';

const WEB_DIR = join(import.meta.dirname, '..', 'web');
const MERMAID_DIR = join(import.meta.dirname, '..', 'node_modules', 'mermaid', 'dist');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const MAX_BODY = 1_000_000;
/** The answer to an action of a page that was loaded from another start of the app, or from another project. */
export const STALE_PAGE = refusedRequest({ outcome: 'nothing' }, { reason: 'The app was restarted, or another project now runs at this address.' }).text;

/** The files of `web/` as they are now: an updated checkout takes effect only after a restart. */
function readWeb(dir: string): Map<string, string> {
  const files = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile());
  return new Map(files.map((entry) => [entry.name, readFileSync(join(dir, entry.name), 'utf8')]));
}

export interface App {
  /** Automatic sync; call start() once the workspace is serving. Undefined without a GitHub repository. */
  autoSync: AutoSync | undefined;
  server: Server;
  runtime: Runtime;
  surfaces: Surfaces;
  /** The state of the interface as it is now, for the Markdown view (`src/markdown/`). */
  view(): InterfaceState;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        reject(new Error('Request body is too large.'));
        request.destroy();
      }
    });
    request.on('end', () => resolve(body));
    request.on('error', reject);
  });
}

/**
 * Only frames are restricted: none may load an address, so that the document of a free HTML page (`HtmlFrame`, a
 * `srcdoc` frame, which loads none) cannot send data away by navigating itself.
 */
const PAGE_CSP = "frame-src 'none'";

function send(response: ServerResponse, status: number, body: string, type = 'application/json'): void {
  // `x-dns-prefetch-control` is best effort against the connection hints of a free HTML page, not a guarantee.
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': PAGE_CSP, 'x-dns-prefetch-control': 'off' });
  response.end(body);
}

export interface ActionReport {
  /** The status line the action left, or null when it did not write one. */
  status: string | null;
  /** Specs that an agent is still working on. */
  running: number;
  /** The failure message of the action, when its handler gave one. */
  failure?: string;
  /** Set with `failure`: false when nothing was applied. */
  applied?: boolean;
}

/** Runs an action and tells what the agents answered. `onResult` gets the action's result, as `Runtime.dispatch` does. */
export async function runAndReport(
  runtime: Runtime,
  action: Pick<UserAction, 'name' | 'context'> & { surfaceId?: string; sourceComponentId?: string; host?: boolean },
  onResult?: (applied: boolean, failure?: string, line?: string, view?: PanelView) => void,
): Promise<ActionReport> {
  const { dashboard, store } = runtime.context;
  const read = (): string => dashboard.headerData().status;
  // Cleared first, so that an answer equal to the previous one still counts as an answer.
  const before = read();
  dashboard.status('');
  let failed: { failure: string; applied: boolean } | undefined;
  await runtime.dispatch(action, (applied, failure, line, view) => {
    if (failure) failed = { failure, applied };
    onResult?.(applied, failure, line, view);
  });
  const status = read();
  if (!status) dashboard.status(before);
  return { status: status || null, running: store.running.size, ...failed };
}

export function createApp(options: {
  store: Store;
  llm: Llm;
  github: GitHub | undefined;
  autoSync?: Partial<AutoSyncOptions>;
  lookup?: ProgramLookup;
  langfuse?: Langfuse;
  /** Reads the project id for the Spec panel's link to an issue's traces, the rows and trees of its Traces section, and the traces for the tools of an agent granted `traces`. */
  reader?: LangfuseReader;
  apiKeySet?: boolean;
  /** The peer of this process, which claims the specs it moves and works on; left out without GitHub. */
  bus?: Bus;
  /** Replaces the directory of the browser's files; tests set it to change one under a running app. */
  webDir?: string;
  /** How often the state stream looks at the stored state; tests shorten it. */
  pollMs?: number;
}): App {
  const { store, llm, github } = options;
  const web = readWeb(options.webDir ?? WEB_DIR);
  // Which start of which project this is: a page learns both before anything else (see web/recover.js).
  const state = { startId: randomUUID(), repo: github?.repo ?? store.projectDir };
  const surfaces = new Surfaces();
  const langfuse = options.langfuse ?? noopLangfuse;
  // The *Langfuse* button of the header opens the rest; the line keeps the content mode.
  const connected = langfuse.enabled && langfuse.host ? ` · ${describeContentMode(langfuse.content ?? DEFAULT_CONTENT_MODE)}` : '';
  const apiKeySet = options.apiKeySet ?? false;
  // When the API answers the Ask box, the header says so instead of the CLI's model.
  const info = (): string => {
    const { harness, model } = effectiveAssistant(store, apiKeySet);
    const answering = harness === 'anthropic-api' ? `Ask box: ${describeAssistant(llm, harness, model)}` : `model: ${llm.name}`;
    return `${github ? github.repo : 'local only (no GitHub repository)'} · ${answering}${connected}`;
  };
  const dashboard = new Dashboard(store, surfaces, info());
  dashboard.apiKeySet = apiKeySet;
  const { bus } = options;
  if (bus) dashboard.claimedHere = (issue) => bus.claimedHere(issue);
  const clients = new Set<ServerResponse>();
  // The JSON API and its state stream, beside the A2UI ones. Each answer and event goes through a redactor of its own,
  // which reads the configuration as it is then.
  const redact = (value: unknown): unknown => createRedactor({ projectDir: store.projectDir })(value);
  const stream = new StateStream(store.projectDir, redact, options.pollMs);
  const areasOf = (source: ChangeKind | 'progress'): string[] => AREAS.filter((area) => area.memory.includes(source)).map((area) => area.name);
  store.on('change', (kind: ChangeKind) => stream.notify({ areas: areasOf(kind) }));
  store.on('progress', (spec: string) => stream.notify({ areas: areasOf('progress'), spec }));
  dashboard.claimListener = () => stream.notify({ areas: ['spec'] });
  // What only this process holds: the status line and what the panels read.
  dashboard.panelListener = (areas) => stream.notify({ areas });
  // Each write, also of the text that is there already: a page reports a failure that came again.
  dashboard.statusListener = (text) => stream.send({ status: free(text) });
  let traceLink: ((spec: Spec) => string | undefined) | undefined;
  let traceLinkOf: ((traceId: string) => string) | undefined;
  let admin = false;
  const showAutoSync = (): void => {
    if (!autoSync) return;
    stream.notify({ areas: ['settings', 'header'] });
    dashboard.setAppData('/autoSync', autoSyncLabel({ on: autoSync.on, failing: autoSync.failing }));
  };
  const autoSync: AutoSync | undefined = github
    ? new AutoSync(
        store,
        github,
        {
          // Somebody can only be typing in the editor while a renderer is connected.
          editing: () => (clients.size > 0 || stream.watched ? dashboard.editingSpec : undefined),
          changed: showAutoSync,
          problem: (text) => dashboard.status(`⚠ ${text}`),
          // The no-op when Langfuse is off: the sync then behaves as before.
          record: stepRecorder({ store, github, langfuse }),
          instructions: instructionsCopy(store, langfuseOf({ store, langfuse })),
          // `runtime` is made below; a sync runs only after the server has started.
          move: (id, column) => void changeSpec(runtime.context, id, { column }),
        },
        options.autoSync,
      )
    : undefined;
  const reader = options.reader;
  // The `traces` tools of an agent read through the same reader; without Langfuse they answer one fixed sentence.
  const runtime = new Runtime({ store, surfaces, dashboard, llm, github, autoSync, bus: options.bus, lookup: options.lookup, langfuse, apiKeySet, reader: langfuse.enabled ? reader : undefined }, builtinAgents);
  dashboard.start();
  // The link needs the project id, one request away: the panel shows it once it is known, and never waits for it.
  if (langfuse.enabled && reader) {
    // The Traces section reads through the same functions as `agent-mut langfuse traces | show`; the keys stay here.
    dashboard.setTraceReads(panelReads(reader, () => traceRepo(runtime.context), undefined, langfuse.content ?? DEFAULT_CONTENT_MODE));
    void reader.projectId().then(
      (projectId) => {
        traceLink = (spec) => (spec.issue === undefined ? undefined : sessionUrl({ baseUrl: reader.baseUrl, projectId }, traceSession(traceRepo(runtime.context), spec)));
        // The *Open* link of a History row, built as the Traces section builds its own.
        traceLinkOf = (traceId) => traceUrl({ baseUrl: reader.baseUrl, projectId }, traceId);
        dashboard.setTraceLink(traceLink, traceLinkOf);
        stream.notify({ areas: ['spec'] });
      },
      () => {},
    );
  }
  showAutoSync();
  store.on('change', (kind: string) => {
    if (kind === 'assistant') dashboard.setAppData('/info', info());
  });
  // The role is read once and read again at each sync; a change of the store shows the cached one.
  let shownRoles = '';
  const showRoles = (): void => {
    void currentStanding(github).then((standing) => {
      admin = standing.role === 'admin';
      dashboard.setAdmin(admin);
      const text = describeStanding(standing);
      if (text === shownRoles) return;
      shownRoles = text;
      dashboard.setAppData('/roles', text);
      stream.notify({ areas: ['flow', 'agents', 'settings'] });
    });
  };
  store.on('change', showRoles);
  showRoles();

  const write = (response: ServerResponse, message: ServerMessage | ActionResultMessage | ActionViewMessage | { version: '1.0'; appState: typeof state }): void => {
    // A client the server has ended, or whose connection is gone before its request says so.
    if (response.writableEnded || response.destroyed) {
      clients.delete(response);
      return;
    }
    response.write(`data: ${JSON.stringify(message)}\n\n`);
  };
  surfaces.on('message', (message: ServerMessage) => {
    for (const client of clients) write(client, message);
  });

  const apiContext: ApiContext = {
    store,
    apiKeySet,
    info,
    roles: () => shownRoles || 'Your role: reading from GitHub…',
    admin: () => admin,
    autoSync: () => ({ available: autoSync !== undefined, on: autoSync?.on === true, failing: autoSync?.failing === true }),
    claimedHere: (issue) => bus?.claimedHere(issue) === true,
    traceLink: () => traceLink,
    traceUrl: () => traceLinkOf,
    dashboard,
    settingsLine: () => settingsLine(runtime.context),
    health: () => healthState(store),
    langfuseOn: () => langfuse.enabled,
  };

  const view = (): InterfaceState => interfaceState(store, dashboard.held(), dashboard.clock());

  // The server acts on GitHub and runs the model for whoever can post to it, so it
  // only answers requests addressed to this machine: a web page elsewhere cannot
  // reach it through DNS rebinding (Host) or a cross-site form or fetch (Origin).
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const port = request.socket.localPort;
      const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      const allowedOrigins = allowedHosts.map((host) => `http://${host}`);
      if (!allowedHosts.includes(request.headers.host ?? '')) return send(response, 403, '{"error":"forbidden host"}');

      if (request.method === 'GET' && url.pathname === '/a2ui/stream') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        response.write('retry: 1000\n\n');
        write(response, { version: '1.0', appState: state });
        for (const message of surfaces.snapshot()) write(response, message);
        clients.add(response);
        request.on('close', () => clients.delete(response));
        return;
      }

      // The current surfaces in one answer: `/api/snapshot` for the command line, `/a2ui/snapshot` for a page that
      // recovers. With `?view=1`, also the state that `render` and `status` write their answer from. `project` tells the
      // command line whose workspace this is.
      if (request.method === 'GET' && (url.pathname === '/api/snapshot' || url.pathname === '/a2ui/snapshot')) {
        const asked = url.searchParams.get('view') === '1';
        // As an area does: what another process wrote is read first.
        if (asked) store.readChanges();
        return send(response, 200, JSON.stringify({ project: store.projectDir, ...state, messages: surfaces.snapshot(), ...(asked ? { view: view() } : {}) }));
      }

      if (request.method === 'GET' && url.pathname === '/api/state') {
        return send(response, 200, JSON.stringify(state));
      }

      // The JSON API and its stream, for the web app only. A page names this start of the app (and may name its project)
      // in the query, since an EventSource sends no headers of its own.
      if (request.method === 'GET' && (url.pathname === '/api/stream' || url.pathname.startsWith('/api/areas/'))) {
        const origin = request.headers.origin;
        if (origin !== undefined && !allowedOrigins.includes(origin)) return send(response, 403, '{"error":"forbidden origin"}');
        const repo = url.searchParams.get('repo');
        // Without the project's name, which is a local directory when there is no GitHub repository.
        if (url.searchParams.get('startId') !== state.startId || (repo !== null && repo !== state.repo)) {
          return send(response, 409, JSON.stringify({ error: STALE_PAGE, startId: state.startId }));
        }
        if (url.pathname === '/api/stream') return stream.add(response);
        const name = url.pathname.slice('/api/areas/'.length);
        const area = AREAS.find((one) => one.name === name);
        try {
          if (!area) throw new ApiRefusal(404, 'There is no such area.');
          store.readChanges();
          return send(response, 200, JSON.stringify(redact(area.read(apiContext, url.searchParams))));
        } catch (error) {
          if (!(error instanceof ApiRefusal)) throw error;
          return send(response, error.status, JSON.stringify(redact({ error: error.message })));
        }
      }

      // The step ledger, for `agent-mut steps`.
      if (request.method === 'GET' && url.pathname === '/api/steps') {
        return send(response, 200, JSON.stringify({ project: store.projectDir, entries: store.steps() }));
      }

      if (request.method === 'GET' && url.pathname === '/a2ui/catalog.json') {
        return send(response, 200, JSON.stringify(catalogDocument(), null, 2));
      }

      // `/api/message` takes the actions of the command line and MCP, `/a2ui/message` those of a page.
      // `/api/activity`: what the page reported while it could not reach the server, logged with the text it showed.
      if (request.method === 'POST' && (url.pathname === '/api/message' || url.pathname === '/a2ui/message' || url.pathname === '/api/activity')) {
        const origin = request.headers.origin;
        if (origin !== undefined && !allowedOrigins.includes(origin)) return send(response, 403, '{"error":"forbidden origin"}');
        if (!(request.headers['content-type'] ?? '').startsWith('application/json')) {
          return send(response, 415, '{"error":"content-type must be application/json"}');
        }
        let message: { action?: { id?: unknown; name?: unknown; context?: unknown; surfaceId?: unknown; sourceComponentId?: unknown; windowId?: unknown; startId?: unknown; host?: unknown }; error?: { message?: unknown } };
        try {
          message = JSON.parse(await readBody(request));
        } catch {
          return send(response, 400, '{"error":"invalid JSON"}');
        }
        if (url.pathname === '/api/activity') {
          const { text, repo } = (message ?? {}) as { text?: unknown; repo?: unknown };
          // A page of another project that ran at this address. The same project after a restart is still logged.
          if (repo !== undefined && repo !== state.repo) return send(response, 409, JSON.stringify({ error: STALE_PAGE, ...state }));
          if (typeof text !== 'string' || !text) return send(response, 400, '{"error":"expected a text"}');
          store.log('renderer', text.slice(0, 1000));
          return send(response, 202, '{}');
        }
        if (message?.error) {
          store.log('renderer', `reported an error: ${String(message.error.message).slice(0, 300)}`);
          return send(response, 202, '{}');
        }
        const action = message?.action;
        if (!action || typeof action.name !== 'string') return send(response, 400, '{"error":"expected an A2UI action"}');
        // A page must name this start of the app, and a browser sends an Origin with every POST. The command line and
        // MCP send neither, and are not pages that could be out of date.
        if (action.startId !== state.startId && (action.startId !== undefined || origin !== undefined)) {
          return send(response, 409, JSON.stringify({ error: STALE_PAGE, ...state }));
        }
        const context = action.context !== null && typeof action.context === 'object' && !Array.isArray(action.context) ? action.context : {};
        const surfaceId = typeof action.surfaceId === 'string' ? action.surfaceId : undefined;
        // Which component sent it: the Save screen button of a generated screen is told apart from the model's buttons by it.
        const sourceComponentId = typeof action.sourceComponentId === 'string' ? action.sourceComponentId.slice(0, 80) : undefined;
        // Which browser window sent it: leaving a tab in one window abandons nothing of another's.
        const windowId = typeof action.windowId === 'string' ? action.windowId.slice(0, 80) : undefined;
        const id = typeof action.id === 'string' ? action.id.slice(0, 120) : undefined;
        // Set by the panel host of a browser window, never by the command line or an A2UI control.
        const host = action.host === true;
        // `line` is the status line of a refusal that has no failure message: the page needs its text either way.
        // After the next turn, so that the data the action changed (flushed with setImmediate) is on the stream first.
        // `view` goes with the answer: only the window that knows the id applies it. The state stream carries it for the
        // web app; the A2UI stream still does for `agent-mut act` and the forms of the screens drawn from it.
        const answer = (applied: boolean, failure?: string, line?: string, view?: PanelView): void =>
          void setImmediate(() => {
            const text = failure ?? line;
            const result = { id: id!, applied, ...(view ? { view } : {}) };
            stream.send({ actionResult: { ...result, ...(text ? { failure: free(text) } : {}) } }, true);
            for (const client of clients) write(client, { version: '1.0', actionResult: { ...result, ...(text ? { failure: text } : {}) } });
          });
        // A view of an action that was answered before its work ended.
        const lateView = (view: PanelView): void =>
          void setImmediate(() => {
            stream.send({ actionView: { id: id!, view } }, true);
            for (const client of clients) write(client, { version: '1.0', actionView: { id: id!, view } });
          });
        // `?wait=1` is for a caller that needs the status line once the action has run (`agent-mut act`, the other
        // commands and the MCP server). With an id, the answer also holds `result`, what `actionResult` says on the stream.
        if (url.searchParams.get('wait') === '1') {
          if (!runtime.has(action.name) && (surfaceId === undefined || surfaces.ownerOf(surfaceId) === undefined)) {
            return send(response, 404, JSON.stringify({ error: `unknown action: ${action.name.slice(0, 80)}` }));
          }
          // `?origin=cli` or `?origin=mcp:<harness>`: the command line or a harness sent it; the lines it writes to the
          // Activity log say so.
          const from = originOf(url.searchParams.get('origin'));
          const actionName: string = action.name;
          let result: { applied: boolean; failure?: string } | undefined;
          const report = await store.withOrigin(from, () =>
            runAndReport(
              runtime,
              { name: actionName, context: context as never, surfaceId, sourceComponentId, host },
              id === undefined
                ? undefined
                : (applied, failure, line, view) => {
                    const text = failure ?? line;
                    result = { applied, ...(text ? { failure: text } : {}) };
                    answer(applied, failure, line, view);
                  },
            ),
          );
          return send(response, 200, JSON.stringify({ ...report, ...(result ? { answered: true, result } : {}) }));
        }
        // Answer at once; the agents report through the surfaces.
        send(response, 202, '{}');
        void runtime.dispatch({ name: action.name, context: context as never, surfaceId, sourceComponentId, windowId, host }, id === undefined ? undefined : answer, id === undefined ? undefined : lateView);
        return;
      }

      if (request.method === 'GET') {
        // The mermaid library is served from node_modules; the renderer imports it on first use.
        const vendored = url.pathname.startsWith('/vendor/mermaid/');
        if (!vendored) {
          const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
          const body = web.get(name);
          if (body === undefined) return send(response, 404, 'Not found', 'text/plain');
          return send(response, 200, body, TYPES[extname(name)] ?? 'application/octet-stream');
        }
        const file = normalize(join(MERMAID_DIR, url.pathname.slice('/vendor/mermaid/'.length)));
        if (!file.startsWith(MERMAID_DIR + sep)) return send(response, 404, 'Not found', 'text/plain');
        try {
          return send(response, 200, await readFile(file, 'utf8'), TYPES[extname(file)] ?? 'application/octet-stream');
        } catch {
          return send(response, 404, 'Not found', 'text/plain');
        }
      }

      send(response, 405, '{"error":"method not allowed"}');
    })().catch(() => {
      if (!response.headersSent) send(response, 500, '{"error":"internal error"}');
    });
  });

  server.on('close', () => {
    autoSync?.stop();
    for (const client of clients) client.end();
    clients.clear();
    stream.close();
    // Traces still waiting are sent when the workspace stops.
    void langfuseOf(runtime.context).flush();
  });

  return { autoSync, server, runtime, surfaces, view };
}
