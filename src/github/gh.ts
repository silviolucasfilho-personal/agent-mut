// GitHub access through the local `gh` CLI, so agent-mut needs no token of its own.

import { spawn } from 'node:child_process';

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

export interface GitHub {
  readonly repo: string;
  listIssues(label: string, state: 'open' | 'all'): Promise<Issue[]>;
  createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string }>;
  editIssue(number: number, input: { title?: string; body?: string; addLabels?: string[]; removeLabels?: string[] }): Promise<void>;
  /** Closes or reopens an issue; `notPlanned` closes it as "not planned" instead of completed. */
  setState(number: number, state: 'open' | 'closed', options?: { notPlanned?: boolean }): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  /** Every comment of an issue, oldest first, across all pages. */
  listComments(number: number): Promise<IssueComment[]>;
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
  pullRequestStatus(number: number): Promise<PullRequestStatus>;
  /**
   * Merges with a merge commit, only if the head is still `headOid`. Open pull requests
   * that were stacked on its branch are then pointed at its base; their numbers are
   * returned. The branch is kept: deleting it would close those pull requests.
   */
  mergePullRequest(pullRequest: Pick<PullRequest, 'number' | 'head' | 'base'>, headOid: string): Promise<number[]>;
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

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program without a shell; `input` is written to its stdin. `signal` ends it early. */
export function run(
  command: string,
  args: string[],
  options: { input?: string; cwd?: string; timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const env = options.env ? { ...process.env, ...options.env } : process.env;
    const child = spawn(command, args, { cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = options.timeoutMs ? setTimeout(() => child.kill('SIGTERM'), options.timeoutMs) : undefined;
    const abort = (): void => void child.kill('SIGTERM');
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

export class GhCli implements GitHub {
  readonly repo: string;
  private readonly knownLabels = new Set<string>();

  constructor(repo: string) {
    if (!REPO.test(repo)) throw new Error(`Not a GitHub repository name: ${repo}`);
    this.repo = repo;
  }

  /** The repository of the project in `cwd`, or undefined when gh cannot tell. */
  static async detectRepo(cwd: string): Promise<string | undefined> {
    try {
      const result = await run('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd, timeoutMs: 20_000 });
      const repo = result.stdout.trim();
      return result.code === 0 && REPO.test(repo) ? repo : undefined;
    } catch {
      return undefined;
    }
  }

  private async gh(args: string[], input?: string): Promise<string> {
    const result = await run('gh', [...args, '-R', this.repo], { input, timeoutMs: 60_000 });
    if (result.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return result.stdout;
  }

  async listIssues(label: string, state: 'open' | 'all'): Promise<Issue[]> {
    const out = await this.gh([
      'issue', 'list', '--label', label, '--state', state, '--limit', '500',
      '--json', 'number,title,body,labels,state,stateReason,updatedAt,url',
    ]);
    const rows = JSON.parse(out) as Array<Omit<Issue, 'labels' | 'state' | 'stateReason'> & { labels: Array<{ name: string }>; state: string; stateReason?: string | null }>;
    return rows.map((row) => ({
      number: row.number,
      title: row.title,
      body: row.body ?? '',
      labels: row.labels.map((l) => l.name),
      state: row.state.toLowerCase() === 'closed' ? 'closed' : 'open',
      stateReason: row.stateReason ? row.stateReason.toLowerCase() : undefined,
      updatedAt: row.updatedAt,
      url: row.url,
    }));
  }

  async createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string }> {
    const args = ['issue', 'create', '--title', input.title, '--body-file', '-'];
    for (const label of input.labels) args.push('--label', label);
    const url = (await this.gh(args, input.body)).trim().split('\n').pop() ?? '';
    const number = Number(/\/issues\/(\d+)$/.exec(url)?.[1]);
    if (!Number.isInteger(number)) throw new Error(`Could not read the new issue number from: ${url}`);
    return { number, url };
  }

  async editIssue(number: number, input: { title?: string; body?: string; addLabels?: string[]; removeLabels?: string[] }): Promise<void> {
    const args = ['issue', 'edit', String(number)];
    if (input.title !== undefined) args.push('--title', input.title);
    if (input.body !== undefined) args.push('--body-file', '-');
    if (input.addLabels?.length) args.push('--add-label', input.addLabels.join(','));
    if (input.removeLabels?.length) args.push('--remove-label', input.removeLabels.join(','));
    if (args.length === 3) return;
    await this.gh(args, input.body);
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
    const result = await run('gh', ['api', `repos/${this.repo}/issues/${number}/comments?per_page=100`, '--paginate', '--slurp'], { timeoutMs: 60_000 });
    if (result.code !== 0) throw new Error(`gh api failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return parseComments(JSON.parse(result.stdout || '[]'));
  }

  async defaultBranch(): Promise<string> {
    // `gh repo view` takes the repository as an argument, not through -R.
    const result = await run('gh', ['repo', 'view', this.repo, '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'], { timeoutMs: 60_000 });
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
    const result = await run('gh', ['api', ...args], { timeoutMs: 60_000 });
    if (result.code !== 0) throw new Error(`gh api failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return result.stdout.trim();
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
