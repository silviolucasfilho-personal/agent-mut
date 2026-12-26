// Views in an issue: the saved screens and customizations are one issue labelled `agent-mut:views` (the lowest number),
// with one JSON block per view in its body. A sync merges them view by view against what was synced last, which is kept
// in `.agent-mut/views/synced.json`, as `block-merge.ts` does for fields: a change of one side is taken from that side,
// a deletion included. No view is lost to a conflict: an edit wins over a deletion, and a view edited on both sides
// takes GitHub's version, since there is no place to choose, after the local one is copied to `views/conflicts/`.
// Only an admin's edit of the issue is applied, so only an admin's workspace writes it. While the last edit is refused
// or cannot be checked, nothing is written on either side: it would overwrite views that were not read.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeJson, keepLocal } from '../core/local-paths.ts';
import type { Store } from '../core/store.ts';
import { VIEW_KEY, ViewStore, viewsDir } from '../core/views.ts';
import { sentence } from './failure.ts';
import type { GitHub, Issue } from './gh.ts';
import { currentStanding } from './roles.ts';
import { BODY_LIMIT } from './run-issue.ts';

export const VIEWS_LABEL = 'agent-mut:views';
const MARKER = '<!-- agent-mut:views -->';

/** Views by key (`screen/<id>`, `custom/<id>`), each as canonical JSON, so that two views compare as strings. */
export type Views = Map<string, string>;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** JSON with the keys of every object sorted: the order of the keys is no difference. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, held: unknown) => (isRecord(held) ? Object.fromEntries(Object.entries(held).sort(([a], [b]) => (a < b ? -1 : 1))) : held));

/** A view's canonical JSON as it is posted and compared with GitHub: with local paths replaced. */
function posted(content: string): string;
function posted(content: string | undefined): string | undefined;
function posted(content: string | undefined): string | undefined {
  return content === undefined ? undefined : encodeJson(JSON.parse(content) as unknown);
}

export function renderViewsBody(views: Views): string {
  const blocks = [...views.keys()].sort().map((key) => '```json\n' + `{"view":${JSON.stringify(key)},"content":${posted(views.get(key)!)}}` + '\n```');
  return [
    'This issue shares the **agent-mut views**: the saved screens and the customizations of the tabs.',
    'It is written by agent-mut, one JSON block per view.',
    '',
    MARKER,
    ...blocks.flatMap((block) => ['', block]),
  ].join('\n');
}

/**
 * The views of a body; undefined when it is not one agent-mut can read whole. A view that could not be read would
 * otherwise count as deleted.
 */
export function parseViewsBody(body: string): Views | undefined {
  if (!body.includes(MARKER)) return undefined;
  const blocks = [...body.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm)];
  // Lines as `\n` ends them: a stored string may hold other line separators.
  if (body.split('\n').filter((line) => line.startsWith('```')).length !== blocks.length * 2) return undefined;
  const views: Views = new Map();
  for (const block of blocks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block[1]!);
    } catch {
      return undefined;
    }
    if (!isRecord(parsed) || typeof parsed.view !== 'string' || !VIEW_KEY.test(parsed.view) || !isRecord(parsed.content) || views.has(parsed.view)) return undefined;
    views.set(parsed.view, canonical(parsed.content));
  }
  return views;
}

interface Synced {
  repo: string;
  issue?: number;
  views: Record<string, string>;
}

const syncedPath = (store: Store): string => join(viewsDir(store.dir), 'synced.json');

/** What both sides held after the last sync with this issue; nothing when it was another issue, or there was none. */
function readSynced(store: Store, repo: string, issue: number | undefined): Views {
  try {
    const synced = JSON.parse(readFileSync(syncedPath(store), 'utf8')) as Synced;
    if (issue !== undefined && synced.repo === repo && synced.issue === issue) return new Map(Object.entries(synced.views));
  } catch {
    // Never synced, or unreadable: nothing was seen.
  }
  return new Map();
}

function writeSynced(store: Store, repo: string, issue: number | undefined, views: Views): void {
  if (issue === undefined && views.size === 0) return;
  mkdirSync(viewsDir(store.dir), { recursive: true });
  const path = syncedPath(store);
  writeFileSync(`${path}.tmp`, JSON.stringify({ repo, issue, views: Object.fromEntries(views) } satisfies Synced) + '\n');
  renameSync(`${path}.tmp`, path);
}

const sameViews = (a: Views, b: Views): boolean => a.size === b.size && [...a].every(([key, value]) => posted(b.get(key)) === posted(value));

/**
 * The keys of the views that were added, changed or deleted here since GitHub last held them (of this repository).
 * Reads only; throws when a view file cannot be read.
 */
