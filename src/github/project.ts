// The GitHub Project of a workspace: its Status field is the board. `alignOptions` is the only place that replaces the
// Status options (`project connect` and sync use it), and `syncProject` is the only place that reads and writes the
// Status of items. A move is told from the column each spec was last seen with (`spec.seenStatus`, of this machine).
// Its "Human needed" field only shows the label of the issue: `syncHumanNeeded` writes it, and nothing reads it back.

import { changedBy, logDetail } from '../core/failures.ts';
import type { Changed } from '../core/failures.ts';
import { HUMAN_LABEL, SPEC_LABEL, checkMove } from '../core/flow.ts';
import type { Column } from '../core/flow.ts';
import type { Spec, Store } from '../core/store.ts';
import { githubText } from './failure.ts';
import { lacksProjectScope } from './gh.ts';
import type { GitHub, Project, ProjectItem, StatusOption } from './gh.ts';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What `doctor` says of a project it cannot use; a sync says it only of a missing scope or a failure that is not GitHub's. */
export const projectProblem = (error: unknown): string =>
  lacksProjectScope(error) ? 'the token lacks the project scope (run `gh auth refresh -s project`)' : `it cannot be reached: ${message(error)}`;

/** `projectProblem` for a missing scope, with the raw error in the server log. */
export const scopeProblem = (error: unknown): string => {
  logDetail('sync', error);
  return projectProblem(error);
};

/**
 * The Status options the flow asks for: one per column, in flow order, followed by the options that no column matches
 * but items use. A column is matched to an option by the id it had, else by name (case ignored); a matched option keeps
 * its id, so that GitHub keeps the value of its items.
 */
export function planOptions(
  columns: readonly Column[],
  current: ReadonlyArray<StatusOption & { id: string }>,
  stored: Record<string, string>,
  used: ReadonlySet<string>,
): { options: StatusOption[]; extras: string[]; changed: boolean } {
  const taken = new Set<string>();
  const claim = (found: (StatusOption & { id: string }) | undefined) => {
    if (found) taken.add(found.id);
    return found;
  };
  const byId = columns.map((column) => claim(current.find((o) => o.id === stored[column.id] && !taken.has(o.id))));
  const matched = columns.map((column, i) => byId[i] ?? claim(current.find((o) => !taken.has(o.id) && o.name.toLowerCase() === column.title.toLowerCase())));
  const extras = current.filter((o) => !taken.has(o.id) && used.has(o.id));
  const options: StatusOption[] = [
    ...columns.map((column, i) => {
      const found = matched[i];
      return { ...(found ? { id: found.id } : {}), name: column.title, color: found?.color ?? 'GRAY', description: found?.description ?? '' };
    }),
    ...extras,
  ];
  const key = (list: readonly StatusOption[]): string => JSON.stringify(list.map((o) => [o.id, o.name]));
  return { options, extras: extras.map((o) => o.name), changed: key(options) !== key(current) };
}

/** Brings the Status options in line with the columns. Returns the option id of each column, and the extra options kept. */
export async function alignOptions(store: Store, github: GitHub, number: number, project: Project, items: readonly ProjectItem[]): Promise<{ ids: Record<string, string>; extras: string[] }> {
  const { columns } = store.flow;
  const used = new Set(items.flatMap((item) => (item.optionId ? [item.optionId] : [])));
  const plan = planOptions(columns, project.status.options, store.projectOptions(number), used);
  const options = plan.changed ? await github.setFieldOptions(project.status.id, plan.options) : project.status.options;
  const ids = Object.fromEntries(columns.map((column, i) => [column.id, options[i]!.id]));
  store.setProjectOptions(number, ids);
  return { ids, extras: plan.extras };
}

const HUMAN_FIELD = 'Human needed';
const HUMAN_YES: StatusOption = { name: 'yes', color: 'RED', description: '' };

