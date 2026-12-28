// The data models of the dashboard: the board, the archived specs, the dependency graph, the run, the counts,
// the flow, the agents, the activity log, the spec editor, the Langfuse panel and the data of generated screens. Plain functions of
// what they read, with no state of their own; the dashboard calls them and sends the result to the renderer.

import type { Component, Json, JsonObject } from '../../a2ui/protocol.ts';
import type { Check, Level } from '../../cli/doctor.ts';
import type { Outcome } from '../../trace-step.ts';
import type { LogEntry, Spec, Store } from '../../core/store.ts';
import { ACTIVITY_PAGE, filterActivity, formatCount, originSuffix } from '../../core/activity.ts';
import { describeSpecUsage } from '../../core/budget.ts';
import { BOARD_COLUMN_PREFIX, FIELDS, activeViews, applyGraphView, applyTreeView, applyView, describeView } from '../../core/dataview.ts';
import type { DataView } from '../../core/dataview.ts';
import { DEFAULT_DONE_MODE, filterDone } from '../../core/doneFilter.ts';
import type { DoneMode } from '../../core/doneFilter.ts';
import { stripLocalPaths } from '../../core/local-paths.ts';
import { specProgress } from '../../core/progress.ts';
import { CRITIC_COMMENT_MARK } from '../../core/critic.ts';
import { DEFAULT_CHECK_TIMEOUT_SECONDS, effectiveBudgets } from '../../core/flow.ts';
import { questionsToAnswer } from '../../core/questions.ts';
import { dependencyGraph, dependencyTarget, effectiveDependencies, pullRequestToShow } from '../../core/select.ts';
import { specHistory, totalsLine } from '../../core/specHistory.ts';
import type { HistoryRow, OutcomeTone } from '../../core/specHistory.ts';
import { DEFAULT_STEPS_FILTER, buildStepsView } from '../../core/stepsView.ts';
import type { StepsFilter, StepsView } from '../../core/stepsView.ts';
import { sourceLabel } from '../../core/views.ts';
import type { ScreenEntry } from '../../core/views.ts';
import { FIELD_NAMES } from '../../github/block-merge.ts';
import { describeDifference } from '../../langfuse.ts';
import { DEFAULT_TRACE_LIMIT, costNote } from '../../langfuse-commands.ts';
import type { IssueTraceRow, NotePlace, PanelLink, TraceList, TreeNode } from '../../langfuse-commands.ts';
import { effectiveAssistant } from '../assistant-setting.ts';
import { harnessNames } from '../harness.ts';
import { describeRun } from '../run.ts';

export const specOrder = (a: Spec, b: Spec): number => Number(a.id.slice(1)) - Number(b.id.slice(1)) || a.id.localeCompare(b.id);

/** The link to the traces of a spec's issue and the number of its steps traced on this machine (`n`); empty without a link. */
export function traceText(spec: Spec, traceLink: ((spec: Spec) => string | undefined) | undefined): string {
  const url = traceLink?.(spec);
  if (!url) return '';
  const steps = spec.traceCount ?? 0;
  return `[Traces of this issue](${url}) · ${steps} step${steps === 1 ? '' : 's'} traced on this machine`;
}

/** The data model that generated surfaces can bind to. */
export function generatedData(store: Store, apiKeySet: boolean): JsonObject {
  const flow = store.flow;
  const specs = store.specs().sort(specOrder);
  return {
    specs: specs.map((spec) => ({
      id: spec.id,
      title: spec.title,
      body: spec.body,
      column: spec.column,
      columnTitle: flow.columns.find((c) => c.id === spec.column)?.title ?? spec.column,
      issue: spec.issue === undefined ? 'local' : `#${spec.issue}`,
      shared: !spec.dirty,
    })),
    columns: flow.columns.map((column) => ({
      id: column.id,
      title: column.title,
      agent: column.agent ?? '',
      count: specs.filter((spec) => spec.column === column.id).length,
    })),
    settings: settingsData(store, apiKeySet),
  };
}

/** The components of a generated screen that carry a view (checked by the catalog: its children are bound to `/specs`). */
const viewedLists = (components: Component[]): Array<{ id: string; view: DataView }> =>
  components.flatMap((component) => (component.view !== undefined && component.view !== null && typeof component.view === 'object' ? [{ id: component.id, view: component.view as DataView }] : []));

/** The path where the rows of the component `id` with a view are kept in a generated surface. */
const viewedPath = (id: string): string => `/views/${id}`;
/** The key under `/views` of the text that says a view hides every row; no component id holds a `:`. */
const hiddenKey = (id: string): string => `${id}:empty`;

/**
 * The components as the renderer gets them: a component with a `view` lists `/views/<id>` instead of `/specs`, and has
 * no `view` any more. The rows come from `viewedRows`. Components without a view are the same objects.
 */
export function bindViews(components: Component[]): Component[] {
  return components.map((component) => {
    if (viewedLists([component]).length === 0 || !component.children || typeof component.children !== 'object' || Array.isArray(component.children)) return component;
    const { view: _view, ...rest } = component;
    return { ...rest, children: { ...component.children, path: viewedPath(component.id) }, hiddenText: { '@path': viewedPath(hiddenKey(component.id)) } };
  });
}

/**
 * The rows that each component with a view lists, by component id (the data under `/views`): the specs that its view
 * keeps, in its order, as rows of `generatedData`. The view is checked against the fields of a spec; it changes what
 * is shown only. Empty when no component has a view.
 */
export function viewedRows(store: Store, apiKeySet: boolean, components: Component[]): JsonObject {
  const lists = viewedLists(components);
  const rows: JsonObject = {};
  if (lists.length === 0) return rows;
  const fieldsOf = specFieldsOf(store);
  const specs = store.specs().sort(specOrder);
  const byId = new Map((generatedData(store, apiKeySet).specs as JsonObject[]).map((row) => [row.id, row]));
  for (const { id, view } of lists) {
    const kept = applyView(specs.map((spec) => ({ ...fieldsOf(spec), id: spec.id })), view, FIELDS.spec).items;
    rows[id] = kept.map((item) => byId.get(item.id as string)).filter((row): row is JsonObject => row !== undefined);
    // Without any spec the list is empty by itself, and says what it always did.
    rows[hiddenKey(id)] = kept.length === 0 && specs.length > 0 ? `The view hides all ${specs.length} items.` : '';
  }
  return rows;
}

