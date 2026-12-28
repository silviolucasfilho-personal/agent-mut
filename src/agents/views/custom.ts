// The one pipeline that every built-in tab goes through, on the server and in `agent-mut render`: the default
// components, then the stored customization of each tab (read, checked again, applied), then the Customized mark with
// Reset. Showing a tab never calls the model. A customization that is not valid is ignored: the default tab is shown
// with a one-line note, and the store logs the refusal once.

import { validateComponents } from '../../a2ui/catalog.ts';
import { Builder, bind, event } from '../../a2ui/protocol.ts';
import type { Component, Json } from '../../a2ui/protocol.ts';
import { applyChanges, screenOf, unmatchedChanges } from '../../core/customize.ts';
import type { Change } from '../../core/customize.ts';
import { BOARD_COLUMN_PREFIX, activeViews, dataTarget, describeView, skippedViewParts } from '../../core/dataview.ts';
import { invalidScreen, translateReason, unappliedCustomization } from '../../core/failures.ts';
import type { ViewStore } from '../../core/views.ts';
import { partName } from '../customize-eval.ts';

/**
 * A screen that Customize can change, with the id of its top component. A `tab` or a `modal` is built in and has a
 * stored customization (`custom/<id>.json`, one for every instance of a modal); a `saved` screen is changed by
 * overwriting it, so it has none and no Reset.
 */
export interface CustomScreen {
  id: string;
  root: string;
  title: string;
  kind: 'tab' | 'modal' | 'saved';
}

/** The tabs of the app, each with the id of its top component. */
export const CUSTOM_TABS: ReadonlyArray<CustomScreen> = ['Board', 'Flow', 'Agents', 'Activity', 'Steps', 'Archived', 'Dependencies', 'Insights', 'Screens', 'Files'].map(
  (title) => ({ id: title.toLowerCase(), root: `${title.toLowerCase()}_tab`, title, kind: 'tab' as const }),
);

/**
 * The tabs that the web app draws as browser components (web/shell.js): they have no Customize button there and no
 * customization applies to them there. The app surface still has both, for `agent-mut render`.
 */
export const BROWSER_TABS: readonly string[] = ['board', 'dependencies', 'archived', 'flow', 'agents', 'activity', 'steps', 'insights', 'files'];

/**
 * The panels that the web app draws as browser components (web/panels.js), by the id of their customization, each with
 * its title: they have no Customize button there, and the chat refuses a request to customize one.
 */
export const BROWSER_PANELS: ReadonlyArray<{ id: string; title: string }> = [
  { id: 'chat', title: 'Chat' },
  { id: 'settings', title: 'Settings' },
  { id: 'health', title: 'Health' },
  { id: 'langfuse', title: 'Langfuse' },
  { id: 'run-report', title: 'Run report' },
  { id: 'trace-tree', title: 'Trace tree' },
  { id: 'spec-editor', title: 'Spec' },
];

/** The prefix of the ids of a saved screen's customization: `saved-<file id>`. */
export const SAVED_PREFIX = 'saved-';
/** Component ids allow only letters, digits and `_`: the ids of the controls of a screen use its id with `-` as `_`. */
const keyOf = (screen: { id: string }): string => screen.id.replace(/-/g, '_');
/** The ids of the controls of a saved screen start with this; only they may send the Customize actions from a saved screen. */
export const SAVED_CONTROL_PREFIX = `sys_${keyOf({ id: SAVED_PREFIX })}`;

/**
 * The text of the Customized mark, the one notice of a screen: when customized parts are not on the screen
 * (`missing`), or changes of a data view could not be applied (`failed`), the failure message that says so.
 */
export const customizedText = (missing: number, failed = 0, names: string[] = []): string =>
  missing === 0 && failed === 0 ? 'Customized' : `Customized · ${unappliedCustomization(missing, failed, names).text}`;
export const RESET_ASK = 'Reset this screen to the default? Its customization is deleted.';

