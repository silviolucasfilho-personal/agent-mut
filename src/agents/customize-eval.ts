// What a Customize answer does to a screen: the screen description (its changeable parts and data lists), the
// evaluation of each operation, and the words for the answer. Everything here is pure: no model call and no saving.
// What a screen draws is compared with the components and data that the dashboard draws it with, and with the style
// that the web renderer reads from them (web/look.js).

import { DATA_TOO_LARGE, SOURCE_TOO_LARGE } from '../../web/html-frame.js';
import { EMPTY_TEXT, lookOf } from '../../web/look.js';
import { resolveRefs } from '../a2ui/markdown.ts';
import { getPointer } from '../a2ui/protocol.ts';
import type { Component, Json, JsonObject } from '../a2ui/protocol.ts';
import { MAX_CHANGES, SET_PROPS, SYSTEM_PREFIX, applyChanges, childIds, describeChange, resolveShows, screenOf, validateChanges } from '../core/customize.ts';
import type { CannotDo, Change } from '../core/customize.ts';
import { BOARD_COLUMN_PREFIX, FIELDS, activeViews, dataTarget, validateView } from '../core/dataview.ts';
import { invalidScreen, partialRequest, refusedRequest, translateReason } from '../core/failures.ts';
import type { Failure } from '../core/failures.ts';
import { frameDataProblems } from '../core/screen-check.ts';
import { bindViews as rebindViews } from './views/custom.ts';
import { bindViews as bindRows } from './views/data.ts';

/** A screen as the evaluation reads it. */
export interface EvalScreen {
  /** The components of the surface as they are built now, without the saved customization. */
  components: Component[];
  /** The id of the screen's top component. */
  root: string;
  /** A saved screen: every filter on it is refused. */
  savedScreen?: boolean;
  /** The saved customization. */
  saved: Change[];
  /** The data of the surface as it is drawn with the `data` changes among `changes`. */
  data(changes: Change[]): Json;
  /** Why the components may not be shown; undefined when they may. */
  problem(components: Component[]): string | undefined;
}

export interface Part {
  id: string;
  /** The component type. */
  kind: string;
  /** What the person reads on it, saved label changes included. */
  title?: string;
  state: 'shown' | 'hidden' | 'filtered';
}

export interface DataList {
  id: string;
  name: string;
  count: number;
}

export interface ScreenDescription {
  parts: Part[];
  lists: DataList[];
}

export type Cause =
  | { kind: 'cannot' | 'missing' | 'missingList' | 'notList' | 'hidden' | 'unreadable' | 'tooMany' | 'savedFilter' }
  /** `check`: the reason of the screen check, when the resulting screen failed it. */
  | { kind: 'add' | 'invalid'; check?: string }
  | { kind: 'filtered' | 'emptyList'; list: string }
  | { kind: 'property'; name: string; check?: string }
  | { kind: 'view'; detail: string };

export interface Accepted {
  change: Change;
  /** Whether the final screen would differ without it. */
  visible: boolean;
  /** The part or list it is about, in words. */
  subject: string;
  /** The change in words, with no component id. */
  words: string;
  /** The list it targets, or that its part draws from, has no items. */
  emptyList: boolean;
}

export interface Refused {
  operation: unknown;
  subject: string;
  cause: Cause;
}

export interface Evaluation {
  accepted: Accepted[];
  refused: Refused[];
  /** The screen with the accepted operations differs from the screen as it is now. */
  save: boolean;
  /** The data lists of the screen, as described. */
  lists: DataList[];
}

export const NOTHING_WORKED_OUT = 'Nothing was changed: no change could be worked out for this request. Try naming a part of this screen by its title.';

const MAX_DEPTH = 40;
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const absolute = (pointer: string, scope: string): string => (pointer.startsWith('/') ? pointer : `${scope}/${pointer}`);
const mapOf = (components: Component[]): Map<string, Component> => new Map(components.map((component) => [component.id, component]));

// Drawing

