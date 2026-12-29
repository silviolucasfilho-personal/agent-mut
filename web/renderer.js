// The page's entry point. The app's frame, the header, the browser tabs and the panels are drawn from the JSON API and
// its stream; nothing is drawn from the server's components. The A2UI v1.0 stream still tells that the app is there
// (createSurface of `app`), which start of it speaks and that the connection is lost or back.

import { createActivity } from './activity.js';
import { createAgents } from './agents.js';
import { createArchived } from './archived.js';
import { createBoard } from './board.js';
import { createDependencies } from './dependencies.js';
import { createDrafts } from './drafts.js';
import { createFiles } from './files.js';
import { createFlow } from './flow.js';
import { createHeader } from './header.js';
import { createInsights } from './insights.js';
import { buildMermaidNode, createMermaidEngine, mermaidTheme } from './mermaid.js';
import { closeTopmostOnEscape } from './modal.js';
import { MOVED_PANELS, createPanelHost } from './panels.js';
import { isFocusShortcut, isTyping, projectStorage } from './chat-input.js';
import { STATUS, UNEXPECTED, createFailures, keepNotes } from './failures.js';
import { ANSWER_LIMIT_MS, RETRY_MS, createRecovery, pendingCloses, stateOf, waitForState } from './recover.js';
import { applyUpdate, createRedrawQueue } from './redraw.js';
import { createRequestStack } from './requests.js';
import { BROWSER_TABS, createShell } from './shell.js';
import { createSteps } from './steps.js';
import { startStream } from './stream.js';
import { createViewState } from './view-state.js';
import { windowIdOf } from './window-id.js';

const APP_SURFACE = 'app';

/** The app, while it is on the page: { id, catalogId, components: Map, data, body }. */
let app;
const appHost = document.getElementById('app');
const generating = document.getElementById('generating');
/** The pills of the actions that run 300 ms or more (see requests.js). */
const requests = createRequestStack(document, document.getElementById('request-stack'));
let postCount = 0;

// --- When to redraw (see redraw.js) -------------------------------------------

/** What changed is marked; one redraw per frame, and not while a press is in progress. */
const redraws = createRedrawQueue({
  schedule: (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : queueMicrotask(fn)),
  redraw: (drawing) => {
    if (drawing.draw) return drawing.draw();
    if (drawing !== app) return;
    // Drawing the app moves the shell's element: not while a card is dragged.
    if (board?.dragging()) return void (appHeld = drawing);
    render();
  },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle),
});
for (const type of ['pointerdown', 'mousedown']) document.addEventListener(type, () => redraws.pressStart(), true);
for (const type of ['pointerup', 'pointercancel', 'mouseup', 'click', 'dragend', 'drop']) document.addEventListener(type, () => redraws.pressEnd(), true);
window.addEventListener('blur', () => redraws.pressEnd());

// --- The shell and the browser tabs (see shell.js, board.js and tab.js) -------

/** What this window shows, the browser tabs and the shell; made once the project is known, before anything is drawn. */
let view;
let board;
let shell;
/** The header, the status line and the Ask box (see header.js). */
let header;
/** The browser tabs by name (see shell.js), the Board among them, and the one on screen. */
let browserTabs = {};
let shownTab;
/** The Board as the redraw queue takes it, and the app that waits for a drag to end. */
const boardDrawing = { draw: () => board.render() };
let appHeld;
/** Action id -> { answered, applied, settled }, for the actions of the browser tabs and panels. */
const tabResults = new Map();
/** The panel host (see panels.js), and by action id the key of the control that sent it, for a panel it opens. */
let panels;
const openers = new Map();
/** By the id of a message to the chat, the key of the control that sent it, for a panel that its answer opens. */
const chatOpeners = new Map();
/** The ids of the actions posted here that have no result yet: a result that comes again is not taken twice. */
const awaiting = new Set();
/** The tabs of the app, `{ id, title }` in order, from the `app` area. */
let frameTabs = [];
/** The areas of `/api/stream` that the Board reads again for. */
const BOARD_AREAS = ['board', 'flow', 'agents', 'runs', 'dependencies', 'settings'];