/** The note row, or the Customized mark with Reset (and its confirmation, when `confirming`), as components to put first in a tab. */
function topRow(tab: { id: string }, text: string, mark: boolean, confirming: boolean): Component[] {
  const ui = new Builder('sys');
  const id = `sys_${keyOf(tab)}`;
  if (!mark) return [{ id: `${id}_note`, component: 'Text', text, variant: 'caption', plain: true }];
  const label = (name: string, words: string): string => ui.add('Text', { text: words }, `${id}_${name}_label`);
  ui.row(
    [
      ui.add('Text', { text: confirming ? RESET_ASK : text, variant: 'caption', plain: true, weight: 1 }, `${id}_mark_text`),
      ...(confirming
        ? [
            ui.add('Button', { child: label('confirm', 'Reset'), action: event('screens.reset', { screen: tab.id, confirm: true }), variant: 'primary' }, `${id}_confirm`),
            ui.add('Button', { child: label('keep', 'Keep'), action: event('screens.keep'), variant: 'borderless' }, `${id}_keep`),
          ]
        : [ui.add('Button', { child: label('reset', 'Reset to default'), action: event('screens.reset', { screen: tab.id }), variant: 'borderless' }, `${id}_reset`)]),
    ],
    { align: 'center' },
    `${id}_mark`,
  );
  return ui.components;
}

/** A Customize request in progress on one tab: the field is open (`ask`), or the changes are previewed, not stored. */
export interface CustomizeSession {
  screen: string;
  stage: 'ask' | 'preview';
  /** The changes of the preview, to apply on top of the stored ones; empty while asking. */
  changes: Change[];
  /** The changes of the preview in words, and what was not applied, each with its reason. */
  lines: string[];
  notApplied: string[];
  /** How many of those changes found no target. */
  skipped: number;
}

/** What Customize answered on a screen, shown under its field; with `chat`, a button opens the chat. */
export interface CustomizeReply {
  text: string;
  chat: boolean;
  /** The browser window that asked; absent for the answer to a chat message. */
  windowId?: string;
  /** The hand-off to the chat that the text speaks of: its outcome replaces only the answer that still holds it. */
  handOff?: symbol;
  /** It holds a failure message: it stays until the control is used again or cancelled. */
  failed?: boolean;
  /** It says what the preview above it left out: the banner does not list that too. */
  leftOut?: boolean;
}

export const OPEN_CHAT_LABEL = 'Open the chat';
export const REQUEST_LABEL = 'What should change on this screen?';
export const PREVIEW_BANNER = 'Preview, not saved';
export const NOT_APPLIED = 'Not applied';

/** The heading of the preview banner, and how many changes found no target, when some did not. Each change has its own line below. */
export const previewText = (skipped: number): string =>
  `${PREVIEW_BANNER}${skipped === 0 ? '' : ` · ${skipped} ${skipped === 1 ? 'change' : 'changes'} could not be applied`}`;

/** The Customize control of a tab: the button, the request field, or the preview banner with Save, Try again and Discard. */
function customizeRow(tab: { id: string }, session: CustomizeSession | undefined): Component[] {
  const ui = new Builder('sys');
  const id = `sys_${keyOf(tab)}_customize`;
  const label = (name: string, words: string): string => ui.add('Text', { text: words }, `${id}_${name}_label`);
  const button = (name: string, words: string, action: ReturnType<typeof event>, variant: string): string =>
    ui.add('Button', { child: label(name, words), action, variant }, `${id}_${name}`);
  const mine = session?.screen === tab.id ? session : undefined;
  if (!mine) {
    ui.row([button('open', 'Customize', event('screens.customize', { screen: tab.id }), 'borderless')], { align: 'center' }, id);
  } else if (mine.stage === 'ask') {
    ui.row(
      [
        ui.add('TextField', { label: REQUEST_LABEL, placeholder: 'For example: hide the iteration row', value: bind('/customize/request') }, `${id}_request`),
        button('send', 'Send', event('screens.preview', { screen: tab.id, request: bind('/customize/request') }), 'primary'),
        button('cancel', 'Cancel', event('screens.discard'), 'borderless'),
      ],
      { align: 'center' },
      id,
    );
  } else {
    // A raised card at the top of the tab: a heading, one line for each change, then the buttons.
    const actions = ui.row(
      [
        button('save', 'Save', event('screens.apply', { screen: tab.id }), 'primary'),
        button('retry', 'Try again', event('screens.retry'), 'borderless'),
        button('discard', 'Discard', event('screens.discard'), 'borderless'),
      ],
      { align: 'center' },
      `${id}_actions`,
    );
    const lines = mine.lines.map((line, position) => ui.add('Text', { text: line, plain: true }, `${id}_line_${position + 1}`));
    if (mine.notApplied.length > 0) {
      lines.push(ui.add('Text', { text: NOT_APPLIED, variant: 'h5', plain: true }, `${id}_not_applied`));
      lines.push(...mine.notApplied.map((reason, position) => ui.add('Text', { text: reason, plain: true }, `${id}_not_applied_${position + 1}`)));
    }
    const body = ui.column([ui.add('Text', { text: previewText(mine.skipped), variant: 'h5', plain: true }, `${id}_banner`), ...lines, actions], {}, `${id}_body`);
    ui.add('Card', { child: body }, id);
  }
  return ui.components;
}