/** The properties that are not looked at as they are: ids, what a press sends, and what is handled apart. */
const NOT_DRAWN = new Set([
  ...['id', 'child', 'children', 'tabs', 'action', 'dropAction', 'dragData', 'view', 'disabledFor', '@accessibility', 'emptyText', 'hiddenText'],
  // The style, read by `lookOf`.
  ...['weight', 'variant', 'plain', 'justify', 'align', 'direction', 'axis', 'tone', 'displayStyle'],
  // The words, read as the renderer writes them.
  ...['text', 'label', 'placeholder', 'title'],
]);
const WORDS = ['text', 'label', 'placeholder', 'title'] as const;
/** A value as the renderer writes it: nothing for a missing one. */
const textOf = (value: Json): string => (value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));

/** What the screen with the top component `root` draws: its content as text to compare, and the ids that draw something. */
export function draw(components: Component[], root: string, data: Json): { content: string; ids: Set<string> } {
  const byId = mapOf(components);
  const ids = new Set<string>();
  const walk = (id: string, scope: string, depth: number): Json | undefined => {
    const component = byId.get(id);
    if (!component || depth > MAX_DEPTH) return undefined;
    const read = (value: Json | undefined): Json => (value === undefined ? null : resolveRefs(value, data, scope));
    const node: JsonObject = {};
    for (const [key, value] of Object.entries(component)) if (!NOT_DRAWN.has(key)) node[key] = read(value as Json);
    // In a fixed order, so that a property that a change adds does not move the others.
    for (const key of WORDS) {
      const words = textOf(read(component[key] as Json | undefined));
      if (words !== '') node[key] = words;
    }
    Object.assign(node, lookOf(component, textOf(read(component.tone as Json | undefined))));
    const lock = component.disabledFor;
    if (isObject(lock) && Array.isArray(lock.values)) {
      const held = [read(lock.value)].flat();
      node.locked = lock.values.some((value) => held.includes(value));
    }
    const at: Array<[string, string]> = [];
    const list = component.children;
    if (Array.isArray(list)) for (const child of list) at.push([String(child), scope]);
    else if (isObject(list) && typeof list.path === 'string') {
      const base = absolute(list.path, scope);
      const items = getPointer(data, base);
      if (Array.isArray(items)) {
        const order = typeof list.order === 'string' ? getPointer(data, absolute(list.order, scope)) : undefined;
        const indexes = Array.isArray(order) ? order.filter((index): index is number => typeof index === 'number' && items[index] !== undefined) : [...items.keys()];
        for (const index of indexes) at.push([String(list.componentId), `${base}/${index}`]);
      }
    } else if (typeof component.child === 'string') at.push([component.child, scope]);
    const children = at.map(([child, childScope]) => walk(child, childScope, depth + 1)).filter((child): child is Json => child !== undefined);
    if (children.length > 0) node.children = children;
    const hidden = children.length === 0 ? textOf(read(component.hiddenText as Json | undefined)) : '';
    if (hidden) node.hiddenText = hidden;
    if (Array.isArray(component.tabs)) {
      node.tabs = component.tabs.filter(isObject).map((tab) => ({ title: read(tab.title), child: walk(String(tab.child), scope, depth + 1) ?? null }));
    }
    const empty = (kind: keyof typeof EMPTY_TEXT): void => {
      node.emptyText = textOf(read(component.emptyText as Json | undefined)) || EMPTY_TEXT[kind];
    };
    switch (component.component) {
      case 'Text':
      case 'Badge':
        if (node.text === undefined) return undefined;
        break;
      case 'Row':
      case 'Column':
      case 'Card':
        if (children.length === 0 && !hidden) return undefined;
        break;
      case 'List':
        if (children.length === 0) empty('List');
        break;
      case 'DependencyGraph':
        if (!Array.isArray(node.nodes) || node.nodes.length === 0) empty('DependencyGraph');
        break;
      case 'Tree': {
        // The children of a closed node are not drawn.
        const open = new Set(Array.isArray(node.expanded) ? node.expanded.map(String) : []);
        const prune = (nodes: Json): Json =>
          Array.isArray(nodes)
            ? nodes.filter(isObject).map((one) => ({ ...one, children: open.has(String(one.id)) ? prune(one.children ?? []) : Array.isArray(one.children) && one.children.length > 0 }))
            : [];
        node.nodes = prune(node.nodes ?? []);
        break;
      }
    }
    ids.add(id);
    return node;
  };
  return { content: JSON.stringify(walk(root, '', 0) ?? null), ids };
}