/**
 * Sends an action of the browser tab `tab`: `component` and `item` name the control. A failure stands next to that
 * control. `applied()` is told when the action was applied, `settled(applied)` also when it was refused, or when the
 * server did not take the request.
 */
function tabAct(tab, component, item, name, context, applied, settled) {
  if (!app) return;
  const id = newActionId();
  const place = `${APP_SURFACE}|${component}|${item}`;
  tabResults.set(id, { answered: () => browserTabs[tab].answered(), applied, settled });
  openers.set(id, `${component}|${item}`);
  failures.act(place);
  drawFailures();
  sendAction(app, component, name, context, id, place);
}

/** As `tabAct`, for the panel `kind` of the panel host: the request says that it is the host's (docs/panel-host.md). */
function panelAct(kind, component, name, context, applied, settled) {
  if (!app) return;
  const id = newActionId();
  const place = `panel-${kind}|${component}|`;
  tabResults.set(id, { answered: () => panels.answered(kind), applied, settled });
  openers.set(id, `${component}|`);
  failures.act(place);
  drawFailures();
  sendAction(app, component, name, context, id, place, false, true);
}

/** As `tabAct`, for a control of the header or the Ask box; with `host` the request says that it is this window's. */
function headerAct(component, name, context, applied, host = false) {
  if (!app) return;
  const id = newActionId();
  const place = `${APP_SURFACE}|${component}|`;
  tabResults.set(id, { answered: () => header.answered(), applied });
  openers.set(id, `${component}|`);
  failures.act(place);
  drawFailures();
  sendAction(app, component, name, context, id, place, false, host);
}

/** The server's copies of the spec panel. */
const SPEC_SURFACES = new Set(['spec_editor', 'spec_answers']);
/** The surfaces of the server that the panel host shows as its panels: their messages are not read. */
const HOSTED_SURFACES = new Set([...MOVED_PANELS, ...SPEC_SURFACES, 'archive_confirm']);
/** The ids of the actions that only tell the server what this window shows: their answers open and close nothing here. */
const told = new Set();

/**
 * Tells the server which spec this window shows, or that it closed it: the server's copy of the panel follows, which
 * automatic sync leaves alone while it is open, and which unmarked requests are about. The chat names the spec itself.
 */
function tellSpec(name, context) {
  if (!app) return;
  const id = newActionId();
  told.add(id);
  // A close that the server does not take is sent again.
  if (name === 'surface.close') closes.add(context.surfaceId, identity.startId, context.spec);
  sendAction(app, 'spec_panel', name, context, id, STATUS, false, true);
}

async function readArea(url) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(answerLimit()) });
  // The body of a refusal says why (the Files tab shows it).
  return { status: response.status, body: response.status === 200 ? await response.json() : await response.json().catch(() => undefined) };
}

const textOf = (value) => (value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));

