// GitHub access through the local `gh` CLI, so agent-mut needs no token of its own.

import { spawn } from 'node:child_process';
import { useProjectPaths } from '../core/local-paths.ts';
import { PlainRefusal } from '../core/refusal.ts';
import { withoutLocalPaths } from './pathless.ts';

/** A comment or review on an issue or pull request, with its link. */
export interface PostedComment {
  url: string;
  body: string;
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: 'open' | 'closed';
  /** Why a closed issue was closed: `completed` or `not_planned`. */
  stateReason?: string;
  updatedAt: string;
  url: string;
  /** The logins the issue is assigned to. */
  assignees: string[];
}

export type AuthoredIssue = Issue & { author: string };

/** Who holds an issue, and when the issue last showed life. */
export interface Assignments {
  /** The current assignees, each with the time of the assignment (ISO). */
  assignees: Array<{ login: string; assignedAt: string }>;
  /** The time of the latest event of the issue that is not an assignment (a comment, an edit, a label ...); undefined when there is none. */
  lastActivity?: string;
}

/** A comment of an issue, as GitHub returns it. */
export interface IssueComment {
  id: number;
  author: string;
  /** GitHub says the author is a bot account. */
  bot: boolean;
  body: string;
  createdAt: string;
  updatedAt: string;
}

/** A comment with the issue it is on. */
export type RepoComment = IssueComment & { issue: number };

export interface CommentQuery {
  /** Only this issue's comments; left out, those of every issue of the repository. */
  issue?: number;
  /** Only comments created or edited at or after this time (ISO). */
  since?: string;
  /** The `etag` of an earlier read of the same query: unchanged comments are then not sent again. */
  etag?: string;
}

export interface CommentRead {
  /** Empty when `notModified`. */
  comments: RepoComment[];
  notModified: boolean;
  /** For the next read of the same query; undefined when the answer had several pages. */
  etag?: string;
  /** The time of GitHub at the answer (ISO). */
  now: string;
}

/** GitHub could not be reached. */
export class GitHubUnreachableError extends Error {}
export class GitHubRateLimitError extends Error {}
/** HTTP 404: it is not there, or the repository does not have the feature. */
export class GitHubNotFoundError extends Error {}

/** Whether the error is a failure of GitHub: of a `gh` call, or of a git command that talks to the remote. */
export function isGitHubError(error: unknown): boolean {
  if (error instanceof GitHubUnreachableError || error instanceof GitHubRateLimitError || error instanceof GitHubNotFoundError) return true;
  return error instanceof Error && /^(gh( [\w-]+)* (failed: |was stopped \()|spawn gh |git (push|fetch|ls-remote) failed: )/.test(error.message);
}

/** The error of a failed `gh` call, told apart by what gh printed. */
export function ghError(what: string, stderr: string, code: number): Error {
  const message = `${what} failed: ${stderr.trim() || `exit ${code}`}`;
  if (/rate limit|HTTP 429/i.test(stderr)) return new GitHubRateLimitError(`GitHub's rate limit is reached, try again later (${message})`);
  if (/HTTP 404/.test(stderr)) return new GitHubNotFoundError(message);
  // Something that does not exist ("Could not resolve to a Repository …") is no network failure, whatever its name is.
  if (/could not resolve to an? /i.test(stderr)) return new Error(message);
  if (/error connecting|could not resolve host|dial tcp|connection (refused|reset)|i\/o timeout|handshake timeout|timeout exceeded|network is unreachable|no route to host|HTTP 5\d\d/i.test(stderr)) {
    return new GitHubUnreachableError(`GitHub could not be reached (${message})`);
  }
  return new Error(message);
}

/** The output of `gh api -i`: the status line, the headers (names in lower case) and the body. */
export function parseResponse(out: string): { status: number; headers: Map<string, string>; body: string } {
  const gap = /\r?\n\r?\n/.exec(out);
  const [first = '', ...lines] = (gap ? out.slice(0, gap.index) : out).split(/\r?\n/);
  const headers = new Map(lines.map((line): [string, string] => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]));
  return { status: Number(/^HTTP\/\S+ (\d{3})/.exec(first)?.[1] ?? 0), headers, body: gap ? out.slice(gap.index + gap[0].length) : '' };
}

export interface Label {
  name: string;
  color: string;
  description: string;
}

export interface PullRequest {
  number: number;
  url: string;
  title: string;
  body: string;
  head: string;
  base: string;
  /** The commit at the tip of `head`. */
  headOid: string;
  draft: boolean;
  /** The head branch lives in another repository (a fork). */
  fork: boolean;
}

export interface PullRequestStatus {
  headOid: string;
  /** Whether GitHub can merge it without conflicts. */
  mergeable: boolean;
  /** `none` when the repository runs no checks on it. */
  checks: 'passing' | 'failing' | 'pending' | 'none';
}

/** An option of a single-select field of a project; one without an id is new. */
export interface StatusOption {
  id?: string;
  name: string;
  color: string;
  description: string;
}

/** A GitHub Project (v2) and its Status field. */
export interface Project {
  id: string;
  title: string;
  status: { id: string; options: Array<StatusOption & { id: string }> };
}

