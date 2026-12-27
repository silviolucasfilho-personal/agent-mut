// The one check of a generated screen, used by the chat, the Ask box, Save screen and reopening a saved screen:
// the size, the catalog (names, properties, references, root), the reserved ids, the actions its buttons may send and,
// with the screen's data, its bindings. Every problem is returned, each in words.

import { dataTooLarge } from '../../web/html-frame.js';
import { absolutePointer, getPointer } from '../../web/redraw.js';
import { validateComponents } from '../a2ui/catalog.ts';
import { resolveRefs } from '../a2ui/markdown.ts';
import type { Component, Json } from '../a2ui/protocol.ts';
import { screenActionProblems } from '../agents/actions/screen.ts';
import { SYSTEM_PREFIX } from './customize.ts';

/** The most characters of the components of a generated screen, as JSON without indentation. */
export const SCREEN_SIZE = 60_000;
/** As deep as the renderer draws. */
const MAX_DEPTH = 40;
/** The property of each input whose binding the renderer writes to (`web/renderer.js`). */
const WRITTEN_PROPS: Record<string, string> = { TextField: 'value', CheckBox: 'value', ChoicePicker: 'value', Tree: 'selected' };

/** The one message of a screen that is refused. */
export const screenMessage = (problems: string[]): string => `The screen could not be built: ${problems.join('; ')}.`;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isComponent = (value: unknown): value is Component => isObject(value) && typeof value.id === 'string' && typeof value.component === 'string';

/** A free HTML page has limits of its own (`catalog.ts`): its HTML and data do not count towards `SCREEN_SIZE`. */
const sized = (component: unknown): unknown => (isObject(component) && component.component === 'HtmlFrame' ? { ...component, source: '', data: undefined } : component);

/**
 * The problems of a screen; empty when it may be shown. Without `data` the bindings are not checked. With `saving`,
 * the data a free HTML page is bound to must be within its limit too: a screen that is only opened shows that refusal
 * in place of the frame.
 */
export function screenProblems(components: unknown, data?: unknown, { saving = false } = {}): string[] {
  if (!Array.isArray(components) || components.length === 0) return validateComponents(components, { requireRoot: true });
  const list = components.filter(isComponent);
  return [
    ...(JSON.stringify(components.map(sized)).length > SCREEN_SIZE ? ['too large'] : []),
    ...validateComponents(components, { requireRoot: true }),
    // The ids that start with `sys_` are agent-mut's own controls (Customize, Reset).
    ...list.filter((component) => component.id.startsWith(SYSTEM_PREFIX)).map((component) => `"${component.id}" uses an id that is reserved for agent-mut's controls`),
    // Set by agent-mut itself, after this check, on a list with a view (`bindViews`).
    ...list.filter((component) => component.hiddenText !== undefined).map((component) => `"${component.id}" sets \`hiddenText\`, which only agent-mut sets`),
    ...screenActionProblems(components),
    ...(data === undefined ? [] : bindingProblems(list, data, saving)),
  ];
}

/** The pointers that `value` reads: its `@path` bindings and the `${…}` of its `formatString` calls. */
function bindingsOf(value: unknown, found: string[], depth = 0): void {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return;
  if (isObject(value)) {
    if (typeof value['@path'] === 'string') {
      found.push(value['@path']);
      return;
    }
    if (value['@call'] === 'formatString' && isObject(value.args) && typeof value.args.value === 'string') {
      for (const match of value.args.value.matchAll(/\$\{([^}]+)\}/g)) found.push(match[1]!.trim());
      return;
    }
  }
  for (const item of Object.values(value)) bindingsOf(item, found, depth + 1);
}