/** A text of the browser tabs and panels: inline Markdown unless `plain`. */
function textNode(value, variant = 'body', plain = false) {
  const text = textOf(value);
  // Text that comes from a model is plain: no Markdown, no headings, never markup.
  if (plain) {
    const node = el(variant.startsWith('h') ? variant : 'p', { class: `text text-${variant}` });
    node.textContent = text;
    node.style.whiteSpace = 'pre-wrap';
    return node;
  }
  const heading = /^(#{1,5}) (.*)$/s.exec(text);
  const tag = heading ? `h${heading[1].length}` : variant.startsWith('h') ? variant : 'p';
  const node = el(tag, { class: `text text-${variant}` });
  node.innerHTML = inlineMarkdown(heading ? heading[2] : text);
  return node;
}

function makeShell() {
  view = createViewState(projectStorage(storageNamed('sessionStorage'), identity.repo));
  const deps = { el, text: textNode, view, startId: () => identity.startId, request: readArea, stale: () => recover(), drawn: () => drawFailures() };
  board = createBoard({
    ...deps,
    act: (...action) => tabAct('board', ...action),
    redraw: () => redraws.mark(boardDrawing),
    released: () => {
      redraws.mark(boardDrawing);
      if (appHeld) redraws.mark(appHeld);
      appHeld = undefined;
    },
  });
  const depsOf = (name) => ({ ...deps, act: (...action) => tabAct(name, ...action), redraw: (drawing) => redraws.mark(drawing) });
  // What was typed in Flow and Agents and not saved (see drafts.js); the two tabs share it.
  const drafts = createDrafts(projectStorage(storageNamed('sessionStorage'), identity.repo), { startId: deps.startId });
  panels = createPanelHost({
    ...deps,
    drafts,
    storage: store,
    // The chat reads what is this window's own.
    windowId,
    // For the chat's button of a saved agent: this window's Agents tab opens that agent.
    openAgent: (name) => browserTabs.agents.changed({ open: name }),
    act: panelAct,
    tell: tellSpec,
    redraw: (drawing) => redraws.mark(drawing),
    gone: (message) => {
      failures.report(STATUS, message);
      drawFailures();
    },
  });
  header = createHeader({ ...deps, drafts, act: headerAct, open: (kind, opener, options) => panels.open(kind, { opener, ...options }), openSpec: () => panels.openSpec(), shown: showRunning });
  browserTabs = {
    board,
    flow: createFlow({ ...depsOf('flow'), drafts }),
    // "Draft with the model" answers in the `agents` area.
    agents: createAgents({
      ...depsOf('agents'),
      drafts,
      agentDraft: readAgentDraft,
      report: (place, message) => {
        failures.report(place, message);
        drawFailures();
      },
      withhold: (line) => header.withhold(line),
    }),
    dependencies: createDependencies(depsOf('dependencies')),
    archived: createArchived(depsOf('archived')),
    activity: createActivity(depsOf('activity')),
    steps: createSteps(depsOf('steps')),
    insights: createInsights({
      ...depsOf('insights'),
      diagram: mermaidNode,
      showSteps: ({ agent, outcome }) => view.setPart('steps', { spec: '', agent, outcome, run: '', count: undefined }),
    }),
    files: createFiles(depsOf('files')),
  };
  shell = createShell({ el, view, hosts: Object.values(browserTabs).map((tab) => tab.host) });
}

/** A Mermaid diagram of a browser tab, as it is now; the tab is drawn again when it is ready. */
const mermaidNode = (source, label) => buildMermaidNode(document, mermaidEngine.get(source, mermaidTheme(darkQuery.matches)), { source, label });

/** Reads again what the browser tab on screen shows, and the Board. */
function refreshTabs() {
  header.refresh();
  board.refresh();
  if (shownTab && shownTab !== board) shownTab.refresh();
  panels.refresh();
}

/**
 * An event of the state stream: the status line, the result of an action or the panel of a late answer, which no read
 * gives; else a browser tab is read again when what it shows may have changed.
 */
function stateChanged(data) {
  const { areas = [], specs = [], status, actionResult, actionView } = JSON.parse(data);
  if (typeof status === 'string') return noteStatus(status, true);
  if (actionResult) return takeResult(actionResult);
  if (actionView) return takeView(actionView);
  if (areas.includes('header')) header.refresh();
  if (specs.length > 0 || areas.some((area) => BOARD_AREAS.includes(area))) board.refresh();
  if (shownTab && shownTab !== board && areas.some((area) => shownTab.areas.includes(area))) shownTab.refresh();
  panels.stateChanged(areas);
}

/** The position of the window's tab among the tabs of the app. */
const appTab = () => shell.active(frameTabs.map((tab) => tab.title));

/** The app's frame: the header, the status line and the Ask box (see header.js), and the tabs under them. */
const appFrame = () => el('div', { class: 'column' }, header.node, mainTabs());

/** The tabs of the app: the shell's element, with the tab bar and the browser tabs. */
function mainTabs() {
  const surface = app;
  const tabs = frameTabs;
  const key = 'main_tabs|';
  const titles = tabs.map((tab) => tab.title);
  const active = appTab();
  const own = browserTabs[BROWSER_TABS[tabs[active]?.id]];
  // The chat is sent the tab that is open: told once per change, so that "here" in a message means this tab.
  if (tabs[active]) reportTab(surface, titles[active]);
  shell.draw(titles, active, own?.host, key, (index) => {
    // Leaving a tab discards what was typed in it.
    if (index !== active) own?.clearInputs();
    for (const tab of Object.values(browserTabs)) tab.capture();
    view.setTab(titles[index]);
    redraws.now(surface);
    // A browser tab keeps its own scroll position.
    const preventScroll = BROWSER_TABS[tabs[index].id] !== undefined;
    surface.body.querySelector(`[data-key="${CSS.escape(`${key}|tab${index}`)}"]`)?.focus({ preventScroll });
  });
  // A tab that comes on screen is read: it was not while it was hidden.
  if (own !== shownTab) {
    shownTab = own;
    own?.refresh();
  }
  return el('div', { class: 'tabs' }, shell.slot);
}

// --- The chat (a panel of the host, see chat-input.js) -----------------------

/** A storage of the browser, or one that keeps nothing when it is blocked. */
function storageNamed(name) {
  try {
    return window[name];
  } catch {
    return { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  }
}

// The repository name and the start id of the app this page was built from (see recover.js), and what is kept under
// that name. All are set before the stream starts, at the end of this file: until then there is no app to act on.
let identity;
let store;
let closes;

/** Focuses the chat field, and opens the chat first when it is closed. */
function focusChat() {
  if (!app) return;
  panels.open('chat', { opener: 'chat_button|', focus: false });
  panels.focus('chat');
}

// `/` (with no field focused) and Ctrl/Cmd+K focus the chat field from anywhere.
document.addEventListener('keydown', (event) => {
  if (!isFocusShortcut(event, isTyping(document.activeElement))) return;
  event.preventDefault();
  focusChat();
});

// --- Talking to the agents --------------------------------------------------

/** `agentMutLimits` is set by the browser tests only, to wait less. */
const answerLimit = () => globalThis.agentMutLimits?.answerMs ?? ANSWER_LIMIT_MS;
const retryWait = () => new Promise((resolve) => setTimeout(resolve, globalThis.agentMutLimits?.retryMs ?? RETRY_MS));

const postJson = (url, body) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(answerLimit()) });