/** The provider setting as generated screens see it; `harness` is a one-item list, as a ChoicePicker binds it. */
export function settingsData(store: Store, apiKeySet: boolean): JsonObject {
  const { harness, model } = effectiveAssistant(store, apiKeySet);
  return { harness: [harness], model: model ?? '', apiAvailable: apiKeySet };
}

/** The `data` change that views the list `target` (a component shown by a built-in tab), if the changes hold one. */
const viewOf = (changes: Array<{ op: string }>, target: string, prop = 'children'): DataView | undefined =>
  activeViews(changes).find((change) => change.target === target && change.prop === prop)?.view;

/**
 * The fields of `FIELDS.spec` for each spec, as a function: read from the store once, so that a view over many specs is
 * cheap. The cost is what the steps of the spec reported; it is absent when none did.
 */
export function specFieldsOf(store: Store): (spec: Spec) => Record<string, unknown> {
  const graph = dependencyGraph(store.specs(), store.flow);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const dependents = new Map<string, number>();
  const all = store.allSpecs();
  for (const spec of all) {
    for (const id of new Set((spec.dependencies ?? []).map((entry) => dependencyTarget(entry, all)?.id ?? entry))) dependents.set(id, (dependents.get(id) ?? 0) + 1);
  }
  const costs = new Map<string, number>();
  for (const step of store.steps()) if (step.kind === 'step' && typeof step.cost === 'number') costs.set(step.spec, (costs.get(step.spec) ?? 0) + step.cost);
  const titles = new Map(store.flow.columns.map((column) => [column.id, column.title]));
  return (spec) => ({
    column: titles.get(spec.column) ?? spec.column,
    title: spec.title,
    issue: spec.issue,
    shared: !spec.dirty,
    humanNeeded: spec.humanNeeded !== undefined,
    agentWorking: store.running.has(spec.id),
    dependencyCount: new Set(spec.dependencies ?? []).size,
    dependentCount: dependents.get(spec.id) ?? 0,
    inCycle: nodes.get(spec.id)?.cycle ?? false,
    cost: costs.get(spec.id),
    iteration: '',
    updatedAt: spec.updatedAt,
    archived: spec.archived === true,
  });
}

/** The fields of an Activity entry (`FIELDS.activity`): a line that a step wrote has a trace id and is a `step`, the others are `note`s. */
export const activityFields = (entry: LogEntry): Record<string, unknown> => ({ agent: entry.agent, kind: entry.traceId ? 'step' : 'note', date: entry.time });

/** `items` with the view of `target` applied (filter, sort, limit), in the order of the view; `items` as they were when no change views `target`. */
export function viewList<T>(items: T[], changes: Array<{ op: string }>, target: string, kind: keyof typeof FIELDS, fieldsOf: (item: T) => Record<string, unknown>): T[] {
  const view = viewOf(changes, target);
  if (!view) return items;
  return applyView(items.map((item) => ({ ...fieldsOf(item), item })), view, FIELDS[kind]).items.map((one) => one.item);
}

/** The fields of an agent of the Agents tab (`FIELDS.agent`). */
export const agentFields = (agent: ReturnType<Store['agents']>[number]): Record<string, unknown> => ({
  name: agent.name,
  description: agent.description,
  toolCount: agent.tools.length,
  canPublish: agent.tools.includes('publish') || agent.tools.includes('merge'),
  harness: harnessNames(agent),
  shared: !(agent.dirty || agent.issue === undefined),
});

/** The fields of a column of the Flow tab (`FIELDS.flowColumn`). */
export const flowColumnFields = (column: Store['flow']['columns'][number]): Record<string, unknown> => ({
  id: column.id,
  title: column.title,
  agent: column.agent ?? '',
  wipLimit: column.wipLimit,
  closes: column.closes === true,
});

/** `specs` with the view of `target` applied, in the order of the view; `specs` as they were when no change views `target`. */
function viewSpecs(store: Store, specs: Spec[], changes: Array<{ op: string }>, target: string): Spec[] {
  const view = viewOf(changes, target);
  if (!view) return specs;
  const fieldsOf = specFieldsOf(store);
  return applyView(specs.map((spec) => ({ ...fieldsOf(spec), spec })), view, FIELDS.spec).items.map((item) => item.spec);
}

/**
 * The specs of each column that the board shows: the closing columns are filtered and sorted newest completion first;
 * the rest are as they were. A column with a view (`board_column_<id>`) shows the view of all its specs instead, and
 * `viewed` says so. `total` is always the whole column, which is what the limit counts.
 */
function shownByColumn(store: Store, mode: DoneMode, now: number, changes: Array<{ op: string }> = []): Map<string, { shown: Spec[]; total: number; viewed: boolean }> {
  const specs = store.specs().sort(specOrder);
  const result = new Map<string, { shown: Spec[]; total: number; viewed: boolean }>();
  for (const column of store.flow.columns) {
    const inColumn = specs.filter((spec) => spec.column === column.id);
    if (viewOf(changes, `${BOARD_COLUMN_PREFIX}${column.id}`)) {
      const ordered = column.closes ? filterDone(inColumn, 'all', now).shown : inColumn;
      result.set(column.id, { shown: viewSpecs(store, ordered, changes, `${BOARD_COLUMN_PREFIX}${column.id}`), total: inColumn.length, viewed: true });
    } else result.set(column.id, { ...(column.closes ? filterDone(inColumn, mode, now) : { shown: inColumn, total: inColumn.length }), viewed: false });
  }
  return result;
}

/**
 * The board. `changes` are the `data` changes of the Board tab (stored, and previewed): a column with one shows the cards
 * its view keeps, in its order. Every card keeps the id of its spec.
 */
