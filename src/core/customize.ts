// Customizations: saved changes on top of a built-in screen. A customization is a list of changes, each aimed at a
// component by its stable id, so that a screen that agent-mut itself changes (a new column, a new button) keeps the
// user's changes. Both functions here are pure: `validateChanges` says whether a list may be stored and applied,
// `applyChanges` applies it to the components of a screen and counts the changes that found no target.

import { validateComponents } from '../a2ui/catalog.ts';
import type { Component, Json } from '../a2ui/protocol.ts';
import { screenActionProblems } from '../agents/actions/screen.ts';
import { AREAS } from './chatOperations.ts';
import type { Area } from './chatOperations.ts';
import { FIELDS, dataTarget, describeView, validateView } from './dataview.ts';
import type { DataChange } from './dataview.ts';

export type Change =
  | DataChange
  /** `list` (also of a `set`) is the name of the data list that `target` is, when it is one (see `unmatchedChanges`). */
  | { op: 'hide'; target: string; list?: string }
  /** Takes back the hides of `target` before it; it is never stored (`resolveShows`). */
  | { op: 'show'; target: string }
  | { op: 'move';target: string; parent: string; index: number }
  | { op: 'set'; target: string; props: Record<string, string | number | boolean>; list?: string }
  | { op: 'add'; parent: string; index: number; components: Component[] };

/** The prefix of the ids that agent-mut reserves for the Customize and Reset controls; no change may touch them. */
export const SYSTEM_PREFIX = 'sys_';
/** The prefix every component that a customization adds must have, so that it never collides with a built-in id. */
export const USER_PREFIX = 'user_';
/** The most changes in one customization. */
export const MAX_CHANGES = 200;
/** The properties a `set` may change: text, label and style. Never an action or a binding. */
export const SET_PROPS: ReadonlySet<string> = new Set(['text', 'label', 'placeholder', 'title', 'emptyText', 'variant', 'weight', 'align', 'justify', 'tone', 'plain', 'displayStyle', 'direction', 'axis']);

const OPS = ['hide', 'show', 'move', 'set', 'add', 'data'];
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isIndex = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/**
 * The problems that keep `changes` from being stored or applied, one line each; empty when the list is valid. With
 * `stored`, a view that names a field that no longer exists is accepted (it is skipped for that part when applied).
 */
export function validateChanges(changes: unknown, stored = false): string[] {
  if (!Array.isArray(changes)) return ['the changes must be a list'];
  if (changes.length > MAX_CHANGES) return [`there are more than ${MAX_CHANGES} changes`];
  const problems: string[] = [];
  const movedInto = new Map<string, string>();
  changes.forEach((change, position) => {
    const at = `change ${position + 1}`;
    if (!isObject(change) || typeof change.op !== 'string' || !OPS.includes(change.op)) {
      problems.push(`${at}: the operation must be one of ${OPS.join(', ')}`);
      return;
    }
    const names = change.op === 'add' ? ['parent'] : change.op === 'move' ? ['target', 'parent'] : ['target'];
    for (const name of names) {
      const id = change[name];
      if (typeof id !== 'string' || id === '') problems.push(`${at}: ${name} must be a component id`);
      else if (id.startsWith(SYSTEM_PREFIX)) problems.push(`${at}: the controls "${id}" cannot be changed`);
    }
    if ((change.op === 'move' || change.op === 'add') && !isIndex(change.index)) problems.push(`${at}: index must be a whole number, 0 or more`);
    if (change.op === 'move' && typeof change.target === 'string' && typeof change.parent === 'string') {
      if (change.target === change.parent) problems.push(`${at}: a component cannot be moved into itself`);
      else movedInto.set(change.target, change.parent);
    }
    if (change.op === 'set') {
      if (!isObject(change.props) || Object.keys(change.props).length === 0) problems.push(`${at}: props must say what to set`);
      else {
        for (const [name, value] of Object.entries(change.props)) {
          if (!SET_PROPS.has(name)) problems.push(`${at}: "${name}" cannot be set (only text, label and style properties)`);
          else if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') problems.push(`${at}: "${name}" must be plain text, a number or true/false, not a binding`);
        }
      }
    }
    if (change.op === 'add') problems.push(...addedProblems(change.components).map((problem) => `${at}: ${problem}`));
    if (change.op === 'data' && typeof change.target === 'string') {
      const supported = dataTarget(change.target);
      if (!supported || change.prop !== supported.prop) {
        problems.push(`${at}: "${change.target}" ${supported ? `shows its data through "${supported.prop}"` : 'cannot show a data view (only the lists and trees that the tabs and the Trace tree show: the Board columns, the Steps, Archived, Activity, Agents, Flow, Flow rules, Screens, Insights, Traces and History lists, the dependency graph and the trace tree)'}`);
      } else problems.push(...validateView(change.view, FIELDS[supported.kind], !stored).map((problem) => `${at}: ${problem}`));
    }
  });
  // A move chain that comes back to where it started (A into B, B into A) is a cycle.
  for (const start of movedInto.keys()) {
    const seen = new Set<string>();
    for (let id: string | undefined = start; id !== undefined; id = movedInto.get(id)) {
      if (seen.has(id)) {
        problems.push(`the moves of "${start}" make a cycle`);
        break;
      }
      seen.add(id);
    }
  }
  return problems;
}