async function getJson(url) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(answerLimit()) });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.json();
}

const requestState = async () => stateOf(await getJson('/api/state'));

/** The tabs of the app as the start `startId` of it has them. */
const readTabs = async (startId) => (await getJson(`/api/areas/app?startId=${encodeURIComponent(startId)}`)).tabs;

/** The `agents` area, which holds the draft of an agent that the model wrote last. */
const readAgentDraft = () => readArea(`/api/areas/agents?startId=${encodeURIComponent(identity.startId)}`);

/** Posts a message and says what came back, in the shape that failures.js reads. */
function post(message) {
  return postJson('/a2ui/message', { version: '1.0', ...message }).then(
    async (response) => ({ reached: true, status: response.status, body: await response.json().catch(() => undefined) }),
    () => ({ reached: false }),
  );
}

// --- Failures (see failures.js) ----------------------------------------------

const failures = createFailures();
/** Where the status line's failure goes while the app is not on screen. */
const failureHost = document.getElementById('failures');
const STATUS_TEXT = `${APP_SURFACE}|status_text|`;

/** The control of a failure; not one that is hidden (the Board while another tab is open). */
function nodeOf(place) {
  const surfaceId = place.split('|')[0];
  // A panel of the panel host is outside the app.
  const root = surfaceId.startsWith('panel-') ? document : surfaceId === APP_SURFACE ? app?.body : undefined;
  const node = root?.querySelector(`[data-place="${CSS.escape(place)}"]`);
  return node && !node.closest('[hidden]') ? node : undefined;
}

