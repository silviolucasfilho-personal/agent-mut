// A small A2UI v1.0 renderer for the agent-mut catalog (see /a2ui/catalog.json).
// It keeps no application logic: everything on screen comes from the agents as
// createSurface / updateComponents / updateDataModel / deleteSurface messages.

import { createActivity } from './activity.js';
import { createAgents } from './agents.js';
import { createArchived } from './archived.js';
import { createBoard } from './board.js';
import { createDependencies } from './dependencies.js';
import { drawDependencyGraph } from './dependency-graph.js';
import { createDrafts } from './drafts.js';
import { createFiles } from './files.js';
import { createFlow } from './flow.js';
import { createHeader } from './header.js';
import { createInsights } from './insights.js';
import { documentHtml } from './markdown-view.js';
import { buildMermaidNode, createMermaidEngine, mermaidTheme } from './mermaid.js';
import { closeTopmostOnEscape, placeSurface } from './modal.js';
import { MOVED_PANELS, createPanelHost } from './panels.js';
import {
  clampWidth,
  handleFieldKey,
  isDocked,
  isFocusShortcut,
  isTyping,
  keepField,
  loadDraft,
  loadLast,
  loadOpen,
  loadWidth,
  projectStorage,
  saveDraft,
  saveLast,
  saveOpen,
  saveWidth,
  shouldReopen,
  startingText,
} from './chat-input.js';
import { STATUS, UNEXPECTED, createFailures, keepNotes } from './failures.js';
import { fieldValue, forget, forgetSent, keptSpec, leaveTab, listFields, merge, readPage, sentValues } from './fields.js';
import { DATA_TOO_LARGE, SOURCE_TOO_LARGE, buildFrameNode, dataTooLarge, frameRefusal, replaceKeepingFrames, reportedHeight, sourceTooLarge } from './html-frame.js';
import { EMPTY_TEXT, lookOf } from './look.js';
import { ANSWER_LIMIT_MS, RETRY_MS, createRecovery, pendingCloses, stateOf, waitForState } from './recover.js';
import { absolutePointer as absolute, applyUpdate, createRedrawQueue, deepEqual, getPointer, keep, setPointer } from './redraw.js';
import { createRequestStack } from './requests.js';
import { BROWSER_TABS, createShell } from './shell.js';
import { createSteps } from './steps.js';
import { startStream } from './stream.js';
import { toggleExpanded, treeKey, visibleRows } from './tree.js';
import { createViewState } from './view-state.js';
import { windowIdOf } from './window-id.js';

const APP_SURFACE = 'app';
const DRAG_TYPE = 'application/x-agent-mut-card';
const MAX_DEPTH = 40;

/**
 * surfaceId -> { id, catalogId, components: Map, data, server, record, page, fieldKeys: Map, host, body, ui: Map }.
 * `data` is what is drawn and sent, typed values included; `server` is the data as the agents sent it. `record`,
 * `page` (what each field holds, by key) and `fieldKeys` (by component and scope) are for typed text (see fields.js).
 */
const surfaces = new Map();
const appHost = document.getElementById('app');
const panelsHost = document.getElementById('panels');
const generating = document.getElementById('generating');
/** The pills of the actions that run 300 ms or more (see requests.js). */
const requests = createRequestStack(document, document.getElementById('request-stack'));
let postCount = 0;

// --- When to redraw (see redraw.js) -------------------------------------------

