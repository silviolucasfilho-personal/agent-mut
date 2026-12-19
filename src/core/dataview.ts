// Data views: a `data` change of a customization says which items a list shows and how (filter, sort, limit), without
// the model and without touching any stored data. Everything here is pure. The fields a view may use are published by
// kind of item (`FIELDS`); there is no expression language, no code and no regular expression: a closed list of
// operators over those fields. `validateView` is the gate (preview, save and load), `applyView` does the work.

export type FieldType = 'text' | 'number' | 'boolean' | 'date';
export interface FieldDef {
  name: string;
  type: FieldType;
  /** One line for the model and the reader. */
  meaning: string;
}

export type ItemKind =
  | 'spec'
  | 'activity'
  | 'graphNode'
  | 'step'
  | 'agent'
  | 'flowColumn'
  | 'screen'
  | 'traceNode'
  | 'insightsSection'
  | 'flowRule'
  | 'issueTrace'
  | 'historyRow';

/** The fields of each kind of item that a view may use. For a graph node, the names are those of the node's properties. */
export const FIELDS: Record<ItemKind, FieldDef[]> = {
  spec: [
    { name: 'column', type: 'text', meaning: 'the title of the column the spec is in' },
    { name: 'title', type: 'text', meaning: 'the title of the spec' },
    { name: 'issue', type: 'number', meaning: 'the GitHub issue number; empty when the spec is local' },
    { name: 'shared', type: 'boolean', meaning: 'the spec is saved on GitHub, not only here' },
    { name: 'humanNeeded', type: 'boolean', meaning: 'an agent waits for a person' },
    { name: 'agentWorking', type: 'boolean', meaning: 'an agent is working on the spec' },
    { name: 'dependencyCount', type: 'number', meaning: 'how many specs it depends on' },
    { name: 'dependentCount', type: 'number', meaning: 'how many specs depend on it' },
    { name: 'inCycle', type: 'boolean', meaning: 'it is part of a dependency cycle' },
    { name: 'cost', type: 'number', meaning: 'what the agents spent on it' },
    { name: 'iteration', type: 'text', meaning: 'the iteration it belongs to' },
    { name: 'updatedAt', type: 'date', meaning: 'when it last changed (ISO date)' },
    { name: 'archived', type: 'boolean', meaning: 'the spec is archived' },
  ],
  activity: [
    { name: 'agent', type: 'text', meaning: 'the agent that wrote the entry' },
    { name: 'kind', type: 'text', meaning: 'the kind of entry' },
    { name: 'date', type: 'date', meaning: 'when it was written (ISO date)' },
  ],
  graphNode: [
    { name: 'id', type: 'text', meaning: 'the spec id, for example s12' },
    { name: 'title', type: 'text', meaning: 'the title of the spec' },
    { name: 'state', type: 'text', meaning: 'the title of its column, or "missing"' },
    { name: 'missing', type: 'boolean', meaning: 'the spec no longer exists' },
    { name: 'cycle', type: 'boolean', meaning: 'it is part of a dependency cycle' },
    { name: 'dependencyCount', type: 'number', meaning: 'how many specs it depends on' },
    { name: 'dependentCount', type: 'number', meaning: 'how many specs depend on it' },
  ],
  step: [
    { name: 'time', type: 'date', meaning: 'when the step or call started (ISO date)' },
    { name: 'agent', type: 'text', meaning: 'the agent of the step, or the name of the call' },
    { name: 'spec', type: 'text', meaning: 'the issue number or card id and the title of the spec; empty for a call' },
    { name: 'column', type: 'text', meaning: 'the column the spec was in; empty for a call' },
    { name: 'outcome', type: 'text', meaning: 'how it ended, for example done, failed, blocked' },
    { name: 'seconds', type: 'number', meaning: 'how long it took, in seconds' },
    { name: 'modelCalls', type: 'number', meaning: 'how many model calls it made' },
    { name: 'tokensIn', type: 'number', meaning: 'tokens sent to the model' },
    { name: 'tokensOut', type: 'number', meaning: 'tokens the model wrote' },
    { name: 'cost', type: 'number', meaning: 'what it cost; empty when none was reported' },
    { name: 'reason', type: 'text', meaning: 'why it did not succeed; empty otherwise' },
  ],
  agent: [
    { name: 'name', type: 'text', meaning: 'the name of the agent' },
    { name: 'description', type: 'text', meaning: 'what the agent is for' },
    { name: 'toolCount', type: 'number', meaning: 'how many tools it has' },
    { name: 'canPublish', type: 'boolean', meaning: 'it has the publish or merge tool' },
    { name: 'harness', type: 'text', meaning: 'the name of the harness it runs on' },
    { name: 'shared', type: 'boolean', meaning: 'the agent is saved on GitHub, not only here' },
  ],
  flowColumn: [
    { name: 'id', type: 'text', meaning: 'the id of the column' },
    { name: 'title', type: 'text', meaning: 'the title of the column' },
    { name: 'agent', type: 'text', meaning: 'the agent of the column; empty when none' },
    { name: 'wipLimit', type: 'number', meaning: 'the work-in-progress limit; empty when none' },
    { name: 'closes', type: 'boolean', meaning: 'a spec in the column is done' },
  ],
  screen: [
    { name: 'name', type: 'text', meaning: 'the name of the saved screen' },
    { name: 'source', type: 'text', meaning: 'where it came from, for example the Ask box or the chat' },
    { name: 'savedAt', type: 'date', meaning: 'when it was saved (ISO date)' },
    { name: 'openable', type: 'boolean', meaning: 'it can be opened (it was not refused)' },
  ],
  traceNode: [
    { name: 'label', type: 'text', meaning: 'the name of the observation' },
    { name: 'detail', type: 'text', meaning: 'the input, output and other details of the observation' },
    { name: 'depth', type: 'number', meaning: 'how deep it is in the tree; the root is 0' },
    { name: 'childCount', type: 'number', meaning: 'how many observations are directly under it' },
  ],
  insightsSection: [
    { name: 'title', type: 'text', meaning: 'the heading of the section' },
    { name: 'text', type: 'text', meaning: 'its rows as one text' },
    { name: 'lineCount', type: 'number', meaning: 'how many rows of text it has' },
    { name: 'linkCount', type: 'number', meaning: 'how many specs it lets you open' },
  ],
  flowRule: [
    { name: 'id', type: 'text', meaning: 'the id of the column' },
    { name: 'title', type: 'text', meaning: 'the title of the column' },
    { name: 'restrict', type: 'boolean', meaning: 'moves out of it are restricted' },
    { name: 'targetCount', type: 'number', meaning: 'how many columns it may move to' },
    { name: 'criteria', type: 'boolean', meaning: 'entering needs all criteria checked' },
  ],
  issueTrace: [
    { name: 'time', type: 'date', meaning: 'when the step started (UTC text)' },
    { name: 'step', type: 'text', meaning: 'the name of the step' },
    { name: 'outcome', type: 'text', meaning: 'the outcome word, for example done' },
    { name: 'duration', type: 'text', meaning: 'how long it took, as text' },
    { name: 'cost', type: 'text', meaning: 'its cost as text; empty until costs are read' },
    { name: 'traceId', type: 'text', meaning: 'the id of the trace' },
  ],
  historyRow: [
    { name: 'time', type: 'date', meaning: 'when the step started (UTC text)' },
    { name: 'agent', type: 'text', meaning: 'the agent, or the name of the call' },
    { name: 'column', type: 'text', meaning: 'the column the spec was in' },
    { name: 'outcome', type: 'text', meaning: 'how it ended, for example ok, failed' },
    { name: 'duration', type: 'text', meaning: 'how long it took, as text' },
    { name: 'reason', type: 'text', meaning: 'why it did not succeed' },
    { name: 'traceId', type: 'text', meaning: 'the trace id; empty when none' },
  ],
};