/** The one element of a failure, next to a control and in the status line. */
function failureElement({ place, text }) {
  const close = el(
    'button',
    {
      type: 'button',
      class: 'failure-close',
      'aria-label': 'Close message',
      title: 'Close message',
      // render() puts the focus back by this key.
      dataset: { key: `failure|${place}` },
      // A control around it (a card) takes neither the keys that press this button nor the click.
      onkeydown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      },
      onclick: (event) => {
        event.stopPropagation();
        failures.close(place);
        drawFailures();
      },
    },
    '✕',
  );
  return el('div', { class: 'failure-note', role: 'status' }, el('span', {}, text), close);
}

/** place -> the element on screen for its failure (see keepNotes). */
const failureNotes = new Map();

/** Puts each failure next to its control, or in the status line. Called after a render and after each change. */
function drawFailures() {
  failures.fallback((place) => nodeOf(place) !== undefined);
  for (const { place, node } of keepNotes(failureNotes, failures.list(), failureElement)) {
    const anchor = nodeOf(place === STATUS ? STATUS_TEXT : place);
    // A node that is in its place is not touched: moving it would drop the focus and be read out again.
    if (anchor) {
      if (anchor.nextSibling !== node) anchor.after(node);
    } else if (node.parentNode !== failureHost) failureHost.append(node);
  }
}

/** Writes to the Activity log what was reported while the server could not be reached. */
function writeReports(reports) {
  for (const report of reports) {
    postJson('/api/activity', { text: report.text, repo: identity.repo }).then(
      (response) => failures.written(report, response.ok),
      () => failures.written(report, false),
    );
  }
}

const windowId = windowIdOf(window);

let actionCount = 0;

/** An id that is unique across the tabs of the browser, which share the stream. */
const newActionId = () => `${windowId}:${Date.now()}:${++actionCount}`;

/**
 * Posts an action; a post that takes 300 ms or more shows as a pill until it has returned or failed. An action that
 * gets no answer or is refused starts the recovery, but for a close that is sent again (`again`).
 */
async function sendAction(surface, sourceComponentId, name, context, id = newActionId(), place = STATUS, again = false, host = false) {
  if (name === 'chat.send' || name === 'chat.retry') chatOpeners.set(id, `${sourceComponentId}|`);
  // The start the action was made in, read before any wait: a recovery during the wait below must not put the new
  // start's id on an action built from the old content.
  const { startId } = identity;
  // A close that the server has not taken goes first, so that it cannot close what this action opens.
  if (name !== 'surface.close' && closes.ids().length > 0) await flushCloses();
  // Also a close that is sent again: its answer must not close a spec panel that was opened meanwhile.
  if (name === 'surface.close' && SPEC_SURFACES.has(context.surfaceId)) told.add(id);
  const key = `post:${++postCount}`;
  requests.startRequest(key, name);
  failures.send(id, place, name);
  awaiting.add(id);
  try {
    const answer = await post({ action: { name, id, startId, surfaceId: surface.id, sourceComponentId, windowId, timestamp: new Date().toISOString(), context, ...(host ? { host: true } : {}) } });
    writeReports(failures.answer(id, answer));
    drawFailures();
    if (answer.reached && answer.status >= 200 && answer.status < 300) {
      if (name === 'surface.close') closes.remove(context.surfaceId, SPEC_SURFACES.has(context.surfaceId) ? context.spec : undefined);
      return;
    }
    // Not taken, so no result follows: a tab's draft does not wait for one, and can be saved again.
    const unanswered = tabResults.get(id);
    tabResults.delete(id);
    unanswered?.settled?.(false);
    if (!again) recover();
  } finally {
    requests.endRequest(key);
  }
}