/** Messages mark a surface; one redraw per surface runs per frame, and not while a press is in progress. */
const redraws = createRedrawQueue({
  schedule: (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : queueMicrotask(fn)),
  redraw: (surface) => {
    if (surface.draw) return surface.draw();
    if (surfaces.get(surface.id) !== surface) return;
    // Drawing the app moves the shell's element: not while a card is dragged.
    if (surface.id === APP_SURFACE && board?.dragging()) return void (appHeld = surface);
    render(surface);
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
/** The Board as the redraw queue takes it, and the app surface that waits for a drag to end. */
const boardDrawing = { draw: () => board.render() };
let appHeld;
/** Action id -> { answered, applied, settled }, for the actions of the browser tabs and panels. */
const tabResults = new Map();
/** The panel host (see panels.js), and by action id the key of the control that sent it, for a panel it opens. */
let panels;
const openers = new Map();
/** By the id of a message to the chat, the key of the control that sent it, for a panel that its answer opens. */
const chatOpeners = new Map();
/** The data of the app whose change means that the Board changed. */
const BOARD_SIGNALS = ['/board', '/counts', '/run', '/iteration/status'];
/** The areas of `/api/stream` that the Board reads again for. */
const BOARD_AREAS = ['board', 'flow', 'agents', 'runs', 'dependencies', 'settings'];

/**
 * Sends an action of the browser tab `tab` as the A2UI renderer sends one: `component` and `item` name the control. A
 * failure stands next to that control. `applied()` is told when the action was applied, `settled(applied)` also when
 * it was refused, or when the server did not take the request.
 */
function tabAct(tab, component, item, name, context, applied, settled) {
  const app = surfaces.get(APP_SURFACE);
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
  const app = surfaces.get(APP_SURFACE);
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
  const app = surfaces.get(APP_SURFACE);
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
/** The surfaces of the server that are not drawn: the panel host shows their panels. */
const HOSTED_SURFACES = new Set([...MOVED_PANELS, ...SPEC_SURFACES, 'archive_confirm']);
/** The ids of the actions that only tell the server what this window shows: their answers open and close nothing here. */
const told = new Set();

/**
 * Tells the server which spec this window shows, or that it closed it: the server's copy of the panel follows, and with
 * it the chat's "spec that is open".
 */
function tellSpec(name, context) {
  const app = surfaces.get(APP_SURFACE);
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

/** The text of a Text component: inline Markdown unless `plain`. */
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
  header = createHeader({ ...deps, drafts, act: headerAct, open: (kind, opener) => panels.open(kind, { opener }), openSpec: () => panels.openSpec() });
  browserTabs = {
    board,
    flow: createFlow({ ...depsOf('flow'), drafts }),
    // "Draft with the model" answers in the data of the app.
    agents: createAgents({ ...depsOf('agents'), drafts, agentDraft: () => surfaces.get(APP_SURFACE)?.data?.agentDraft }),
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

/** An event of the state stream: a browser tab is read again when what it shows may have changed. */
function stateChanged(data) {
  const { areas = [], specs = [] } = JSON.parse(data);
  if (areas.includes('header')) header.refresh();
  if (specs.length > 0 || areas.some((area) => BOARD_AREAS.includes(area))) board.refresh();
  if (shownTab && shownTab !== board && areas.some((area) => shownTab.areas.includes(area))) shownTab.refresh();
  panels.stateChanged(areas);
}

/** The position of the window's tab among the tabs of the app. */
function appTab(surface) {
  const tabs = surface.components.get('main_tabs')?.tabs ?? [];
  return shell.active(tabs.map((tab) => textOf(resolve(tab.title, '', surface))));
}

/** The tabs of the app: the shell's element, with the tab bar and the browser tabs, and after it the body of any other. */
function mainTabs(component, scope, surface, depth) {
  const tabs = Array.isArray(component.tabs) ? component.tabs : [];
  const key = keyOf(component, scope);
  const titles = tabs.map((tab) => textOf(resolve(tab.title, scope, surface)));
  const active = shell.active(titles);
  const own = browserTabs[BROWSER_TABS[tabs[active]?.child]];
  // The chat is sent the tab that is open: told once per change, so that "here" in a message means this tab.
  if (tabs[active]) reportTab(surface, titles[active]);
  shell.draw(titles, active, own?.host, key, (index) => {
    if (index !== active) {
      // Leaving a tab discards what was typed in it.
      surface.record = leaveTab(surface.record, tabs[index].child);
      own?.clearInputs();
    }
    for (const tab of Object.values(browserTabs)) tab.capture();
    view.setTab(titles[index]);
    redraws.now(surface);
    // A browser tab keeps its own scroll position.
    const preventScroll = BROWSER_TABS[tabs[index].child] !== undefined;
    surface.body.querySelector(`[data-key="${CSS.escape(`${key}|tab${index}`)}"]`)?.focus({ preventScroll });
  });
  // A tab that comes on screen is read: it was not while it was hidden.
  if (own !== shownTab) {
    shownTab = own;
    own?.refresh();
  }
  const node = el('div', { class: 'tabs' }, shell.slot);
  if (tabs[active] && !own) node.append(el('div', { class: 'tabs-panel', role: 'tabpanel' }, renderComponent(tabs[active].child, scope, surface, depth)));
  return node;
}

// --- The docked chat (see chat-input.js) -------------------------------------

const CHAT_SURFACE = 'chat';
/** A storage of the browser, or one that keeps nothing when it is blocked. */
function storageNamed(name) {
  try {
    return window[name];
  } catch {
    return { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  }
}

// The repository name and the start id of the app this page was built from (see recover.js), and what is kept under
// that name. All are set before the stream starts, at the end of this file: until then there is no surface to act on.
let identity;
let store;
let closes;
let lastSent = '';
let focusChatWhenOpen = false;
/** The surfaces closed here whose messages may still come. */
const closedHere = new Set();

/** A sent message is kept for Arrow up, and the draft is gone. */
function noteSent(text) {
  const sent = String(text ?? '').trim();
  if (!sent) return;
  lastSent = sent;
  saveLast(store, sent);
  saveDraft(store, '');
}

function chatField() {
  return surfaces.get(CHAT_SURFACE)?.body.querySelector('[data-key^="chat_input|"]');
}

/** Focuses the chat field; with the panel closed, asks the agents to open it and focuses the field once it is there. */
function focusChat() {
  const field = chatField();
  if (field) return field.focus();
  const app = surfaces.get(APP_SURFACE);
  if (!app) return;
  focusChatWhenOpen = true;
  sendAction(app, 'renderer', 'chat.open', {});
}

/** The drag handle on the left edge of the docked panel: the width follows the pointer and is kept on release. */
function dockHandle() {
  const handle = el('div', { class: 'dock-handle', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Resize chat' });
  handle.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    const move = (moveEvent) => panelsHost.style.setProperty('--panel-width', `${clampWidth(window.innerWidth - moveEvent.clientX)}px`);
    const up = (upEvent) => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      saveWidth(store, window.innerWidth - upEvent.clientX);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  });
  return handle;
}

// `/` (with no field focused) and Ctrl/Cmd+K focus the chat field from anywhere.
document.addEventListener('keydown', (event) => {
  if (!isFocusShortcut(event, isTyping(document.activeElement))) return;
  event.preventDefault();
  focusChat();
});


// --- JSON Pointer -----------------------------------------------------------

/** Replaces data bindings and function calls in a value with what they stand for. */
function resolve(value, scope, surface) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => resolve(item, scope, surface));
  if (typeof value['@path'] === 'string') return getPointer(surface.data, absolute(value['@path'], scope));
  if (value['@call'] === 'formatString') {
    const template = String(resolve(value.args?.value, scope, surface) ?? '');
    return template.replace(/\$\{([^}]+)\}/g, (_, pointer) => String(getPointer(surface.data, absolute(pointer.trim(), scope)) ?? ''));
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, scope, surface)]));
}

const textOf = (value) => (value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));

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

/** The key of a control: by the id of its list item when it has one, so that it stays with the item. */
function placeOf(surface, component, scope) {
  const item = scope ? getPointer(surface.data, scope) : undefined;
  return `${surface.id}|${component.id}|${item?.id ?? scope}`;
}

/** The control of a failure; not one that is hidden (the Board while another tab is open). */
function nodeOf(place) {
  const surfaceId = place.split('|')[0];
  // A panel of the panel host is no surface.
  const root = surfaceId.startsWith('panel-') ? document : surfaces.get(surfaceId)?.body;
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

/**
 * The actions that sent typed fields and have no result yet, by action id: { surface, sent }. The server answers an
 * action that has an id with an `actionResult` on the stream; without one the typed text stays.
 */
const submitted = new Map();
let actionCount = 0;

/** An id that is unique across the tabs of the browser, which share the stream. */
const newActionId = () => `${windowId}:${Date.now()}:${++actionCount}`;

/** Whether an agent's screen names a panel other than its own: nothing is closed, the action only goes to the agent. */
const namesAnotherPanel = (surface, target) => surface.id.startsWith('agent_') && target !== surface.id;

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
  if (name !== 'surface.close') {
    if (name === 'chat.open') closes.remove(CHAT_SURFACE);
    if (closes.ids(startId).length > 0) await flushCloses();
  }
  // Also a close that is sent again: its answer must not close a spec panel that was opened meanwhile.
  if (name === 'surface.close' && SPEC_SURFACES.has(context.surfaceId)) told.add(id);
  const key = `post:${++postCount}`;
  requests.startRequest(key, name);
  failures.send(id, place, name);
  try {
    const answer = await post({ action: { name, id, startId, surfaceId: surface.id, sourceComponentId, windowId, timestamp: new Date().toISOString(), context, ...(host ? { host: true } : {}) } });
    writeReports(failures.answer(id, answer));
    drawFailures();
    if (answer.reached && answer.status >= 200 && answer.status < 300) {
      if (name === 'surface.close' && !namesAnotherPanel(surface, context.surfaceId)) closes.remove(context.surfaceId, SPEC_SURFACES.has(context.surfaceId) ? context.spec : undefined);
      return;
    }
    // The Ask box keeps its own text.
    if (name === 'chat.send' && sourceComponentId !== 'ask_button') restoreChatText(context.text);
    // Not taken, so no result follows: a tab's draft does not wait for one, and can be saved again.
    const unanswered = tabResults.get(id);
    tabResults.delete(id);
    unanswered?.settled?.(false);
    if (!again) recover();
  } finally {
    requests.endRequest(key);
  }
}

