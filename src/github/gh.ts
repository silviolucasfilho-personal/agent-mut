// GitHub access through the local `gh` CLI, so agent-mut needs no token of its own.

import { spawn } from 'node:child_process';

export interface Issue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: 'open' | 'closed';
  updatedAt: string;
  url: string;
}

export interface Label {
  name: string;
  color: string;
  description: string;
}

export interface GitHub {
  readonly repo: string;
  listIssues(label: string, state: 'open' | 'all'): Promise<Issue[]>;
  createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string }>;
  editIssue(number: number, input: { title?: string; body?: string; addLabels?: string[]; removeLabels?: string[] }): Promise<void>;
  setState(number: number, state: 'open' | 'closed'): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  ensureLabels(labels: Label[]): Promise<void>;
  defaultBranch(): Promise<string>;
  /** Opens a pull request, or returns the open one that already exists for `head`. */
  createPullRequest(input: { head: string; base: string; title: string; body: string }): Promise<{ url: string }>;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program without a shell; `input` is written to its stdin. */
export function run(command: string, args: string[], options: { input?: string; cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const env = options.env ? { ...process.env, ...options.env } : process.env;
    const child = spawn(command, args, { cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = options.timeoutMs ? setTimeout(() => child.kill('SIGTERM'), options.timeoutMs) : undefined;
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`${command} was stopped (${signal}) after ${options.timeoutMs} ms`));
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
      '--json', 'number,title,body,labels,state,updatedAt,url',
    ]);
    const rows = JSON.parse(out) as Array<Omit<Issue, 'labels' | 'state'> & { labels: Array<{ name: string }>; state: string }>;
    return rows.map((row) => ({
      number: row.number,
      title: row.title,
      body: row.body ?? '',
      labels: row.labels.map((l) => l.name),
      state: row.state.toLowerCase() === 'closed' ? 'closed' : 'open',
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

  async setState(number: number, state: 'open' | 'closed'): Promise<void> {
    await this.gh(['issue', state === 'closed' ? 'close' : 'reopen', String(number)]);
  }

  async comment(number: number, body: string): Promise<void> {
    await this.gh(['issue', 'comment', String(number), '--body-file', '-'], body);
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

  async ensureLabels(labels: Label[]): Promise<void> {
    for (const label of labels) {
      if (this.knownLabels.has(label.name)) continue;
      await this.gh(['label', 'create', label.name, '--color', label.color, '--description', label.description, '--force']);
      this.knownLabels.add(label.name);
    }
  }
}