export function unsharedViews(store: Store, repo: string): string[] {
  const { views, unreadable } = new ViewStore(viewsDir(store.dir)).shared();
  if (unreadable.length > 0) throw new Error(`cannot read the view files ${unreadable.join(', ')}`);
  let base: Views = new Map();
  try {
    const synced = JSON.parse(readFileSync(syncedPath(store), 'utf8')) as Synced;
    if (synced.repo === repo) base = new Map(Object.entries(synced.views));
  } catch (error) {
    // Never synced: nothing is on GitHub.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const mine: Views = new Map([...views].map(([key, content]) => [key, canonical(content)]));
  return [...new Set([...mine.keys(), ...base.keys()])].filter((key) => posted(mine.get(key)) !== posted(base.get(key))).sort();
}

/** How Activity names a view: by its name and its key. */
function viewLabel(key: string, content: string): string {
  const { name } = JSON.parse(content) as { name?: unknown };
  const [kind, id] = key.split('/');
  if (kind === 'custom') return `the customization of ${id} (${key})`;
  return typeof name === 'string' && name.trim() ? `the screen "${name.trim().slice(0, 60)}" (${key})` : `the screen ${key}`;
}

/** The stores whose member was already told that local views are not shared. */
const told = new WeakSet<Store>();

export interface ViewsSync {
  pulled: number;
  pushed: number;
  /** Why the views were not, or not all, synced. */
  problems: string[];
}

/** Brings the local views and the views issue in step. `refusal` says why the last edit of the issue is not an admin's. */
export async function syncViews(store: Store, github: GitHub, refusal: (issue: Issue) => Promise<string | undefined>): Promise<ViewsSync> {
  const report: ViewsSync = { pulled: 0, pushed: 0, problems: [] };
  const failed = (problem: string): ViewsSync => ({ ...report, problems: [...report.problems, problem] });
  const remote = (await github.listIssues(VIEWS_LABEL, 'open')).sort((a, b) => a.number - b.number)[0];
  let theirs: Views = new Map();
  if (remote) {
    const parsed = parseViewsBody(remote.body);
    if (!parsed) return failed(`The views in issue #${remote.number} could not be read, so none was synced.`);
    theirs = parsed;
  }
  const base = readSynced(store, github.repo, remote?.number);
  if (remote && !sameViews(theirs, base)) {
    const why = await refusal(remote);
    if (why !== undefined) {
      return failed(`The views in issue #${remote.number} were not synced: ${sentence(why)} No view was changed here or on GitHub. An admin can get past this by editing or re-saving the issue on GitHub.`);
    }
  }

  // Read after the calls above, and written before the next one, so that no local change is lost in between.
  const local = new ViewStore(viewsDir(store.dir));
  const { views, unreadable } = local.shared();
  const mine: Views = new Map([...views].map(([key, content]) => [key, canonical(content)]));
  const merged: Views = new Map();
  const seen: Views = new Map();
  for (const key of new Set([...mine.keys(), ...theirs.keys(), ...base.keys(), ...unreadable])) {
    const [here, there, before] = [mine.get(key), theirs.get(key), base.get(key)];
    // A file that cannot be read is neither a deletion nor a change: it stays as it is, and so does GitHub's view.
    if (unreadable.includes(key)) {
      const [, kind, id] = VIEW_KEY.exec(key)!;
      report.problems.push(`The view file .agent-mut/views/${kind === 'screen' ? 'screens' : 'custom'}/${id}.json cannot be read, so it was not synced. Repair or delete it.`);
      if (there !== undefined) merged.set(key, there);
      if (before !== undefined) seen.set(key, before);
      continue;
    }
    // Compared as posted; the values kept are the ones each side holds, so that a local view keeps its full paths.
    const [mineSent, theirsSent, seenSent] = [posted(here), posted(there), posted(before)];
    const conflict = mineSent !== theirsSent && mineSent !== seenSent && theirsSent !== seenSent;
    let value = mineSent === theirsSent || theirsSent === seenSent ? here : there;
    // Changed on one side and deleted on the other: the change wins.
    const keptHere = conflict && there === undefined;
    if (keptHere) {
      value = here;
      store.log('views', `${viewLabel(key, here!)} was deleted on GitHub and changed here: the change wins, so it is kept and goes back to the issue`);
    } else if (conflict && here === undefined) {
      store.log('views', `${viewLabel(key, there!)} was deleted here and changed on GitHub: the change wins, so it is kept`);
    } else if (conflict) {
      const copy = local.keepConflict(key, JSON.parse(here!) as unknown);
      store.log('views', `${viewLabel(key, here!)} was changed here and on GitHub: GitHub's version replaced the local one, which is kept in ${copy}`);
    }
    // What GitHub changed is taken; what it holds only replaced stays as it is here.
    if (value !== here && value !== undefined && here !== undefined) value = canonical(keepLocal(JSON.parse(here), JSON.parse(value)));
    if (value !== here) {
      local.putShared(key, value === undefined ? undefined : (JSON.parse(value) as unknown));
      report.pulled++;
    }
    if (value !== undefined) merged.set(key, value);
    // A local change that GitHub does not hold yet stays a change. One that won over a deletion is then new here,
    // so that the conflict is said once, also when the issue is not written.
    const agreed = posted(value) === theirsSent || keptHere ? there : before;
    if (agreed !== undefined) seen.set(key, agreed);
  }
  writeSynced(store, github.repo, remote?.number, seen);
  if (report.pulled > 0) store.viewsChanged();

  if (sameViews(merged, theirs)) return report;
  if ((await currentStanding(github)).role !== 'admin') {
    if (!told.has(store)) store.log('views', 'saved screens and customizations changed here are not shared: only an admin can change the views on GitHub');
    told.add(store);
    return report;
  }
  const body = renderViewsBody(merged);
  if (body.length > BODY_LIMIT) {
    return failed(`The views were not shared: they take ${body.length} characters and an issue holds ${BODY_LIMIT}. They stay on this machine; delete or shrink a saved screen or a customization.`);
  }
  let issue = remote?.number;
  if (issue === undefined) {
    await github.ensureLabels([{ name: VIEWS_LABEL, color: '5319e7', description: 'Saved screens and customizations of agent-mut' }]);
    issue = (await github.createIssue({ title: 'agent-mut views', body, labels: [VIEWS_LABEL] })).number;
  } else {
    await github.editIssue(issue, { body });
  }
  // What was pushed is now seen; the entry of an unreadable file stays as it was.
  const synced: Views = new Map(merged);
  for (const key of unreadable) {
    if (base.has(key)) synced.set(key, base.get(key)!);
    else synced.delete(key);
  }
  writeSynced(store, github.repo, issue, synced);
  report.pushed++;
  return report;
}