export function boardData(store: Store, mode: DoneMode = DEFAULT_DONE_MODE, now: number = Date.now(), changes: Array<{ op: string }> = []): JsonObject {
  const board: JsonObject = {};
  for (const column of store.flow.columns) board[column.id] = [];
  for (const spec of [...shownByColumn(store, mode, now, changes).values()].flatMap((entry) => entry.shown)) {
    const cards = board[spec.column];
    if (!Array.isArray(cards)) continue;
    const running = store.running.has(spec.id);
    const waiting = spec.humanNeeded !== undefined;
    // A mark without questions still asks one: what should happen next.
    const asked = questionsToAnswer(spec.humanQuestions).length;
    const waitingText = `${asked} question${asked === 1 ? '' : 's'}`;
    const pullRequest = pullRequestToShow(spec.pullRequests);
    // Only a shared spec can be taken by a session.
    const forWorker = spec.issue !== undefined && store.externalAgent(spec.column) !== undefined;
    cards.push({
      id: spec.id,
      title: spec.title,
      ref: spec.issue === undefined ? 'local' : `#${spec.issue}`,
      // A Markdown link, empty when there is no open pull request.
      pr: pullRequest ? `PR [#${pullRequest.number}](${pullRequest.url})` : '',
      // Who has claimed the spec; empty when nobody.
      claim: spec.assignees && spec.assignees.length > 0 ? `claimed by ${spec.assignees.join(', ')}` : '',
      state: spec.theirs ? 'conflict' : running ? 'agent working' : waiting ? `human needed · ${waitingText}` : forWorker ? 'waiting for a worker' : spec.dirty ? 'not shared' : 'shared',
      tone: spec.theirs ? 'warn' : running ? 'busy' : waiting || forWorker || spec.dirty ? 'warn' : 'ok',
      // What the agent is doing now, e.g. `builder · call-model · request 7 · edit_file src/x.ts · 3 min`; shown as plain text, empty when no agent works.
      progress: running ? specProgress(store, spec.id) : '',
    });
  }
  return board;
}

/** The fields of a saved screen of the Screens tab (`FIELDS.screen`). */
export const screenFields = (entry: ScreenEntry): Record<string, unknown> => ({
  name: entry.name,
  source: sourceLabel(entry.source),
  savedAt: entry.savedAt,
  openable: entry.components !== undefined,
});

/** The fields of an observation of the trace tree (`FIELDS.traceNode`); `depth` is 0 for the root. */
export const traceNodeFields = (node: TreeNode, depth: number): Record<string, unknown> => ({ label: node.label, detail: node.detail, depth, childCount: node.children.length });

/**
 * The trace tree as a `data` change on `trace_nodes` (`changes`) shows it: `{ view: { nodes } }` with the observations
 * the view keeps and their parents, or `{}` without a change. The full `nodes` stay for the selection and its detail.
 */
export function traceView(nodes: TreeNode[], changes: Array<{ op: string }>): JsonObject {
  const view = viewOf(changes, 'trace_nodes', 'nodes');
  return view ? { view: { nodes: applyTreeView(nodes, view, FIELDS.traceNode, traceNodeFields).nodes } } : {};
}

/** The Archived list; with a `data` change on `archived_list` (`changes`), the specs its view keeps, in its order. */
export function archivedData(store: Store, changes: Array<{ op: string }> = []): Json {
  return viewSpecs(store, store.archivedSpecs().sort(specOrder), changes, 'archived_list').map((spec) => ({
    id: spec.id,
    title: spec.title,
    ref: spec.issue === undefined ? 'local' : `#${spec.issue}`,
    state: spec.dirty ? 'not shared' : 'shared',
    tone: spec.dirty ? 'warn' : 'ok',
  }));
}

/**
 * The graph of the Dependencies tab. With a stored or previewed `data` change on the graph's `nodes` (`changes`), `view`
 * is the graph as that change shows it; the full `nodes` and `edges` stay for everything else. No model is called.
 */
export function graphData(store: Store, changes: Array<{ op: string }> = []): JsonObject {
  const graph = dependencyGraph(store.specs().sort(specOrder), store.flow);
  const change = activeViews(changes).find((one) => one.target === 'dependencies_graph' && one.prop === 'nodes');
  if (!change) return { nodes: graph.nodes, edges: graph.edges };
  const { nodes, edges } = applyGraphView(graph, change.view);
  return { nodes: graph.nodes, edges: graph.edges, view: { nodes, edges } };
}

/** What the Dependencies graph says without a spec. */
export const GRAPH_EMPTY = 'There are no specs yet.';

/** The screen of each list that shows the line "Showing N of M" (the Board's columns have their count instead). */
export const VIEW_LINE_SCREENS: Record<string, string> = {
  dependencies_graph: 'dependencies',
  archived_list: 'archived',
  activity_list: 'activity',
  steps_rows: 'steps',
  agents_list: 'agents',
  flow_list: 'flow',
  flow_rules_list: 'flow',
  screens_rows: 'screens',
  insights_sections: 'insights',
  traces_list: 'spec-editor',
  history_rows: 'spec-editor',
  trace_nodes: 'trace-tree',
};

export interface ViewCount {
  shown: number;
  total: number;
}

/** The count of a list whose items the caller holds, by their published fields. */
export const rowCount = (rows: Array<Record<string, unknown>>, view: DataView, kind: keyof typeof FIELDS): ViewCount => ({
  shown: applyView(rows, view, FIELDS[kind]).items.length,
  total: rows.length,
});

/** The count of the trace tree: the observations the view draws, the parents of the kept ones included. */
export function treeCount(nodes: TreeNode[], view: DataView): ViewCount {
  const size = (list: TreeNode[]): number => list.reduce((sum, node) => sum + 1 + size(node.children), 0);
  return { shown: size(applyTreeView(nodes, view, FIELDS.traceNode, traceNodeFields).nodes), total: size(nodes) };
}

/** Counts a list that is not in the store (`insights_sections` and the lists of the panels); undefined when it has none now. */
export type HeldCount = (target: string, view: DataView) => ViewCount | undefined;

/**
 * How many items the view of `target` keeps (`shown`) of what the list holds before it (`total`). For the graph these
 * are the specs the view matches, not the neighbors it adds. Undefined for a list that cannot be counted.
 */