let flushing;
/** Sends the closes that the server has not taken. */
function flushCloses() {
  flushing ??= Promise.all(
    closes.ids().map((surfaceId) => {
      // A close of a spec panel goes again as the host's, with its spec: the server may show another window's by now.
      const spec = closes.spec(surfaceId);
      const context = spec === undefined ? { surfaceId } : { surfaceId, spec };
      return sendAction({ id: surfaceId }, 'renderer', 'surface.close', context, newActionId(), STATUS, true, spec !== undefined);
    }),
  ).finally(() => {
    flushing = undefined;
  });
  return flushing;
}

let reportedTab = '';
/** Tells the chat which tab is open (`chat.context`), when it changed since the last time. */
function reportTab(surface, title) {
  if (!title || title === reportedTab) return;
  reportedTab = title;
  sendAction(surface, 'main_tabs', 'chat.context', { tab: title });
}

/** An `actionResult` of the state stream, taken once, for an action of this page. */
function takeResult(result) {
  if (!awaiting.delete(result.id)) return;
  failures.result(result);
  drawFailures();
  applyResult(result);
}

/** A panel that a late answer of the chat opens, taken once; only the window that sent the message knows its id. */
function takeView({ id, view: change }) {
  if (!chatOpeners.has(id)) return;
  const opener = chatOpeners.get(id);
  chatOpeners.delete(id);
  panels.apply(change, opener);
}

/** The server's answer to an action: the tab or panel that sent it is told, and the window follows its `view`. */
function applyResult({ id, applied, view: change }) {
  // Only the window that sent the action follows the panel it opens or closes; the id names the window.
  const opener = openers.get(id);
  openers.delete(id);
  if (told.delete(id)) return;
  const waiting = tabResults.get(id);
  if (waiting) {
    tabResults.delete(id);
    if (applied) waiting.applied?.();
    waiting.settled?.(applied);
    waiting.answered();
  }
  if (applied && change && id.startsWith(`${windowId}:`)) panels.apply(change, opener);
}

// --- DOM helpers ------------------------------------------------------------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter((child) => child !== undefined && child !== null));
  return node;
}

const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Inline Markdown: bold, italic, code and http(s) links. The input is escaped first. */
function inlineMarkdown(text) {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\n/g, '<br>');
}

// --- Mermaid ----------------------------------------------------------------

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
let mermaidLoad;

/** Loads the library on first use only. */
function loadMermaid() {
  mermaidLoad ??= import('/vendor/mermaid/mermaid.esm.min.mjs').then((module) => module.default);
  mermaidLoad.catch(() => {
    mermaidLoad = undefined;
  });
  return mermaidLoad;
}

const mermaidEngine = createMermaidEngine({
  load: loadMermaid,
  cleanup: (id) => {
    document.getElementById(id)?.remove();
    document.getElementById(`d${id}`)?.remove();
  },
  onChange: () => redrawDiagrams(),
});

/** Draws again what may hold a diagram: the Insights tab. */
function redrawDiagrams() {
  browserTabs.insights?.repaint();
}

darkQuery.addEventListener?.('change', () => redrawDiagrams());

// --- The app ----------------------------------------------------------------

/** Rebuilds the app's frame, keeping keyboard focus, the caret and scroll positions. */
function render() {
  const active = app.body.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = active?.dataset.key;
  const caret = active && 'selectionStart' in active && active.type !== 'number' ? [active.selectionStart, active.selectionEnd] : null;
  const scrolls = [...app.body.querySelectorAll('[data-key]')].filter((n) => n.scrollTop > 0).map((n) => [n.dataset.key, n.scrollTop]);

  // Before the shell's element is moved, which loses its scroll positions.
  for (const tab of Object.values(browserTabs)) tab.capture();
  app.body.replaceChildren(appFrame());
  // Before the focus is put back, which may be on the close control of a failure.
  drawFailures();

  const find = (key) => app.body.querySelector(`[data-key="${CSS.escape(key)}"]`);
  for (const [key, top] of scrolls) {
    const node = find(key);
    if (node) node.scrollTop = top;
  }
  for (const tab of Object.values(browserTabs)) tab.restore();
  if (focusKey) {
    const node = find(focusKey);
    if (node) {
      node.focus({ preventScroll: true });
      if (caret && node.setSelectionRange) {
        try {
          node.setSelectionRange(caret[0], caret[1]);
        } catch {
          // Some input types have no caret.
        }
      }
    }
  }
}

