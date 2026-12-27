// Git work for agents that were granted tools. The agent gets a worktree of its
// own under `.agent-mut/worktrees/`, so the user's working tree is never touched.
// The model only reads and edits files there: every git command is run by
// agent-mut, never by the model.

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { Refusal } from '../core/refusal.ts';
import { run } from '../github/gh.ts';
import type { ChangedFile } from '../guardrails/check.ts';

async function git(cwd: string, args: string[], options: { input?: string; env?: Record<string, string> } = {}): Promise<string> {
  // Hooks are switched off: they could run project scripts that an agent has just changed.
  const result = await run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, timeoutMs: 120_000, ...options });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  return result.stdout;
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

// Git worktree add/remove/prune of parallel builds run one at a time: they all lock the same repository.
let worktreeQueue: Promise<unknown> = Promise.resolve();
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const result = worktreeQueue.then(task, task);
  worktreeQueue = result.catch(() => {});
  return result;
}

/** Removes the worktrees under `.agent-mut/worktrees/` that a crashed run left behind, and prunes the stale records. */
export function pruneStaleWorktrees(projectDir: string, inUse: Iterable<string> = []): Promise<string[]> {
  // A worktree is named after its spec (`<id>`) or its review (`<id>-review`); those of specs in use are left alone.
  const keep = new Set([...inUse].flatMap((id) => [id, `${id}-review`]));
  return serialized(async () => {
    const root = join(projectDir, '.agent-mut', 'worktrees');
    // Git lists real paths, which differ from `root` when the project is reached through a symlink.
    const roots = [root, existsSync(root) ? realpathSync(root) : root].map((r) => r + sep);
    const listed = await git(projectDir, ['worktree', 'list', '--porcelain']);
    const removed: string[] = [];
    for (const line of listed.split('\n')) {
      if (!line.startsWith('worktree ')) continue;
      const path = line.slice('worktree '.length);
      const under = roots.find((r) => path.startsWith(r));
      if (!under || keep.has(path.slice(under.length).split(sep)[0]!)) continue;
      await git(projectDir, ['worktree', 'remove', '--force', path]).catch(() => {});
      removed.push(path);
    }
    await git(projectDir, ['worktree', 'prune']);
    return removed;
  });
}

/** The branch an agent works on for a spec: `agent-mut/<issue number or spec id>-<slug of the title>`. */
export function branchName(spec: { id: string; issue?: number; title: string }): string {
  const slug = spec.title
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `agent-mut/${spec.issue ?? spec.id}-${slug || 'spec'}`;
}

/** The commit time (ms) of the local branch's last commit, or undefined when the branch does not exist. */
export async function branchLastCommit(projectDir: string, branch: string): Promise<number | undefined> {
  try {
    const time = Date.parse((await git(projectDir, ['log', '-1', '--format=%cI', `refs/heads/${branch}`])).trim());
    return Number.isNaN(time) ? undefined : time;
  } catch {
    return undefined;
  }
}

/** Where the checkout of a harness session is: apart from `worktrees/`, which a run clears of leftovers. */
const sessionPath = (projectDir: string, name: string): string => join(projectDir, '.agent-mut', 'sessions', name);

/**
 * The environment that names the git dir of the worktree at `path`, found in the project repository's records: nothing
 * in the directory is read, so what a session wrote there does not decide where git looks. Throws when `path` is not a
 * registered worktree of the project (or is a link to another directory).
 */
async function sessionEnv(projectDir: string, path: string): Promise<{ env: Record<string, string> }> {
  const records = join(resolve(projectDir, (await git(projectDir, ['rev-parse', '--git-common-dir'])).trim()), 'worktrees');
  if (lstatSync(path).isDirectory()) {
    for (const name of existsSync(records) ? readdirSync(records) : []) {
      const gitDir = join(records, name);
      try {
        // The record names the `.git` file of its worktree.
        const dotGit = resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trim());
        if (realpathSync(dirname(dotGit)) === realpathSync(path)) return { env: { GIT_DIR: gitDir, GIT_WORK_TREE: path } };
      } catch {
        // A record of a worktree that is gone.
      }
    }
  }
  throw new Refusal(`${path} is not a worktree of this project. Move it away and take the spec again.`);
}