function viewCount(store: Store, view: DataView, target: string, activity: ActivityView, steps: StepsFilter, screens: () => ScreenEntry[], held: HeldCount): ViewCount | undefined {
  if (target === 'flow_rules_list') {
    const rules = flowRuleRows(store);
    return { shown: applyView(rules.map(flowRuleFields), view, FIELDS.flowRule).items.length, total: rules.length };
  }
  if (target === 'screens_rows') {
    const entries = screens();
    return { shown: applyView(entries.map(screenFields), view, FIELDS.screen).items.length, total: entries.length };
  }
  if (target === 'steps_rows') return { shown: buildStepsView(store.steps(), steps, 0, view).total, total: buildStepsView(store.steps(), steps, 0).total };
  if (target === 'agents_list') {
    const agents = store.agents();
    return { shown: applyView(agents.map(agentFields), view, FIELDS.agent).items.length, total: agents.length };
  }
  if (target === 'flow_list') {
    const columns = store.flow.columns;
    return { shown: applyView(columns.map(flowColumnFields), view, FIELDS.flowColumn).items.length, total: columns.length };
  }
  if (target === 'dependencies_graph') {
    const graph = dependencyGraph(store.specs(), store.flow);
    // What the graph draws: with `withNeighbors`, the specs next to the matching ones count too.
    return { shown: applyGraphView(graph, view).nodes.length, total: graph.nodes.length };
  }
  if (target === 'archived_list') {
    const specs = store.archivedSpecs();
    const fieldsOf = specFieldsOf(store);
    return { shown: applyView(specs.map((spec) => fieldsOf(spec)), view, FIELDS.spec).items.length, total: specs.length };
  }
  if (target === 'activity_list') {
    const found = filterActivity(store.activity(), activity);
    return { shown: applyView(found.map((entry) => activityFields(entry)), view, FIELDS.activity).items.length, total: found.length };
  }
  return held(target, view);
}

/**
 * The line above each list that a `data` change (`changes`) views, by target: "Showing 4 of 31: <the view in words>",
 * or, for a list in `showAll`, "Showing all 31 (not applied: <the view in words>)". A view that hides every item also
 * has `<target>_empty`, the message shown in place of the blank list; a list that is empty by itself has its own
 * message there (the graph's, or one a customization sets), since its `emptyText` is bound to it. `screens` reads the
 * saved screens, `held` counts the lists that are not in the store. No model is called.
 */
export function viewLines(
  store: Store,
  changes: Array<{ op: string }>,
  showAll: ReadonlySet<string> = new Set(),
  activity: ActivityView = DEFAULT_ACTIVITY_VIEW,
  steps: StepsFilter = DEFAULT_STEPS_FILTER,
  screens: () => ScreenEntry[] = () => [],
  held: HeldCount = () => undefined,
): JsonObject {
  const lines: JsonObject = {};
  for (const change of activeViews(changes)) {
    // The list's own message: the last `set` of its `emptyText`, else the one it is built with.
    let own: unknown = change.target === 'dependencies_graph' ? GRAPH_EMPTY : undefined;
    for (const other of changes as Array<{ op: string; target?: string; props?: Record<string, unknown> }>) {
      if (other.op === 'set' && other.target === change.target && other.props?.emptyText !== undefined) own = other.props.emptyText;
    }
    const count = viewCount(store, change.view, change.target, activity, steps, screens, held);
    // Without a count (the rows are being read) only the list's own message is left.
    if (!count) {
      if (own !== undefined) lines[`${change.target}_empty`] = String(own);
      continue;
    }
    const words = describeView(change.view);
    const all = showAll.has(change.target);
    lines[change.target] = all ? `Showing all ${count.total} (not applied: ${words})` : `Showing ${count.shown} of ${count.total}: ${words}`;
    if (!all && count.shown === 0 && count.total > 0) lines[`${change.target}_empty`] = `The view hides all ${count.total} items. Show all lists them.`;
    else if ((all ? count.total : count.shown) === 0 && own !== undefined) lines[`${change.target}_empty`] = String(own);
  }
  return lines;
}

export function runData(store: Store): JsonObject {
  return { summary: describeRun(store.runs().at(-1), store) };
}

/**
 * The count of each column. A column whose view hides specs says "4 of 31 shown", and the limit of the column still
 * counts all of its specs: "4 of 31 shown · limit 31/3".
 */
export function countData(store: Store, mode: DoneMode = DEFAULT_DONE_MODE, now: number = Date.now(), changes: Array<{ op: string }> = []): JsonObject {
  const counts: JsonObject = {};
  const columns = shownByColumn(store, mode, now, changes);
  for (const column of store.flow.columns) {
    const { shown, total, viewed } = columns.get(column.id)!;
    if (viewed && shown.length < total) counts[column.id] = `${shown.length} of ${total} shown${column.wipLimit ? ` · limit ${total}/${column.wipLimit}` : ''}`;
    // A closing column says how many of its specs are shown, e.g. "50 of 212".
    else if (column.closes) counts[column.id] = `${shown.length} of ${total}`;
    else counts[column.id] = column.wipLimit ? `${total}/${column.wipLimit}` : String(total);
  }
  return counts;
}

/** The fields of a row of the flow rules (`FIELDS.flowRule`): the row the Flow tab binds, with the number of its targets. */
export const flowRuleFields = (rule: { id: string; title: string; restrict: boolean; targets: string[]; criteria: boolean }): Record<string, unknown> => ({
  id: rule.id,
  title: rule.title,
  restrict: rule.restrict,
  targetCount: rule.targets.length,
  criteria: rule.criteria,
});

/** The rows of the flow rules editor, one per column. */
function flowRuleRows(store: Store): Array<{ id: string; title: string; restrict: boolean; targets: string[]; criteria: boolean }> {
  const { columns, rules } = store.flow;
  return columns.map((column) => ({
    id: column.id,
    title: column.title,
    restrict: rules?.allowedMoves[column.id] !== undefined,
    targets: rules?.allowedMoves[column.id] ?? [],
    criteria: rules?.requiredConditions[column.id]?.includes('all_criteria_checked') === true,
  }));
}

/** What the Flow tab says while the view of its columns sorts them. */
export const FLOW_SORTED_NOTE = 'The list is sorted by the view, so ↑ and ↓ are off.';

/**
 * The Flow tab. `columns` is always the whole flow in its saved order: the tab's buttons send it back. With a `data`
 * change on `flow_list` (`changes`), `order` (positions in `columns`) and `shown` (ids) say which columns the list
 * draws, in the order of the view; `upOff` and `downOff` of a column switch its ↑ and ↓ off.
 */