/** A field of a project; `options` is absent when it is not a single-select field. */
export interface ProjectField {
  id: string;
  options?: Array<StatusOption & { id: string }>;
}

export interface ProjectItem {
  id: string;
  /** The issue of this repository behind the item; absent for drafts, pull requests and other repositories. */
  issue?: number;
  /** The option of its Status; absent when it has none. */
  optionId?: string;
  /** Who set that Status, when GitHub says. */
  setBy?: string;
  /** The option of its "Human needed"; absent when it has none. */
  humanNeededOptionId?: string;
}

/** Whether a failure of `gh` says that the token lacks the `project` scope. */
export function lacksProjectScope(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /INSUFFICIENT_SCOPES|\b(?:read:)?project['"\]]*\s+scope|scopes?\b[^\n]*['"[](?:read:)?project['"\]]/i.test(text);
}

/** The scopes of a classic token, from the headers of an answer; undefined when the answer names none (a fine-grained token). */
export function scopesOf(answer: string): string[] | undefined {
  const line = /^x-oauth-scopes:(.*)$/im.exec(answer)?.[1];
  return line === undefined ? undefined : line.split(',').map((scope) => scope.trim()).filter(Boolean);
}

/** The nodes of every page of a GraphQL connection. */
export async function allPages<T>(page: (cursor: string | null) => Promise<{ nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }>): Promise<T[]> {
  const nodes: T[] = [];
  let cursor: string | null = null;
  do {
    const next = await page(cursor);
    nodes.push(...next.nodes);
    cursor = next.pageInfo.hasNextPage ? next.pageInfo.endCursor : null;
  } while (cursor !== null);
  return nodes;
}

/** An item of the `items` connection of a project, as GraphQL returns it. */
export function parseProjectItem(node: Record<string, any>, repo: string): ProjectItem {
  const content = node.content;
  const here = String(content?.repository?.nameWithOwner ?? '').toLowerCase() === repo.toLowerCase();
  const status = node.fieldValueByName;
  return {
    id: String(node.id),
    ...(here && typeof content.number === 'number' ? { issue: content.number as number } : {}),
    ...(status?.optionId ? { optionId: String(status.optionId) } : {}),
    ...(status?.creator?.login ? { setBy: String(status.creator.login) } : {}),
    ...(node.humanNeeded?.optionId ? { humanNeededOptionId: String(node.humanNeeded.optionId) } : {}),
  };
}

export interface GitHub {
  readonly repo: string;
  /** Fails when the token cannot see projects at all; with `write`, also when it can only read them (`read:project`). */
  projectAccess(write?: boolean): Promise<void>;
  /** Creates a project of the repository's owner and returns its number. */
  createProject(title: string): Promise<number>;
  /** The project with this number of the repository's owner. */
  getProject(number: number): Promise<Project>;
  /** Links the project to the repository. */
  linkProject(number: number): Promise<void>;
  /** Replaces the whole list of options: one sent without its id is new, and items of one left out lose their value. */
  setFieldOptions(fieldId: string, options: StatusOption[]): Promise<Array<StatusOption & { id: string }>>;
  /** The field of the project with exactly this name; undefined when there is none. */
  getProjectField(projectId: string, name: string): Promise<ProjectField | undefined>;
  /** Creates a single-select field with these options. */
  createSelectField(projectId: string, name: string, options: StatusOption[]): Promise<ProjectField>;
  /** Every item of the project, across all pages. */
  listProjectItems(projectId: string): Promise<ProjectItem[]>;
  /** Adds the issue to the project and returns the item's id; the item it has already, if it has one. */
  addProjectItem(projectId: string, issue: number): Promise<string>;
  /** Sets the value of an item in a single-select field (the Status is one). */
  setItemOption(projectId: string, itemId: string, fieldId: string, optionId: string): Promise<void>;
  /** Empties the value of an item in a field. */
  clearItemValue(projectId: string, itemId: string, fieldId: string): Promise<void>;
  listIssues(label: string, state: 'open' | 'all'): Promise<Issue[]>;
  /** Every issue with the label, open or closed, with its author. A plain list, not a search, so a new issue is in it. */
  listLabelled(label: string): Promise<AuthoredIssue[]>;
  /** Creates an issue; the answer holds the title and body as GitHub stored them. */
  createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string; title: string; body: string }>;
  /** Edits an issue; with a title or body, returns both as GitHub stored them. */
  editIssue(number: number, input: { title?: string; body?: string; addLabels?: string[]; removeLabels?: string[] }): Promise<{ title: string; body: string } | undefined>;
  /** One issue as it is now. */
  getIssue(number: number): Promise<Issue>;
  /** Closes or reopens an issue; `notPlanned` closes it as "not planned" instead of completed. */
  setState(number: number, state: 'open' | 'closed', options?: { notPlanned?: boolean }): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  /** The assignees of an issue with the time of each assignment, and the time of its last activity. */
  assignments(number: number): Promise<Assignments>;
  assign(number: number, login: string): Promise<void>;
  unassign(number: number, login: string): Promise<void>;
  /** Every comment of an issue, oldest first, across all pages. */
  listComments(number: number): Promise<IssueComment[]>;
  /** Posts a comment and returns it as stored. */
  createComment(number: number, body: string): Promise<IssueComment>;
  editComment(id: number, body: string): Promise<IssueComment>;
  /** Comments of one issue or of the whole repository, across all pages, as a conditional request. */
  readComments(query: CommentQuery): Promise<CommentRead>;
  /** Every comment, review and review line comment of every issue and pull request, open or closed. Reads only. */
  listPostedComments(): Promise<PostedComment[]>;
  /** The numbers of an issue's sub-issues; `GitHubNotFoundError` when sub-issues are not available. */
  listSubIssues(number: number): Promise<number[]>;
  addSubIssue(parent: number, child: number): Promise<void>;
  ensureLabels(labels: Label[]): Promise<void>;
  defaultBranch(): Promise<string>;
  /** Opens a pull request, or returns the open one that already exists for `head`. */
  createPullRequest(input: { head: string; base: string; title: string; body: string }): Promise<{ url: string }>;
  /** Open pull requests whose description says they close the issue ("Closes #12"). */
  pullRequestsClosing(issue: number): Promise<PullRequest[]>;
  commentPullRequest(number: number, body: string): Promise<void>;
  /** Creates a label with GitHub's default color and no description; fails with "already exists" when there is one. */
  createLabel(name: string): Promise<void>;
  /** Adds a label to a pull request; one it already has stays as it is. */
  addPullRequestLabel(number: number, label: string): Promise<void>;
  /** Removes a label from a pull request; a label it does not have, or that the repository does not have, is no error. */
  removePullRequestLabel(number: number, label: string): Promise<void>;
  /** Whether a pull request is open, merged or closed without a merge. */
  pullRequestState(number: number): Promise<'open' | 'merged' | 'closed'>;
  pullRequestStatus(number: number): Promise<PullRequestStatus>;
  /**
   * Merges with a merge commit, only if the head is still `headOid`. Open pull requests
   * that were stacked on its branch are then pointed at its base; their numbers are
   * returned. The branch is kept: deleting it would close those pull requests.
   */
  mergePullRequest(pullRequest: Pick<PullRequest, 'number' | 'head' | 'base'>, headOid: string): Promise<number[]>;
  /** The scopes of the token; undefined when GitHub does not name them (fine-grained and app tokens). */
  tokenScopes(signal?: AbortSignal): Promise<string[] | undefined>;
  /** The login of the signed-in user. */
  currentLogin(): Promise<string>;
  /** A login's permission on the repository: `admin`, `maintain`, `write`, `triage` or `read`. */
  permissionOf(login: string): Promise<string>;
  /** Who last edited the text of an issue; the author when it was never edited. Undefined when GitHub does not say. */
  lastEditor(number: number): Promise<string | undefined>;
  /** The logins of the collaborators with `admin` or `maintain` permission. */
  listAdmins(): Promise<string[]>;
}

