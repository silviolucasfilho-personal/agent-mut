// Tasks split from a spec: sub-issues of it, or lines of a task list in its text when GitHub has no sub-issues. A task's
// key is `<spec>/<batch>/<position>`. A batch is there once its commit comment is on the spec; the states of its tasks
// are comments there too. Nothing here reads a cache: every read is from GitHub.

import { createHash } from 'node:crypto';
import { PlainRefusal, UnsettledRefusal } from '../core/refusal.ts';
import { GitHubNotFoundError } from '../github/gh.ts';
import type { GitHub, IssueComment } from '../github/gh.ts';
import { joinDamagedBody, joinIssueBody, splitIssueBody } from '../github/spec-block.ts';
import { TASK_LABEL, encodeComment, markersOf, parseComment } from './marker.ts';
import type { Marker } from './marker.ts';

export type TaskState = 'open' | 'claimed' | 'done' | 'failed';

export const TASK_KEY = /^([1-9]\d*)\/([\w.-]+)\/([1-9]\d*)$/;
const REQUEST_ID = /^[\w.-]{1,60}$/;
const MAX_TITLE = 256;
const HEADING = '## Split tasks';
const LINE = /^- \[[ xX]\] (.*) <!-- agent-mut:task (\S+) ([0-9a-f]{16}) -->\r?$/gm;

type Marked = Array<{ comment: IssueComment; marker: Marker }>;

/** A batch with a commit comment. */
export interface Split {
  batch: string;
  /** The peer that split, and its agent name: a finished task is a message to it. */
  from: string;
  agent?: string;
  /** `issue` is that of the sub-issue; a task of a task list has none. */
  tasks: Array<{ key: string; issue?: number }>;
}

export interface SplitTask {
  id: string;
  title: string;
  issue?: number;
}

export interface SplitContext {
  github: GitHub;
  isWriter: (login: string) => Promise<boolean>;
  from: string;
  agent: string | undefined;
}

/** The committed batches in the markers of a spec's comments, the oldest first. */
export function committedSplits(markers: Marked): Split[] {
  const found = new Map<string, { split: Split; hash: string; issues: Map<string, number | undefined> }>();
  for (const { marker } of [...markers].sort((a, b) => a.comment.id - b.comment.id)) {
    if (marker.type !== 'split' || marker.ended || !Array.isArray(marker.tasks)) continue;
    let known = found.get(marker.id);
    if (!known) {
      const split: Split = { batch: marker.id, from: String(marker.from), ...(typeof marker.agent === 'string' ? { agent: marker.agent } : {}), tasks: [] };
      found.set(marker.id, (known = { split, hash: String(marker.hash), issues: new Map() }));
    }
    if (known.hash !== marker.hash) continue;
    // Two splits at the same moment both commit: the lowest issue of a task counts.
    for (const entry of marker.tasks) {
      const [key, number] = entry.split(' ') as [string, string | undefined];
      const before = known.issues.get(key);
      const issue = number === undefined ? before : Math.min(Number(number), before ?? Infinity);
      known.issues.set(key, issue);
    }
  }
  return [...found.values()].map(({ split, issues }) => ({ ...split, tasks: [...issues].map(([key, issue]) => ({ key, ...(issue === undefined ? {} : { issue }) })) }));
}

/** The task lines of a spec's text, by key; the first line of a key counts. */
export function taskLines(body: string): Map<string, { title: string; hash: string }> {
  const lines = new Map<string, { title: string; hash: string }>();
  for (const [, title, key, hash] of body.matchAll(LINE)) if (!lines.has(key!)) lines.set(key!, { title: title!, hash: hash! });
  return lines;
}

/** The issue body with `lines` at the end of its task list; the hidden block stays at the end. */
function addLines(body: string, lines: string[]): string {
  const { text, block } = splitIssueBody(body);
  const all = text.replace(/\n+$/, '').split('\n');
  const at = all.indexOf(HEADING);
  if (at < 0) {
    all.splice(0, all.length, ...(text.trim() ? [...all, ''] : []), HEADING, ...lines);
  } else {
    let end = at + 1;
    while (end < all.length && !all[end]!.startsWith('## ')) end++;
    while (all[end - 1] === '') end--;
    all.splice(end, 0, ...lines);
  }
  const next = all.join('\n');
  if (block.state === 'valid') return joinIssueBody(next, block.fields, true);
  return block.state === 'damaged' ? joinDamagedBody(next, block.raw) : next;
}

/** The task issues of all specs that somebody with write access made, by key: the lowest number of each. */
export async function taskIssues({ github, isWriter }: Pick<SplitContext, 'github' | 'isWriter'>): Promise<Map<string, { number: number; title: string; hash: string }>> {
  const found = new Map<string, { number: number; title: string; hash: string }>();
  for (const issue of await github.listLabelled(TASK_LABEL)) {
    const marker = parseComment(issue.body)?.marker;
    if (marker?.type !== 'task-issue' || !(await isWriter(issue.author))) continue;
    if ((found.get(marker.id)?.number ?? Infinity) > issue.number) found.set(marker.id, { number: issue.number, title: issue.title, hash: String(marker.hash) });
  }
  return found;
}

/**
 * Splits `titles` off a spec. A run that was interrupted is finished by running it again: what it made is found by key,
 * and only what is missing is written. The commit comment is written last.
 */