export const OPERATORS = ['eq', 'ne', 'in', 'contains', 'gt', 'gte', 'lt', 'lte', 'exists', 'empty'] as const;
export type Operator = (typeof OPERATORS)[number];
type Scalar = string | number | boolean;

export type Filter =
  | { all: Filter[] }
  | { any: Filter[] }
  | { not: Filter }
  | { field: string; op: Operator; value?: Scalar | Scalar[] };

export interface DataView {
  filter?: Filter;
  sort?: Array<{ field: string; direction: 'asc' | 'desc' }>;
  limit?: number;
  /** Graph only: also keep the specs that a kept spec depends on or is depended on by. */
  withNeighbors?: boolean;
}

/** The caps that keep a view small. */
export const MAX_LIMIT = 500;
export const MAX_FILTER_DEPTH = 4;
export const MAX_CONDITIONS = 20;
export const MAX_SORT_FIELDS = 5;
export const MAX_IN_VALUES = 50;
export const MAX_TEXT = 200;

/** The components that can show a data view in this version: id, the bound property, the kind of item, and the bindings the view replaces. */
export interface DataTarget {
  prop: string;
  kind: ItemKind;
  rebind: Record<string, string>;
  /** The items are a tree: a kept item keeps its parents, so that it stays reachable. */
  tree?: boolean;
  /** No line "Showing N of M" above it (the list is not in the app surface). */
  noLine?: boolean;
}
/**
 * The list components with a fixed id. The lists are viewed where their data is (`/archived`, `/log/rows`, `/steps/rows`,
 * `/agents`, `/flow/columns`, `/screens/rows`), so they rebind nothing; the graph and the trace tree keep the full data
 * for their other components.
 */