export function flowData(store: Store, changes: Array<{ op: string }> = []): JsonObject {
  const checks = store.flow.checks;
  const columns = store.flow.columns;
  const drawn = viewList(columns, changes, 'flow_list', 'flowColumn', flowColumnFields);
  // A sort on a field that is gone is skipped, as in `applyView`: the list is then not sorted.
  const sorted = viewOf(changes, 'flow_list')?.sort?.some((entry) => FIELDS.flowColumn.some((field) => field.name === entry.field)) === true;
  // One command per line; a command with an argument that holds a space is written as a JSON list.
  const lines = (commands: string[][] = []): string => commands.map((c) => (c.some((arg) => /\s/.test(arg)) ? JSON.stringify(c) : c.join(' '))).join('\n');
  return {
    newTitle: '',
    checks: {
      install: lines(checks?.install),
      commands: lines(checks?.commands),
      timeoutSeconds: String(checks?.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS),
      summary: checks
        ? `Install: ${lines(checks.install).split('\n').filter(Boolean).join('; ') || 'none'}. Checks: ${lines(checks.commands).split('\n').filter(Boolean).join('; ') || 'none'}. Time limit ${checks.timeoutSeconds} seconds per command.`
        : 'No checks are declared: an agent with the run tool publishes without any check.',
    },
    // A `data` change on `flow_rules_list` keeps some of the rows; saving the rules keeps the rules of the others.
    rules: viewList(flowRuleRows(store), changes, 'flow_rules_list', 'flowRule', flowRuleFields),
    order: drawn.map((column) => columns.indexOf(column)),
    shown: drawn.map((column) => column.id),
    sortNote: sorted ? FLOW_SORTED_NOTE : '',
    columns: columns.map((column) => ({
      id: column.id,
      upOff: sorted || column === drawn[0] ? 'off' : '',
      downOff: sorted || column === drawn.at(-1) ? 'off' : '',
      title: column.title,
      agentSel: [column.agent ?? 'none'],
      wip: column.wipLimit ? String(column.wipLimit) : '',
      closes: column.closes === true,
      criticSel: column.critics ?? [],
      ...(column.criticRounds !== undefined ? { criticRounds: column.criticRounds } : {}),
      // What the Flow tab's field edits, as text, so that a wrong entry is refused and not lost.
      criticRoundsText: String(column.criticRounds ?? ''),
    })),
  };
}

/** The Agents tab; with a `data` change on `agents_list` (`changes`), the agents its view keeps, in its order. */
export function agentData(store: Store, changes: Array<{ op: string }> = []): Json {
  return viewList(store.agents(), changes, 'agents_list', 'agent', agentFields).map((agent) => ({
    name: agent.name,
    description: agent.description || 'No description.',
    tools: agent.tools.length > 0 ? `tools: ${agent.tools.join(', ')}` : 'no tools',
    harness: harnessNames(agent),
    toolsTone: agent.tools.includes('publish') || agent.tools.includes('merge') ? 'warn' : agent.tools.length > 0 ? 'busy' : '',
    state: agent.dirty || agent.issue === undefined ? 'not shared' : `shared in #${agent.issue}`,
    tone: agent.dirty || agent.issue === undefined ? 'warn' : 'ok',
    instructions: `Instructions: local${agent.langfusePrompt ? ` · ${describeDifference(agent.name, agent.langfusePrompt.version)}` : ''}`,
  }));
}

/** The filter of the Activity tab and how many matching lines it shows; kept in memory by the dashboard. */
export interface ActivityView {
  text: string;
  /** Undefined: every agent ("All"). */
  agent?: string;
  shown: number;
}

export const DEFAULT_ACTIVITY_VIEW: ActivityView = { text: '', shown: ACTIVITY_PAGE };

/**
 * The Activity tab: the lines that match the filter, newest first, as many as `view.shown`; the count line
 * ("60 of 187 lines": shown, and matching); and `showMore`, one item while matching lines are left to show.
 */
export function logData(store: Store, view: ActivityView = DEFAULT_ACTIVITY_VIEW, changes: Array<{ op: string }> = []): JsonObject {
  const found = filterActivity(store.activity(), view);
  // A `data` change on `activity_list` is applied to the lines the filter keeps, before the page is cut.
  const custom = viewOf(changes, 'activity_list');
  const matching = custom ? applyView(found.map((entry) => ({ ...activityFields(entry), entry })), custom, FIELDS.activity).items.map((item) => item.entry) : found;
  const shown = matching.slice(0, view.shown);
  return {
    rows: shown.map((entry) => {
      // The trace id of a step is shown as code, so that it reads (and copies) as one word.
      const suffix = entry.traceId ? ` · trace ${entry.traceId}` : '';
      const message = suffix && entry.message.endsWith(suffix) ? entry.message.slice(0, -suffix.length) : entry.message;
      const trace = entry.traceId ? ` · trace \`${entry.traceId}\`` : '';
      return { line: `\`${new Date(entry.time).toLocaleTimeString('en-GB')}\` **${entry.agent}** ${message}${originSuffix(entry)}${trace}` };
    }),
    count: formatCount(shown.length, matching.length),
    showMore: shown.length < matching.length ? [{ label: 'Show more' }] : [],
    // One button per agent whose Langfuse prompt differs: it saves the agent, as the form would, with the prompt's text.
    differs: store.agents().flatMap((agent) =>
      agent.langfusePrompt
        ? [{ label: `Copy into ${agent.name}`, name: agent.name, description: agent.description, instructions: agent.langfusePrompt.text, tools: [...agent.tools] }]
        : [],
    ),
  };
}

export function editorData(store: Store, spec: Spec, traceLink: ((spec: Spec) => string | undefined) | undefined, picker: DepPicker = DEFAULT_DEP_PICKER): JsonObject {
  const depSel = [...(spec.dependencies ?? [])];
  const running = store.running.has(spec.id);
  const where = spec.issue === undefined ? 'Not shared yet: sync to create its GitHub issue.' : `Issue [#${spec.issue}](${spec.url ?? ''})`;
  const state = running ? ' An agent is working on it.' : spec.dirty && spec.issue !== undefined ? ' Has changes that are not shared yet.' : '';
  const waiting = spec.humanNeeded === undefined ? '' : ` Human needed: ${spec.humanNeeded}. Clear the mark or move the card when it is answered.`;
  const used = ` ${describeSpecUsage(store.usage(spec.id), effectiveBudgets(store.flow).spec)}`;
  return {
    id: spec.id,
    title: spec.title,
    body: spec.body,
    columnSel: [spec.column],
    depSel,
    depPicker: depPickerData(picker),
    deps: dependencyView(store, spec.id, depSel, picker),
    info: where + state + waiting + used,
    // The progress line of the board card, under the info line; plain text, because a path may hold Markdown characters.
    progress: running ? specProgress(store, spec.id) : '',
    traces: traceText(spec, traceLink),
    // The text as loaded, which Save and "Take theirs" send back to tell typing apart from a change made elsewhere.
    loaded: { title: spec.title, body: spec.body },
    taken: spec.taken ?? 0,
    conflict: conflictData(spec),
    damaged: damagedData(spec),
    ...commentData(store, spec.id),
  };
}