/** Whether a pull request description closes the issue, in the words GitHub itself acts on. */
export function closesIssue(body: string, issue: number): boolean {
  return new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+#${issue}\\b`, 'i').test(body);
}

/** Comments from the REST API: a list of comments, or a list of pages of them. */
export function parseComments(raw: unknown): IssueComment[] {
  const rows = (Array.isArray(raw) ? raw : []).flat() as Array<Record<string, any>>;
  return rows
    .filter((row) => typeof row?.id === 'number')
    .map((row) => ({
      id: row.id as number,
      author: String(row.user?.login ?? 'unknown'),
      bot: row.user?.type === 'Bot',
      body: String(row.body ?? ''),
      createdAt: String(row.created_at ?? ''),
      updatedAt: String(row.updated_at ?? row.created_at ?? ''),
    }));
}

/** Events that say nothing about whether somebody is working on the issue. */
const QUIET_EVENTS = new Set(['assigned', 'unassigned', 'subscribed', 'unsubscribed', 'mentioned']);

/**
 * The timeline of an issue from the REST API (a list of events, or a list of pages of them):
 * who is assigned now and since when, and the latest event that is not an assignment.
 * Assignments are left out of the activity, so that taking and giving back a claim does not keep a dead claim alive.
 */
export function parseTimeline(raw: unknown): Assignments {
  const events = (Array.isArray(raw) ? raw : []).flat() as Array<Record<string, any>>;
  const held = new Map<string, string>();
  let lastActivity: string | undefined;
  for (const event of events) {
    const kind = event?.event;
    const at = typeof event?.created_at === 'string' ? event.created_at : undefined;
    if (typeof kind !== 'string' || at === undefined) continue;
    const login = typeof event.assignee?.login === 'string' ? event.assignee.login : undefined;
    if (kind === 'assigned' && login) held.set(login, at);
    else if (kind === 'unassigned' && login) held.delete(login);
    else if (!QUIET_EVENTS.has(kind) && (lastActivity === undefined || Date.parse(at) > Date.parse(lastActivity))) lastActivity = at;
  }
  return { assignees: [...held].map(([login, assignedAt]) => ({ login, assignedAt })), lastActivity };
}