/** Draws the screen with `changes` applied; each list of changes is drawn once. */
function renderer(screen: EvalScreen): (changes: Change[]) => ReturnType<typeof draw> & { components: Component[] } {
  const drawn = new Map<string, ReturnType<typeof draw> & { components: Component[] }>();
  const data = new Map<string, Json>();
  return (changes) => {
    const key = JSON.stringify(changes);
    let result = drawn.get(key);
    if (!result) {
      const views = changes.filter((change) => change.op === 'data');
      const viewKey = JSON.stringify(views);
      let model = data.get(viewKey);
      if (model === undefined) data.set(viewKey, (model = screen.data(views)));
      const components = applyChanges(screen.components, changes, screen.root).components;
      result = { ...draw(rebindViews(bindRows(components), resolveShows(changes), screen.root), screen.root, model), components };
      drawn.set(key, result);
    }
    return result;
  };
}

const withoutViews = (changes: Change[]): Change[] => changes.filter((change) => change.op !== 'data');

// Names

const KIND_WORDS: Record<string, string> = {
  Text: 'text',
  Row: 'row',
  Column: 'section',
  Card: 'card',
  List: 'list',
  Button: 'button',
  TextField: 'field',
  CheckBox: 'checkbox',
  ChoicePicker: 'picker',
  Badge: 'badge',
  KanbanColumn: 'column',
  KanbanCard: 'card',
  DependencyGraph: 'graph',
  Tree: 'tree',
  Tabs: 'set of tabs',
  Divider: 'divider',
  Image: 'image',
  MarkdownDocument: 'document',
  Mermaid: 'diagram',
  HtmlFrame: 'free HTML page',
};
const kindWords = (kind: string): string => KIND_WORDS[kind] ?? 'part';

const LIST_NAMES: Record<string, string> = {
  dependencies_graph: 'dependency graph',
  archived_list: 'archived specs',
  activity_list: 'activity lines',
  steps_rows: 'steps',
  agents_list: 'agents',
  flow_list: 'flow columns',
  flow_rules_list: 'flow rules',
  screens_rows: 'saved screens',
  insights_sections: 'insight sections',
  traces_list: 'traces',
  history_rows: 'history entries',
  trace_nodes: 'trace tree',
  files_rows: 'files',
  deps_selected: 'dependencies',
  deps_blocks: 'blocked specs',
  deps_candidates: 'specs to add as dependencies',
  answer_last_step: 'last step',
  chat_history: 'past conversations',
  chat_messages: 'chat messages',
  health_rows: 'health checks',
  langfuse_prompts: 'prompts',
  langfuse_traces: 'Langfuse traces',
  report_lines: 'report lines',
};

/** The data paths of bound rows that hold a control or a message, not data: they are not described as lists. */
const CONTROL_ROWS = new Set([
  ...['/log/differs', '/log/showMore', '/steps/showMore', '/screens/confirm', '/files/open', '/files/document', '/insights/empty'],
  ...['/spec/conflict', '/spec/damaged', '/traces/showCosts'],
  ...['/chat/stop', '/chat/retry', '/chat/suggestions', '/chat/ideas', '/chat/screens', '/chat/saveAs', '/chat/context'],
]);

/** The data path that the items of a list, graph or tree come from, when they are bound. */
function boundPath(component: Component): string | undefined {
  const bound = component.component === 'DependencyGraph' || component.component === 'Tree' ? component.nodes : component.children;
  const path = isObject(bound) ? (typeof bound.path === 'string' ? bound.path : bound['@path']) : undefined;
  return typeof path === 'string' ? path : undefined;
}

