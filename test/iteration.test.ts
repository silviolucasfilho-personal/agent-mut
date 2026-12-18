import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { endIteration, gitIn, iterationStatus, startIteration } from '../src/core/iteration.ts';
import { Store } from '../src/core/store.ts';
import { run } from '../src/github/gh.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject } from './helpers.ts';

async function git(dir: string, ...args: string[]): Promise<string> {
  const result = await run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim();
}

/** A project that is a git repository with one commit; `.agent-mut` is ignored. */
async function repo(): Promise<string> {
  const dir = tempProject();
  await git(dir, 'init', '-q');
  writeFileSync(join(dir, '.gitignore'), '.agent-mut\n');
  await commit(dir, 'a.txt', 'first commit');
  return dir;
}

async function commit(dir: string, file: string, message: string): Promise<void> {
  writeFileSync(join(dir, file), `${message}\n`);
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-q', '-m', message);
}

test('the open iteration survives a new Store', () => {
  const dir = tempProject();
  const store = new Store(dir);
  assert.equal(store.iteration, undefined);
  store.setIteration({ title: 'Fix', startedAt: '2026-12-13T10:00:00.000Z', commit: 'abc', branch: 'main', issue: 7, url: 'u' });
  assert.deepEqual(new Store(dir).iteration, { title: 'Fix', startedAt: '2026-12-13T10:00:00.000Z', commit: 'abc', branch: 'main', issue: 7, url: 'u' });
  store.setIteration(undefined);
  assert.equal(new Store(dir).iteration, undefined);
});

test('setting or clearing the open iteration emits the settings change', () => {
  const store = new Store(tempProject());
  const kinds: string[] = [];
  store.on('change', (kind: string) => kinds.push(kind));
  store.setIteration({ title: 'Fix', startedAt: '2026-12-13T10:00:00.000Z', commit: '', branch: 'main' });
  store.setIteration(undefined);
  assert.deepEqual(kinds, ['settings', 'settings']);
});

test('the git helper reads branch, head and the commits since a commit', async () => {
  const dir = await repo();
  const g = gitIn(dir);
  const start = await g.head();
  assert.ok(start);
  assert.ok((await g.branch()).length > 0);
  assert.deepEqual(await g.since(start), { commits: [], files: 0 });

  await commit(dir, 'b.txt', 'second one');
  await commit(dir, 'c.txt', 'third one');
  const since = await g.since(start);
  assert.equal(since?.files, 2);
  assert.equal(since?.commits.length, 2);
  assert.match(since!.commits[0]!, /^[0-9a-f]+ third one$/);
  assert.match(since!.commits[1]!, /^[0-9a-f]+ second one$/);

  assert.equal(await g.since('0000000000000000000000000000000000000000'), undefined);
});

test('start opens a labelled issue that is not a card, and refuses a second one', async () => {
  const dir = await repo();
  const store = new Store(dir);
  const github = new FakeGitHub();
  const started = await startIteration(store, github, 'Tidy "quotes"\nand lines');
  assert.equal(started.ok, true);
  assert.equal(github.issues.length, 1);
  assert.deepEqual(github.issues[0]!.labels, ['iteration']);
  assert.match(github.issues[0]!.body, /Branch: .+\nCommit: [0-9a-f]{40}/);
  assert.ok(github.labels.has('iteration'));
  assert.equal(store.iteration?.issue, 1);
  assert.match(iterationStatus(store), /Open iteration: "Tidy .*issue #1/s);

  const second = await startIteration(store, github, 'Other');
  assert.equal(second.ok, false);
  assert.match(second.message, /already open: "Tidy .*issue #1/s);
  assert.equal(github.issues.length, 1);

  await syncAll(store, github);
  assert.equal(store.allSpecs().length, 0);
});

test('a failure at start leaves no stored iteration', async () => {
  const store = new Store(await repo());
  const github = new FakeGitHub();
  github.createIssue = async () => {
    throw new Error('offline');
  };
  await assert.rejects(startIteration(store, github, 'Fix'), /offline/);
  assert.equal(store.iteration, undefined);
});

test('end lists the commits, closes the issue and clears the state, even in a new Store', async () => {
  const dir = await repo();
  const github = new FakeGitHub();
  await startIteration(new Store(dir), github, 'Two commits');
  await commit(dir, 'b.txt', 'second one');
  await commit(dir, 'c.txt', 'third one');

  const store = new Store(dir);
  const ended = await endIteration(store, github, 'Added two files.');
  assert.equal(ended.ok, true);
  const issue = github.issues[0]!;
  assert.equal(issue.state, 'closed');
  assert.match(issue.body, /Added two files\./);
  assert.match(issue.body, /second one/);
  assert.match(issue.body, /third one/);
  assert.match(issue.body, /2 commits, 2 files changed/);
  assert.equal(store.iteration, undefined);
  assert.match(store.activity().map((e) => e.message).join('\n'), /Ended iteration "Two commits"/);
  assert.equal((await endIteration(store, github, undefined)).ok, false);
});

test('end with no commits records "no commits" and closes the issue', async () => {
  const store = new Store(await repo());
  const github = new FakeGitHub();
  await startIteration(store, github, 'Nothing');
  await endIteration(store, github, undefined);
  assert.equal(github.issues[0]!.state, 'closed');
  assert.match(github.issues[0]!.body, /No commits\./);
});

test('end still closes the issue when the start commit is gone, or when it was closed by hand', async () => {
  const store = new Store(await repo());
  const github = new FakeGitHub();
  await startIteration(store, github, 'Rebased');
  store.setIteration({ ...store.iteration!, commit: '0000000000000000000000000000000000000000' });
  await github.setState(1, 'closed');
  await endIteration(store, github, 'Done');
  assert.equal(github.issues[0]!.state, 'closed');
  assert.match(github.issues[0]!.body, /Commits unavailable/);
  assert.equal(store.iteration, undefined);
});

test('without GitHub the iteration is in the activity log only, and says so', async () => {
  const store = new Store(await repo());
  const started = await startIteration(store, undefined, 'Local');
  assert.match(started.message, /activity log only/);
  assert.equal(store.iteration?.issue, undefined);
  assert.match(iterationStatus(store), /logged only/);
  const ended = await endIteration(store, undefined, 'Done');
  assert.match(ended.message, /logged only/);
  assert.equal(store.iteration, undefined);
  assert.equal(store.activity().filter((e) => e.agent === 'iteration').length, 2);
  assert.equal(iterationStatus(store), 'No iteration is open.');
});