/** The data scopes each component that `root` reaches is drawn in; none inside a list without rows. */
function scopesOf(byId: Map<string, Component>, data: unknown, root: string): Map<string, Set<string>> {
  const scopes = new Map<string, Set<string>>();
  const walk = (id: string, at: string[], depth: number): void => {
    const component = byId.get(id);
    if (!component || depth > MAX_DEPTH) return;
    const known = scopes.get(id);
    const fresh = at.filter((scope) => !known?.has(scope));
    if (known && fresh.length === 0) return;
    scopes.set(id, new Set([...(known ?? []), ...fresh]));
    if (typeof component.child === 'string') walk(component.child, fresh, depth + 1);
    if (Array.isArray(component.tabs)) {
      for (const tab of component.tabs) if (isObject(tab) && typeof tab.child === 'string') walk(tab.child, fresh, depth + 1);
    }
    const children = component.children;
    if (Array.isArray(children)) {
      for (const child of children) if (typeof child === 'string') walk(child, fresh, depth + 1);
    } else if (isObject(children) && typeof children.path === 'string' && typeof children.componentId === 'string') {
      const path = children.path;
      // An absolute list has its rows also inside a row that there is none of.
      const bases = path.startsWith('/') ? [path] : fresh.map((scope) => absolutePointer(path, scope));
      const rows = bases.flatMap((base) => {
        const items = getPointer(data, base);
        return Array.isArray(items) ? items.map((_, index) => `${base}/${index}`) : [];
      });
      walk(children.componentId, rows, depth + 1);
    }
  };
  walk(root, [''], 0);
  return scopes;
}

/** The problem of a frame whose bound data, in one of the scopes `at`, is over its limit. */
function boundDataProblem(component: Component, at: Set<string>, data: unknown): string | undefined {
  if (component.component !== 'HtmlFrame' || component.data === undefined) return undefined;
  const bound: string[] = [];
  bindingsOf(component.data, bound);
  // A literal value is checked by the catalog.
  if (bound.length === 0 || ![...at].some((scope) => dataTooLarge(resolveRefs(component.data as Json, data as Json, scope)))) return undefined;
  return `"${component.id}": the data of the free HTML page is larger than 200 KB`;
}

/**
 * The frames among `ids` whose bound data is over its limit, on the screen with the top component `root`: what Customize
 * checks of the parts that it adds.
 */
export function frameDataProblems(components: Component[], data: unknown, ids: ReadonlySet<string>, root: string): string[] {
  const byId = new Map(components.map((component) => [component.id, component]));
  return [...scopesOf(byId, data, root)].flatMap(([id, at]) => (ids.has(id) ? (boundDataProblem(byId.get(id)!, at, data) ?? []) : []));
}

/**
 * The paths that are not in `data`, resolved as the renderer resolves them. A path inside a list row is relative to the
 * row: it is there when at least one row has it (all rows of all outer lists together), and it is not checked when
 * there is no row. A path that holds an empty value, null or an empty list is there. So is a path that an input of the
 * screen writes, and what holds it: an input bound to a new path is how a screen collects input.
 */
function bindingProblems(components: Component[], data: unknown, saving: boolean): string[] {
  const byId = new Map(components.map((component) => [component.id, component]));
  const scopes = scopesOf(byId, data, 'root');
  const written = [...scopes].flatMap(([id, at]) => {
    const component = byId.get(id)!;
    const property = WRITTEN_PROPS[component.component];
    const binding = property ? component[property] : undefined;
    if (!isObject(binding) || typeof binding['@path'] !== 'string') return [];
    const path = binding['@path'];
    return path.startsWith('/') ? [path] : [...at].map((scope) => absolutePointer(path, scope));
  });
  const isWritten = (place: string): boolean => written.some((target) => target === place || target.startsWith(`${place}/`));

  const problems = new Set<string>();
  for (const [id, at] of scopes) {
    const component = byId.get(id)!;
    const missing = (path: string): boolean => {
      if (!path.startsWith('/') && at.size === 0) return false;
      const places = path.startsWith('/') ? [path] : [...at].map((scope) => absolutePointer(path, scope));
      return places.every((place) => getPointer(data, place) === undefined && !isWritten(place));
    };
    const paths: string[] = [];
    for (const [key, value] of Object.entries(component)) if (key !== 'children' && key !== 'view') bindingsOf(value, paths);
    const children = component.children;
    if (isObject(children) && typeof children.path === 'string') {
      paths.push(children.path);
      if (typeof children.order === 'string') paths.push(children.order);
    }
    for (const path of paths) if (missing(path)) problems.add(`"${id}" binds to "${path.slice(0, 80)}", which is not in the data of the screen`);
    const oversized = saving ? boundDataProblem(component, at, data) : undefined;
    if (oversized) problems.add(oversized);
  }
  return [...problems];
}