function drawApp({ surfaceId, catalogId, components = [], dataModel = {} }) {
  // An app that is already on the page is replaced, never shown twice (a snapshot or a new stream sends it again).
  removeApp();
  const body = el('div', { class: 'surface' });
  appHost.replaceChildren(body);
  app = { id: surfaceId, catalogId, components: new Map(components.map((c) => [c.id, c])), data: dataModel ?? {}, body };
  render();
}

function removeApp() {
  if (!app) return;
  app.body.remove();
  redraws.forget(app);
  app = undefined;
  // Later, so that an app that is replaced is back before its failures look for their controls.
  queueMicrotask(drawFailures);
}

// Escape closes the topmost modal only, which is a panel of the host; with no modal open it does nothing.
document.addEventListener('keydown', (event) => closeTopmostOnEscape(document, event, (kind) => panels.close(kind)));

function noteStatus(line, written) {
  failures.status(line, written);
  drawFailures();
}

/** `replayed`: the message was held during a recovery, so what it names may well be gone. */
function handle(message, replayed = false) {
  if (buffered) return void buffered.push(message);
  // The first message of a stream and of a snapshot says which start of the app it comes from.
  if (message.appState) {
    if (message.appState.startId !== identity.startId) recover(message);
    return;
  }
  // The server still builds its copy of a panel of the host, for `agent-mut render`; it is not drawn.
  const target = (message.createSurface ?? message.deleteSurface ?? message.updateComponents ?? message.updateDataModel)?.surfaceId;
  if (HOSTED_SURFACES.has(target)) return;
  if (message.createSurface) {
    if (target !== APP_SURFACE) return;
    drawApp(message.createSurface);
    panels.restore();
    refreshTabs();
    return;
  }
  if (message.deleteSurface) {
    if (target === APP_SURFACE) removeApp();
    return;
  }
  // Results and views are taken from the state stream.
  const update = message.updateComponents ?? message.updateDataModel;
  if (!update) return;
  if (target !== APP_SURFACE || !app) {
    // An update of something that this page should have: it is out of step with the server.
    if (!replayed && app) {
      failures.report(STATUS, UNEXPECTED);
      drawFailures();
      recover();
    }
    return;
  }
  // A message that changes nothing marks nothing: no redraw.
  if (applyUpdate(app, message)) redraws.mark(app);
}

/**
 * What a read of the `header` area says besides the header's texts: a failure in the status line, one loader while
 * generations are running, and the pills of the actions that the workspace runs now (`pendingActions`).
 */
function showRunning(data) {
  noteStatus(data.status, false);
  generating.hidden = !(Number(data.generating) > 0);
  requests.syncPendingActions(data.pendingActions);
}

/** The app's start this page holds, then the createSurface message of the app, in the shape the server sends. */
function getSnapshot() {
  return [
    { version: '1.0', appState: identity },
    ...(app ? [{ version: '1.0', createSurface: { surfaceId: app.id, catalogId: app.catalogId, components: [...app.components.values()], dataModel: app.data } }] : []),
  ];
}

// --- Recovery (see recover.js) -------------------------------------------------

/** The messages that arrive while the page recovers; undefined otherwise. */
let buffered;
let recovery;

function recover(trigger) {
  buffered ??= trigger ? [trigger] : [];
  recovery.start();
}