/** Mine and theirs of a spec in conflict, as a list of one; empty without a conflict. */
export function conflictData(spec: Spec): Array<{ fields: string; mineTitle: string; mine: string; theirsTitle: string; theirs: string }> {
  const { theirs } = spec;
  if (!theirs) return [];
  const differs = (mine: string, other: string): boolean => stripLocalPaths(mine.replace(/\r\n/g, '\n')) !== stripLocalPaths(other);
  const differ = [differs(spec.title, theirs.title) && 'Title', differs(spec.body, theirs.body) && 'Text', ...(theirs.fields ?? []).map((field) => FIELD_NAMES[field])];
  return [{ fields: `Differs: ${differ.filter(Boolean).join(', ')}`, mineTitle: spec.title, mine: spec.body, theirsTitle: theirs.title, theirs: theirs.body }];
}

/** The mark "damaged block", as a list of one; empty without it. */
export function damagedData(spec: Spec): Array<{ text: string }> {
  return spec.damaged ? [{ text: 'The hidden block of the issue is damaged or of an unknown version. The local fields are kept; Keep mine replaces the block.' }] : [];
}

// The Dependencies section of the Spec panel

/** The picker of the Dependencies section: shown or not, the filter applied with *Apply*, and whether Done specs show. */
export interface DepPicker {
  open: boolean;
  filter: string;
  showDone: boolean;
}

/** The picker as each spec opens: collapsed, no filter, Done specs hidden. */
export const DEFAULT_DEP_PICKER: DepPicker = { open: false, filter: '', showDone: false };

/** At most this many candidates show in the picker. */
export const MAX_DEP_CANDIDATES = 20;

/** The picker at `/spec/depPicker`, with `input`, what the Filter field and the *Show Done specs* box hold until *Apply*. */
export function depPickerData(picker: DepPicker): JsonObject {
  return { open: picker.open, filter: picker.filter, showDone: picker.showDone, input: { filter: picker.filter, showDone: picker.showDone } };
}

/** How the Dependencies section names a spec: `#12` when it has an issue, else its id (`s7`). */
export const specRef = (spec: Spec): string => (spec.issue === undefined ? spec.id : `#${spec.issue}`);

/** The tone of a dependency's column Badge: `warn` for a missing spec, `ok` in the last column, `warn` when it waits for a person. */
export function depBadgeTone(store: Store, spec: Spec | undefined): BadgeTone {
  if (!spec) return 'warn';
  if (spec.column === store.flow.columns.at(-1)?.id) return 'ok';
  return spec.humanNeeded === undefined ? '' : 'warn';
}

// Type aliases, not interfaces, so that they are assignable to the Json the dashboard serves.
/** One row of the Dependencies section: the reference and title, the column as a Badge, and the spec to open (none when it is missing). */
export type DepRow = { id: string; label: string; column: string; tone: BadgeTone; open: Array<{ id: string }> };
/** A row under *Depends on*: `remove` holds the entry to remove, and nothing when the text names the dependency. */
export type SelectedDepRow = DepRow & { remove: Array<{ id: string }> };
/** What the Dependencies section shows, at `/spec/deps`. */
export type DependencyView = { selected: SelectedDepRow[]; blocks: DepRow[]; candidates: DepRow[]; caption: string };

function depRow(store: Store, spec: Spec): DepRow {
  const column = store.flow.columns.find((c) => c.id === spec.column)?.title ?? spec.column;
  return { id: spec.id, label: `${specRef(spec)} ${spec.title}`, column, tone: depBadgeTone(store, spec), open: [{ id: spec.id }] };
}

/**
 * The Dependencies section of the spec `specId`, from the dependencies selected now (`depSel`, saved or not) and the
 * picker: the effective dependencies, the selected ones in their order and then those only the saved text names, each
 * with its entry as id (a deleted spec is `sN (missing)`, a `#N` that no spec here has is
 * `#N (not a spec of this workspace)`), marked "(from the text)" and without *Remove* when the text names it; the specs
 * on the board whose saved dependencies hold `specId` (Blocks); and the candidates, in board order: the other specs on
 * the board that are not a dependency already, without the last column unless `showDone`, matched by the trimmed filter
 * (case ignored) against `#N`, `sN` and the title, at most 20. The caption gives the number of matches and of
 * candidates before the filter.
 */
export function dependencyView(store: Store, specId: string, depSel: string[], picker: DepPicker): DependencyView {
  const all = store.allSpecs();
  const targetId = (entry: string): string => dependencyTarget(entry, all)?.id ?? entry;
  const open = store.getSpec(specId);
  const effective = effectiveDependencies({ id: specId, issue: open?.issue, body: open?.body ?? '', dependencies: depSel }, all);
  const selected = effective.map(({ entry, source }): SelectedDepRow => {
    const spec = dependencyTarget(entry, all);
    const why = entry.startsWith('#') ? 'not a spec of this workspace' : 'missing';
    // The row's id is the entry, which *Remove* sends back.
    const row: DepRow = spec ? { ...depRow(store, spec), id: entry } : { id: entry, label: `${entry} (${why})`, column: 'missing', tone: 'warn', open: [] };
    // What the text names is removed by editing the text.
    return source === 'list' ? { ...row, remove: [{ id: entry }] } : { ...row, label: `${row.label} (from the text)`, remove: [] };
  });
  const chosen = new Set(effective.map(({ entry }) => targetId(entry)));
  const others = store
    .specs()
    .filter((spec) => spec.id !== specId)
    .sort(specOrder);
  const blocks = others.filter((spec) => spec.dependencies?.some((entry) => targetId(entry) === specId)).map((spec) => depRow(store, spec));
  const last = store.flow.columns.at(-1)?.id;
  const pool = others.filter((spec) => !chosen.has(spec.id) && (picker.showDone || spec.column !== last));
  const needle = picker.filter.trim().toLowerCase();
  const matching = pool.filter((spec) => [spec.id, spec.issue === undefined ? '' : `#${spec.issue}`, spec.title].some((text) => text.toLowerCase().includes(needle)));
  const narrow = matching.length > MAX_DEP_CANDIDATES ? ' (narrow with Filter)' : '';
  const caption = `Showing ${matching.length} of ${pool.length} ${picker.showDone ? 'specs' : 'active specs'}${narrow}`;
  return { selected, blocks, candidates: matching.slice(0, MAX_DEP_CANDIDATES).map((spec) => depRow(store, spec)), caption };
}