/** The issues of `gh issue list --json`. */
export function parseIssues(out: string): Issue[] {
  const rows = JSON.parse(out) as Array<
    Omit<Issue, 'labels' | 'state' | 'stateReason' | 'assignees'> & {
      labels: Array<{ name: string }>;
      state: string;
      stateReason?: string | null;
      assignees?: Array<{ login: string }>;
    }
  >;
  return rows.map((row) => ({
    number: row.number,
    title: row.title,
    body: row.body ?? '',
    labels: row.labels.map((l) => l.name),
    state: row.state.toLowerCase() === 'closed' ? 'closed' : 'open',
    stateReason: row.stateReason ? row.stateReason.toLowerCase() : undefined,
    updatedAt: row.updatedAt,
    url: row.url,
    assignees: (row.assignees ?? []).map((a) => a.login),
  }));
}

/** An issue as the REST API returns it. */
export function parseRestIssue(out: string): Issue {
  return restIssue(JSON.parse(out) as Record<string, any>);
}

/** The issues of the REST API's list (a list of pages of them); it holds pull requests too, which are left out. */
export function parseLabelled(out: string): AuthoredIssue[] {
  const rows = (JSON.parse(out || '[]') as unknown[]).flat() as Array<Record<string, any>>;
  return rows.filter((row) => !row.pull_request).map((row) => ({ ...restIssue(row), author: String(row.user?.login ?? 'unknown') }));
}

function restIssue(row: Record<string, any>): Issue {
  if (typeof row?.number !== 'number' || typeof row.title !== 'string') throw new Error('gh api did not return an issue');
  return {
    number: row.number,
    title: row.title,
    body: String(row.body ?? ''),
    labels: (row.labels ?? []).map((label: { name: string }) => label.name),
    state: row.state === 'closed' ? 'closed' : 'open',
    stateReason: row.state_reason ? String(row.state_reason).toLowerCase() : undefined,
    updatedAt: String(row.updated_at ?? ''),
    url: String(row.html_url ?? ''),
    assignees: (row.assignees ?? []).map((assignee: { login: string }) => assignee.login),
  };
}