/**
 * Draws the page again from the server's snapshot and takes over its start id, all in one go, so that nothing old can
 * act under the new id. The open tab and what was typed in the browser tabs and panels stay, as their modules keep it.
 */
function rebuild({ startId, repo, messages, tabs }) {
  frameTabs = tabs;
  const held = buffered ?? [];
  buffered = undefined;
  const sameStart = startId === identity.startId;
  identity = { startId, repo };
  reportedTab = '';
  removeApp();
  const created = messages.map((message) => message.createSurface).find((surface) => surface?.surfaceId === APP_SURFACE);
  if (created) drawApp(created);
  panels.restore();
  if (!sameStart) {
    tabResults.clear();
    // The state stream of the new start, at once: what it tells of actions from now on is not waited for.
    stream?.reopenApi();
  }
  refreshTabs();
  // What came during the recovery, but not what an earlier start sent.
  let current = true;
  for (const message of held) {
    if (message.appState) current = message.appState.startId === startId;
    else if (current) handle(message, true);
  }
  flushCloses();
  // The last word was another start's (a tab that had not recovered yet, or one more restart): look once more.
  if (!current) setTimeout(() => recover(), RETRY_MS);
}

/** The stream of this tab (see stream.js), once it has started. */
let stream;

// The state request comes first: before anything of the project is read, drawn or sent. The app's frame is read with
// it, and both again when the app was restarted between the two.
identity = await waitForState({
  requestState: async () => {
    const state = await requestState();
    frameTabs = await readTabs(state.startId);
    return state;
  },
  wait: retryWait,
  unanswered: () => {
    failures.unreachable(STATUS);
    drawFailures();
  },
  answered: () => {
    failures.close(STATUS);
    drawFailures();
  },
});
store = projectStorage(storageNamed('localStorage'), identity.repo);
closes = pendingCloses(storageNamed('sessionStorage'), identity.repo);
makeShell();
recovery = createRecovery({
  identity: () => identity,
  requestState,
  requestSnapshot: async () => {
    const snapshot = await getJson('/a2ui/snapshot');
    return { ...snapshot, tabs: await readTabs(snapshot.startId) };
  },
  rebuild,
  // A draft is kept as it is typed (see drafts.js): nothing is left to save before a reload.
  keepDraft: () => {},
  reload: () => window.location.reload(),
  guard: storageNamed('sessionStorage'),
  wait: retryWait,
  unanswered: () => {
    failures.unreachable(STATUS);
    drawFailures();
  },
  failed: () => {
    buffered = undefined;
    failures.report(STATUS, UNEXPECTED);
    drawFailures();
  },
});
flushCloses();

// One stream for all the tabs of this browser (see stream.js).
stream = startStream({
  EventSource,
  BroadcastChannel: typeof BroadcastChannel === 'function' ? BroadcastChannel : undefined,
  locks: typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : undefined,
  target: window,
  onMessage: (data) => {
    try {
      handle(JSON.parse(data));
    } catch (error) {
      console.error('agent-mut: could not apply a message', error);
    }
  },
  onStatus: (status, own) => {
    if (status === 'open') writeReports(failures.streamOpen());
    else failures.streamError(own);
    drawFailures();
  },
  getSnapshot,
  api: {
    url: () => `/api/stream?startId=${encodeURIComponent(identity.startId)}`,
    onEvent: (data) => {
      try {
        stateChanged(data);
      } catch (error) {
        console.error('agent-mut: could not apply a change', error);
      }
    },
    // The error does not say why: a restarted app is told by its start id.
    failed: async () => {
      try {
        if ((await requestState()).startId !== identity.startId) recover();
      } catch {
        // Not reachable: the message stream says so.
      }
    },
    // A second or more, as the message stream waits (`retry: 1000`).
    wait: (attempt) => new Promise((resolve) => setTimeout(resolve, Math.min(RETRY_MS, 1000 * (attempt + 1)))),
  },
});