/** `control` (the Customize row or preview card of a screen) with the answer directly under it, as one component, last. */
function withReply(tab: { id: string }, control: Component[], reply: CustomizeReply): Component[] {
  const ui = new Builder('sys');
  const id = `sys_${keyOf(tab)}_customize`;
  const under = [ui.add('Text', { text: reply.text, plain: true }, `${id}_answer`)];
  if (reply.chat) under.push(ui.add('Button', { child: ui.add('Text', { text: OPEN_CHAT_LABEL }, `${id}_chat_label`), action: event('chat.open'), variant: 'borderless' }, `${id}_chat`));
  ui.column([control.at(-1)!.id, ...under], { align: 'start' }, `${id}_box`);
  return [...control, ...ui.components];
}

/**
 * `components` with, above each list that a `data` change views, its line (the text is at `/viewLines/<id>`, see
 * `viewLines`) and a button: Show all, or Back to the view for a list in `showAll`. The Board's columns have no line.
 * A view that hides every item says so (`/viewLines/<id>_empty`): as the `emptyText` of a List or a graph, else as a
 * text before the list.
 */
function withViewLines(components: Component[], changes: Change[], root: string, showAll: ReadonlySet<string>): Component[] {
  const ui = new Builder('sys');
  const inside = new Set(screenOf(components, root).map((component) => component.id));
  let result = components;
  for (const change of activeViews(changes)) {
    const target = dataTarget(change.target);
    if (!target || change.prop !== target.prop || change.target.startsWith(BOARD_COLUMN_PREFIX) || !inside.has(change.target)) continue;
    const holds = (id: string): Component | undefined => result.find((component) => inside.has(component.id) && Array.isArray(component.children) && component.children.includes(id));
    // The line of the trace tree goes above the two panes, not between them.
    const anchor = change.target === 'trace_nodes' && holds('trace_tree_split') ? 'trace_tree_split' : change.target;
    const parent = holds(anchor);
    if (!parent) continue;
    const id = `sys_${keyOf({ id: change.target })}_view`;
    const all = showAll.has(change.target);
    ui.row(
      [
        ui.add('Text', { text: bind(`/viewLines/${change.target}`), variant: 'caption', plain: true, weight: 1 }, `${id}_text`),
        ui.add(
          'Button',
          {
            child: ui.add('Text', { text: all ? 'Back to the view' : 'Show all' }, `${id}_label`),
            action: event(all ? 'screens.showView' : 'screens.showAll', { target: change.target }),
            variant: 'borderless',
          },
          `${id}_button`,
        ),
      ],
      { align: 'center' },
      id,
    );
    const list = result.find((component) => component.id === change.target)!;
    const ownEmpty = list.component === 'List' || list.component === 'DependencyGraph';
    const empty = bind(`/viewLines/${change.target}_empty`);
    // A caption with no text takes no room, so there is no gap while the view shows something.
    const above = ownEmpty ? [id] : [id, ui.add('Text', { text: empty, variant: 'caption', plain: true }, `${id}_empty`)];
    result = result.map((component) => {
      if (component === parent) return { ...component, children: (component.children as Json[]).flatMap((one) => (one === anchor ? [...above, one] : [one])) };
      return component === list && ownEmpty ? { ...component, emptyText: empty } : component;
    });
  }
  return result.concat(ui.components);
}

/**
 * `components` with every list that a `data` change aims at bound to the viewed data (for example `/graph/view/nodes`)
 * instead of the full data, which stays where it is for the other components. A target that is not there is left alone.
 */
export function bindViews(components: Component[], changes: Change[], root: string): Component[] {
  const rebound = new Map<string, Record<string, string>>();
  const inside = new Set(screenOf(components, root).map((component) => component.id));
  for (const change of activeViews(changes)) {
    const target = dataTarget(change.target);
    if (target && change.prop === target.prop && inside.has(change.target)) rebound.set(change.target, target.rebind);
  }
  if (rebound.size === 0) return components;
  return components.map((component) => {
    const paths = rebound.get(component.id);
    return paths ? { ...component, ...Object.fromEntries(Object.entries(paths).map(([prop, path]) => [prop, bind(path)])) } : component;
  });
}