/** Makes sure the project has the field "Human needed" with its option "yes". A field of another type is left as it is. */
export async function ensureHumanNeeded(github: GitHub, projectId: string): Promise<{ fieldId: string; yes: string }> {
  const field = (await github.getProjectField(projectId, HUMAN_FIELD)) ?? (await github.createSelectField(projectId, HUMAN_FIELD, [HUMAN_YES]));
  if (!field.options) throw new Error(`the project's field "${HUMAN_FIELD}" is not a single-select field, so it is left unchanged`);
  // The existing options go with their ids, so that their items keep the value.
  const options = field.options.some((o) => o.name === HUMAN_YES.name) ? field.options : await github.setFieldOptions(field.id, [...field.options, HUMAN_YES]);
  return { fieldId: field.id, yes: options.find((o) => o.name === HUMAN_YES.name)!.id };
}

/** Why the "Human needed" field could not be used, for a report. The field or its option may have been written before. */
export const humanNeededProblem = (error: unknown): string =>
  `the "${HUMAN_FIELD}" field: ${lacksProjectScope(error) ? scopeProblem(error) : githubText('sync', error, { outcome: 'unknown' })}`;

/**
 * Sets "Human needed" to "yes" on the items whose spec issue has the label, and empties it on the other spec issues, as
 * the issues are on GitHub now. Returns what went wrong; it never throws, so that the rest of the sync goes on.
 */
export async function syncHumanNeeded(github: GitHub, projectId: string, items: readonly ProjectItem[]): Promise<string[]> {
  const problems: string[] = [];
  try {
    const { fieldId, yes } = await ensureHumanNeeded(github, projectId);
    const marked = new Map((await github.listLabelled(SPEC_LABEL)).map((issue) => [issue.number, issue.labels.includes(HUMAN_LABEL)]));
    for (const item of items) {
      const wanted = item.issue === undefined ? undefined : marked.get(item.issue);
      // No spec, or already right.
      if (wanted === undefined || (wanted ? item.humanNeededOptionId === yes : item.humanNeededOptionId === undefined)) continue;
      try {
        if (wanted) await github.setItemOption(projectId, item.id, fieldId, yes);
        else await github.clearItemValue(projectId, item.id, fieldId);
      } catch (error) {
        if (lacksProjectScope(error)) throw error;
        problems.push(`"${HUMAN_FIELD}" of #${item.issue}: ${githubText('sync', error, { outcome: 'unknown' })}`);
      }
    }
  } catch (error) {
    problems.push(humanNeededProblem(error));
  }
  return problems;
}

export interface ProjectSyncOptions {
  /** Moves a card as a move by hand does, its column's agent included; left out, the card only moves. */
  move?: (specId: string, column: string) => void;
  /** A spec that is open in an editor: a move on the project waits for a later sync. */
  keep?: (specId: string) => boolean;
}

export interface ProjectSyncResult {
  /** Specs that have something to push: a moved card, or the comment about an undone move. */
  changed: string[];
  /** The specs whose card was moved by the project. */
  moved: string[];
  /** Moves on the project that wait for a sync that can start the column's agent (one of a running workspace). */
  waiting: string[];
  problems: string[];
  /** The project and its items, those added by this sync included, for `syncHumanNeeded`. */
  projectId: string;
  items: ProjectItem[];
}