/**
 * The branch that a session checkout is on. Throws on a detached HEAD: commits made there may be on no branch, so such
 * a checkout is never removed.
 */
async function sessionBranch(path: string, branch: string, env: { env: Record<string, string> }): Promise<string> {
  const head = (await git(path, ['symbolic-ref', '--short', '-q', 'HEAD'], env).catch(() => '')).trim();
  if (head === '') {
    const advice = `Put its commits on the branch ${branch} and check that branch out there, then try again.`;
    // The public message of a failed step leaves the path out; it is in the server log.
    throw new Refusal(`The checkout ${path} has a detached HEAD. ${advice}`, { reason: `A checkout of the spec has a detached HEAD. ${advice}` });
  }
  return head;
}

export class Checkout {
  readonly path: string;
  readonly branch: string | undefined;
  private readonly projectDir: string;
  private readonly env: Record<string, string>;
  /** Where new work starts: the project's current commit, or the ref that `open` was given. */
  private readonly startPoint: string;
  /** The branch did not exist before this checkout made it. */
  private readonly created: boolean;
  /** The branch existed with no commits of its own and was moved to the start point. */
  restarted = false;
  /** The base branch merged in by `mergeBase`; the branch's own changes are then counted from the merge base with it. */
  private base: string | undefined;
  /** Set for a session's checkout: the one commit that is checked, compared and pushed, whatever is committed later. */
  private tip: string | undefined;

  private constructor(projectDir: string, path: string, branch: string | undefined, gitDir: string, startPoint = 'HEAD', created = false) {
    this.projectDir = projectDir;
    this.path = path;
    this.branch = branch;
    this.startPoint = startPoint;
    this.created = created;
    // The repository is named explicitly from here on. The `.git` file inside the
    // worktree is a file the agent can edit, and it must not decide where git looks.
    this.env = { GIT_DIR: gitDir, GIT_WORK_TREE: path };
  }

