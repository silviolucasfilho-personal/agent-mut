// The one pipeline that every built-in tab goes through, on the server and in `agent-mut render`: the default
// components, then the stored customization of each tab (read, checked again, applied), then the Customized mark.
// Showing a tab never calls the model. A customization that is not valid is ignored: the default tab is shown
// with a one-line note, and the store logs the refusal once.

import { validateComponents } from '../../a2ui/catalog.ts';
import { Builder, bind } from '../../a2ui/protocol.ts';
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

/** The prefix of the ids of a saved screen's customization: `saved-<file id>`. */
export const SAVED_PREFIX = 'saved-';
/** Component ids allow only letters, digits and `_`: the ids of the parts added to a screen use its id with `-` as `_`. */
const keyOf = (screen: { id: string }): string => screen.id.replace(/-/g, '_');

/**
 * The text of the Customized mark, the one notice of a screen: when customized parts are not on the screen
 * (`missing`), or changes of a data view could not be applied (`failed`), the failure message that says so.
 */
export const customizedText = (missing: number, failed = 0, names: string[] = []): string =>
  missing === 0 && failed === 0 ? 'Customized' : `Customized · ${unappliedCustomization(missing, failed, names).text}`;

/** The note row, or the Customized mark, as the component to put first in a tab. */
function topRow(tab: { id: string }, text: string, mark: boolean): Component {
  return { id: `sys_${keyOf(tab)}_${mark ? 'mark_text' : 'note'}`, component: 'Text', text, variant: 'caption', plain: true };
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

/**
 * `components` with, above each list that a `data` change views, its line (the text is at `/viewLines/<id>`, see
 * `viewLines`). The Board's columns have no line. A view that hides every item says so (`/viewLines/<id>_empty`): as
 * the `emptyText` of a List or a graph, else as a text before the list.
 */
function withViewLines(components: Component[], changes: Change[], root: string): Component[] {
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
    ui.row([ui.add('Text', { text: bind(`/viewLines/${change.target}`), variant: 'caption', plain: true, weight: 1 }, `${id}_text`)], { align: 'center' }, id);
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
 * `components` (the default components of one screen) with its stored customization applied and the previewed changes
 * on top of them; its mark is first in a tab, last in a modal, so that what a modal starts with stays. `session` is the
 * screen that is being previewed. Nothing here throws: a customization that fails any check leaves the screen as it was.
 */
export function customizeScreen(components: Component[], views: ViewStore, screen: CustomScreen, session?: CustomizeSession): Component[] {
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
    if (screen.kind !== 'saved') result = withViewLines(result, shownChanges, screen.root);
    result = bindViews(result, shownChanges, screen.root);
  }
  const top = result.find((component) => component.id === screen.root);
  const children = top?.children;
  if (!top || !Array.isArray(children) || !(note || applied)) return result;
  const mark = topRow(screen, note ?? customizedText(missing, failed, names), applied);
  const own = children.map(String);
  const withMark = { ...top, children: screen.kind === 'tab' ? [mark.id, ...own] : [...own, mark.id] };
  return result.map((component) => (component === top ? withMark : component)).concat(mark);
}

/** `components` (the default app surface) with the customization of every tab applied. */
export function customizeApp(components: Component[], views: ViewStore, session?: CustomizeSession): Component[] {
  return CUSTOM_TABS.reduce((result, tab) => customizeScreen(result, views, tab, session), components);
}