/** The state of `gh pr view --json state`: `OPEN`, `MERGED` or `CLOSED`. Anything else is an error. */
export function parsePullRequestState(out: string): 'open' | 'merged' | 'closed' {
  const state = String((JSON.parse(out) as { state?: unknown } | null)?.state ?? '').toLowerCase();
  if (state === 'open' || state === 'merged' || state === 'closed') return state;
  throw new Error(`gh pr view gave an unknown pull request state: ${JSON.stringify(state)}`);
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs a program without a shell; `input` is written to its stdin. `signal` ends it early.
 * `env` is added to agent-mut's own environment, unless `cleanEnv` makes it the whole environment.
 * `killGroup` starts the program as the leader of a process group, and a timeout or a stop
 * then kills the whole group, so that nothing it started stays running.
 */
export function run(
  command: string,
  args: string[],
  options: { input?: string; cwd?: string; timeoutMs?: number; env?: Record<string, string>; cleanEnv?: boolean; killGroup?: boolean; signal?: AbortSignal } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const env = options.env ? (options.cleanEnv ? options.env : { ...process.env, ...options.env }) : process.env;
    const child = spawn(command, args, { cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: options.killGroup === true });
    let stdout = '';
    let stderr = '';
    const stop = (): void => {
      if (options.killGroup && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // The group is gone already; fall back to the child.
        }
      }
      child.kill('SIGTERM');
    };
    const timer = options.timeoutMs ? setTimeout(stop, options.timeoutMs) : undefined;
    const abort = (): void => stop();
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (options.signal?.aborted) reject(new Error(`${command} was stopped`));
      else if (signal) reject(new Error(`${command} was stopped (${signal}) after ${options.timeoutMs} ms`));
      else resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

const REPO = /^[\w.-]+\/[\w.-]+$/;

/**
 * The GitHub client of a project, and the only way to get one: nothing it writes holds a local path of this machine.
 * `runner` runs `gh`; a test passes its own.
 */
export function createGitHub(repo: string, projectDir: string, runner: typeof run = run): GitHub {
  useProjectPaths(projectDir);
  return withoutLocalPaths(new GhCli(repo, runner));
}

/** The repository of the project in `cwd`, or undefined when gh cannot tell. */
export async function detectRepo(cwd: string): Promise<string | undefined> {
  try {
    const result = await run('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd, timeoutMs: 20_000 });
    const repo = result.stdout.trim();
    return result.code === 0 && REPO.test(repo) ? repo : undefined;
  } catch {
    return undefined;
  }
}

class GhCli implements GitHub {
  readonly repo: string;
  private readonly knownLabels = new Set<string>();

  private readonly runner: typeof run;

  constructor(repo: string, runner: typeof run = run) {
    if (!REPO.test(repo)) throw new Error(`Not a GitHub repository name: ${repo}`);
    this.repo = repo;
    this.runner = runner;
  }

  /** A REST call with a JSON input; returns what gh printed. */
  private async rest(method: string, path: string, input?: unknown): Promise<string> {
    const args = ['api', '-X', method, `repos/${this.repo}/${path}`, ...(input === undefined ? [] : ['--input', '-'])];
    const result = await this.runner('gh', args, { input: input === undefined ? undefined : JSON.stringify(input), timeoutMs: 60_000 });
    if (result.code !== 0) throw ghError('gh api', result.stderr, result.code);
    return result.stdout;
  }

  async createComment(number: number, body: string): Promise<IssueComment> {
    return parseComments([JSON.parse(await this.rest('POST', `issues/${number}/comments`, { body }))])[0]!;
  }

  async editComment(id: number, body: string): Promise<IssueComment> {
    return parseComments([JSON.parse(await this.rest('PATCH', `issues/comments/${id}`, { body }))])[0]!;
  }

  async readComments(query: CommentQuery): Promise<CommentRead> {
    const since = query.since === undefined ? '' : `&since=${encodeURIComponent(query.since)}`;
    let url: string | undefined =
      query.issue === undefined
        ? `repos/${this.repo}/issues/comments?per_page=100&sort=updated&direction=asc${since}`
        : `repos/${this.repo}/issues/${query.issue}/comments?per_page=100${since}`;
    const comments: RepoComment[] = [];
    let etag: string | undefined;
    let now = '';
    for (let page = 1; url; page++) {
      const condition = page === 1 && query.etag ? ['-H', `If-None-Match: ${query.etag}`] : [];
      const result = await this.runner('gh', ['api', '-i', ...condition, url], { timeoutMs: 60_000 });
      const response = parseResponse(result.stdout);
      // gh exits with an error on 304 too, so the status says what happened.
      if (response.status !== 200 && !(response.status === 304 && condition.length > 0)) throw ghError('gh api', result.stderr || `HTTP ${response.status}`, result.code);
      const date = Date.parse(response.headers.get('date') ?? '');
      if (Number.isNaN(date)) throw new Error('gh api did not say the time of GitHub');
      // The first page's time: a comment edited while later pages load is then read again by `since`.
      now ||= new Date(date).toISOString();
      if (response.status === 304) return { comments: [], notModified: true, etag: query.etag, now };
      const rows = JSON.parse(response.body || '[]') as Array<{ id: number; issue_url?: string }>;
      const numbers = new Map(rows.map((row) => [row.id, Number(String(row.issue_url ?? '').split('/').pop())]));
      comments.push(...parseComments(rows).map((comment) => ({ ...comment, issue: query.issue ?? numbers.get(comment.id)! })));
      url = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
      // A change on a later page does not change the first page's ETag, and a full page may get a later page.
      etag = page === 1 && !url && rows.length < 100 ? response.headers.get('etag') : undefined;
    }
    return { comments, notModified: false, etag, now };
  }

  async listSubIssues(number: number): Promise<number[]> {
    const out = await this.api([`repos/${this.repo}/issues/${number}/sub_issues?per_page=100`, '--paginate', '--jq', '.[].number']);
    return out.split('\n').filter(Boolean).map(Number);
  }

  async addSubIssue(parent: number, child: number): Promise<void> {
    // The API names a sub-issue by its database id, not by its number.
    const id = Number(await this.api([`repos/${this.repo}/issues/${child}`, '--jq', '.id']));
    await this.rest('POST', `issues/${parent}/sub_issues`, { sub_issue_id: id });
  }

  async listPostedComments(): Promise<PostedComment[]> {
    const rows = async (path: string): Promise<Array<Record<string, any>>> =>
      (JSON.parse((await this.api([`repos/${this.repo}/${path}`, '--paginate', '--slurp'])) || '[]') as unknown[]).flat() as Array<Record<string, any>>;
    const found = [...(await rows('issues/comments?per_page=100')), ...(await rows('pulls/comments?per_page=100'))];
    // GitHub has no list of the reviews of a repository: they are read pull request by pull request.
    for (const pullRequest of await rows('pulls?state=all&per_page=100')) found.push(...(await rows(`pulls/${Number(pullRequest.number)}/reviews?per_page=100`)));
    return found.map((row) => ({ url: String(row.html_url ?? ''), body: String(row.body ?? '') }));
  }

  private async gh(args: string[], input?: string): Promise<string> {
    const result = await this.runner('gh', [...args, '-R', this.repo], { input, timeoutMs: 60_000 });
    if (result.code !== 0) throw ghError(`gh ${args.slice(0, 2).join(' ')}`, result.stderr, result.code);
    return result.stdout;
  }

  private get owner(): string {
    return this.repo.split('/')[0]!;
  }

  /** `gh project` takes no -R: the owner is an option of its own. */
  private async project(args: string[]): Promise<string> {
    const result = await this.runner('gh', ['project', ...args, '--owner', this.owner], { timeoutMs: 60_000 });
    if (result.code !== 0) throw new Error(`gh project ${args[0]} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return result.stdout;
  }

  private async graphql(query: string, variables: Record<string, unknown> = {}): Promise<any> {
    const result = await this.runner('gh', ['api', 'graphql', '--input', '-'], { input: JSON.stringify({ query, variables }), timeoutMs: 60_000 });
    if (result.code !== 0) {
      // The type of the error is in the answer on stdout, not always in the message.
      const scopes = result.stdout.includes('INSUFFICIENT_SCOPES') ? ' (INSUFFICIENT_SCOPES)' : '';
      throw new Error(`gh api graphql failed: ${result.stderr.trim() || `exit ${result.code}`}${scopes}`);
    }
    return JSON.parse(result.stdout).data;
  }

  async projectAccess(write = false): Promise<void> {
    await this.graphql('query{viewer{projectsV2(first:1){totalCount}}}');
    if (!write) return;
    // A classic token lists its scopes in a header; `read:project` passes the query above and fails the first write.
    const result = await this.runner('gh', ['api', '-i', 'user'], { timeoutMs: 60_000 });
    const scopes = scopesOf(result.stdout);
    if (result.code === 0 && scopes && !scopes.includes('project')) throw new Error('the token can read projects but not write them (INSUFFICIENT_SCOPES)');
  }

  async createProject(title: string): Promise<number> {
    return Number((JSON.parse(await this.project(['create', '--title', title, '--format', 'json'])) as { number: number }).number);
  }

  async linkProject(number: number): Promise<void> {
    await this.project(['link', String(number), '--repo', this.repo]);
  }

  async getProject(number: number): Promise<Project> {
    const data = await this.graphql(
      'query($owner:String!,$number:Int!){repositoryOwner(login:$owner){... on ProjectV2Owner{projectV2(number:$number){id title field(name:"Status"){... on ProjectV2SingleSelectField{id options{id name color description}}}}}}}',
      { owner: this.owner, number },
    );
    const project = data?.repositoryOwner?.projectV2;
    if (!project) throw new PlainRefusal(`${this.owner} has no project #${number}`);
    if (!project.field?.id) throw new PlainRefusal(`project #${number} has no single-select Status field`);
    return { id: project.id, title: project.title, status: project.field };
  }

  async getProjectField(projectId: string, name: string): Promise<ProjectField | undefined> {
    const data = await this.graphql(
      'query($id:ID!){node(id:$id){... on ProjectV2{fields(first:100){nodes{... on ProjectV2Field{id name} ... on ProjectV2IterationField{id name} ... on ProjectV2SingleSelectField{id name options{id name color description}}}}}}}',
      { id: projectId },
    );
    const found = (data.node.fields.nodes as Array<ProjectField & { name: string }>).find((field) => field.name === name);
    return found && { id: found.id, ...(found.options ? { options: found.options } : {}) };
  }

  async createSelectField(projectId: string, name: string, options: StatusOption[]): Promise<ProjectField> {
    const data = await this.graphql(
      'mutation($projectId:ID!,$name:String!,$options:[ProjectV2SingleSelectFieldOptionInput!]){createProjectV2Field(input:{projectId:$projectId,dataType:SINGLE_SELECT,name:$name,singleSelectOptions:$options}){projectV2Field{... on ProjectV2SingleSelectField{id options{id name color description}}}}}',
      { projectId, name, options },
    );
    return data.createProjectV2Field.projectV2Field;
  }

  async setFieldOptions(fieldId: string, options: StatusOption[]): Promise<Array<StatusOption & { id: string }>> {
    const data = await this.graphql(
      'mutation($fieldId:ID!,$options:[ProjectV2SingleSelectFieldOptionInput!]){updateProjectV2Field(input:{fieldId:$fieldId,singleSelectOptions:$options}){projectV2Field{... on ProjectV2SingleSelectField{options{id name color description}}}}}',
      { fieldId, options },
    );
    return data.updateProjectV2Field.projectV2Field.options;
  }

  async listProjectItems(projectId: string): Promise<ProjectItem[]> {
    const query =
      'query($id:ID!,$cursor:String){node(id:$id){... on ProjectV2{items(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{id content{... on Issue{number repository{nameWithOwner}}} fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{optionId creator{login}}} humanNeeded:fieldValueByName(name:"Human needed"){... on ProjectV2ItemFieldSingleSelectValue{optionId}}}}}}}';
    const nodes = await allPages<Record<string, any>>(async (cursor) => (await this.graphql(query, { id: projectId, cursor })).node.items);
    return nodes.map((node) => parseProjectItem(node, this.repo));
  }

  async addProjectItem(projectId: string, issue: number): Promise<string> {
    const [owner, name] = this.repo.split('/') as [string, string];
    const found = await this.graphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){id}}}', { owner, name, number: issue });
    const data = await this.graphql('mutation($projectId:ID!,$contentId:ID!){addProjectV2ItemById(input:{projectId:$projectId,contentId:$contentId}){item{id}}}', {
      projectId,
      contentId: found.repository.issue.id,
    });
    return data.addProjectV2ItemById.item.id;
  }

  async clearItemValue(projectId: string, itemId: string, fieldId: string): Promise<void> {
    await this.graphql(
      'mutation($projectId:ID!,$itemId:ID!,$fieldId:ID!){clearProjectV2ItemFieldValue(input:{projectId:$projectId,itemId:$itemId,fieldId:$fieldId}){projectV2Item{id}}}',
      { projectId, itemId, fieldId },
    );
  }

  async setItemOption(projectId: string, itemId: string, fieldId: string, optionId: string): Promise<void> {
    await this.graphql(
      'mutation($projectId:ID!,$itemId:ID!,$fieldId:ID!,$optionId:String!){updateProjectV2ItemFieldValue(input:{projectId:$projectId,itemId:$itemId,fieldId:$fieldId,value:{singleSelectOptionId:$optionId}}){projectV2Item{id}}}',
      { projectId, itemId, fieldId, optionId },
    );
  }

  async listIssues(label: string, state: 'open' | 'all'): Promise<Issue[]> {
    const out = await this.gh([
      'issue', 'list', '--label', label, '--state', state, '--limit', '500',
      '--json', 'number,title,body,labels,state,stateReason,updatedAt,url,assignees',
    ]);
    return parseIssues(out);
  }

  async listLabelled(label: string): Promise<AuthoredIssue[]> {
    return parseLabelled(await this.api([`repos/${this.repo}/issues?labels=${encodeURIComponent(label)}&state=all&per_page=100`, '--paginate', '--slurp']));
  }

  async assignments(number: number): Promise<Assignments> {
    const out = await this.api([`repos/${this.repo}/issues/${number}/timeline?per_page=100`, '--paginate', '--slurp']);
    return parseTimeline(JSON.parse(out || '[]'));
  }

  async assign(number: number, login: string): Promise<void> {
    await this.gh(['issue', 'edit', String(number), '--add-assignee', login]);
  }

  async unassign(number: number, login: string): Promise<void> {
    await this.gh(['issue', 'edit', String(number), '--remove-assignee', login]);
  }

  /** Sends JSON to the REST API and reads the issue it answers with: the text as stored, not as a later read has it. */
  private async writeIssue(method: 'POST' | 'PATCH', path: string, input: unknown): Promise<Issue> {
    return parseRestIssue(await this.rest(method, path, input));
  }

  async createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string; title: string; body: string }> {
    const { number, url, title, body } = await this.writeIssue('POST', 'issues', input);
    return { number, url, title, body };
  }

  async editIssue(number: number, input: { title?: string; body?: string; addLabels?: string[]; removeLabels?: string[] }): Promise<{ title: string; body: string } | undefined> {
    const args = ['issue', 'edit', String(number)];
    if (input.addLabels?.length) args.push('--add-label', input.addLabels.join(','));
    if (input.removeLabels?.length) args.push('--remove-label', input.removeLabels.join(','));
    if (args.length > 3) await this.gh(args);
    if (input.title === undefined && input.body === undefined) return undefined;
    const { title, body } = await this.writeIssue('PATCH', `issues/${number}`, { title: input.title, body: input.body });
    return { title, body };
  }

  async getIssue(number: number): Promise<Issue> {
    return parseRestIssue(await this.api([`repos/${this.repo}/issues/${number}`]));
  }

  async setState(number: number, state: 'open' | 'closed', options: { notPlanned?: boolean } = {}): Promise<void> {
    const args = ['issue', state === 'closed' ? 'close' : 'reopen', String(number)];
    if (state === 'closed' && options.notPlanned) args.push('--reason', 'not planned');
    await this.gh(args);
  }

  async comment(number: number, body: string): Promise<void> {
    await this.gh(['issue', 'comment', String(number), '--body-file', '-'], body);
  }

  async listComments(number: number): Promise<IssueComment[]> {
    // `gh api` takes no -R; --paginate follows every page and --slurp joins the pages into one array.
    const result = await this.runner('gh', ['api', `repos/${this.repo}/issues/${number}/comments?per_page=100`, '--paginate', '--slurp'], { timeoutMs: 60_000 });
    if (result.code !== 0) throw new Error(`gh api failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return parseComments(JSON.parse(result.stdout || '[]'));
  }

  async defaultBranch(): Promise<string> {
    // `gh repo view` takes the repository as an argument, not through -R.
    const result = await this.runner('gh', ['repo', 'view', this.repo, '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'], { timeoutMs: 60_000 });
    if (result.code !== 0) throw new Error(`gh repo view failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return result.stdout.trim() || 'main';
  }

  async createPullRequest(input: { head: string; base: string; title: string; body: string }): Promise<{ url: string }> {
    const open = JSON.parse(await this.gh(['pr', 'list', '--head', input.head, '--state', 'open', '--json', 'url'])) as Array<{ url: string }>;
    if (open[0]) return { url: open[0].url };
    const out = await this.gh(['pr', 'create', '--head', input.head, '--base', input.base, '--title', input.title, '--body-file', '-'], input.body);
    return { url: out.trim().split('\n').pop() ?? '' };
  }

  async pullRequestsClosing(issue: number): Promise<PullRequest[]> {
    const fields = 'number,url,title,body,headRefName,baseRefName,headRefOid,isDraft,isCrossRepository';
    const rows = JSON.parse(await this.gh(['pr', 'list', '--state', 'open', '--limit', '200', '--json', fields])) as Array<Record<string, unknown>>;
    return rows
      .filter((row) => closesIssue(String(row.body ?? ''), issue))
      .map((row) => ({
        number: Number(row.number),
        url: String(row.url),
        title: String(row.title ?? ''),
        body: String(row.body ?? ''),
        head: String(row.headRefName),
        base: String(row.baseRefName),
        headOid: String(row.headRefOid),
        draft: row.isDraft === true,
        fork: row.isCrossRepository === true,
      }));
  }

  async commentPullRequest(number: number, body: string): Promise<void> {
    await this.gh(['pr', 'comment', String(number), '--body-file', '-'], body);
  }

  async createLabel(name: string): Promise<void> {
    await this.gh(['label', 'create', name]);
  }

  async addPullRequestLabel(number: number, label: string): Promise<void> {
    await this.gh(['pr', 'edit', String(number), '--add-label', label]);
  }

  async removePullRequestLabel(number: number, label: string): Promise<void> {
    // `gh api` takes no -R, so the repository is part of the path.
    const result = await this.runner('gh', ['api', '-X', 'DELETE', `repos/${this.repo}/issues/${number}/labels/${encodeURIComponent(label)}`], { timeoutMs: 60_000 });
    // A 404 says the label is not on the pull request (or not in the repository): it is not there, as asked. Anything else is a failure.
    if (result.code !== 0 && !/HTTP 404/.test(result.stderr)) throw new Error(`gh api failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }

  async pullRequestState(number: number): Promise<'open' | 'merged' | 'closed'> {
    return parsePullRequestState(await this.gh(['pr', 'view', String(number), '--json', 'state']));
  }

  async pullRequestStatus(number: number): Promise<PullRequestStatus> {
    type Row = { headRefOid: string; mergeable: string; statusCheckRollup?: Array<{ status?: string; conclusion?: string; state?: string }> };
    const read = async (): Promise<Row> => JSON.parse(await this.gh(['pr', 'view', String(number), '--json', 'headRefOid,mergeable,statusCheckRollup'])) as Row;
    let row = await read();
    // GitHub works out mergeability in the background; right after a push it answers UNKNOWN for a few seconds.
    for (let attempt = 0; attempt < 8 && row.mergeable === 'UNKNOWN'; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      row = await read();
    }
    // A check run has status and conclusion; a commit status has state.
    const results = (row.statusCheckRollup ?? []).map((check) => {
      const result = (check.state ?? (check.status === 'COMPLETED' ? check.conclusion : 'PENDING') ?? '').toUpperCase();
      return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(result) ? 'passing' : ['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS'].includes(result) ? 'pending' : 'failing';
    });
    const checks = results.length === 0 ? 'none' : results.includes('failing') ? 'failing' : results.includes('pending') ? 'pending' : 'passing';
    return { headOid: row.headRefOid, mergeable: row.mergeable === 'MERGEABLE', checks };
  }

  async mergePullRequest(pullRequest: Pick<PullRequest, 'number' | 'head' | 'base'>, headOid: string): Promise<number[]> {
    // With -R, gh works on GitHub only: it does not touch local branches.
    await this.gh(['pr', 'merge', String(pullRequest.number), '--merge', '--match-head-commit', headOid]);
    const stacked = JSON.parse(await this.gh(['pr', 'list', '--base', pullRequest.head, '--state', 'open', '--json', 'number'])) as Array<{ number: number }>;
    const moved: number[] = [];
    for (const { number } of stacked) {
      // Best effort: the merge is done, and a pull request that could not be moved is still open.
      await this.gh(['pr', 'edit', String(number), '--base', pullRequest.base]).then(() => moved.push(number), () => {});
    }
    return moved;
  }

  /** `gh api` takes no -R, so the repository is part of the path. */
  private async api(args: string[]): Promise<string> {
    const result = await this.runner('gh', ['api', ...args], { timeoutMs: 60_000 });
    if (result.code !== 0) throw ghError('gh api', result.stderr, result.code);
    return result.stdout.trim();
  }

  async tokenScopes(signal?: AbortSignal): Promise<string[] | undefined> {
    // Only a header of the answer is used; the token itself is never asked for.
    const result = await this.runner('gh', ['api', '-i', 'user'], { signal, timeoutMs: 60_000 });
    const response = parseResponse(result.stdout);
    if (response.status !== 200) throw ghError('gh api', result.stderr || `HTTP ${response.status}`, result.code);
    const scopes = response.headers.get('x-oauth-scopes');
    return scopes?.split(',').map((scope) => scope.trim()).filter(Boolean);
  }

  async currentLogin(): Promise<string> {
    const login = await this.api(['user', '--jq', '.login']);
    if (!login) throw new Error('gh did not say who is signed in');
    return login;
  }

  async permissionOf(login: string): Promise<string> {
    // `role_name` tells `maintain` apart; the older `permission` field shows it as `write`.
    return (await this.api([`repos/${this.repo}/collaborators/${encodeURIComponent(login)}/permission`, '--jq', '.role_name // .permission'])).toLowerCase();
  }

  async lastEditor(number: number): Promise<string | undefined> {
    const [owner, name] = this.repo.split('/') as [string, string];
    const query = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){editor{login} author{login}}}}';
    const login = await this.api([
      'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`,
      '--jq', '.data.repository.issue | (.editor.login // .author.login // "")',
    ]);
    return login || undefined;
  }

  async listAdmins(): Promise<string[]> {
    const out = await this.api([
      `repos/${this.repo}/collaborators?per_page=100`, '--paginate',
      '--jq', '.[] | select(.role_name == "admin" or .role_name == "maintain") | .login',
    ]);
    return out.split('\n').map((l) => l.trim()).filter(Boolean);
  }

  async ensureLabels(labels: Label[]): Promise<void> {
    for (const label of labels) {
      if (this.knownLabels.has(label.name)) continue;
      await this.gh(['label', 'create', label.name, '--color', label.color, '--description', label.description, '--force']);
      this.knownLabels.add(label.name);
    }
  }
}