/** The tones the renderer's `Badge` has (`web/style.css`). */
type BadgeTone = 'ok' | 'warn' | 'busy' | '';
/** The Badge tone of an outcome: the Badge has no error tone, so `failed` is `warn`. */
const BADGE_TONES: Record<OutcomeTone, BadgeTone> = { ok: 'ok', warn: 'warn', error: 'warn', '': '' };

/** One row of the History section and of the answer form: the step's fields, its Badge tone, its trace id as code and its *Open* link. */
function historyRowData(row: HistoryRow, traceUrl: ((traceId: string) => string) | undefined): JsonObject {
  return {
    time: row.time,
    agent: row.agent,
    column: row.column,
    outcome: row.outcome,
    tone: BADGE_TONES[row.tone],
    duration: row.duration,
    calls: `model calls: ${row.calls}`,
    tokens: `tokens: ${row.tokensIn} in / ${row.tokensOut} out`,
    cost: `cost: ${row.cost}`,
    reason: row.reason,
    trace: row.traceId ? `trace \`${row.traceId.replace(/`/g, '')}\`` : '',
    // Only once the Langfuse link is known (`Dashboard.setTraceLink`).
    open: row.traceId && traceUrl ? `[Open](${traceUrl(row.traceId)})` : '',
  };
}

/**
 * The Steps tab at `/steps`: the summary line, the "Recorded since" line, the empty sentence, the Spec hint, the rows
 * with the History section's badge tones (`open` holds the spec to open, none for a call outside a step), and
 * `showMore` while rows are left.
 */
export function stepsData(view: StepsView): JsonObject {
  return {
    summary: view.summary,
    since: view.since,
    empty: view.empty,
    hint: view.hint,
    rows: view.rows.map((row) => ({
      time: row.time,
      agent: row.agent,
      column: row.column,
      outcome: row.outcome,
      tone: BADGE_TONES[row.tone],
      duration: row.duration,
      calls: `model calls: ${row.calls}`,
      tokens: row.tokensIn || row.tokensOut ? `tokens: ${row.tokensIn || '–'} in / ${row.tokensOut || '–'} out` : '',
      cost: row.cost ? `cost: ${row.cost}` : '',
      reason: row.reason,
      open: row.specId ? [{ id: row.specId, label: row.spec }] : [],
    })),
    showMore: view.rows.length < view.total ? [{ label: 'Show more' }] : [],
  };
}

/**
 * The History section of the Spec panel: the totals line (empty without steps), the "Recorded since" line (empty for
 * an empty ledger), the empty-state sentence (empty with steps), the rows, newest first, and `last`, the newest row
 * alone, for the answer form. Read from the step ledger.
 */
export function historyData(store: Store, specId: string, traceUrl: ((traceId: string) => string) | undefined, changes: Array<{ op: string }> = []): JsonObject {
  const history = specHistory(store.steps(), specId);
  const all = history.rows.map((row) => historyRowData(row, traceUrl));
  // A `data` change on `history_rows` views the rows; `last`, for the answer form, is always the newest step.
  const rows = viewList(history.rows, changes, 'history_rows', 'historyRow', historyRowFields).map((row) => historyRowData(row, traceUrl));
  return { totals: history.totals ? totalsLine(history.totals) : '', since: history.since, empty: history.empty, rows, last: all.slice(0, 1) };
}

/** The fields of a row of the History section (`FIELDS.historyRow`). */
export const historyRowFields = (row: HistoryRow): Record<string, unknown> => ({
  time: row.time,
  agent: row.agent,
  column: row.column,
  outcome: row.outcome,
  duration: row.duration,
  reason: row.reason,
  traceId: row.traceId,
});

/** The fields of a row of a spec's Traces section (`FIELDS.issueTrace`), read from the row as the panel gets it. */
export const traceRowFields = (row: JsonObject): Record<string, unknown> => ({
  time: row.time,
  step: row.step,
  outcome: row.outcome,
  duration: row.duration,
  cost: row.cost,
  traceId: row.traceId,
});

/** The rows of a spec's Traces section with the view of `traces_list` applied; the rows as they were without one. The Langfuse panel's list is another component. */
export const viewTraceRows = (rows: JsonObject[], changes: Array<{ op: string }>): JsonObject[] => viewList(rows, changes, 'traces_list', 'issueTrace', traceRowFields);

/** What the Health panel shows before any check has run in this workspace. */
export const HEALTH_NOT_CHECKED = 'Not checked yet.';
/** What the Health panel shows, in place of the rows, while the checks run. */
export const HEALTH_CHECKING = 'Checking…';

/** The checks of `agent-mut doctor` as the Health panel holds them: whether they run now, and the last result with its time in ms. */
export interface HealthState {
  running: boolean;
  last?: { checks: Check[]; at: number };
}

/** How many checks have each level. */
export function levelCounts(checks: Check[]): Record<Level, number> {
  const counts: Record<Level, number> = { ok: 0, warn: 0, fail: 0, unknown: 0 };
  for (const check of checks) counts[check.level]++;
  return counts;
}

/**
 * The summary line of the Health panel, always with the three counts: "9 ok · 2 warnings · 1 failed · checked at
 * 14:03:12" (local time), and the count of unknown checks when there is one.
 */