/** What a request is: a change of the screen, a change of the workspace that the chat may propose, both, or neither. */
export const KINDS = ['layout', 'workspace', 'both', 'neither'] as const;

/** Why a requested part gets no operation: the screen does not have it, or it is there but cannot be changed. */
export const CANNOT_WHY = ['notOnScreen', 'cannotChange'] as const;

export interface CannotDo {
  /** The part, in the words of the user. */
  name: string;
  why: (typeof CANNOT_WHY)[number];
  /** The data list the request is about. */
  list?: string;
}

export interface CustomizeAnswer {
  changes: unknown;
  /** The requested parts that get no operation. */
  cannotDo?: CannotDo[];
  reason?: string;
  /** The part that the chat is asked to propose; `request` is that part in words. */
  workspace?: { areas: Area[]; request?: string };
  /** The parts that neither a customization nor the chat can do. */
  impossible?: Array<{ part: string; reason: string }>;
}

const words = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** The `cannotDo` entries of an answer, as plain one-line text; an entry without a name is dropped. */
export function parseCannotDo(value: unknown): CannotDo[] {
  if (!Array.isArray(value)) return [];
  const line = (text: unknown, max: number): string => words(typeof text === 'string' ? text.replace(/\s+/g, ' ') : text, max);
  return value
    .filter(isObject)
    .map((item): CannotDo => {
      const list = line(item.list, 100);
      // An unknown `why` does not claim that the part is missing.
      return { name: line(item.name, 200), why: item.why === 'notOnScreen' ? 'notOnScreen' : 'cannotChange', ...(list ? { list } : {}) };
    })
    .filter((item) => item.name)
    .slice(0, 20);
}

/**
 * The model's answer to a Customize request: the changes as given, the short reason when it gave one (it should, with
 * no changes), the workspace part and the parts nobody can do. It holds no operation: the chat builds those.
 */
export function parseAnswer(answer: unknown): CustomizeAnswer {
  if (!isObject(answer)) return { changes: undefined };
  const { kind } = answer;
  const parsed: CustomizeAnswer = { changes: kind === 'workspace' || kind === 'neither' ? [] : answer.changes };
  const reason = words(answer.reason, 300);
  if (reason) parsed.reason = reason;
  // A pure workspace request has no part of this screen: it goes to the chat in the user's own words.
  const cannotDo = kind === 'workspace' ? [] : parseCannotDo(answer.cannotDo);
  if (cannotDo.length > 0) parsed.cannotDo = cannotDo;
  if (kind !== 'layout' && kind !== 'neither' && isObject(answer.workspace) && Array.isArray(answer.workspace.areas)) {
    const given: unknown[] = answer.workspace.areas;
    const areas = AREAS.filter((area) => given.includes(area));
    const request = words(answer.workspace.request, 4000);
    if (areas.length > 0) parsed.workspace = { areas, ...(request ? { request } : {}) };
  }
  if (Array.isArray(answer.impossible)) {
    const impossible = answer.impossible
      .filter(isObject)
      .map((item) => ({ part: words(item.part, 200), reason: words(item.reason, 300) }))
      .filter((item) => item.part && item.reason)
      .slice(0, 5);
    if (impossible.length > 0) parsed.impossible = impossible;
  }
  return parsed;
}

/** An id as words: `iteration_row` is "iteration row". */
const nameOf = (id: string): string => id.replace(/^user_/, '').replace(/_/g, ' ');

/** One change in one line of words, with each part named by `name`: 'Hidden: the "Add spec" button'. */
export function describeChange(change: Change, name: (id: string) => string = nameOf): string {
  switch (change.op) {
    case 'hide':
      return `Hidden: ${name(change.target)}`;
    case 'show':
      return `Shown again: ${name(change.target)}`;
    case 'move':
      return `Moved: ${name(change.target)} into ${name(change.parent)}, position ${change.index + 1}`;
    case 'set':
      return `Set: ${name(change.target)}, ${Object.entries(change.props).map(([prop, value]) => `${prop} to "${String(value)}"`).join(', ')}`;
    case 'add':
      return `Added: ${name(change.components[0]?.id ?? 'component')} in ${name(change.parent)}`;
    case 'data':
      // The same words as the line above the list.
      return `Shown differently: ${name(change.target)}: ${describeView(change.view)}`;
  }
}

/** What is wrong with the components of an `add`: the catalog, the id prefix and the actions a generated screen may send. */
function addedProblems(components: unknown): string[] {
  const problems = validateComponents(components);
  if (problems.length > 0) return problems.slice(0, 1);
  const list = components as Component[];
  const unprefixed = list.find((component) => !component.id.startsWith(USER_PREFIX));
  if (unprefixed) return [`the added component "${unprefixed.id}" must have an id starting with "${USER_PREFIX}"`];
  return screenActionProblems(list).slice(0, 1);
}