export const DATA_TARGETS: Record<string, DataTarget> = {
  dependencies_graph: { prop: 'nodes', kind: 'graphNode', rebind: { nodes: '/graph/view/nodes', edges: '/graph/view/edges' } },
  archived_list: { prop: 'children', kind: 'spec', rebind: {} },
  activity_list: { prop: 'children', kind: 'activity', rebind: {} },
  steps_rows: { prop: 'children', kind: 'step', rebind: {} },
  agents_list: { prop: 'children', kind: 'agent', rebind: {} },
  flow_list: { prop: 'children', kind: 'flowColumn', rebind: {} },
  screens_rows: { prop: 'children', kind: 'screen', rebind: {}, noLine: true },
  trace_nodes: { prop: 'nodes', kind: 'traceNode', rebind: { nodes: '/trace/view/nodes' }, tree: true, noLine: true },
  insights_sections: { prop: 'children', kind: 'insightsSection', rebind: {}, noLine: true },
  flow_rules_list: { prop: 'children', kind: 'flowRule', rebind: {}, noLine: true },
  traces_list: { prop: 'children', kind: 'issueTrace', rebind: {}, noLine: true },
  history_rows: { prop: 'children', kind: 'historyRow', rebind: {}, noLine: true },
};

/** A Board column is `board_column_<column id>`; its cards are specs, viewed where they are (`/board/<column id>`). */
export const BOARD_COLUMN_PREFIX = 'board_column_';
const BOARD_COLUMN_TARGET: DataTarget = { prop: 'children', kind: 'spec', rebind: {} };

/** What the component `id` can show a view of; undefined when it cannot. */
export function dataTarget(id: string): DataTarget | undefined {
  if (id.startsWith(BOARD_COLUMN_PREFIX) && id.length > BOARD_COLUMN_PREFIX.length) return BOARD_COLUMN_TARGET;
  return Object.hasOwn(DATA_TARGETS, id) ? DATA_TARGETS[id] : undefined;
}