/**
 * `components` (the default components of one screen) with its stored customization applied, the previewed changes on
 * top of them, and the Customize control: first in a tab, last in a modal or a saved screen, so that what a modal
 * starts with stays. `confirming` is the screen whose Reset waits for a confirmation; `session` the screen that is being
 * customized. `showAll` holds the lists that show their full data for now (kept in memory, never stored). Nothing here
 * throws: a customization that fails any check leaves the screen as it was.
 */
export function customizeScreen(
  components: Component[],
  views: ViewStore,
  screen: CustomScreen,
  confirming?: string,
  session?: CustomizeSession,
  showAll: ReadonlySet<string> = new Set(),
  replies: ReadonlyMap<string, CustomizeReply> = new Map(),
): Component[] {
  let result = components;
  const stored: { changes: Change[]; note?: string } = screen.kind === 'saved' ? { changes: [] } : views.customization(screen.id);
  let note = stored.note;
  let missing = 0;
  let failed = 0;
  let names: string[] = [];
  let applied = false;
  const shownChanges: Change[] = [];
  const preview = session?.screen === screen.id && session.stage === 'preview' ? session.changes : [];
  // A previewed `show` takes back a stored hide.
  const shownAgain = new Set(preview.flatMap((change) => (change.op === 'show' ? [change.target] : [])));
  const kept = stored.changes.filter((change) => change.op !== 'hide' || !shownAgain.has(change.target));
  if (!note && kept.length > 0) {
    const next = applyChanges(result, kept, screen.root);
    const problem = validateComponents(next.components, { requireRoot: true })[0];
    if (problem) note = views.refuseCustomization(screen.id, invalidScreen({ outcome: 'nothing' }, { name: screen.title, reason: translateReason(problem).sentence }), problem);
    else {
      result = next.components;
      // Matched against the screen as built, not as customized; the entries stay stored.
      const unmatched = unmatchedChanges(components, kept, screen.root);
      missing = unmatched.length;
      names = unmatched.flatMap((change) => partName(change) ?? []);
      // A data view that names a field that is gone is skipped for that part: it counts as one change that could not be applied.
      failed = skippedViewParts(kept);
      if (missing > 0 || failed > 0) views.reportOnce(screen.id, unappliedCustomization(missing, failed, names));
      applied = true;
      shownChanges.push(...kept);
    }
  }
  // The stored customization applies cleanly, all of it (no previewed `show` left a hide out): a failure that comes back is new.
  if (screen.kind !== 'saved' && !note && missing === 0 && failed === 0 && kept.length === stored.changes.length) views.forgetReported(screen.id);
  // The previewed changes were checked when they were made; if they no longer fit, the screen stays as it is.
  if (!note && preview.length > 0) {
    const next = applyChanges(result, preview, screen.root);
    if (!validateComponents(next.components, { requireRoot: true })[0]) {
      result = next.components;
      shownChanges.push(...preview);
    }
  }
  if (shownChanges.length > 0) {
    // A saved screen has no lines: its views are those it was saved with.
    if (screen.kind !== 'saved') result = withViewLines(result, shownChanges, screen.root, showAll);
    // A list that shows all keeps its full data: it is not bound to the viewed data.
    result = bindViews(result, shownChanges.filter((change) => change.op !== 'data' || !showAll.has(change.target)), screen.root);
  }
  const top = result.find((component) => component.id === screen.root);
  const children = top?.children;
  if (!top || !Array.isArray(children)) return result;
  const rows: Component[] = [];
  const ids: string[] = [];
  if (note || applied) {
    const mark = topRow(screen, note ?? customizedText(missing, failed, names), applied, applied && confirming === screen.id);
    rows.push(...mark);
    ids.push(mark[mark.length - 1]!.id);
  }
  const reply = replies.get(screen.id);
  const row = customizeRow(screen, reply?.leftOut && session ? { ...session, notApplied: [] } : session);
  const control = reply ? withReply(screen, row, reply) : row;
  rows.push(...control);
  ids.push(control[control.length - 1]!.id);
  const own = children.map(String);
  const withRows = { ...top, children: screen.kind === 'tab' ? [...ids, ...own] : [...own, ...ids] };
  return result.map((component) => (component === top ? withRows : component)).concat(rows);
}

/** `components` (the default app surface) with the customization of every tab applied, and the Customize control in each. */
export function customizeApp(components: Component[], views: ViewStore, confirming?: string, session?: CustomizeSession, showAll: ReadonlySet<string> = new Set(), replies?: ReadonlyMap<string, CustomizeReply>): Component[] {
  return CUSTOM_TABS.reduce((result, tab) => customizeScreen(result, views, tab, confirming, session, showAll, replies), components);
}