  /**
   * Creates a worktree of the project's current commit. With a branch, the worktree
   * is on that branch: an existing one is continued, a new one starts at the current
   * commit. Without a branch the worktree is detached, for agents that only read.
   * `startPoint` replaces the project's current commit as where new work starts.
   */
  static async open(projectDir: string, name: string, branch?: string, startPoint = 'HEAD'): Promise<Checkout> {
    if (!(await gitOk(projectDir, ['rev-parse', '--verify', '--quiet', 'HEAD']))) {
      throw new Refusal('Agents with tools need a git repository with at least one commit.');
    }
    const path = join(projectDir, '.agent-mut', 'worktrees', name);
    let restarted = false;
    const created = await serialized(async () => {
      if (existsSync(path)) await git(projectDir, ['worktree', 'remove', '--force', path]);
      // A session's checkout of the spec holds the branch. Without `--force` git removes only one with nothing uncommitted.
      // One that is not a worktree of the project is left alone.
      const session = sessionPath(projectDir, name);
      if (branch !== undefined && existsSync(session)) {
        const own = await sessionEnv(projectDir, session).catch(() => undefined);
        if (own) {
          await sessionBranch(session, branch, own);
          await git(projectDir, ['worktree', 'remove', session]).catch(() => {});
        }
      }
      await git(projectDir, ['worktree', 'prune']);
      if (branch === undefined) await git(projectDir, ['worktree', 'add', '--detach', path, startPoint]);
      else if (await gitOk(projectDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) {
        // A branch with no commits of its own that is not on the remote holds no work: it restarts at the current code.
        const own = (await git(projectDir, ['rev-list', '--count', `${startPoint}..refs/heads/${branch}`])).trim();
        const remote = await gitOk(projectDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
        if (own === '0' && !remote) {
          await git(projectDir, ['branch', '-f', branch, startPoint]);
          restarted = true;
        }
        await git(projectDir, ['worktree', 'add', path, branch]);
      } else {
        await git(projectDir, ['worktree', 'add', '-b', branch, path, startPoint]);
        return true;
      }
      return false;
    });
    const gitDir = (await git(path, ['rev-parse', '--absolute-git-dir'])).trim();
    const checkout = new Checkout(projectDir, path, branch, gitDir, startPoint, created);
    checkout.restarted = restarted;
    return checkout;
  }

  /**
   * The worktree of a harness session on the spec's branch, which stays until agent-mut needs the branch. One that is
   * there is used with its uncommitted work. A new branch starts at the remote's copy of it, else at `startPoint`; with
   * `restart`, a branch without commits of its own that is not on the remote moves to `startPoint` when the checkout is
   * made, not when it is there already. A branch that is behind the remote's copy is fast-forwarded, unless the checkout
   * has uncommitted work; one that has diverged from it is refused, and so is a checkout with a detached HEAD. Returns
   * the path and the head of the branch.
   */
  static async session(projectDir: string, name: string, branch: string, startPoint: string, restart: boolean): Promise<{ path: string; head: string }> {
    const path = sessionPath(projectDir, name);
    const remote = await Checkout.remoteBranch(projectDir, branch);
    await serialized(async () => {
      await git(projectDir, ['worktree', 'prune']);
      let there = existsSync(path);
      // Git in the checkout is always told where its repository is: the session can edit the `.git` file there.
      const own = there ? await sessionEnv(projectDir, path) : undefined;
      if (own && (await sessionBranch(path, branch, own)) !== branch) {
        // Refused by git when it holds uncommitted work.
        await git(projectDir, ['worktree', 'remove', path]);
        there = false;
      }
      const local = `refs/heads/${branch}`;
      if (!there && !(await gitOk(projectDir, ['rev-parse', '--verify', '--quiet', local]))) {
        await git(projectDir, ['worktree', 'add', '-b', branch, path, remote ?? startPoint]);
        return;
      }
      let behind = false;
      if (remote !== undefined && !(await gitOk(projectDir, ['merge-base', '--is-ancestor', remote, local]))) {
        behind = await gitOk(projectDir, ['merge-base', '--is-ancestor', local, remote]);
        if (!behind) {
          throw new Refusal(`The branch ${branch} here and on GitHub have diverged: each has commits that the other does not. Merge or rebase it, then take the spec again.`);
        }
      }
      if (there) {
        // Submodules are not looked into: git would run there with their own configuration.
        if (behind && (await git(path, ['status', '--porcelain', '--ignore-submodules=all'], own)).trim() === '') await git(path, ['merge', '--ff-only', '-q', remote!], own);
        return;
      }
      const published = remote !== undefined || (await gitOk(projectDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]));
      if (behind) await git(projectDir, ['branch', '-f', branch, remote!]);
      else if (restart && !published && (await git(projectDir, ['rev-list', '--count', `${startPoint}..${local}`])).trim() === '0') {
        await git(projectDir, ['branch', '-f', branch, startPoint]);
      }
      await git(projectDir, ['worktree', 'add', path, branch]);
    });
    return { path, head: (await git(path, ['rev-parse', 'HEAD'], await sessionEnv(projectDir, path))).trim() };
  }

  /**
   * What the session checkout of a spec holds, only read: the head of its branch, whether nothing is uncommitted, and
   * whether the head has a commit that `since` does not. Throws when there is no checkout on that branch.
   */
  static async sessionState(projectDir: string, name: string, branch: string, since: string): Promise<{ path: string; head: string; clean: boolean; added: boolean }> {
    const path = sessionPath(projectDir, name);
    if (!existsSync(path)) throw new Refusal(`There is no checkout ${path}. Give up the spec and take it again.`);
    const own = await sessionEnv(projectDir, path);
    if ((await sessionBranch(path, branch, own)) !== branch) throw new Refusal(`The checkout ${path} is not on the branch ${branch}. Check that branch out there, then try again.`);
    const head = (await git(path, ['rev-parse', 'HEAD'], own)).trim();
    const clean = (await git(path, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=all'], own)).trim() === '';
    const added = (await git(path, ['rev-list', '--count', `${since}..${head}`], own)).trim() !== '0';
    return { path, head, clean, added };
  }

  /**
   * The session checkout of a spec as a checkout that can be checked and pushed up to the commit `tip`; its own changes
   * are counted from `startPoint`. It is the session's: it is not closed or discarded here.
   */
  static async ofSession(projectDir: string, name: string, branch: string, startPoint: string, tip: string): Promise<Checkout> {
    const path = sessionPath(projectDir, name);
    const { env } = await sessionEnv(projectDir, path);
    const checkout = new Checkout(projectDir, path, branch, env.GIT_DIR!, startPoint);
    checkout.tip = tip;
    return checkout;
  }

  /** Fetches the branch and returns its ref, or undefined when GitHub has no such branch. Any other failure is thrown. */
  private static async remoteBranch(projectDir: string, branch: string): Promise<string | undefined> {
    const found = await run('git', ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${branch}`], { cwd: projectDir, timeoutMs: 120_000 });
    // Git's exit code for "no matching ref".
    if (found.code === 2) return undefined;
    if (found.code !== 0) throw new Error(`git ls-remote failed: ${found.stderr.trim() || `exit ${found.code}`}`);
    return Checkout.fetchBranch(projectDir, branch);
  }

  /** Fetches the branch as it is on GitHub and returns the ref to start from. */
  static async fetchBranch(projectDir: string, branch: string): Promise<string> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes('..')) throw new Error(`unusual branch name: ${branch.slice(0, 80)}`);
    await git(projectDir, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    return `refs/remotes/origin/${branch}`;
  }

  /**
   * A detached worktree of a branch as it is on the remote, for reviewing a pull
   * request. Returns the checkout with the files the branch changes against `base`
   * and the diff, cut at `maxDiff` characters.
   */
  static async openRemote(
    projectDir: string,
    name: string,
    head: string,
    base: string,
    maxDiff = 80_000,
  ): Promise<{ checkout: Checkout; oid: string; files: string[]; diff: string; cut: boolean }> {
    for (const branch of [head, base]) {
      // The names come from GitHub; they must not be read as options or as other refs.
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes('..')) throw new Error(`unusual branch name: ${branch.slice(0, 80)}`);
      await git(projectDir, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    }
    const path = join(projectDir, '.agent-mut', 'worktrees', name);
    await serialized(async () => {
      if (existsSync(path)) await git(projectDir, ['worktree', 'remove', '--force', path]);
      await git(projectDir, ['worktree', 'prune']);
      await git(projectDir, ['worktree', 'add', '--detach', path, `refs/remotes/origin/${head}`]);
    });
    const gitDir = (await git(path, ['rev-parse', '--absolute-git-dir'])).trim();
    const range = `refs/remotes/origin/${base}...refs/remotes/origin/${head}`;
    const oid = (await git(projectDir, ['rev-parse', `refs/remotes/origin/${head}`])).trim();
    // Without rename detection, so that a file moved away is listed under its old path too.
    const files = (await git(projectDir, ['diff', '--name-only', '--no-renames', '-z', range])).split('\0').filter(Boolean);
    const diff = await git(projectDir, ['diff', '--no-color', '--no-ext-diff', range]);
    return { checkout: new Checkout(projectDir, path, undefined, gitDir), oid, files, diff: diff.slice(0, maxDiff), cut: diff.length > maxDiff };
  }

  /** Commits everything the agent changed. Returns the changed files; none means nothing was committed. */
  async commit(message: string): Promise<string[]> {
    await git(this.path, ['add', '-A'], { env: this.env });
    const files = (await git(this.path, ['diff', '--cached', '--name-only', '-z'], { env: this.env })).split('\0').filter(Boolean);
    if (files.length > 0) await git(this.path, ['commit', '--no-verify', '-q', '-F', '-'], { env: this.env, input: message });
    return files;
  }

  /**
   * Copies the committed files of the branch's tip (as `git archive` gives them, so without
   * `.git`) into `dir`, which must exist and be empty. Returns the commit.
   */
  async archiveTo(dir: string): Promise<string> {
    const commit = this.tip ?? (await git(this.path, ['rev-parse', 'HEAD'], { env: this.env })).trim();
    await new Promise<void>((resolve, reject) => {
      const archive = spawn('git', ['-c', 'core.hooksPath=/dev/null', 'archive', '--format=tar', commit], {
        cwd: this.path,
        env: { ...process.env, ...this.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const tar = spawn('tar', ['-x', '-C', dir], { stdio: ['pipe', 'ignore', 'pipe'] });
      let errors = '';
      let pending = 2;
      let failure: string | undefined;
      const done = (name: string, code: number | null): void => {
        if (code !== 0) failure ??= `${name} failed: ${errors.trim() || `exit ${code}`}`;
        if (--pending === 0) failure ? reject(new Error(failure)) : resolve();
      };
      archive.stderr.on('data', (chunk) => (errors += chunk));
      tar.stderr.on('data', (chunk) => (errors += chunk));
      archive.on('error', (error) => reject(error));
      tar.on('error', (error) => reject(error));
      tar.stdin.on('error', () => {});
      archive.stdout.pipe(tar.stdin);
      archive.on('close', (code) => done('git archive', code));
      tar.on('close', (code) => done('tar', code));
    });
    return commit;
  }

  /**
   * What the branch holds beyond the project's current history: every file that any
   * of its commits touches (also one that a later commit removed again), and whether
   * the remote already has all of it.
   */
  async ahead(): Promise<{ files: string[]; published: boolean }> {
    if (!this.branch) throw new Error('a detached checkout has no branch');
    const ref = this.tip ?? `refs/heads/${this.branch}`;
    // Without rename detection, so that a file moved away is listed under its old path too.
    const touched = await git(this.projectDir, ['log', '--format=', '--name-only', '--no-renames', '-z', `${await this.since(ref)}..${ref}`]);
    const files = [...new Set(touched.split(/[\0\n]/).filter(Boolean))];
    const local = (await git(this.projectDir, ['rev-parse', ref])).trim();
    const remote = await git(this.projectDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${this.branch}`]).catch(() => '');
    return { files, published: remote.trim() === local };
  }

  /**
   * The files the branch changes against where it started, with the lines each adds and
   * removes, for the publish guardrails. A binary file counts as a file with 0 lines. A
   * file that a later commit undid is listed too, with 0 lines, as `ahead` lists it.
   */
  async changes(): Promise<ChangedFile[]> {
    if (!this.branch) throw new Error('a detached checkout has no branch');
    const ref = this.tip ?? `refs/heads/${this.branch}`;
    // Without rename detection, so that a file moved away is listed under its old path too.
    const stat = await git(this.projectDir, ['diff', '--numstat', '--no-renames', '-z', `${await this.since(ref)}...${ref}`]);
    const changed = new Map<string, ChangedFile>();
    for (const entry of stat.split('\0')) {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
      if (match) changed.set(match[3]!, { path: match[3]!, added: Number(match[1]) || 0, removed: Number(match[2]) || 0 });
    }
    for (const path of (await this.ahead()).files) if (!changed.has(path)) changed.set(path, { path, added: 0, removed: 0 });
    return [...changed.values()];
  }

  /** The branch's own changes as a diff, cut at `max` characters; for a critic to read. */
  async diff(max = 60_000): Promise<string> {
    if (!this.branch) throw new Error('a detached checkout has no branch');
    const ref = this.tip ?? `refs/heads/${this.branch}`;
    const diff = await git(this.projectDir, ['diff', '--no-color', '--no-ext-diff', `${await this.since(ref)}...${ref}`]);
    return diff.length > max ? `${diff.slice(0, max)}\n(cut)` : diff;
  }

  /** Where the branch's own changes begin: the merge base with the base branch once one was merged in, otherwise the start point. */
  private async since(ref: string): Promise<string> {
    if (this.base !== undefined) {
      const found = await git(this.projectDir, ['merge-base', ref, `refs/remotes/origin/${this.base}`]).catch(() => '');
      if (found.trim()) return found.trim();
    }
    return this.startPoint;
  }

  /**
   * Merges the base branch, as it is on the remote, into the worktree's branch without
   * committing. `up-to-date` leaves nothing to do; `clean` is staged and ready for
   * `commitMerge`; `conflicted` leaves the conflict markers in the files listed.
   */
  async mergeBase(base: string): Promise<{ result: 'up-to-date' | 'clean' } | { result: 'conflicted'; files: string[] }> {
    if (!this.branch) throw new Error('a detached checkout has no branch');
    const ref = await Checkout.fetchBranch(this.projectDir, base);
    this.base = base;
    if (await gitOk(this.path, ['merge-base', '--is-ancestor', ref, 'HEAD'])) return { result: 'up-to-date' };
    try {
      await git(this.path, ['merge', '--no-ff', '--no-commit', ref], { env: this.env });
      return { result: 'clean' };
    } catch (error) {
      const files = await this.conflictedFiles();
      if (files.length === 0) {
        await this.abortMerge().catch(() => {});
        throw error;
      }
      return { result: 'conflicted', files };
    }
  }

  /** Moves the branch to the remote's copy of it, when the remote has one; a merge left only locally by a failed push is dropped. */
  async resetToRemote(): Promise<void> {
    if (!this.branch) throw new Error('a detached checkout has no branch');
    const remote = `refs/remotes/origin/${this.branch}`;
    if (await gitOk(this.path, ['rev-parse', '--verify', '--quiet', remote])) await git(this.path, ['reset', '--hard', '-q', remote], { env: this.env });
  }

  private async conflictedFiles(): Promise<string[]> {
    return (await git(this.path, ['diff', '--name-only', '--diff-filter=U', '-z'], { env: this.env })).split('\0').filter(Boolean);
  }

  /** Commits the merge in progress, with whatever is in the worktree now. */
  async commitMerge(message: string): Promise<void> {
    await git(this.path, ['add', '-A'], { env: this.env });
    await git(this.path, ['commit', '--no-verify', '-q', '-F', '-'], { env: this.env, input: message });
  }

  /** Abandons the merge in progress and restores the branch as it was. */
  async abortMerge(): Promise<void> {
    await git(this.path, ['merge', '--abort'], { env: this.env });
  }

  /** The files, of those given, that still hold conflict markers (a line starting with `<<<<<<<` and one with `>>>>>>>`). */
  conflictMarkerFiles(files: string[]): string[] {
    return files.filter((file) => {
      const full = join(this.path, file);
      if (!existsSync(full)) return false;
      const text = readFileSync(full, 'utf8');
      return /^<<<<<<<(?: |$)/m.test(text) && /^>>>>>>>(?: |$)/m.test(text);
    });
  }

  async push(): Promise<void> {
    if (!this.branch) throw new Error('a detached checkout has no branch to push');
    const source = this.tip === undefined ? this.branch : `${this.tip}:refs/heads/${this.branch}`;
    await git(this.projectDir, ['push', '--no-verify', '-q', '-u', 'origin', source]);
  }

  /** Removes the worktree. The branch and its commits stay. */
  async close(): Promise<void> {
    await serialized(() => git(this.projectDir, ['worktree', 'remove', '--force', this.path])).catch(() => {});
  }

  /** Removes the worktree and a branch that this checkout made and that was never published. */
  async discard(): Promise<void> {
    await this.close();
    if (!this.branch || !this.created) return;
    const remote = await git(this.projectDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${this.branch}`]).catch(() => '');
    if (remote.trim() === '') await git(this.projectDir, ['branch', '-D', this.branch]).catch(() => {});
  }
}

/** The base of a pull request: the project's current branch when the remote has it, otherwise the fallback. */
export async function baseBranch(projectDir: string, fallback: () => Promise<string>): Promise<string> {
  const current = (await git(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (current !== 'HEAD' && (await gitOk(projectDir, ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${current}`]))) return current;
  return fallback();
}