/** The targets as the model is told of them: the fixed ones, and the columns of the Board in one line. */
export function describedTargets(): Array<[string, DataTarget]> {
  return [...Object.entries(DATA_TARGETS), [`${BOARD_COLUMN_PREFIX}<column id>`, BOARD_COLUMN_TARGET]];
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isScalar = (value: unknown): value is Scalar => typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
const typeOfScalar = (value: Scalar): FieldType => (typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'text');
const isOperator = (value: unknown): value is Operator => typeof value === 'string' && (OPERATORS as readonly string[]).includes(value);

/**
 * The problems that keep `view` from being used, one line each; empty when it is valid. With `known: false` a field
 * that is not in `fields` is not a problem (a stored view is checked so, because it is skipped for that part).
 */
export function validateView(view: unknown, fields: FieldDef[], known = true): string[] {
  if (!isObject(view)) return ['view must be an object'];
  const problems: string[] = [];
  const extra = Object.keys(view).filter((key) => !['filter', 'sort', 'limit', 'withNeighbors'].includes(key));
  if (extra.length > 0) problems.push(`view has an unknown part "${extra[0]}"`);
  if (view.limit !== undefined && (typeof view.limit !== 'number' || !Number.isInteger(view.limit) || view.limit < 0 || view.limit > MAX_LIMIT)) {
    problems.push(`limit must be a whole number from 0 to ${MAX_LIMIT}`);
  }
  if (view.withNeighbors !== undefined && typeof view.withNeighbors !== 'boolean') problems.push('withNeighbors must be true or false');
  if (view.sort !== undefined) {
    if (!Array.isArray(view.sort) || view.sort.length > MAX_SORT_FIELDS) problems.push(`sort must be a list of at most ${MAX_SORT_FIELDS} fields`);
    else {
      for (const entry of view.sort) {
        if (!isObject(entry) || typeof entry.field !== 'string') problems.push('each sort needs a field');
        else if (known && !fields.some((field) => field.name === entry.field)) problems.push(`unknown field "${entry.field}" (use: ${fields.map((field) => field.name).join(', ')})`);
        if (isObject(entry) && entry.direction !== 'asc' && entry.direction !== 'desc') problems.push('a sort direction must be asc or desc');
      }
    }
  }
  if (view.filter !== undefined) {
    const count = { conditions: 0 };
    problems.push(...filterProblems(view.filter, fields, known, 1, count));
  }
  return problems.slice(0, 3);
}

function filterProblems(filter: unknown, fields: FieldDef[], known: boolean, depth: number, count: { conditions: number }): string[] {
  if (!isObject(filter)) return ['a filter must be an object'];
  if (depth > MAX_FILTER_DEPTH) return [`the filter is nested deeper than ${MAX_FILTER_DEPTH}`];
  if ('all' in filter || 'any' in filter) {
    const key = 'all' in filter ? 'all' : 'any';
    const list = filter[key];
    if (Object.keys(filter).length !== 1 || !Array.isArray(list) || list.length === 0) return [`"${key}" must be a non-empty list of conditions`];
    return list.flatMap((item) => filterProblems(item, fields, known, depth + 1, count));
  }
  if ('not' in filter) return Object.keys(filter).length !== 1 ? ['"not" takes one condition'] : filterProblems(filter.not, fields, known, depth + 1, count);
  if (++count.conditions > MAX_CONDITIONS) return [`the filter has more than ${MAX_CONDITIONS} conditions`];
  const { field, op, value } = filter;
  if (!isOperator(op)) return [`unknown operator "${String(op)}" (use: ${OPERATORS.join(', ')})`];
  if (typeof field !== 'string') return ['a condition needs a field'];
  const def = fields.find((candidate) => candidate.name === field);
  if (!def) return known ? [`unknown field "${field}" (use: ${fields.map((candidate) => candidate.name).join(', ')})`] : [];
  if (op === 'exists' || op === 'empty') return [];
  if (op === 'contains' && def.type !== 'text') return [`"contains" works on text fields, and ${field} is ${def.type}`];
  if ((op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') && (def.type === 'text' || def.type === 'boolean')) return [`"${op}" works on number and date fields, and ${field} is ${def.type}`];
  const asType = (scalar: unknown): boolean => isScalar(scalar) && (typeOfScalar(scalar) === def.type || (def.type === 'date' && typeof scalar === 'string')) && (typeof scalar !== 'string' || scalar.length <= MAX_TEXT);
  if (op === 'in') return Array.isArray(value) && value.length > 0 && value.length <= MAX_IN_VALUES && value.every(asType) ? [] : [`"in" on ${field} needs a list of 1 to ${MAX_IN_VALUES} ${def.type} values`];
  return asType(value) ? [] : [`the value for ${field} must be a ${def.type} value`];
}

/** The part of `filter` that only names fields in `fields`, and how many conditions were dropped. */
function prune(filter: Filter, fields: FieldDef[]): { filter: Filter | undefined; dropped: number } {
  if ('field' in filter) return fields.some((field) => field.name === filter.field) ? { filter, dropped: 0 } : { filter: undefined, dropped: 1 };
  if ('not' in filter) {
    const inner = prune(filter.not, fields);
    return { filter: inner.filter && { not: inner.filter }, dropped: inner.dropped };
  }
  const key = 'all' in filter ? 'all' : 'any';
  const parts = (key === 'all' ? (filter as { all: Filter[] }).all : (filter as { any: Filter[] }).any).map((part) => prune(part, fields));
  const kept = parts.map((part) => part.filter).filter((part): part is Filter => part !== undefined);
  const dropped = parts.reduce((sum, part) => sum + part.dropped, 0);
  return { filter: kept.length === 0 ? undefined : key === 'all' ? { all: kept } : { any: kept }, dropped };
}

const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);

function matches(item: Record<string, unknown>, filter: Filter): boolean {
  if ('all' in filter) return filter.all.every((part) => matches(item, part));
  if ('any' in filter) return filter.any.some((part) => matches(item, part));
  if ('not' in filter) return !matches(item, filter.not);
  const actual = item[filter.field];
  const { value } = filter;
  switch (filter.op) {
    case 'exists': return actual !== undefined && actual !== null;
    case 'empty': return isEmpty(actual);
    case 'eq': return actual === value;
    case 'ne': return actual !== value;
    case 'in': return Array.isArray(value) && value.some((one) => one === actual);
    case 'contains': return typeof actual === 'string' && typeof value === 'string' && actual.toLowerCase().includes(value.toLowerCase());
    default: {
      if (typeof actual !== typeof value || (typeof actual !== 'number' && typeof actual !== 'string')) return false;
      const a = actual as number;
      const v = value as number;
      return filter.op === 'gt' ? a > v : filter.op === 'gte' ? a >= v : filter.op === 'lt' ? a < v : a <= v;
    }
  }
}

function compare(a: unknown, b: unknown): number {
  const missingA = isEmpty(a);
  const missingB = isEmpty(b);
  if (missingA || missingB) return missingA === missingB ? 0 : missingA ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/**
 * `items` filtered, then sorted, then cut to the limit. A condition or a sort that names a field that is not in
 * `fields` is skipped; `skipped` counts those parts. The input is not changed.
 */
export function applyView<T extends Record<string, unknown>>(items: T[], view: DataView, fields: FieldDef[]): { items: T[]; skipped: number } {
  let skipped = 0;
  let result = items;
  if (view.filter) {
    const pruned = prune(view.filter, fields);
    skipped += pruned.dropped;
    const filter = pruned.filter;
    if (filter) result = result.filter((item) => matches(item, filter));
  }
  const sorts = (view.sort ?? []).filter((entry) => fields.some((field) => field.name === entry.field));
  skipped += (view.sort ?? []).length - sorts.length;
  if (sorts.length > 0) {
    result = result
      .map((item, index) => ({ item, index }))
      .sort((a, b) => {
        for (const { field, direction } of sorts) {
          const order = compare(a.item[field], b.item[field]);
          if (order !== 0) return direction === 'desc' && !isEmpty(a.item[field]) && !isEmpty(b.item[field]) ? -order : order;
        }
        return a.index - b.index;
      })
      .map((entry) => entry.item);
  }
  if (view.limit !== undefined) result = result.slice(0, view.limit);
  return { items: result, skipped };
}

/**
 * The graph with a view applied to its nodes: the nodes the view keeps (and, with `withNeighbors`, the specs one step
 * from them), and only the edges that keep both ends. The input is not changed.
 */
export function applyGraphView<N extends { id: string } & Record<string, unknown>, E extends { from: string; to: string }>(
  graph: { nodes: N[]; edges: E[] },
  view: DataView,
): { nodes: N[]; edges: E[]; skipped: number } {
  const { items, skipped } = applyView(graph.nodes, view, FIELDS.graphNode);
  // The specs the filter kept. Neighbors are one step from these only, whatever the order of the edges.
  const matched = new Set(items.map((node) => node.id));
  const keep = new Set(matched);
  if (view.withNeighbors) {
    for (const edge of graph.edges) {
      if (matched.has(edge.from)) keep.add(edge.to);
      if (matched.has(edge.to)) keep.add(edge.from);
    }
  }
  const nodes = view.withNeighbors ? [...items, ...graph.nodes.filter((node) => keep.has(node.id) && !matched.has(node.id))] : items;
  return { nodes, edges: graph.edges.filter((edge) => keep.has(edge.from) && keep.has(edge.to)), skipped };
}

/**
 * A tree with a view applied: the items the filter keeps (cut to the limit, which counts only those) and every parent
 * of a kept item, so that it stays reachable. Siblings are in the order of the sort (document order without one). An
 * item's `depth` is 0 for a root. The input is not changed.
 */
export function applyTreeView<N extends { children: N[] }>(
  nodes: N[],
  view: DataView,
  fields: FieldDef[],
  fieldsOf: (node: N, depth: number) => Record<string, unknown>,
): { nodes: N[]; skipped: number } {
  const all: Array<Record<string, unknown> & { node: N }> = [];
  const parentOf = new Map<N, N>();
  const walk = (list: N[], depth: number, parent?: N): void => {
    for (const node of list) {
      if (parent) parentOf.set(node, parent);
      all.push({ ...fieldsOf(node, depth), node });
      walk(node.children, depth + 1, node);
    }
  };
  walk(nodes, 0);
  const { items: matched, skipped } = applyView(all, view, fields);
  // The sort over every item, for the order of the siblings; the limit and the filter do not apply to it.
  const rank = new Map(applyView(all, view.sort ? { sort: view.sort } : {}, fields).items.map((item, index) => [item.node, index]));
  const keep = new Set<N>();
  for (const item of matched) for (let node: N | undefined = item.node; node !== undefined && !keep.has(node); node = parentOf.get(node)) keep.add(node);
  const build = (list: N[]): N[] =>
    list
      .filter((node) => keep.has(node))
      .sort((a, b) => rank.get(a)! - rank.get(b)!)
      .map((node) => ({ ...node, children: build(node.children) }));
  return { nodes: build(nodes), skipped };
}

/** A change that sets the view of the list `prop` of the component `target`; a later one for the same pair replaces an earlier one. */
export interface DataChange {
  op: 'data';
  target: string;
  prop: string;
  view: DataView;
}

/** A field name as words: `dependencyCount` is "dependency count". */
const fieldWords = (name: string): string => name.replace(/([A-Z])/g, ' $1').toLowerCase();

const OPERATOR_WORDS: Record<Operator, string> = {
  eq: 'is',
  ne: 'is not',
  in: 'is one of',
  contains: 'contains',
  gt: 'is more than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
  exists: 'is set',
  empty: 'is empty',
};

function describeFilter(filter: Filter, top = true): string {
  if ('all' in filter || 'any' in filter) {
    const list = 'all' in filter ? filter.all : filter.any;
    const text = list.map((part) => describeFilter(part, false)).join('all' in filter ? ' and ' : ' or ');
    return top || list.length < 2 ? text : `(${text})`;
  }
  if ('not' in filter) return `not (${describeFilter(filter.not)})`;
  const name = fieldWords(filter.field);
  if (filter.op === 'eq' && filter.value === true) return name;
  if (filter.op === 'eq' && filter.value === false) return `not ${name}`;
  const value = Array.isArray(filter.value) ? filter.value.join(', ') : filter.value;
  return [name, OPERATOR_WORDS[filter.op], value === undefined ? '' : String(value)].filter(Boolean).join(' ');
}

/**
 * A view in a short phrase, for the line above a list and for the preview banner: the filter, the sort (fields in
 * order, with the direction), the limit and the neighbors. For example "dependency count is more than 0, sorted by title".
 */
export function describeView(view: DataView): string {
  const parts: string[] = [];
  if (view.filter) parts.push(describeFilter(view.filter));
  if (view.sort && view.sort.length > 0) {
    parts.push(`sorted by ${view.sort.map((entry) => `${fieldWords(entry.field)}${entry.direction === 'desc' ? ' descending' : ''}`).join(', then ')}`);
  }
  if (view.limit !== undefined) parts.push(`first ${view.limit}`);
  if (view.withNeighbors) parts.push('with the specs next to them');
  return parts.length === 0 ? 'no filter' : parts.join(', ');
}

/** The `data` changes of a list that count: the last one for each target and prop. */
export function activeViews(changes: Array<{ op: string }>): DataChange[] {
  const last = new Map<string, DataChange>();
  for (const change of changes) if (change.op === 'data') last.set(`${(change as DataChange).target}\n${(change as DataChange).prop}`, change as DataChange);
  return [...last.values()];
}

/** How many parts of the active views name a field that no longer exists, and so are skipped. */
export function skippedViewParts(changes: Array<{ op: string }>): number {
  let skipped = 0;
  for (const change of activeViews(changes)) {
    const target = dataTarget(change.target);
    if (!target) continue;
    skipped += applyView([], change.view, FIELDS[target.kind]).skipped;
  }
  return skipped;
}