export async function splitTasks(context: SplitContext, issue: number, titles: string[], requestId?: string): Promise<{ batch: string; tasks: SplitTask[] }> {
  const { github, isWriter, from, agent } = context;
  const list = titles.map((title) => title.trim());
  if (list.length === 0) throw new PlainRefusal('Name at least one task.');
  for (const title of list) {
    if (!title || title.length > MAX_TITLE || /[\r\n]|<!--|-->/.test(title)) throw new PlainRefusal(`A task is one line of 1 to ${MAX_TITLE} characters without "<!--" or "-->".`);
  }
  if (requestId !== undefined && !REQUEST_ID.test(requestId)) throw new PlainRefusal('request_id is at most 60 letters, digits, "_", "." or "-".');
  const hash = createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 16);
  const batch = requestId === undefined ? `h-${hash}` : `r-${requestId}`;
  const keys = list.map((_title, at) => `${issue}/${batch}/${at + 1}`);
  const prefix = `${issue}/${batch}/`;

  const body = (await github.getIssue(issue)).body;
  const markers = await markersOf((await github.readComments({ issue })).comments, isWriter);
  const made = await taskIssues(context);
  const lines = taskLines(body);
  // `Refused` is `UnsettledRefusal` once the tasks may have been written.
  const refuseOtherList = (hashes: unknown[], Refused: typeof PlainRefusal = UnsettledRefusal): void => {
    if (hashes.some((other) => other !== hash)) throw new Refused(`request_id "${requestId}" was used on #${issue} for another list of tasks; pass a new one.`);
  };
  const commitHashes = (from: Marked): unknown[] => from.filter(({ marker }) => marker.type === 'split' && marker.id === batch).map(({ marker }) => marker.hash);
  refuseOtherList([...commitHashes(markers), ...[...made, ...lines].filter(([key]) => key.startsWith(prefix)).map(([, task]) => task.hash)], PlainRefusal);

  const committed = committedSplits(markers).find((split) => split.batch === batch);
  const result = (numbers: Map<string, number | undefined>) => ({
    batch,
    tasks: list.map((title, at): SplitTask => ({ id: keys[at]!, title, ...(numbers.get(keys[at]!) === undefined ? {} : { issue: numbers.get(keys[at]!) }) })),
  });
  if (committed) return result(new Map(committed.tasks.map((task): [string, number | undefined] => [task.key, task.issue])));

  // A batch keeps the form it was started in. Without a trace of it, only a 404 of the probe chooses the task list.
  let linked: Set<number> | undefined;
  if (keys.some((key) => made.has(key))) linked = new Set(await github.listSubIssues(issue));
  else if (!keys.some((key) => lines.has(key))) {
    try {
      linked = new Set(await github.listSubIssues(issue));
    } catch (error) {
      if (!(error instanceof GitHubNotFoundError)) throw error;
    }
  }

  const sender = agent ?? from;
  const numbers = new Map<string, number | undefined>(keys.map((key) => [key, made.get(key)?.number]));
  if (linked) {
    const missing = keys.flatMap((key, at) => (made.has(key) ? [] : [{ key, title: list[at]! }]));
    if (missing.length > 0) {
      await github.ensureLabels([{ name: TASK_LABEL, color: 'c5def5', description: 'A task of a spec, made by agent-mut' }]);
      for (const { key, title } of missing) {
        const text = encodeComment(sender, `task of #${issue}`, { v: 1, type: 'task-issue', id: key, hash });
        numbers.set(key, (await github.createIssue({ title, body: text, labels: [TASK_LABEL] })).number);
      }
      // Another split at the same moment may have made some too: the lowest issue number counts.
      // It may have had another list: its issue is not taken for one of these.
      for (const [key, task] of await taskIssues(context)) {
        if (!numbers.has(key)) continue;
        refuseOtherList([task.hash]);
        if (task.number < numbers.get(key)!) numbers.set(key, task.number);
      }
    }
    for (const key of keys) if (!linked.has(numbers.get(key)!)) await github.addSubIssue(issue, numbers.get(key)!);
  } else if (keys.some((key) => !lines.has(key))) {
    const added = keys.flatMap((key, at) => (lines.has(key) ? [] : [`- [ ] ${list[at]} <!-- agent-mut:task ${key} ${hash} -->`]));
    await github.editIssue(issue, { body: addLines(body, added) });
    // Somebody may have edited the text at the same moment.
    const written = taskLines((await github.getIssue(issue)).body);
    refuseOtherList(keys.flatMap((key) => written.get(key)?.hash ?? []));
    if (keys.some((key) => !written.has(key))) throw new UnsettledRefusal(`The text of #${issue} changed while the tasks were written; run the split again.`);
  }

  // A split of another list may have committed meanwhile, and its lines been written over.
  refuseOtherList(commitHashes(await markersOf((await github.readComments({ issue })).comments, isWriter)));

  const marker: Marker = {
    v: 1,
    type: 'split',
    id: batch,
    hash,
    from,
    ...(agent ? { agent } : {}),
    tasks: keys.map((key) => (linked ? `${key} ${numbers.get(key)}` : key)),
  };
  await github.createComment(issue, encodeComment(sender, `split #${issue} into ${list.length} task${list.length === 1 ? '' : 's'}`, marker, list.map((title, at) => `- \`${keys[at]}\` ${title}`).join('\n')));
  return result(linked ? numbers : new Map());
}