/** A message that was not taken stays in the field, unless something else was typed since. */
function restoreChatText(text) {
  if (typeof text !== 'string' || !text || loadDraft(store)) return;
  saveDraft(store, text);
  const surface = surfaces.get(CHAT_SURFACE);
  const field = chatField();
  if (!field || field.value) return;
  field.value = text;
  surface.data = setPointer(surface.data, '/input', text);
}

let flushing;
/** Sends the closes that the server has not taken. */
function flushCloses() {
  flushing ??= Promise.all(
    closes.ids(identity.startId).map((surfaceId) => {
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

/** Runs a component's action: {event: {name, context}}. */
function fire(action, component, scope, surface, extra = {}) {
  const eventSpec = action?.event;
  if (!eventSpec || typeof eventSpec.name !== 'string') return;
  // The Close and Cancel buttons of a panel close it as its ✕ does, without waiting for the server.
  if (eventSpec.name === 'surface.close') {
    const given = resolve(eventSpec.context ?? {}, scope, surface) ?? {};
    const surfaceId = given.surfaceId ?? surface.id;
    const context = { ...given, ...extra, surfaceId };
    if (namesAnotherPanel(surface, surfaceId)) return sendAction(surface, component.id, eventSpec.name, context);
    return closeSurface(surfaceId, { surface, componentId: component.id, context });
  }
  // The panels of the panel host open in this window, and it asks the app for what they read. An agent's own screen
  // only sends its action to the agent.
  if (!surface.id.startsWith('agent_')) {
    const opener = keyOf(component, scope);
    if (eventSpec.name === 'settings.open') return panels.open('settings', { opener });
    if (eventSpec.name === 'doctor.run') return panels.open('health', { opener });
    if (eventSpec.name === 'langfuse.open') return panels.open('langfuse', { opener });
    if (eventSpec.name === 'spec.tree') {
      const { trace } = { ...resolve(eventSpec.context ?? {}, scope, surface), ...extra };
      if (trace) return panels.open('trace_tree', { id: String(trace), opener });
    }
  }
  surface.record = readPage(surface.record, surface.page);
  // Cancel and Discard of Customize also discard the request that was typed.
  if (eventSpec.name === 'screens.discard') forgetFields(surface, Object.keys(surface.record).filter((key) => surface.record[key].pointer === '/customize/request'));
  const sent = sentValues(surface.record, action, scope);
  const id = newActionId();
  if (Object.keys(sent).length > 0) submitted.set(id, { surface, sent });
  const place = placeOf(surface, component, scope);
  failures.act(place);
  drawFailures();
  openers.set(id, keyOf(component, scope));
  const context ={ ...(resolve(eventSpec.context ?? {}, scope, surface) ?? {}), ...extra };
  // The chat's button of a saved agent: this window's Agents tab opens that agent.
  if (eventSpec.name === 'agent.edit' && typeof context.name === 'string') browserTabs.agents.changed({ open: context.name });
  sendAction(surface, component.id, eventSpec.name, context, id, place);
}

/** The server's answer to an action: when it was applied, the fields it sent show the server's value again. */
function applyResult({ id, applied, view: change }) {
  // Only the window that sent the action follows the panel it opens or closes; the id names the window.
  const opener = openers.get(id);
  openers.delete(id);
  if (told.delete(id)) return;
  const follow = () => {
    if (applied && change && id.startsWith(`${windowId}:`)) panels.apply(change, opener);
  };
  if (tabResults.has(id)) {
    const { answered, applied: then, settled } = tabResults.get(id);
    tabResults.delete(id);
    if (applied) then?.();
    settled?.(applied);
    answered();
    return follow();
  }
  follow();
  const action = submitted.get(id);
  if (!action) return;
  submitted.delete(id);
  const { surface, sent } = action;
  if (!applied || surfaces.get(surface.id) !== surface) return;
  const { values, record } = forgetSent(readPage(surface.record, surface.page), sent);
  surface.record = record;
  Object.assign(surface.page, values);
  redraws.mark(surface);
}

const reported = new Set();
function reportError(surface, message) {
  if (reported.has(message)) return;
  reported.add(message);
  post({ error: { code: 'VALIDATION_FAILED', surfaceId: surface.id, message } }).then((answer) => {
    if (answer.reached) return;
    failures.unreachable(STATUS);
    drawFailures();
  });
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

const keyOf = (component, scope) => `${component.id}|${scope}`;
/** `disabledFor`: a control is off while the list bound in `value` holds one of `values`. */
const isLocked = (component, scope, surface) => {
  const lock = component.disabledFor;
  return lock !== undefined && lock !== null && [].concat(resolve(lock.value, scope, surface) ?? []).some((item) => (lock.values ?? []).includes(String(item)));
};

// --- Components -------------------------------------------------------------

function renderChildren(children, scope, surface, depth) {
  if (Array.isArray(children)) return children.map((id) => renderComponent(id, scope, surface, depth));
  if (children && typeof children === 'object' && typeof children.path === 'string') {
    const base = absolute(children.path, scope);
    const items = getPointer(surface.data, base);
    if (!Array.isArray(items)) return [];
    // `order`: the positions of the items to draw, in order. Each keeps its own path, so the list stays whole in the data.
    const order = typeof children.order === 'string' ? getPointer(surface.data, absolute(children.order, scope)) : undefined;
    const indexes = Array.isArray(order) ? order.filter((index) => Number.isInteger(index) && index >= 0 && index < items.length) : [...items.keys()];
    return indexes.map((index) => renderComponent(children.componentId, `${base}/${index}`, surface, depth));
  }
  return [];
}

function flexContainer(className, component, scope, surface, depth) {
  const node = el('div', { class: className });
  const look = lookOf(component);
  if (look.justify) node.style.justifyContent = look.justify;
  if (look.align) node.style.alignItems = look.align;
  node.append(...renderChildren(component.children, scope, surface, depth));
  // Set by agent-mut on a list with a view: not empty while the view hides every row.
  const hidden = node.childElementCount === 0 ? textOf(resolve(component.hiddenText, scope, surface)) : '';
  if (hidden) node.append(el('p', { class: 'empty' }, hidden));
  return node;
}

/** Writes an input's value to the data model. Other components are re-rendered only when asked. */
function writeBinding(component, scope, surface, value, rerender = false) {
  const binding = component.value;
  if (!binding || typeof binding['@path'] !== 'string') return;
  surface.data = setPointer(surface.data, absolute(binding['@path'], scope), value);
  const key = surface.fieldKeys.get(keyOf(component, scope));
  if (key !== undefined) surface.page[key] = fieldValue(component.component, value);
  if (rerender) render(surface);
}

/** Drops what was typed in the fields `keys`: they show the server's value again. */
function forgetFields(surface, keys) {
  const { values, record } = forget(surface.record, keys);
  surface.record = record;
  Object.assign(surface.page, values);
}

/** Before a redraw: puts into the data model the value each field on screen is to show, typed text included. */
function restoreFields(surface) {
  // Which fields of the app are on screen follows from the window's tab.
  if (surface.id === APP_SURFACE) surface.ui.set('main_tabs|', appTab(surface));
  const { fields, preview } = listFields(surface.components, surface.server, surface.id, (at) => surface.ui.get(at) ?? 0);
  // The chat's message field keeps its own text (see chat-input.js).
  const own = fields.filter((field) => !(surface.id === CHAT_SURFACE && field.at.startsWith('chat_input|')));
  const { values, record } = merge(surface.record, surface.page, own, { temporary: preview });
  surface.record = record;
  surface.page = values;
  surface.fieldKeys = new Map(own.map((field) => [field.at, field.key]));
  for (const field of own) {
    if (deepEqual(fieldValue(field.kind, getPointer(surface.data, field.pointer)), values[field.key])) continue;
    surface.data = setPointer(surface.data, field.pointer, structuredClone(values[field.key]));
  }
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

/** Draws again what may hold a diagram: every surface, and the Insights tab. */
function redrawDiagrams() {
  for (const surface of surfaces.values()) redraws.mark(surface);
  browserTabs.insights?.repaint();
}

darkQuery.addEventListener?.('change', () => redrawDiagrams());

// --- Free HTML pages (see html-frame.js) --------------------------------------

// The only message of a frame that is read: the height of its content, from a frame that follows it. It is used for
// that frame's height and for nothing else.
window.addEventListener('message', (event) => {
  const height = reportedHeight(event.data);
  if (height === undefined) return;
  for (const frame of document.querySelectorAll('.html-frame iframe[data-auto]')) {
    if (frame.contentWindow === event.source) frame.style.height = `${height}px`;
  }
});

const renderers = {
  HtmlFrame(component, scope, surface) {
    const source = textOf(component.source);
    const data = resolve(component.data, scope, surface);
    // Checked again here: bound data can grow after the screen was checked.
    const problem = sourceTooLarge(source) ? SOURCE_TOO_LARGE : dataTooLarge(data) ? DATA_TOO_LARGE : undefined;
    if (problem) return el('p', { class: 'html-frame-error', role: 'status' }, frameRefusal(problem));
    const title = textOf(resolve(component.title, scope, surface));
    return buildFrameNode(document, { key: keyOf(component, scope), source, data, title, height: component.height });
  },

  Mermaid(component, scope, surface) {
    const source = textOf(resolve(component.source, scope, surface));
    const label = textOf(resolve(component.title, scope, surface)) || 'Diagram';
    const theme = mermaidTheme(darkQuery.matches);
    const result = mermaidEngine.get(source, theme);
    // A drawn diagram is kept by its source and theme, and put back as it is when neither changed.
    if (result.state !== 'ready') return buildMermaidNode(document, result, { source, label });
    return keep(surface.ui, `mermaid|${keyOf(component, scope)}`, `${theme}|${label}|${source}`, () => buildMermaidNode(document, result, { source, label }));
  },

  MarkdownDocument(component, scope, surface) {
    const source = textOf(resolve(component.source, scope, surface));
    // Parsed again only when the text changed. markdown-view.js escapes all of it.
    return keep(surface.ui, `document|${keyOf(component, scope)}`, source, () => {
      const node = el('div', { class: 'md-document' });
      node.innerHTML = documentHtml(source);
      return node;
    });
  },

  Text(component, scope, surface) {
    const text = textOf(resolve(component.text, scope, surface));
    const look = lookOf(component);
    return textNode(text, look.variant ?? 'body', look.plain);
  },

  Image(component, scope, surface) {
    const url = textOf(resolve(component.url, scope, surface));
    if (!/^https?:\/\//.test(url)) return el('span');
    return el('img', { class: 'image', src: url, alt: textOf(resolve(component.description, scope, surface)), loading: 'lazy' });
  },

  Row: (component, scope, surface, depth) => flexContainer('row', component, scope, surface, depth),
  Column(component, scope, surface, depth) {
    // The app's own column: the header, the status line and the Ask box are the shell's (see header.js). The server
    // still builds its copy of them, for `agent-mut render`; it is not drawn.
    if (surface.id === APP_SURFACE && component.id === 'root') return el('div', { class: 'column' }, header.node, renderComponent('main_tabs', scope, surface, depth));
    return flexContainer('column', component, scope, surface, depth);
  },

  List(component, scope, surface, depth) {
    const node = flexContainer(lookOf(component).horizontal ? 'list list-horizontal' : 'list', component, scope, surface, depth);
    if (node.childElementCount === 0) node.append(el('p', { class: 'empty' }, textOf(resolve(component.emptyText, scope, surface)) || EMPTY_TEXT.List));
    // `stickToEnd`: render() keeps the list scrolled to its end, unless the user had scrolled away from it.
    if (component.stickToEnd === true) {
      node.classList.add('list-stick');
      node.dataset.key = keyOf(component, scope);
      node.dataset.stickEnd = '';
    }
    return node;
  },

  Card: (component, scope, surface, depth) => el('div', { class: 'card' }, renderComponent(component.child, scope, surface, depth)),

  Divider: (component) => el('hr', { class: lookOf(component).vertical ? 'divider divider-vertical' : 'divider' }),

  Badge(component, scope, surface) {
    const { tone } = lookOf(component, textOf(resolve(component.tone, scope, surface)));
    return el('span', { class: `badge${tone ? ` badge-${tone}` : ''}` }, textOf(resolve(component.text, scope, surface)));
  },

  Tabs(component, scope, surface, depth) {
    if (surface.id === APP_SURFACE && component.id === 'main_tabs') return mainTabs(component, scope, surface, depth);
    const tabs = Array.isArray(component.tabs) ? component.tabs : [];
    const key = keyOf(component, scope);
    const active = Math.min(surface.ui.get(key) ?? 0, Math.max(0, tabs.length - 1));
    const select = (index, focus) => {
      // Leaving a tab discards what was typed in it.
      if (index !== active) surface.record = leaveTab(surface.record, tabs[index].child);
      surface.ui.set(key, index);
      // At once, not through a batch: the new tab shows within the frame, and a later batch keeps it (it reads `ui`).
      redraws.now(surface);
      if (focus) surface.body.querySelector(`[data-key="${CSS.escape(`${key}|tab${index}`)}"]`)?.focus();
    };
    const list = el('div', { class: 'tabs-list', role: 'tablist' });
    tabs.forEach((tab, index) => {
      list.append(
        el(
          'button',
          {
            type: 'button',
            role: 'tab',
            class: 'tab',
            'aria-selected': String(index === active),
            tabIndex: index === active ? 0 : -1,
            dataset: { key: `${key}|tab${index}` },
            onclick: () => select(index, true),
            onkeydown: (event) => {
              const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
              if (step) select((index + step + tabs.length) % tabs.length, true);
            },
          },
          textOf(resolve(tab.title, scope, surface)),
        ),
      );
    });
    const panel = el('div', { class: 'tabs-panel', role: 'tabpanel' });
    if (tabs[active]) panel.append(renderComponent(tabs[active].child, scope, surface, depth));
    return el('div', { class: 'tabs' }, list, panel);
  },

  Button(component, scope, surface, depth) {
    const variant = lookOf(component).variant ?? 'default';
    return el(
      'button',
      {
        type: 'button',
        class: `button button-${variant}`,
        dataset: { key: keyOf(component, scope) },
        disabled: isLocked(component, scope, surface),
        onclick: () => {
          if (surface.id === CHAT_SURFACE && component.id === 'chat_send') noteSent(surface.data?.input);
          fire(component.action, component, scope, surface);
        },
      },
      renderComponent(component.child, scope, surface, depth),
    );
  },

  TextField(component, scope, surface) {
    const value = textOf(resolve(component.value, scope, surface));
    const { variant } = lookOf(component);
    const common = {
      class: 'input',
      placeholder: textOf(resolve(component.placeholder, scope, surface)),
      dataset: { key: keyOf(component, scope) },
      disabled: isLocked(component, scope, surface),
      inputMode: variant === 'digits' ? 'numeric' : undefined,
      oninput: (event) => writeBinding(component, scope, surface, event.target.value),
    };
    let input;
    if (variant === 'longText') {
      const isChat = surface.id === CHAT_SURFACE && component.id === 'chat_input';
      input = el('textarea', { ...common, rows: isChat ? 4 : 16 });
      input.value = value;
      if (isChat) {
        // The draft is kept in the browser as it is typed; Enter sends, Shift+Enter adds a line, Arrow up recalls.
        input.addEventListener('input', () => saveDraft(store, input.value));
        input.addEventListener('keydown', (event) =>
          handleFieldKey(event, input, {
            storage: store,
            last: lastSent,
            change: (text) => writeBinding(component, scope, surface, text),
            send: (text) => {
              noteSent(text);
              // As a press of the Send button does, so that a failure stands next to it.
              const place = placeOf(surface, { id: 'chat_send' }, '');
              failures.act(place);
              drawFailures();
              sendAction(surface, 'chat_send', 'chat.send', { text }, undefined, place);
            },
          }),
        );
      }
    } else {
      const type = variant === 'number' ? 'number' : variant === 'obscured' ? 'password' : 'text';
      input = el('input', { ...common, type, value, min: type === 'number' ? '1' : undefined });
      // Enter in a one-line field presses the first button of its row.
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        const button = input.closest('.row')?.querySelector('button.button');
        if (button) {
          event.preventDefault();
          button.click();
        }
      });
    }
    const field = el('label', { class: `field${variant === 'number' || variant === 'digits' ? ' field-narrow' : ''}` });
    field.append(el('span', { class: 'field-label' }, textOf(resolve(component.label, scope, surface))), input);
    return field;
  },

  CheckBox(component, scope, surface) {
    const input = el('input', {
      type: 'checkbox',
      checked: resolve(component.value, scope, surface) === true,
      dataset: { key: keyOf(component, scope) },
      onchange: (event) => writeBinding(component, scope, surface, event.target.checked),
    });
    return el('label', { class: 'checkbox' }, input, el('span', {}, textOf(resolve(component.label, scope, surface))));
  },

  ChoicePicker(component, scope, surface) {
    const options = Array.isArray(component.options) ? component.options : [];
    const current = resolve(component.value, scope, surface);
    const selected = Array.isArray(current) ? current.map(String) : [];
    const look = lookOf(component);
    const multiple = look.variant === 'multipleSelection';
    const key = keyOf(component, scope);
    const locked = isLocked(component, scope, surface);
    const toggle = (value) => {
      if (locked) return;
      const next = multiple ? (selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]) : [value];
      writeBinding(component, scope, surface, next, true);
      // After the binding is written, so that a context bound to the value sends the new choice.
      if (component.action) fire(component.action, component, scope, surface);
    };
    const group = el('div', { class: `choices${look.chips ? ' choices-chips' : ''}`, role: 'group' });
    options.forEach((option, index) => {
      const value = String(option.value);
      const label = textOf(resolve(option.label, scope, surface));
      const off = locked || option.disabled === true;
      if (look.chips) {
        group.append(
          el('button', { type: 'button', class: 'chip', disabled: off, 'aria-pressed': String(selected.includes(value)), dataset: { key: `${key}|${index}` }, onclick: () => toggle(value) }, label),
        );
      } else {
        const input = el('input', { type: multiple ? 'checkbox' : 'radio', name: key, disabled: off, checked: selected.includes(value), dataset: { key: `${key}|${index}` }, onchange: () => toggle(value) });
        group.append(el('label', { class: 'checkbox' }, input, el('span', {}, label)));
      }
    });
    const field = el('div', { class: 'field' });
    const label = textOf(resolve(component.label, scope, surface));
    if (label) {
      field.append(el('span', { class: 'field-label' }, label));
      group.setAttribute('aria-label', label);
    }
    field.append(group);
    return field;
  },

  DependencyGraph(component, scope, surface) {
    const nodes = resolve(component.nodes, scope, surface);
    const edges = resolve(component.edges, scope, surface);
    if (!Array.isArray(nodes) || nodes.length === 0) {
      return el('p', { class: 'empty' }, textOf(resolve(component.emptyText, scope, surface)) || EMPTY_TEXT.DependencyGraph);
    }
    // The graph is laid out and drawn again only when what it shows changed; its colors follow the theme through CSS.
    const stamp = JSON.stringify([nodes, edges, component.action ?? null]);
    return keep(surface.ui, `graph|${keyOf(component, scope)}`, stamp, () =>
      drawDependencyGraph(nodes, edges, { keyPrefix: keyOf(component, scope), open: (id) => fire(component.action, component, scope, surface, { id }) }),
    );
  },

  Tree(component, scope, surface) {
    const key = keyOf(component, scope);
    const seedValue = resolve(component.expanded, scope, surface);
    const seed = JSON.stringify(seedValue ?? []);
    // Which nodes are open is local state, seeded from `expanded` and seeded again when that value changes.
    let state = surface.ui.get(key);
    if (!state || state.seed !== seed) {
      state = { seed, expanded: Array.isArray(seedValue) ? seedValue.map(String) : [], focused: undefined };
      surface.ui.set(key, state);
    }
    const rows = visibleRows(resolve(component.nodes, scope, surface), state.expanded, MAX_DEPTH);
    if (rows.length === 0) return el('p', { class: 'empty' }, 'Nothing to show.');
    const selected = textOf(resolve(component.selected, scope, surface));
    const focused = (rows.find((row) => row.id === state.focused) ?? rows.find((row) => row.id === selected) ?? rows[0]).id;
    const itemKey = (id) => `${key}|${id}`;
    // Redraws and keeps the keyboard focus on the node `id`.
    const redraw = (id) => {
      state.focused = id;
      render(surface);
      surface.body.querySelector(`[data-key="${CSS.escape(itemKey(id))}"]`)?.focus();
    };
    const select = (id) => {
      const binding = component.selected;
      if (binding && typeof binding['@path'] === 'string') surface.data = setPointer(surface.data, absolute(binding['@path'], scope), id);
      redraw(id);
      fire(component.action, component, scope, surface, { id });
    };
    // The key lets render() keep the scroll position of a tall tree when a node is selected.
    const tree = el('div', { class: 'tree', role: 'tree', 'aria-label': 'Tree', dataset: { key } });
    for (const row of rows) {
      const toggle = () => {
        state.expanded = toggleExpanded(state.expanded, row.id);
        redraw(row.id);
      };
      const arrow = row.hasChildren
        ? el('button', { type: 'button', class: 'tree-arrow', tabIndex: -1, 'aria-hidden': 'true', onclick: toggle }, row.isExpanded ? '▾' : '▸')
        : el('span', { class: 'tree-arrow', 'aria-hidden': 'true' });
      const item = el(
        'div',
        {
          class: row.id === selected ? 'tree-item tree-selected' : 'tree-item',
          role: 'treeitem',
          'aria-level': String(row.depth + 1),
          'aria-selected': String(row.id === selected),
          'aria-expanded': row.hasChildren ? String(row.isExpanded) : undefined,
          tabIndex: row.id === focused ? 0 : -1,
          dataset: { key: itemKey(row.id) },
          onkeydown: (event) => {
            const next = treeKey(rows, row.id, state.expanded, event.key);
            if (!next) return;
            event.preventDefault();
            state.expanded = next.expanded;
            if (next.select !== undefined) select(next.select);
            else redraw(next.focusedId);
          },
        },
        arrow,
        el('span', { class: 'tree-label', onclick: () => select(row.id) }, row.label),
      );
      item.style.paddingLeft = `${row.depth * 1.25}rem`;
      tree.append(item);
    }
    return tree;
  },

  KanbanColumn(component, scope, surface, depth) {
    const body = el('div', { class: 'kanban-cards', dataset: { key: keyOf(component, scope) } });
    body.append(...renderChildren(component.children, scope, surface, depth));
    // `hiddenText` takes the placeholder's place while the column's view hides every row.
    if (body.childElementCount === 0) body.append(el('p', { class: 'empty' }, textOf(resolve(component.hiddenText, scope, surface)) || 'Drop a spec here'));
    const title = textOf(resolve(component.title, scope, surface));
    const column = el(
      'section',
      { class: 'kanban-column', 'aria-label': title },
      el('header', { class: 'kanban-header' }, el('h3', {}, title), el('span', { class: 'badge' }, textOf(resolve(component.count, scope, surface)))),
      body,
    );
    const accepts = (event) => event.dataTransfer?.types.includes(DRAG_TYPE);
    column.addEventListener('dragover', (event) => {
      if (!accepts(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      column.classList.add('kanban-over');
    });
    column.addEventListener('dragleave', (event) => {
      if (!column.contains(event.relatedTarget)) column.classList.remove('kanban-over');
    });
    column.addEventListener('drop', (event) => {
      if (!accepts(event)) return;
      event.preventDefault();
      column.classList.remove('kanban-over');
      let card;
      try {
        card = JSON.parse(event.dataTransfer.getData(DRAG_TYPE));
      } catch {
        return;
      }
      fire(component.dropAction, component, scope, surface, { card });
    });
    return column;
  },

  KanbanCard(component, scope, surface, depth) {
    const open = () => fire(component.action, component, scope, surface);
    const card = el(
      'div',
      {
        class: 'kanban-card',
        draggable: true,
        tabIndex: 0,
        role: 'button',
        dataset: { key: keyOf(component, scope) },
        // A click on a link inside the card (the pull request) follows the link and does not open the spec.
        onclick: (event) => {
          if (!event.target.closest?.('a')) open();
        },
        onkeydown: (event) => {
          if (event.target.closest?.('a')) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            open();
          }
        },
      },
      renderComponent(component.child, scope, surface, depth),
    );
    card.addEventListener('dragstart', (event) => {
      event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(resolve(component.dragData, scope, surface) ?? null));
      event.dataTransfer.effectAllowed = 'move';
      card.classList.add('kanban-dragging');
    });
    card.addEventListener('dragend', () => card.classList.remove('kanban-dragging'));
    return card;
  },
};

function renderComponent(id, scope, surface, depth = 0) {
  const component = surface.components.get(id);
  const renderer = component && renderers[component.component];
  if (!renderer || depth > MAX_DEPTH) {
    const reason = depth > MAX_DEPTH ? `components nest too deeply at "${id}"` : component ? `unknown component "${component.component}"` : `missing component "${id}"`;
    // The reason is shown once, next to this empty anchor, until it is closed.
    const place = `${surface.id}|render|${id}`;
    if (!reported.has(reason)) failures.report(place, reason);
    reportError(surface, reason);
    return el('span', { class: 'render-error', dataset: { place } });
  }
  const node = renderer(component, scope, surface, depth + 1);
  if (node.dataset) node.dataset.place = placeOf(surface, component, scope);
  const accessibility = component['@accessibility'];
  if (accessibility && typeof accessibility === 'object') {
    if (['polite', 'assertive'].includes(accessibility.live)) node.setAttribute('aria-live', accessibility.live);
    if (typeof accessibility.label === 'string') node.setAttribute('aria-label', accessibility.label);
  }
  const { weight } = lookOf(component);
  if (weight) {
    node.style.flex = `${weight} 1 0`;
    node.style.minWidth = '0';
  }
  return node;
}

// --- Surfaces ---------------------------------------------------------------

/** Whether a scrolling node shows its end, within a few pixels: its right end for a horizontal list, its bottom otherwise. */
function isAtEnd(node) {
  const STICK_SLACK = 8;
  if (node.classList.contains('list-horizontal')) return node.scrollWidth - node.scrollLeft - node.clientWidth <= STICK_SLACK;
  return node.scrollHeight - node.scrollTop - node.clientHeight <= STICK_SLACK;
}

/** Rebuilds a surface, keeping keyboard focus, the caret and scroll positions. */
function render(surface) {
  const active = surface.body.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = active?.dataset.key;
  const caret = active && 'selectionStart' in active && active.type !== 'number' ? [active.selectionStart, active.selectionEnd] : null;
  const oldField = surface.id === CHAT_SURFACE ? surface.body.querySelector('[data-key^="chat_input|"]') : null;
  const scrolls = [...surface.body.querySelectorAll('[data-key]')].filter((n) => n.scrollTop > 0).map((n) => [n.dataset.key, n.scrollTop]);
  // Measured before the update: whether each list with `stickToEnd` was at (or within a few pixels of) its end.
  const atEnd = new Map([...surface.body.querySelectorAll('[data-stick-end]')].map((n) => [n.dataset.key, { end: isAtEnd(n), left: n.scrollLeft }]));

  // Before the shell's element is moved, which loses its scroll positions.
  if (surface.id === APP_SURFACE) for (const tab of Object.values(browserTabs)) tab.capture();
  restoreFields(surface);
  const root = surface.components.has('root') ? renderComponent('root', '', surface) : el('p', { class: 'empty' }, 'Waiting for the agents…');
  // The chat field that is on screen stays the same node when the panel is drawn again (a refresh of the data).
  if (oldField) keepField(oldField, root.querySelector?.('[data-key^="chat_input|"]'), getPointer(surface.data, '/input'));
  replaceKeepingFrames(surface.body, root);
  // Before the focus is put back, which may be on the close control of a failure.
  drawFailures();

  const find = (key) => surface.body.querySelector(`[data-key="${CSS.escape(key)}"]`);
  for (const [key, top] of scrolls) {
    const node = find(key);
    if (node) node.scrollTop = top;
  }
  // A list that is new, or was at its end, goes to its end; one the user scrolled away from keeps its position.
  for (const node of surface.body.querySelectorAll('[data-stick-end]')) {
    const before = atEnd.get(node.dataset.key);
    const horizontal = node.classList.contains('list-horizontal');
    if (before && !before.end) {
      if (horizontal) node.scrollLeft = before.left;
    } else if (horizontal) node.scrollLeft = node.scrollWidth;
    else node.scrollTop = node.scrollHeight;
  }
  if (surface.id === APP_SURFACE) for (const tab of Object.values(browserTabs)) tab.restore();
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

/** What a surface drawn again takes over from the one before: the typed text and the open tabs. */
function carryOf(surface) {
  return { record: readPage(surface.record, surface.page), page: surface.page, tabs: [...surface.ui].filter(([, value]) => typeof value === 'number') };
}

function createSurface({ surfaceId, catalogId, components = [], dataModel = {} }, carry) {
  // A surface that is already open is replaced, never shown twice (a snapshot or a new stream sends it again), and
  // stays where the user was. The app deletes a surface first when it means to start it afresh.
  const open = surfaces.get(surfaceId);
  if (open) carry ??= carryOf(open);
  deleteSurface(surfaceId);
  // A panel closed here stays closed until the server has closed it.
  if (closes.has(surfaceId, identity.startId)) return void closedHere.add(surfaceId);
  closedHere.delete(surfaceId);
  const body = el('div', { class: 'surface' });
  let host;
  if (surfaceId === APP_SURFACE) {
    host = body;
    appHost.replaceChildren(body);
  } else if (isDocked(surfaceId, window.innerWidth)) {
    // The chat sits in the column on the right of the board, which stays usable; other modals open over both.
    const close = el('button', { type: 'button', class: 'panel-close', 'aria-label': 'Close panel', title: 'Close panel' }, '✕');
    host = el('aside', { class: 'panel docked-panel', dataset: { surfaceType: surfaceId } }, dockHandle(), close, body);
    panelsHost.style.setProperty('--panel-width', `${loadWidth(store)}px`);
    panelsHost.append(host);
  } else {
    // Every other surface is a panel that the user can close, opened as a modal over the board (see modal.js).
    const close = el('button', { type: 'button', class: 'panel-close', 'aria-label': 'Close panel', title: 'Close panel' }, '✕');
    host = placeSurface(document, panelsHost, surfaceId, el('aside', { class: 'panel' }, close, body), () => closeSurface(surfaceId));
  }
  const data = dataModel ?? {};
  const surface = { id: surfaceId, catalogId, components: new Map(components.map((c) => [c.id, c])), data, server: structuredClone(data), record: carry?.record ?? {}, page: carry?.page ?? {}, fieldKeys: new Map(), host, body, ui: new Map(carry?.tabs) };
  host.querySelector('.panel-close')?.addEventListener('click', () => closeSurface(surfaceId));
  surfaces.set(surfaceId, surface);
  document.body.classList.toggle('has-panels', panelsHost.childElementCount > 0);
  if (surfaceId === CHAT_SURFACE) {
    saveOpen(store, true);
    // The draft comes back after a reload or a reopen, unless the agents sent a text of their own.
    const text = startingText(store, surface.data?.input);
    if (text) surface.data = setPointer(surface.data ?? {}, '/input', text);
  }
  render(surface);
  if (surfaceId !== APP_SURFACE) panels.raise(surfaceId);
  // A chat that was open before a reload is opened again as soon as the app is on the page: no timer.
  if (surfaceId === APP_SURFACE && shouldReopen(loadOpen(store), surfaces.has(CHAT_SURFACE))) sendAction(surface, 'renderer', 'chat.open', {});
  if (surfaceId === CHAT_SURFACE && focusChatWhenOpen) {
    focusChatWhenOpen = false;
    chatField()?.focus();
  }
}

function deleteSurface(surfaceId) {
  const surface = surfaces.get(surfaceId);
  if (!surface) return;
  surface.host.remove();
  surfaces.delete(surfaceId);
  redraws.forget(surface);
  if (surfaceId === CHAT_SURFACE) panelsHost.style.removeProperty('--panel-width');
  document.body.classList.toggle('has-panels', panelsHost.childElementCount > 0);
  // Later, so that a surface that is replaced is back before its failures look for their controls.
  queueMicrotask(drawFailures);
}

/**
 * Closes a surface at once, so that nobody is stuck behind a modal, and asks the agents to close theirs. `from` is the
 * button of a surface that closes it: the action is sent as that button's, also for a surface that is not open here.
 * The app is never taken off the page or recorded as closed: the agents refuse to close it.
 */
function closeSurface(surfaceId, from) {
  // A panel of the host closes in this window only, without the server; a surface's button for it also sends its close.
  if (MOVED_PANELS.has(surfaceId)) {
    panels.close(surfaceId);
    if (!from) return;
  }
  const open = surfaces.get(surfaceId);
  if (surfaceId === CHAT_SURFACE) saveOpen(store, false);
  if (open && surfaceId !== APP_SURFACE) {
    closes.add(surfaceId, identity.startId);
    closedHere.add(surfaceId);
    deleteSurface(surfaceId);
  }
  const { surface = open, componentId = 'renderer', context = { surfaceId } } = from ?? {};
  if (surface) sendAction(surface, componentId, 'surface.close', context);
}

// Escape closes the topmost modal only; with no modal open it does nothing.
document.addEventListener('keydown', (event) => closeTopmostOnEscape(document, event, closeSurface));

function noteStatus(line, written) {
  failures.status(line, written);
  drawFailures();
}

/** `replayed`: the message was held during a recovery, so a surface it names may well be gone. */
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
    createSurface(message.createSurface);
    if (message.createSurface.surfaceId === APP_SURFACE) {
      noteStatus(message.createSurface.dataModel?.status, false);
      panels.restore();
      refreshTabs();
    }
    return syncLoader();
  }
  if (message.deleteSurface) {
    closedHere.delete(message.deleteSurface.surfaceId);
    return deleteSurface(message.deleteSurface.surfaceId);
  }
  if (message.actionResult) {
    failures.result(message.actionResult);
    drawFailures();
    return applyResult(message.actionResult);
  }
  // A panel that an answer of the chat opens; the id names the window that asked.
  if (message.actionView) {
    const { id, view: change } = message.actionView;
    if (id.startsWith(`${windowId}:`)) panels.apply(change, chatOpeners.get(id));
    return;
  }
  if (message.updateDataModel?.surfaceId === APP_SURFACE && message.updateDataModel.path === '/status') {
    noteStatus(message.updateDataModel.value, true);
    header.refresh();
  }
  const update = message.updateComponents ?? message.updateDataModel;
  // Only a signal: the Board reads its area again.
  if (update?.surfaceId === APP_SURFACE && (message.updateComponents || BOARD_SIGNALS.includes(update.path))) board.refresh();
  const surface = update && surfaces.get(update.surfaceId);
  if (!surface) {
    // An update of a surface that this page should have: it is out of step with the server.
    if (update && !replayed && surfaces.has(APP_SURFACE) && !closedHere.has(update.surfaceId)) {
      failures.report(STATUS, UNEXPECTED);
      drawFailures();
      recover();
    }
    return;
  }
  // Copied first: the page writes typed values into the objects of `data`.
  const sent = message.updateDataModel && structuredClone(message.updateDataModel);
  // A message that changes nothing marks nothing: no redraw.
  const changed = applyUpdate(surface, message);
  if (sent) keepServerCopy(surface, sent, changed && sent.path === '/spec' && sent.value !== null && getPointer(surface.data, '/spec') !== message.updateDataModel.value);
  if (changed) redraws.mark(surface);
  syncLoader();
}

/** Keeps the server's copy of the data. `kept`: the Spec panel kept a typed title or text over this write. */
function keepServerCopy(surface, update, kept) {
  const copy = { components: new Map(), data: surface.server };
  applyUpdate(copy, { updateDataModel: kept ? { ...update, value: keptSpec(getPointer(surface.server, '/spec'), update.value) } : update });
  surface.server = copy.data;
}

/**
 * One loader, shown while the app's data model counts generations that are still running, and the pills of the
 * actions that the workspace runs now (`/pendingActions`).
 */
function syncLoader() {
  const data = surfaces.get(APP_SURFACE)?.data;
  const count = Number(data?.generating);
  generating.hidden = !(count > 0);
  requests.syncPendingActions(data?.pendingActions);
}

/**
 * The app's start this page holds, then one createSurface message per open surface, from its current state, in the
 * shape the server sends.
 */
function getSnapshot() {
  return [
    { version: '1.0', appState: identity },
    ...[...surfaces.values()].map((surface) => ({
      version: '1.0',
      createSurface: { surfaceId: surface.id, catalogId: surface.catalogId, components: [...surface.components.values()], dataModel: surface.data },
    })),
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
 * Draws the page again from the server's surfaces and takes over its start id, all in one go, so that nothing old can
 * act under the new id. The open tab and the typed text of the app stay; those of the panels only within one start.
 */
function rebuild({ startId, repo, messages }) {
  const held = buffered ?? [];
  buffered = undefined;
  const sameStart = startId === identity.startId;
  const carried = new Map(
    [...surfaces.values()]
      .filter((surface) => sameStart || surface.id === APP_SURFACE)
      .map((surface) => [surface.id, carryOf(surface)]),
  );
  identity = { startId, repo };
  reportedTab = '';
  if (!sameStart) submitted.clear();
  closedHere.clear();
  for (const id of [...surfaces.keys()]) deleteSurface(id);
  // The app last: a chat that the server has is there before the app asks to reopen it.
  const created = messages
    .map((message) => message.createSurface)
    .filter((surface) => !HOSTED_SURFACES.has(surface.surfaceId))
    .sort((a, b) => Number(a.surfaceId === APP_SURFACE) - Number(b.surfaceId === APP_SURFACE));
  for (const surface of created) createSurface(surface, carried.get(surface.surfaceId));
  noteStatus(surfaces.get(APP_SURFACE)?.data?.status, false);
  panels.restore();
  syncLoader();
  if (!sameStart) tabResults.clear();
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

// The state request comes first: before anything of the project is read, drawn or sent.
identity = await waitForState({
  requestState,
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
lastSent = loadLast(store);
makeShell();
recovery = createRecovery({
  identity: () => identity,
  requestState,
  requestSnapshot: () => getJson('/a2ui/snapshot'),
  rebuild,
  keepDraft: () => {
    const field = chatField();
    if (field) saveDraft(store, field.value);
  },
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
startStream({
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
