// Views in an issue: the saved screens and customizations are one issue labelled `agent-mut:views` (the lowest number),
// with one JSON block per view in its body. A sync merges them view by view against what was synced last, which is kept
// in `.agent-mut/views/synced.json`, as `block-merge.ts` does for fields: a change of one side is taken from that side,
// a deletion included. A view changed on both sides takes GitHub's version, since there is no place to choose.
// Only an admin's edit of the issue is applied, so only an admin's workspace writes it.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../core/store.ts';
import { VIEW_KEY, ViewStore, viewsDir } from '../core/views.ts';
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

export function renderViewsBody(views: Views): string {
  const blocks = [...views.keys()].sort().map((key) => '```json\n' + `{"view":${JSON.stringify(key)},"content":${views.get(key)!}}` + '\n```');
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

const sameViews = (a: Views, b: Views): boolean => a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);

/** The stores whose member was already told that local views are not shared. */
const told = new WeakSet<Store>();

export interface ViewsSync {
  pulled: number;
  pushed: number;
  /** Why the views were not, or not all, synced. */
  problem?: string;
}

/** Brings the local views and the views issue in step. `trusted` says whether an admin made the last edit of the issue. */
export async function syncViews(store: Store, github: GitHub, trusted: (issue: Issue) => Promise<boolean>): Promise<ViewsSync> {
  const report: ViewsSync = { pulled: 0, pushed: 0 };
  const remote = (await github.listIssues(VIEWS_LABEL, 'open')).sort((a, b) => a.number - b.number)[0];
  let theirs: Views = new Map();
  if (remote) {
    const parsed = parseViewsBody(remote.body);
    if (!parsed) return { ...report, problem: `The views in issue #${remote.number} could not be read, so none was synced.` };
    theirs = parsed;
  }
  const base = readSynced(store, github.repo, remote?.number);
  // A refused edit counts as no edit: what was synced last stands in for it.
  if (remote && !sameViews(theirs, base) && !(await trusted(remote))) theirs = new Map(base);

  // Read after the calls above, and written before the next one, so that no local change is lost in between.
  const local = new ViewStore(viewsDir(store.dir));
  const { views, unreadable } = local.shared();
  const mine: Views = new Map([...views].map(([key, content]) => [key, canonical(content)]));
  // A file that cannot be read is neither a deletion nor a change.
  for (const key of unreadable) if (base.has(key)) mine.set(key, base.get(key)!);

  const merged: Views = new Map();
  const seen: Views = new Map();
  for (const key of new Set([...mine.keys(), ...theirs.keys(), ...base.keys()])) {
    const [here, there, before] = [mine.get(key), theirs.get(key), base.get(key)];
    const value = here === there || there === before ? here : there;
    if (here !== there && here !== before && there !== before) {
      store.log('views', `the view ${key} was changed here and on GitHub: GitHub's version replaced the local one`);
    }
    if (value !== here) {
      local.putShared(key, value === undefined ? undefined : (JSON.parse(value) as unknown));
      report.pulled++;
    }
    if (value !== undefined) merged.set(key, value);
    // A local change that GitHub does not hold yet stays a change.
    const agreed = value === there ? value : before;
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
    return { ...report, problem: `The views were not shared: they take ${body.length} characters and an issue holds ${BODY_LIMIT}. They stay on this machine; delete or shrink a saved screen or a customization.` };
  }
  let issue = remote?.number;
  if (issue === undefined) {
    await github.ensureLabels([{ name: VIEWS_LABEL, color: '5319e7', description: 'Saved screens and customizations of agent-mut' }]);
    issue = (await github.createIssue({ title: 'agent-mut views', body, labels: [VIEWS_LABEL] })).number;
  } else {
    await github.editIssue(issue, { body });
  }
  writeSynced(store, github.repo, issue, merged);
  report.pushed++;
  return report;
}