export function healthSummary(checks: Check[], at: number): string {
  const { ok, warn, fail, unknown } = levelCounts(checks);
  const rest = unknown > 0 ? ` · ${unknown} unknown` : '';
  return `${ok} ok · ${warn} ${warn === 1 ? 'warning' : 'warnings'} · ${fail} failed${rest} · checked at ${new Date(at).toLocaleTimeString('en-GB')}`;
}

/**
 * The Badge tone of a level. `validateComponents` accepts any tone, but the renderer's Badge has no error tone
 * (`web/style.css` has ok, warn and busy), so `fail` is `warn`, as `failed` is in the History section.
 */
export const levelTone = (level: Level): BadgeTone => (level === 'ok' ? 'ok' : 'warn');

/** The label of the header button: "Health · 2 failed" when the last check had failures, else "Health". Warnings do not count. */
export function healthLabel(checks: Check[] | undefined): string {
  const failed = checks ? levelCounts(checks).fail : 0;
  return failed > 0 ? `Health · ${failed} failed` : 'Health';
}

/**
 * The data of the Health panel: `state` ("Not checked yet.", "Checking…" or empty once there is a result), the summary
 * line, and one row per check in the order of `runDoctor`, with what to do only when the level is not ok.
 */
export function healthData(health: HealthState): JsonObject {
  if (health.running || !health.last) return { state: health.running ? HEALTH_CHECKING : HEALTH_NOT_CHECKED, summary: '', rows: [] };
  return {
    state: '',
    summary: healthSummary(health.last.checks, health.last.at),
    rows: health.last.checks.map((check) => ({
      level: check.level,
      tone: levelTone(check.level),
      name: check.name,
      found: check.found,
      todo: check.level === 'ok' ? '' : (check.todo ?? ''),
    })),
  };
}

export function commentData(store: Store, specId: string): JsonObject {
  const comments = store.comments(specId);
  // What a critic found and sync has not posted yet: shown after the pulled comments, in order.
  const waiting = (store.getSpec(specId)?.pendingComments ?? []).filter((c) => c.includes(` ${CRITIC_COMMENT_MARK}: `));
  return {
    commentsInfo: comments.length + waiting.length === 0 ? 'No comments on the issue yet. They are pulled when you sync.' : 'Read-only: comments are pulled from the issue when you sync.',
    comments: [
      ...comments.map((c) => ({
        header: `**${c.author}**${c.agent ? ' · agent' : ''} · ${c.createdAt}`,
        body: c.body,
      })),
      ...waiting.map((body) => ({ header: '**critic** · agent · not posted yet', body })),
    ],
  };
}

// The Langfuse panel

/** The outcomes the README names, in its order: the choices of the Langfuse panel's Outcome filter after "All". */
export const TRACE_OUTCOMES: Outcome[] = ['done', 'approved', 'rejected', 'merged', 'blocked', 'human-needed', 'budget-stopped', 'failed'];

/** What the Traces section of the Langfuse panel says until *Search* is pressed: nothing is read before. */
export const LANGFUSE_SEARCH_FIRST = 'Fill in the filters and press Search to read the traces.';
/** What the Traces section says when no trace matches the filters. */
export const NO_TRACES = 'No traces match.';

// A type alias, not an interface, so that it is assignable to the Json the dashboard serves.
/**
 * The data of the Langfuse panel: the Prompts rows (`agent-mut langfuse status`, one per agent) with the line above
 * them, the text of the last push, the filters as typed, the Traces rows (or one line: the read failed, no trace
 * matches, the Issue is not a number) and the Links. Which answers still count is kept by the dashboard.
 */
export type LangfusePanel = {
  prompts: { state: string; rows: Array<{ agent: string; source: string }> };
  push: string;
  /** The filters of Traces; `showCost` is the "Show cost" box, off each time the panel opens. */
  filters: { issue: string; step: string; outcome: string[]; run: string; showCost: boolean };
  traces: { state: string; rows: JsonObject[] };
  links: { state: string; text: string };
};

/** The Langfuse panel as it opens: nothing read yet; with Langfuse on, `reading` shows where a read starts at once. */
export function langfusePanelData(on: boolean, reading: string): LangfusePanel {
  return {
    prompts: { state: on ? reading : '', rows: [] },
    push: '',
    filters: { issue: '', step: '', outcome: [''], run: '', showCost: false },
    traces: { state: on ? LANGFUSE_SEARCH_FIRST : '', rows: [] },
    links: { state: on ? reading : '', text: '' },
  };
}

/** The Prompts rows from the text of `agent-mut langfuse status`: one per line, the agent before the first `: `, its source after. */
export function promptRows(status: string): LangfusePanel['prompts']['rows'] {
  return status.split('\n').map((line) => {
    const at = line.indexOf(': ');
    return at < 0 ? { agent: '', source: line } : { agent: line.slice(0, at), source: line.slice(at + 2) };
  });
}

/** One row of the Langfuse panel's Traces section: only what the reader returned, and the link to the trace. */
export const langfuseTraceRow = (row: IssueTraceRow): JsonObject => ({
  traceId: row.traceId,
  time: row.time,
  step: row.step,
  issue: row.issue,
  outcome: row.outcome,
  duration: row.duration,
  ...costCell(row),
  open: `[Open](${row.url})`,
});

/** The cost cell of a row: none when the costs were not read, so that the column stays empty. */
export const costCell = (row: IssueTraceRow): JsonObject => (row.cost === undefined ? {} : { cost: row.cost });

/**
 * The `/traces` data of both panels once Langfuse has answered: the line above, the rows, and `costs`, the note under
 * them, only when the costs were read and some were not; `where` names what to press for the rest.
 */
export function tracesData(state: string, rows: JsonObject[], list: TraceList, where: NotePlace): JsonObject {
  const note = list.costs && costNote(list.costs.read, list.costs.total, where);
  return note ? { state, rows, costs: note } : { state, rows };
}

/** The line above the Traces rows once Langfuse has answered. */
export const langfuseTracesState = (count: number): string =>
  count === 0 ? NO_TRACES : `${count} trace${count === 1 ? '' : 's'}, newest first (at most ${DEFAULT_TRACE_LIMIT}).`;

/** The Links section as one Markdown line: the labels are fixed, the pages are those of `webCommand`. */
export const linksText = (links: PanelLink[]): string => links.map((link) => `[${link.label}](${link.url})`).join(' · ');
