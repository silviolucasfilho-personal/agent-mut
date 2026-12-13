import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Checkout } from '../src/agents/repo.ts';
import { tempProject } from './helpers.ts';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** `main` and a pushed branch `feat` that adds `feature.txt` and changes `app.txt` when `conflict` is set; main then moves on. */
function diverged(options: { conflict: boolean; mainMoves?: boolean }): { dir: string } {
  const origin = tempProject();
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const dir = tempProject();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'dev@example.com');
  git(dir, 'config', 'user.name', 'Dev');
  writeFileSync(join(dir, 'app.txt'), 'version 1\n');
  writeFileSync(join(dir, '.gitignore'), '.agent-mut/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(dir, 'feature.txt'), 'feature\n');
  if (options.conflict) writeFileSync(join(dir, 'app.txt'), 'version feat\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'feature');
  git(dir, 'push', '-q', 'origin', 'feat');
  git(dir, 'checkout', '-q', 'main');
  if (options.mainMoves !== false) {
    writeFileSync(join(dir, options.conflict ? 'app.txt' : 'other.txt'), 'from main\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'main moves');
    git(dir, 'push', '-q', 'origin', 'main');
  }
  return { dir };
}

async function open(dir: string): Promise<Checkout> {
  return Checkout.open(dir, 's1', 'feat', await Checkout.fetchBranch(dir, 'feat'));
}

test('a branch that is up to date with its base gets no merge and no commit', async () => {
  const { dir } = diverged({ conflict: false, mainMoves: false });
  const checkout = await open(dir);
  const before = git(dir, 'rev-parse', 'feat');
  assert.deepEqual(await checkout.mergeBase('main'), { result: 'up-to-date' });
  assert.equal(git(dir, 'rev-parse', 'feat'), before);
  await checkout.close();
});

test('a clean merge is staged, committed as a merge and pushed; files from the base do not count as the branch\'s changes', async () => {
  const { dir } = diverged({ conflict: false });
  const checkout = await open(dir);
  assert.deepEqual(await checkout.mergeBase('main'), { result: 'clean' });
  await checkout.commitMerge("Merge branch 'main' into feat\n");
  await checkout.push();
  assert.equal(git(dir, 'rev-list', '--parents', '-n', '1', 'feat').split(' ').length, 3);
  assert.equal(git(dir, 'rev-parse', 'feat'), git(dir, 'rev-parse', 'origin/feat'));
  assert.deepEqual((await checkout.ahead()).files, ['feature.txt']);
  assert.deepEqual((await checkout.changes()).map((c) => c.path), ['feature.txt']);
  await checkout.close();
});

test('a conflict leaves markers in the files, which are found until they are resolved', async () => {
  const { dir } = diverged({ conflict: true });
  const checkout = await open(dir);
  assert.deepEqual(await checkout.mergeBase('main'), { result: 'conflicted', files: ['app.txt'] });
  assert.match(readFileSync(join(checkout.path, 'app.txt'), 'utf8'), /^<<<<<<< /m);
  assert.deepEqual(checkout.conflictMarkerFiles(['app.txt']), ['app.txt']);
  writeFileSync(join(checkout.path, 'app.txt'), 'version feat\nfrom main\n');
  assert.deepEqual(checkout.conflictMarkerFiles(['app.txt']), []);
  await checkout.commitMerge('Merge\n');
  assert.equal(git(checkout.path, 'status', '--porcelain'), '');
  await checkout.close();
});

test('an abandoned merge restores the branch', async () => {
  const { dir } = diverged({ conflict: true });
  const checkout = await open(dir);
  const before = git(dir, 'rev-parse', 'feat');
  await checkout.mergeBase('main');
  await checkout.abortMerge();
  assert.equal(git(dir, 'rev-parse', 'feat'), before);
  assert.equal(git(checkout.path, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(checkout.path, 'app.txt'), 'utf8'), 'version feat\n');
  await checkout.close();
});

test('a merge committed locally but never pushed is dropped on the next round, so the merge is redone and can be pushed', async () => {
  const { dir } = diverged({ conflict: false });
  const first = await open(dir);
  await first.mergeBase('main');
  await first.commitMerge('Merge\n');
  // The push failed: the local branch is ahead of the remote.
  await first.close();
  assert.notEqual(git(dir, 'rev-parse', 'feat'), git(dir, 'rev-parse', 'origin/feat'));

  const second = await open(dir);
  await second.resetToRemote();
  assert.equal(git(dir, 'rev-parse', 'feat'), git(dir, 'rev-parse', 'origin/feat'));
  assert.deepEqual(await second.mergeBase('main'), { result: 'clean' });
  await second.commitMerge('Merge\n');
  await second.push();
  assert.equal(git(dir, 'rev-parse', 'feat'), git(dir, 'rev-parse', 'origin/feat'));
  assert.equal(git(dir, 'rev-list', '--parents', '-n', '1', 'origin/feat').split(' ').length, 3);
  await second.close();
});