export async function syncProject(store: Store, github: GitHub, number: number, options: ProjectSyncOptions = {}): Promise<ProjectSyncResult> {
  const project = await github.getProject(number);
  const items = await github.listProjectItems(project.id);
  const result: ProjectSyncResult = { changed: [], moved: [], waiting: [], problems: [], projectId: project.id, items: [...items] };
  const { ids, extras } = await alignOptions(store, github, number, project, items);
  const columnOf = (optionId: string | undefined): string | undefined => store.flow.columns.find((c) => ids[c.id] === optionId)?.id;
  const title = (id: string): string => store.flow.columns.find((c) => c.id === id)?.title ?? id;
  const setStatus = (itemId: string, column: string): Promise<void> => github.setItemOption(project.id, itemId, project.status.id, ids[column]!);
  /** One failed item does not stop the others; a token without the scope stops them all. */
  const attempt = async (what: string, work: (made: string[]) => Promise<void>, otherwise?: Changed): Promise<void> => {
    // What `work` has written so far, for the message of a later failure.
    const made: string[] = [];
    try {
      await work(made);
    } catch (error) {
      if (lacksProjectScope(error)) throw error;
      result.problems.push(`${what}: ${githubText('sync', error, made.length > 0 ? changedBy(made) : otherwise)}`);
    }
  };
  const byIssue = new Map(items.flatMap((item) => (item.issue === undefined ? [] : [[item.issue, item] as const])));
  const specs = store.specs().filter((spec) => spec.issue !== undefined);

  for (const { id, issue, title: name } of specs) {
    await attempt(`"${name}" (#${issue})`, async (made) => {
      const item: ProjectItem = byIssue.get(issue!) ?? { id: await github.addProjectItem(project.id, issue!), issue };
      if (!byIssue.has(issue!)) {
        result.items.push(item);
        made.push(`added "${name}" to the GitHub Project`);
      }
      const spec = store.getSpec(id)!;
      const card = spec.column;
      const seen = spec.seenStatus;
      // What was seen of another project, or of an item that was removed since, says nothing about this one.
      const before = seen?.project === number && seen.item === item.id ? seen.column : undefined;
      const there = columnOf(item.optionId);
      const see = (column: string, patch: Partial<Spec> = {}): void => {
        const latest = store.getSpec(id)!;
        const seenStatus = { project: number, item: item.id, column };
        if (Object.keys(patch).length > 0 || JSON.stringify(latest.seenStatus) !== JSON.stringify(seenStatus)) store.saveSpec({ ...latest, ...patch, seenStatus });
      };
      // Only the project changed. In every other case the card's column wins.
      if (before === undefined || card !== before || there === undefined || there === card) {
        if (there !== card) await setStatus(item.id, card);
        return see(card);
      }
      // A spec open in an editor: what the project did to the card waits for a later sync. Its Status is still set above.
      if (options.keep?.(id)) return;
      const who = item.setBy ?? 'someone on GitHub';
      const check = checkMove(store.flow, spec, card, there);
      const limit = store.flow.columns.find((c) => c.id === there)!.wipLimit;
      const full = limit !== undefined && store.specs().filter((s) => s.column === there).length >= limit;
      const refusal = !check.allowed ? check.message : full ? `"${title(there)}" already holds its limit of ${limit} specs.` : undefined;
      if (refusal !== undefined) {
        // The Status goes back first: the comment is written once, after that worked.
        await setStatus(item.id, card);
        const undone = `${who} moved this spec to "${title(there)}" in the GitHub Project. The move was undone: ${refusal}`;
        see(card, { pendingComments: [...store.getSpec(id)!.pendingComments, `**sync** (agent-mut agent): ${undone}`], dirty: true });
        store.log('sync', `${who} moved "${name}" to ${title(there)} in the GitHub Project; it was put back in ${title(card)}: ${refusal}`);
      } else {
        // A sync that cannot start the column's agent leaves the move for one that can: neither the card nor what was
        // seen changes, so the move is not used up.
        // A spec in conflict refuses a move by hand: the move waits, untouched, until a side is chosen.
        if (spec.theirs) {
          result.waiting.push(`"${name}" to ${title(there)} (the spec is in conflict with its issue)`);
          return;
        }
        if (!options.move && store.flow.columns.find((c) => c.id === there)!.agent) {
          result.waiting.push(`"${name}" to ${title(there)} (needs the running workspace or \`agent-mut act sync.run\`, which starts the column's agent)`);
          return;
        }
        store.log('sync', `${who} moved "${name}" to ${title(there)} in the GitHub Project`);
        if (options.move) options.move(id, there);
        else store.saveSpec({ ...spec, column: there, humanNeeded: undefined, humanQuestions: undefined, dirty: true, updatedAt: new Date().toISOString() });
        see(there);
        result.moved.push(id);
      }
      result.changed.push(id);
    });
  }

  // Items that are no spec keep the option of a column, and get the first column otherwise.
  const specIssues = new Set(specs.map((spec) => spec.issue));
  for (const item of items) {
    if ((item.issue !== undefined && specIssues.has(item.issue)) || columnOf(item.optionId) !== undefined) continue;
    await attempt(`item ${item.id}`, () => setStatus(item.id, store.flow.columns[0]!.id));
  }
  // The options that only kept values alive are dropped once no item uses them.
  if (extras.length > 0) {
    // Options and Statuses may have been written above, and are not listed.
    await attempt(
      'the old Status options',
      async () => {
        await alignOptions(store, github, number, await github.getProject(number), await github.listProjectItems(project.id));
      },
      { outcome: 'unknown' },
    );
  }
  return result;
}