/** The ids that `component` shows inside itself: its child, its children (a list or a template) and its tabs. */
export function childIds(component: Component): string[] {
  const ids: string[] = [];
  if (typeof component.child === 'string') ids.push(component.child);
  const children = component.children;
  if (Array.isArray(children)) {
    for (const id of children) if (typeof id === 'string') ids.push(id);
  } else if (isObject(children) && typeof children.componentId === 'string') ids.push(children.componentId);
  if (Array.isArray(component.tabs)) {
    for (const tab of component.tabs) if (isObject(tab) && typeof tab.child === 'string') ids.push(tab.child);
  }
  return ids;
}

/** The ids of `root` and everything inside it. */
function within(byId: Map<string, Component>, root: string): Set<string> {
  const found = new Set<string>();
  const queue = [root];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    const component = byId.get(id);
    if (!component || found.has(id)) continue;
    found.add(id);
    queue.push(...childIds(component));
  }
  return found;
}

/** The components of the screen whose top component is `root`: what a change can target, in their order. */
export function screenOf(components: Component[], root: string): Component[] {
  const inside = within(new Map(components.map((component) => [component.id, component])), root);
  return components.filter((component) => inside.has(component.id));
}

/** `changes` without the `show` changes and the hides that each of them takes back. The input is not changed. */
export function resolveShows(changes: Change[]): Change[] {
  return changes.reduce<Change[]>((kept, change) => (change.op === 'show' ? kept.filter((one) => one.op !== 'hide' || one.target !== change.target) : [...kept, change]), []);
}

/**
 * Applies `changes` to the components of one screen whose top component is `root`, in order, and returns the new list
 * with how many changes were skipped: a target or parent that is not inside the screen, a move into itself, a `set`
 * that would replace a binding, a hide of something that is not in a list of children. The input is not changed.
 */
export function applyChanges(input: Component[], changes: Change[], root: string): { components: Component[]; skipped: number } {
  const components = structuredClone(input);
  let skipped = 0;
  for (const change of resolveShows(changes)) {
    const byId = new Map(components.map((component) => [component.id, component]));
    if (!applyOne(components, byId, within(byId, root), root, change)) skipped++;
  }
  return { components, skipped };
}

/**
 * The changes that find no target in `components`, the screen built from the current data without any customization. A
 * hide takes nothing out here, and a data view removes no component: a part that the customization itself keeps off the
 * screen still matches. A hide or set of a list (`list`) is not counted: a list that is not built has nothing to show.
 */
export function unmatchedChanges(components: Component[], changes: Change[], root: string): Change[] {
  let tree = components;
  return resolveShows(changes).filter((change) => {
    const next = applyChanges(tree, [change], root);
    if (next.skipped > 0) return !((change.op === 'hide' || change.op === 'set') && change.list !== undefined);
    if (change.op !== 'hide') tree = next.components;
    return false;
  });
}

const listOf = (component: Component | undefined): Json[] | undefined => (component !== undefined && Array.isArray(component.children) ? component.children : undefined);

function applyOne(components: Component[], byId: Map<string, Component>, inside: Set<string>, root: string, change: Change): boolean {
  /** The lists of children that hold `id`. */
  const holders = (id: string): Json[][] => [...inside].map((other) => listOf(byId.get(other))).filter((list): list is Json[] => list !== undefined && list.includes(id));
  const take = (id: string): void => {
    for (const list of holders(id)) list.splice(0, list.length, ...list.filter((item) => item !== id));
  };
  // A data view changes what a component shows, not the components: it only needs its target to be on the screen.
  if (change.op === 'data') return inside.has(change.target);
  // `resolveShows` has taken these out.
  if (change.op === 'show') return true;
  if (change.op === 'set') {
    const target = byId.get(change.target);
    if (!target || !inside.has(change.target)) return false;
    if (Object.keys(change.props).some((name) => isObject(target[name]))) return false;
    Object.assign(target, change.props);
    return true;
  }
  if (change.op === 'add') {
    const list = inside.has(change.parent) ? listOf(byId.get(change.parent)) : undefined;
    if (!list || change.components.length === 0 || change.components.some((component) => byId.has(component.id))) return false;
    const added = structuredClone(change.components);
    list.splice(Math.min(change.index, list.length), 0, added[0]!.id);
    components.push(...added);
    return true;
  }
  if (change.target === root || !inside.has(change.target) || holders(change.target).length === 0) return false;
  if (change.op === 'hide') {
    take(change.target);
    return true;
  }
  const list = inside.has(change.parent) ? listOf(byId.get(change.parent)) : undefined;
  if (!list || within(byId, change.target).has(change.parent)) return false;
  take(change.target);
  list.splice(Math.min(change.index, list.length), 0, change.target);
  return true;
}