function titleOf(component: Component, byId: Map<string, Component>): string | undefined {
  const label = component.component === 'Button' && typeof component.child === 'string' ? byId.get(component.child)?.text : undefined;
  const title = [component.title, component.label, component.text, label].find((value): value is string => typeof value === 'string' && value.trim() !== '');
  if (title === undefined) return undefined;
  const line = title.replace(/\s+/g, ' ').trim();
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

function listName(id: string, byId: Map<string, Component>): string {
  if (Object.hasOwn(LIST_NAMES, id)) return LIST_NAMES[id]!;
  const component = byId.get(id);
  const title = component && titleOf(component, byId);
  if (id.startsWith(BOARD_COLUMN_PREFIX)) return title ? `cards of the "${title}" column` : 'cards of a column';
  // A list of a saved screen, or one without a fixed id, is named by its data: `/spec/comments` is "comments".
  return (component && boundPath(component)?.split('/').filter(Boolean).pop()) || 'list';
}

/** A part in words, never by its id: "the "Add spec" button", "the saved screens list" or "a row without a title". */
function subjectOf(id: string, byId: Map<string, Component>): string {
  const component = byId.get(id);
  if (!component) return 'a part';
  const title = titleOf(component, byId);
  if (title !== undefined) return `the "${title}" ${kindWords(component.component)}`;
  if (Object.hasOwn(LIST_NAMES, id)) return `the ${LIST_NAMES[id]} list`;
  return `a ${kindWords(component.component)} without a title`;
}

/**
 * The name of the part of a change that finds nothing on the screen, when one is known: what an addition says, the words
 * that a `set` gives, or the name of a data list. Never an id.
 */
export function partName(change: Change): string | undefined {
  if (change.op === 'add') {
    const first = change.components[0];
    const title = first && titleOf(first, mapOf(change.components));
    return title === undefined ? undefined : `the added "${title}"`;
  }
  const title = change.op === 'set' ? titleOf({ id: '', component: 'Text', ...change.props }, new Map()) : undefined;
  if (title !== undefined) return `the part renamed to "${title}"`;
  return Object.hasOwn(LIST_NAMES, change.target) ? `the ${LIST_NAMES[change.target]} list` : undefined;
}

// The description

/** The ids that cannot be changed: rows of lists, bound texts, and the child of a Card or a Button. */
function fixedIds(components: Component[]): Set<string> {
  const byId = mapOf(components);
  const fixed = new Set<string>();
  const row = (id: string, depth: number): void => {
    const component = byId.get(id);
    if (!component || depth > MAX_DEPTH) return;
    fixed.add(id);
    for (const child of childIds(component)) row(child, depth + 1);
  };
  for (const component of components) {
    const { children } = component;
    if (isObject(children) && typeof children.componentId === 'string') row(children.componentId, 0);
    if ((component.component === 'Card' || component.component === 'Button' || component.component === 'KanbanCard') && typeof component.child === 'string') fixed.add(component.child);
    if (component.component === 'Text' && isObject(component.text)) fixed.add(component.id);
  }
  return fixed;
}

/** The list whose view keeps the part `id` from drawing anything, when one does. */
function filteredBy(id: string, changes: Change[], render: ReturnType<typeof renderer>): string | undefined {
  const full = render(withoutViews(changes));
  if (!full.ids.has(id) || render(changes).ids.has(id)) return undefined;
  const inside = new Set(screenOf(full.components, id).map((component) => component.id));
  return activeViews(changes).find((change) => inside.has(change.target))?.target;
}

/**
 * The parts of the screen with `changes`, those that a hide takes out included: the built tree, the tree with the
 * changes but the hides (it holds what a hidden `add` put there), and `current`, the tree with all of them.
 */
function treeOf(screen: EvalScreen, changes: Change[], current: Component[]): Component[] {
  const unhidden = applyChanges(screen.components, resolveShows(changes).filter((change) => change.op !== 'hide'), screen.root).components;
  return [...mapOf([screen.components, unhidden, current].flatMap((components) => screenOf(components, screen.root))).values()];
}

function describe(screen: EvalScreen, render: ReturnType<typeof renderer>): ScreenDescription {
  const saved = render(screen.saved);
  const tree = treeOf(screen, screen.saved, saved.components);
  const byId = mapOf([...tree, ...saved.components]);
  const shown = new Set(screenOf(saved.components, screen.root).map((component) => component.id));
  const fixed = fixedIds(tree);
  const parts = tree
    .filter((component) => !fixed.has(component.id) && !component.id.startsWith(SYSTEM_PREFIX))
    .map((component): Part => {
      const title = titleOf(byId.get(component.id)!, byId);
      const state = !shown.has(component.id) ? 'hidden' : filteredBy(component.id, screen.saved, render) !== undefined ? 'filtered' : 'shown';
      return { id: component.id, kind: component.component, ...(title !== undefined ? { title } : {}), state };
    });
  const data = screen.data([]);
  const lists = tree.flatMap((component): DataList[] => {
    const path = boundPath(component);
    const isRows = path !== undefined && path.startsWith('/') && !CONTROL_ROWS.has(path) && !fixed.has(component.id);
    if (!isRows && !dataTarget(component.id)) return [];
    const items = path !== undefined ? getPointer(data, path) : component.children;
    return [{ id: component.id, name: listName(component.id, byId), count: Array.isArray(items) ? items.length : 0 }];
  });
  return { parts, lists };
}

/** What the screen holds: its changeable parts and its data lists, empty ones included. */
export function describeScreen(screen: EvalScreen): ScreenDescription {
  return describe(screen, renderer(screen));
}

// The evaluation

/**
 * Judges each operation on its own, against the screen as it is now plus the operations accepted before it. With
 * `direct` the operations were written by the caller, not by the model: every refusal keeps its own reason.
 */
export function evaluate(screen: EvalScreen, operations: unknown, { direct = false }: { direct?: boolean } = {}): Evaluation {
  const render = renderer(screen);
  const description = describe(screen, render);
  const accepted: Accepted[] = [];
  const refused: Refused[] = [];
  const all = (changes: Change[]): Change[] => [...screen.saved, ...changes];
  for (const operation of Array.isArray(operations) ? operations : []) {
    const before = all(accepted.map((one) => one.change));
    const judged = judge(screen, render, before, operation);
    if (judged.cause) {
      // Whatever is wrong with the model's view of an empty list, there is nothing to view yet for who typed the request.
      // A caller that wrote the operation needs the reason itself, to correct it.
      const empty = !direct && judged.cause.kind !== 'savedFilter' && isObject(operation) && operation.op === 'data' ? description.lists.find((list) => list.id === operation.target && list.count === 0) : undefined;
      refused.push({ operation, subject: judged.subject, cause: empty ? { kind: 'emptyList', list: empty.name } : judged.cause });
    } else {
      const change = operation as Change;
      const own = description.lists.find((list) => change.op !== 'add' && list.id === change.target);
      let emptyList = own?.count === 0;
      // A part that draws nothing may be there for a list that has no items yet.
      if (!own && change.op !== 'add' && !render(before).ids.has(change.target)) {
        const inside = new Set(screenOf(render(before).components, change.target).map((component) => component.id));
        const drawn = description.lists.filter((list) => inside.has(list.id));
        emptyList = drawn.length > 0 && drawn.every((list) => list.count === 0);
      }
      const current = render(before).components;
      const byId = mapOf([...treeOf(screen, before, current), ...current, ...(change.op === 'add' ? change.components : [])]);
      // A list is named as a list, not by what it is drawn with.
      const words = describeChange(change, (id) => (change.op === 'data' ? judged.subject : subjectOf(id, byId)));
      accepted.push({ change, visible: false, subject: judged.subject, words, emptyList });
    }
  }
  const baseline = render(screen.saved).content;
  const content = (kept: Accepted[]): string => render(all(kept.map((one) => one.change))).content;
  const final = content(accepted);
  const save = final !== baseline;
  if (save) {
    // Last first, an operation that the final screen does not need is dropped, until nothing more can be.
    let kept = [...accepted];
    for (let dropped = true; dropped; ) {
      dropped = false;
      for (let index = kept.length - 1; index >= 0; index--) {
        const without = kept.filter((_, position) => position !== index);
        if (content(without) !== final) continue;
        kept = without;
        dropped = true;
      }
    }
    for (const one of kept) one.visible = true;
  }
  return { accepted, refused, save, lists: description.lists };
}

function judge(screen: EvalScreen, render: ReturnType<typeof renderer>, before: Change[], operation: unknown): { subject: string; cause?: Cause } {
  const unreadable = { subject: 'an operation', cause: { kind: 'unreadable' } as const };
  if (!isObject(operation) || !['hide', 'show', 'move', 'set', 'add', 'data'].includes(String(operation.op))) return unreadable;
  const change = operation as unknown as Change;
  const targets: unknown[] = change.op === 'add' ? [change.parent] : change.op === 'move' ? [change.target, change.parent] : [change.target];
  if (targets.some((id) => typeof id !== 'string' || id === '')) return unreadable;

  const current = render(before).components;
  const tree = treeOf(screen, before, current);
  const byId = mapOf([...tree, ...current]);
  const subject = subjectOf(targets[0] as string, byId);
  const refuse = (cause: Cause, about = subject): { subject: string; cause: Cause } => ({ subject: about, cause });
  const reachable = new Set(screenOf(current, screen.root).map((component) => component.id));
  const known = new Set(tree.map((component) => component.id));
  const fixed = fixedIds(tree);

  // Before anything about its target: whatever the filter names, the way to get it is a new screen.
  if (screen.savedScreen && change.op === 'data' && (change.view as { filter?: unknown } | undefined)?.filter != null) return refuse({ kind: 'savedFilter' });
  for (const id of targets as string[]) {
    if (id.startsWith(SYSTEM_PREFIX)) return refuse({ kind: 'cannot' }, 'a control of agent-mut');
    if (!known.has(id)) return refuse({ kind: change.op === 'data' ? 'missingList' : 'missing' });
    if (fixed.has(id)) return refuse({ kind: 'cannot' }, subjectOf(id, byId));
  }
  if ((change.op === 'hide' || change.op === 'move') && change.target === screen.root) return refuse({ kind: 'cannot' });
  if (before.length >= MAX_CHANGES) return refuse({ kind: 'tooMany' });

  if (change.op === 'show') {
    // Asked of the screen with the show: a saved hide would otherwise cover the filter.
    const list = filteredBy(change.target, [...before, change], render);
    if (list !== undefined) return refuse({ kind: 'filtered', list: listName(list, byId) });
    // Only the part's own hide is taken back, not that of a part around it.
    const after = render([...before, change]).components;
    if (!screenOf(after, screen.root).some((component) => component.id === change.target)) return refuse({ kind: 'hidden' });
    return { subject };
  }
  for (const id of targets as string[]) {
    // Hiding what is hidden is accepted; a view may bring back what a view hides.
    if (change.op === 'hide') continue;
    if (!reachable.has(id) || (change.op !== 'data' && filteredBy(id, before, render) !== undefined)) return refuse({ kind: 'hidden' }, subjectOf(id, byId));
  }

  if (change.op === 'data') {
    const target = dataTarget(change.target);
    if (!target || change.prop !== target.prop) return refuse({ kind: 'notList' });
    const [problem] = validateView(change.view, FIELDS[target.kind]);
    return problem ? refuse({ kind: 'view', detail: problem }, `the ${listName(change.target, byId)}`) : { subject: `the ${listName(change.target, byId)}` };
  }
  if (change.op === 'set') {
    if (!isObject(change.props) || Object.keys(change.props).length === 0) return unreadable;
    const component = byId.get(change.target)!;
    for (const [name, value] of Object.entries(change.props)) {
      const plain = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
      const allowed = SET_PROPS.has(name) && plain && !isObject(component[name]);
      const check = allowed ? screen.problem(current.map((one) => (one.id === change.target ? { ...one, [name]: value } : one))) : undefined;
      if (!allowed || check) return refuse({ kind: 'property', name: SET_PROPS.has(name) ? name : 'that property', ...(check ? { check } : {}) });
    }
  }
  const invalid = validateChanges([change]);
  if (invalid.length > 0) {
    // A size limit is said; what else is wrong with an added part is not.
    const size = invalid.find(sizeSentence);
    return refuse(change.op === 'add' ? { kind: 'add', ...(size ? { check: size } : {}) } : { kind: 'unreadable' });
  }
  if (change.op === 'hide' && !reachable.has(change.target)) return { subject };
  const next = applyChanges(current, [change], screen.root);
  if (next.skipped > 0) return refuse({ kind: change.op === 'add' ? 'add' : 'cannot' });
  const check = screen.problem(next.components) ?? addedDataProblem(screen, next.components, [change], [...before, change]);
  if (check) return refuse({ kind: change.op === 'add' ? 'add' : 'invalid', check });
  return { subject };
}

/**
 * The problem of a free HTML page that `adding` adds to `components` whose bound data is over its limit. The data is
 * that of the screen with the views of `changes`.
 */
export function addedDataProblem(screen: EvalScreen, components: Component[], adding: Change[], changes: Change[]): string | undefined {
  const frames = adding.flatMap((change) => (change.op === 'add' ? change.components.filter((one) => one.component === 'HtmlFrame').map((one) => one.id) : []));
  if (frames.length === 0) return undefined;
  return frameDataProblems(components, screen.data(changes.filter((change) => change.op === 'data')), new Set(frames), screen.root)[0];
}

// The words

/** The sentence of a check that is a size limit of a free HTML page. */
function sizeSentence(check: string): string | undefined {
  const { sentence } = translateReason(check);
  return sentence === SOURCE_TOO_LARGE || sentence === DATA_TOO_LARGE ? sentence : undefined;
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const emptyListReason = (name: string): string => `The list of ${name} is empty, so there is nothing to change yet`;

function reasonOf({ subject, cause }: Refused): string {
  switch (cause.kind) {
    case 'cannot':
      // The same words as the reason of a stored customization (`core/failures.ts`).
      return subject === 'a control of agent-mut' ? 'The controls of agent-mut cannot be changed' : `${capital(subject)} cannot be changed`;
    case 'missing':
      return 'A part that the request names is not on this screen';
    case 'missingList':
      return 'This screen does not have the list to filter, sort or limit';
    case 'notList':
      return `${capital(subject)} cannot be filtered, sorted or limited`;
    case 'hidden':
      return `${capital(subject)} is hidden right now`;
    case 'filtered':
      return `${capital(subject)} is hidden by a saved filter on the ${cause.list}; Reset to default removes the filter`;
    case 'emptyList':
      return emptyListReason(cause.list);
    case 'property':
      return `${capital(subject)} cannot take that value of ${cause.name}`;
    case 'view':
      return `${capital(subject)} cannot be shown that way: ${cause.detail}`;
    case 'add': {
      const size = cause.check ? sizeSentence(cause.check) : undefined;
      return `A new part cannot be added to ${subject}${size ? `: ${size.replace(/\.$/, '')}` : ''}`;
    }
    case 'invalid':
      return `${capital(subject)} cannot be changed that way`;
    case 'tooMany':
      return `${capital(subject)} was left as it is: there are more than ${MAX_CHANGES} changes`;
    case 'unreadable':
      return 'One change could not be read';
    case 'savedFilter':
      return 'To filter this list, ask the chat for a new screen with that filter';
  }
}

/** A list as the model may write it: its id or its name, with or without "the" and "list". */
const listKey = (text: string): string => text.trim().toLowerCase().replace(/^the /, '').replace(/ list$/, '');

/**
 * The reason of each `cannotDo` entry, in the host's words. `where` names the screen ("The Flow tab"). An entry about an
 * empty list says so, whatever its `why`.
 */
export function cannotDoReasons(lists: DataList[], where: string, entries: CannotDo[]): string[] {
  return entries.map(({ name, why, list }) => {
    const empty = list === undefined ? undefined : lists.find((one) => one.count === 0 && [one.id, one.name].some((known) => listKey(known) === listKey(list)));
    if (empty) return emptyListReason(empty.name);
    const part = name.replace(/^(the|a|an) /i, '').replace(/[.!?]+$/, '');
    return why === 'cannotChange' ? `The ${part} cannot be changed` : `${where} has no ${part}`;
  });
}

const sentences = (reasons: string[]): string => reasons.map((reason) => `${reason}.`).join(' ');

/** What a preview or a save holds, in words: the accepted changes, and what was not applied with its reason. */
export interface Outcome {
  lines: string[];
  notApplied: string[];
}

export function outcomeOf({ accepted, refused }: Evaluation, cannotDo: string[]): Outcome {
  return {
    lines: accepted.map((one) => (one.visible ? one.words : `${one.words} (no visible effect right now)`)),
    notApplied: [...refused.map(reasonOf), ...cannotDo],
  };
}

/** The outcome in one text, for the answers that have no banner. */
export function outcomeText({ lines, notApplied }: Outcome): string {
  return [lines.length > 0 ? `Changes: ${lines.join('; ')}.` : '', notApplied.length > 0 ? `Not applied: ${sentences(notApplied)}` : ''].filter(Boolean).join(' ');
}

/** What became of a hand-off to the chat, as its row says it. */
export type HandOffOutcome = { kind: 'proposed' } | { kind: 'cancelled' } | { kind: 'nothing' };

export function handOffText(outcome: HandOffOutcome): string {
  switch (outcome.kind) {
    case 'proposed':
      return 'The chat proposed it: see the chat.';
    case 'cancelled':
      return 'Failed: cancelled.';
    case 'nothing':
      return 'There was nothing to propose.';
  }
}

/** A reason for every operation and `cannotDo` entry of an answer that saves nothing. */
const allReasons = ({ accepted, refused }: Evaluation, cannotDo: string[]): string[] => [
  ...accepted.map((one) => `${capital(one.subject)}: ${one.emptyList ? 'nothing to show yet' : 'already looks as requested'}`),
  ...refused.map(reasonOf),
  ...cannotDo,
];

/** The answer when there is nothing to save. */
export function nothingChanged(evaluation: Evaluation, cannotDo: string[] = []): string {
  const reasons = allReasons(evaluation, cannotDo);
  return reasons.length === 0 ? NOTHING_WORKED_OUT : `Nothing was changed. ${sentences(reasons)}`;
}

/**
 * The failure of an answer that saves nothing; undefined when nothing was refused (the screen already looks as
 * requested). An invalid screen when the screen check is all that stood against it. `name` is the screen's title.
 */
export function refusalOf(evaluation: Evaluation, cannotDo: string[], name: string): Failure | undefined {
  const { accepted, refused } = evaluation;
  if (refused.length + cannotDo.length === 0) return undefined;
  const checks = refused.flatMap(({ cause }) => ('check' in cause && cause.check ? [cause.check] : []));
  if (checks.length === refused.length && accepted.length + cannotDo.length === 0) return invalidScreen({ outcome: 'nothing' }, { name, reason: translateReason(checks[0]!).sentence });
  return refusedRequest({ outcome: 'nothing' }, { reason: sentences(allReasons(evaluation, cannotDo)) });
}

/** The failure of an answer that applies some changes and leaves others out; `saved` false for a preview. */
export function leftOutOf({ refused }: Evaluation, cannotDo: string[], saved: boolean): Failure | undefined {
  const leftOut = refused.length + cannotDo.length;
  if (leftOut === 0) return undefined;
  return partialRequest({ outcome: saved ? 'partial' : 'previewed', leftOut }, sentences([...refused.map(reasonOf), ...cannotDo]));
}
