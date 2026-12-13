// Iterations: work done in the project outside the board. Each one is a plain issue
// labelled `iteration`, opened when the work starts and closed, with its commits, when it ends.

import { run } from '../github/gh.ts';
import type { GitHub } from '../github/gh.ts';
import { ITERATION_LABEL } from './flow.ts';
import type { Store } from './store.ts';

/** What the iteration needs from git. Every method is undefined/empty when git cannot tell. */
export interface Git {
  branch(): Promise<string>;
  /** The full hash of HEAD; undefined in a repository without commits. */
  head(): Promise<string | undefined>;
  /** The commits in `<since>..HEAD` (short hash and subject, newest first) and the files they changed; undefined when the range cannot be read. */
  since(commit: string): Promise<{ commits: string[]; files: number } | undefined>;
}

export function gitIn(cwd: string): Git {
  const git = async (args: string[]): Promise<string | undefined> => {
    try {
      const result = await run('git', args, { cwd, timeoutMs: 30_000 });
      return result.code === 0 ? result.stdout.trim() : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    branch: async () => (await git(['rev-parse', '--abbrev-ref', 'HEAD'])) || 'unknown',
    head: async () => (await git(['rev-parse', 'HEAD'])) || undefined,
    since: async (commit) => {
      const log = await git(['log', '--format=%h %s', `${commit}..HEAD`]);
      const stat = await git(['diff', '--shortstat', `${commit}..HEAD`]);
      if (log === undefined || stat === undefined) return undefined;
      return { commits: log.split('\n').filter(Boolean), files: Number(/(\d+) files? changed/.exec(stat)?.[1] ?? 0) };
    },
  };
}

export interface IterationResult {
  ok: boolean;
  message: string;
}

const LOG_AGENT = 'iteration';

export async function startIteration(store: Store, github: GitHub | undefined, title: string, git: Git = gitIn(store.projectDir)): Promise<IterationResult> {
  const open = store.iteration;
  if (open) {
    const where = open.issue === undefined ? 'logged only' : `issue #${open.issue}`;
    return { ok: false, message: `An iteration is already open: "${open.title}" (${where}, started ${open.startedAt}). End it with \`agent-mut iteration end\` first.` };
  }
  const startedAt = new Date().toISOString();
  const branch = await git.branch();
  const commit = (await git.head()) ?? '';
  const body = [`Started: ${startedAt}`, `Branch: ${branch}`, `Commit: ${commit || 'none yet'}`, '', '_Opened by `agent-mut iteration start`; work done outside the board._'].join('\n');

  let created: { number: number; url: string } | undefined;
  if (github) {
    await github.ensureLabels([{ name: ITERATION_LABEL, color: 'fbca04', description: 'Work done outside the board, tracked by agent-mut iteration' }]);
    // The state is stored only after the issue exists.
    created = await github.createIssue({ title, body, labels: [ITERATION_LABEL] });
  }
  store.setIteration({ title, startedAt, commit, branch, issue: created?.number, url: created?.url });
  store.log(LOG_AGENT, `Started iteration "${title}" on ${branch}${created ? ` (issue #${created.number})` : ''}`);
  return {
    ok: true,
    message: created
      ? `Started iteration "${title}": issue #${created.number} ${created.url}`
      : `Started iteration "${title}". There is no GitHub repository, so it is in the activity log only.`,
  };
}

export async function endIteration(store: Store, github: GitHub | undefined, outcome: string | undefined, git: Git = gitIn(store.projectDir)): Promise<IterationResult> {
  const open = store.iteration;
  if (!open) return { ok: false, message: 'No iteration is open. Start one with `agent-mut iteration start <title>`.' };

  const since = open.commit ? await git.since(open.commit) : undefined;
  const endedAt = new Date().toISOString();
  let commits: string;
  let summary: string;
  if (!open.commit) {
    commits = 'Commits unavailable: the repository had no commit when the iteration started.';
    summary = 'commits unavailable';
  } else if (!since) {
    commits = `Commits unavailable: ${open.commit.slice(0, 7)}..HEAD could not be read (rebased or amended?).`;
    summary = 'commits unavailable';
  } else if (since.commits.length === 0) {
    commits = 'No commits.';
    summary = 'no commits';
  } else {
    commits = [`${since.commits.length} commit${since.commits.length === 1 ? '' : 's'}, ${since.files} file${since.files === 1 ? '' : 's'} changed:`, '', ...since.commits.map((line) => `- ${line}`)].join('\n');
    summary = `${since.commits.length} commit${since.commits.length === 1 ? '' : 's'}, ${since.files} file${since.files === 1 ? '' : 's'} changed`;
  }
  const text = outcome?.trim() || 'No outcome given.';

  if (github && open.issue !== undefined) {
    const body = [
      `Started: ${open.startedAt}`,
      `Branch: ${open.branch}`,
      `Commit: ${open.commit || 'none yet'}`,
      `Ended: ${endedAt}`,
      '',
      '## Outcome',
      text,
      '',
      '## Commits',
      commits,
    ].join('\n');
    // Closing an issue that was already closed by hand is harmless.
    await github.editIssue(open.issue, { body });
    await github.setState(open.issue, 'closed');
  }
  store.setIteration(undefined);
  store.log(LOG_AGENT, `Ended iteration "${open.title}": ${summary}. ${text}`);
  const where = open.issue === undefined ? 'logged only, there is no GitHub issue' : `issue #${open.issue} closed`;
  return { ok: true, message: `Ended iteration "${open.title}" (${summary}; ${where}).` };
}

export function iterationStatus(store: Store): string {
  const open = store.iteration;
  if (!open) return 'No iteration is open.';
  const where = open.issue === undefined ? 'logged only, no GitHub issue' : `issue #${open.issue}${open.url ? ` ${open.url}` : ''}`;
  return `Open iteration: "${open.title}" (${where}), started ${open.startedAt} on ${open.branch}.`;
}
