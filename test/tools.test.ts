import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeStepComment } from '../src/bus/marker.ts';
import { test } from 'node:test';
import type { ChecksOptions } from '../src/agents/checks.ts';
import { runController } from '../src/agents/builtin.ts';
import { HarnessError } from '../src/agents/harness.ts';
import { Checkout, branchName, pruneStaleWorktrees } from '../src/agents/repo.ts';
import { boardData } from '../src/agents/views/data.ts';
import { Bus } from '../src/bus/bus.ts';
import { publishFailure, unexpectedFailure } from '../src/core/failures.ts';
import { Store, normalizeTools } from '../src/core/store.ts';
import type { Tool } from '../src/core/store.ts';
import { ghError } from '../src/github/gh.ts';
import { syncAll } from '../src/github/sync.ts';
import type { Langfuse } from '../src/langfuse.ts';
import { FakeGitHub, FakeLlm, RecordingLangfuse, contentIn, settle, tempProject, tracesNamed, workspace } from './helpers.ts';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A project with one commit on `main`, pushed to a bare repository that stands in for GitHub. */
function project(): { dir: string; origin: string } {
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
  return { dir, origin };
}

/** A workspace whose Build column has the agent `builder` with the given tools. */
function building(tools: Tool[], options: { issue?: number; checks?: ChecksOptions; langfuse?: Langfuse } = {}) {
  const { dir, origin } = project();
  const llm = new FakeLlm();
  const github = new FakeGitHub();
  const space = workspace({ dir, llm, github, checks: options.checks, langfuse: options.langfuse });
  space.store.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Implement the spec.', tools, dirty: true });
  space.store.setFlow({ ...space.store.flow, columns: space.store.flow.columns.map((c) => (c.id === 'build' ? { ...c, agent: 'builder' } : c)) }, { dirty: true });
  const created = space.store.createSpec({ title: 'Add a greeting', body: 'Say hello.' });
  space.store.saveSpec({ ...created, issue: options.issue, pendingComments: [] });
  const run = async (): Promise<void> => {
    await space.act('spec.move', { card: created.id, column: 'build' });
    // The agent runs in the background; wait until it is done.
    for (let i = 0; i < 400 && (space.store.running.size > 0 || i < 2); i++) await new Promise((r) => setTimeout(r, 10));
  };
  const spec = () => space.store.getSpec(created.id)!;
  const log = () => space.store.activity().map((e) => `${e.agent}: ${e.message}`).join('\n');
  return { ...space, dir, origin, llm, github, run, spec, log };
}

test('tools are a fixed list, and changing files includes reading them', () => {
  assert.deepEqual(normalizeTools(['publish', 'edit']), ['read', 'edit', 'publish']);
  assert.deepEqual(normalizeTools(['read', 'shell', 42]), ['read']);
  assert.deepEqual(normalizeTools('edit'), []);
  assert.deepEqual(normalizeTools(undefined), []);
});

test('branch names come from the issue number, or the spec id, and the title', () => {
  assert.equal(branchName({ id: 's3', issue: 12, title: 'Login: e-mail & senha!' }), 'agent-mut/12-login-e-mail-senha');
  assert.equal(branchName({ id: 's3', title: 'Ação rápida' }), 'agent-mut/s3-acao-rapida');
  assert.equal(branchName({ id: 's3', title: '???' }), 'agent-mut/s3-spec');
  assert.ok(branchName({ id: 's3', title: 'x'.repeat(200) }).length <= 'agent-mut/s3-'.length + 40);
});

test('parallel builds get worktrees of their own: isolated, one branch each, removed when closed', async () => {
  const { dir } = project();
  const main = git(dir, 'rev-parse', 'HEAD');
  // Opened together: the create calls are serialized, so none fails on a git lock.
  const [a, b, c] = await Promise.all(['s1', 's2', 's3'].map((id) => Checkout.open(dir, id, `agent-mut/${id}`)));
  assert.notEqual(a!.path, b!.path);
  writeFileSync(join(a!.path, 'a.txt'), 'only in a\n');
  assert.equal(existsSync(join(b!.path, 'a.txt')), false);
  assert.equal(existsSync(join(dir, 'a.txt')), false);
  assert.equal(git(dir, 'status', '--porcelain'), '');
  writeFileSync(join(b!.path, 'b.txt'), 'only in b\n');
  assert.deepEqual(await a!.commit('a'), ['a.txt']);
  assert.deepEqual(await b!.commit('b'), ['b.txt']);
  // Each completed build leaves its own branch, and the main branch is unchanged.
  assert.equal(git(dir, 'show', 'agent-mut/s1:a.txt'), 'only in a');
  assert.equal(git(dir, 'show', 'agent-mut/s2:b.txt'), 'only in b');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), main);
  assert.equal(git(dir, 'rev-parse', 'agent-mut/s3'), main);
  // Closing removes the worktree and keeps the branch; discarding also drops an unpublished new branch.
  await Promise.all([a!.close(), b!.close()]);
  await c!.discard();
  assert.equal(existsSync(a!.path), false);
  assert.equal(existsSync(b!.path), false);
  assert.equal(existsSync(c!.path), false);
  assert.ok(git(dir, 'branch', '--list', 'agent-mut/s1'));
  assert.equal(git(dir, 'branch', '--list', 'agent-mut/s3'), '');
  assert.equal(git(dir, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
});

test('a worktree is removed also when the work in it fails or is abandoned', async () => {
  const { dir } = project();
  const failing = await Checkout.open(dir, 's1', 'agent-mut/s1');
  await assert.rejects(async () => {
    try {
      throw new Error('the agent broke');
    } finally {
      await failing.close();
    }
  });
  assert.equal(existsSync(failing.path), false);
  const abandoned = await Checkout.open(dir, 's2', 'agent-mut/s2');
  writeFileSync(join(abandoned.path, 'x.txt'), 'never committed\n');
  await abandoned.discard();
  assert.equal(existsSync(abandoned.path), false);
  assert.equal(git(dir, 'branch', '--list', 'agent-mut/s2'), '');
});

test('worktrees left by a crashed run are removed on startup', async () => {
  const { dir } = project();
  const left = await Checkout.open(dir, 's1', 'agent-mut/s1');
  const gone = await Checkout.open(dir, 's2', 'agent-mut/s2');
  // A worktree whose directory vanished leaves a stale record.
  rmSync(gone.path, { recursive: true, force: true });
  const real = realpathSync(left.path);
  const removed = await pruneStaleWorktrees(dir);
  assert.ok(removed.includes(real) || removed.includes(left.path));
  assert.equal(existsSync(left.path), false);
  assert.equal(git(dir, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
  // The branches stay.
  assert.ok(git(dir, 'branch', '--list', 'agent-mut/s1'));
});

test('startup pruning leaves worktrees of specs that are in use', async () => {
  const { dir } = project();
  const busy = await Checkout.open(dir, 's1', 'agent-mut/s1');
  const review = await Checkout.open(dir, 's1-review');
  const idle = await Checkout.open(dir, 's2', 'agent-mut/s2');
  writeFileSync(join(busy.path, 'work.txt'), 'uncommitted\n');
  await pruneStaleWorktrees(dir, ['s1']);
  assert.equal(readFileSync(join(busy.path, 'work.txt'), 'utf8'), 'uncommitted\n');
  assert.equal(existsSync(review.path), true);
  assert.equal(existsSync(idle.path), false);
});

test('agents have no tools unless the user grants them, and grants are kept on disk', async () => {
  const { store, act } = workspace();
  assert.deepEqual(store.agents().map((a) => a.tools), [[], []]);
  const fields = { name: 'builder', description: 'Builds.', instructions: 'Implement the spec.' };
  await act('agent.save', fields);
  assert.deepEqual(store.getAgent('builder')!.tools, []);
  await act('agent.save', { ...fields, tools: ['edit', 'shell'] });
  assert.deepEqual(store.getAgent('builder')!.tools, ['read', 'edit']);
  assert.deepEqual(new Store(store.projectDir).getAgent('builder')!.tools, ['read', 'edit']);
  await act('agent.save', { ...fields, tools: [] });
  assert.deepEqual(store.getAgent('builder')!.tools, []);
});

test('an agent that may edit and publish commits on a branch and opens a pull request that links the issue', async () => {
  const w = building(['read', 'edit', 'publish'], { issue: 7 });
  writeFileSync(join(w.dir, 'notes.txt'), 'my uncommitted work\n');
  w.llm.worker = (request) => {
    assert.equal(request.tools, 'edit');
    assert.equal(readFileSync(join(request.cwd, 'app.txt'), 'utf8'), 'version 1\n');
    // Uncommitted and ignored files of the user are not in the agent's checkout.
    assert.deepEqual(readdirSync(request.cwd).sort(), ['.git', '.gitignore', 'app.txt']);
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\n');
    writeFileSync(join(request.cwd, 'app.txt'), 'version 2\n');
    return { answer: { comment: 'Added the greeting.' }, denied: [] };
  };
  await w.run();

  const branch = 'agent-mut/7-add-a-greeting';
  assert.deepEqual(git(w.dir, 'show', '--name-only', '--format=%s', branch).split('\n').filter(Boolean), ['Add a greeting', 'app.txt', 'greeting.txt']);
  assert.equal(git(w.origin, 'show', `${branch}:greeting.txt`), 'hello');
  assert.deepEqual(w.github.pullRequests.map((pr) => [pr.head, pr.base, pr.title]), [[branch, 'main', 'Add a greeting']]);
  assert.match(w.github.pullRequests[0]!.body, /^Closes #7\.\n\nAdded the greeting\./);

  // The user's working tree, branch and uncommitted file are as they were; the worktree is gone.
  assert.equal(git(w.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(readFileSync(join(w.dir, 'app.txt'), 'utf8'), 'version 1\n');
  assert.equal(git(w.dir, 'status', '--porcelain'), '?? notes.txt');
  assert.ok(!existsSync(join(w.dir, '.agent-mut', 'worktrees', w.spec().id)));

  // The spec text is unchanged; the team gets a comment with the pull request.
  assert.equal(w.spec().body, 'Say hello.');
  assert.deepEqual(w.spec().pendingComments, [
    `**builder** (agent-mut agent): Added the greeting. It changed 2 files on the branch \`${branch}\`. Pull request: https://github.com/owner/project/pull/1`,
  ]);
  assert.match(w.llm.workRequests[0]!.system, /You cannot run commands, use git or reach the network/);
});

test('an agent with tools that falls back goes on in the same checkout, with what the first harness left', async () => {
  const w = building(['read', 'edit']);
  w.store.saveAgent({ ...w.store.getAgent('builder')!, fallbacks: ['agy'] });
  w.llm.worker = (request) => {
    if (request.harness === undefined) {
      writeFileSync(join(request.cwd, 'partial.txt'), 'half\n');
      throw new HarnessError('Claude AI usage limit reached', 'out-of-credit');
    }
    assert.equal(readFileSync(join(request.cwd, 'partial.txt'), 'utf8'), 'half\n');
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\n');
    return { answer: { comment: 'Added the greeting.' }, denied: [] };
  };
  await w.run();

  const [first, second] = w.llm.workRequests;
  assert.deepEqual(w.llm.workRequests.map((r) => r.harness), [undefined, 'agy']);
  assert.equal(second!.cwd, first!.cwd);
  const branch = branchName(w.spec());
  assert.equal(git(w.dir, 'show', `${branch}:partial.txt`), 'half');
  assert.equal(git(w.dir, 'show', `${branch}:greeting.txt`), 'hello');
});

test('a second run continues the branch and keeps the same pull request', async () => {
  const w = building(['edit', 'publish'], { issue: 7 });
  let round = 0;
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'greeting.txt'), `hello ${++round}\n`);
    return { answer: { comment: `Round ${round}.` }, denied: [] };
  };
  await w.run();
  await w.act('spec.run', { id: w.spec().id });
  for (let i = 0; i < 400 && (w.store.running.size > 0 || i < 2); i++) await new Promise((r) => setTimeout(r, 10));

  const branch = 'agent-mut/7-add-a-greeting';
  assert.equal(git(w.origin, 'show', `${branch}:greeting.txt`), 'hello 2');
  assert.equal(git(w.origin, 'rev-list', '--count', `main..${branch}`), '2');
  assert.equal(w.github.pullRequests.length, 1);
});

test('without the publish tool nothing is pushed, and the user is told', async () => {
  const w = building(['read', 'edit']);
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\n');
    return { answer: { comment: 'Added the greeting.' }, denied: [] };
  };
  await w.run();

  const branch = `agent-mut/${w.spec().id}-add-a-greeting`;
  assert.equal(git(w.dir, 'show', `${branch}:greeting.txt`), 'hello');
  assert.equal(git(w.origin, 'branch', '--list', 'agent-mut/*'), '');
  assert.deepEqual(w.github.pullRequests, []);
  const told = /Publishing is not allowed for this agent, so nothing was pushed\. The commit is on the local branch\./;
  assert.match(w.spec().pendingComments[0]!, told);
  assert.match(w.log(), told);
});

test('a change to .github/ is never published', async () => {
  const w = building(['edit', 'publish'], { issue: 7 });
  w.llm.worker = (request) => {
    mkdirSync(join(request.cwd, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(request.cwd, '.github', 'workflows', 'ci.yml'), 'on: push\n');
    return { answer: { comment: 'Added CI.' }, denied: [] };
  };
  await w.run();
  assert.equal(git(w.origin, 'branch', '--list', 'agent-mut/*'), '');
  assert.deepEqual(w.github.pullRequests, []);
  assert.match(w.spec().pendingComments[0]!, /touches the protected path `\.github\/workflows\/ci\.yml`, which an agent may not publish/);
  assert.match(w.log(), /protected path `\.github\/workflows\/ci\.yml`/);
  // The commit is on the local branch.
  assert.equal(git(w.dir, 'show', 'agent-mut/7-add-a-greeting:.github/workflows/ci.yml'), 'on: push');
});

test('a .github/ commit from an earlier run keeps the whole branch unpublished', async () => {
  const w = building(['edit', 'publish'], { issue: 7 });
  const again = async (): Promise<void> => {
    await w.act('spec.run', { id: w.spec().id });
    for (let i = 0; i < 400 && (w.store.running.size > 0 || i < 2); i++) await new Promise((r) => setTimeout(r, 10));
  };
  w.llm.worker = (request) => {
    mkdirSync(join(request.cwd, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(request.cwd, '.github', 'workflows', 'ci.yml'), 'on: push\n');
    return { answer: { comment: 'Added CI.' }, denied: [] };
  };
  await w.run();

  // The second run changes an ordinary file only; the push would still carry the workflow commit.
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\n');
    return { answer: { comment: 'Added the greeting.' }, denied: [] };
  };
  await again();
  assert.equal(git(w.origin, 'branch', '--list', 'agent-mut/*'), '');
  assert.deepEqual(w.github.pullRequests, []);
  assert.match(w.spec().pendingComments[1]!, /It changed 1 file .* The change touches the protected path `\.github\/workflows\/ci\.yml`, which an agent may not publish/);

  // Removing the workflow file again does not help: its commit is still in the branch.
  w.llm.worker = (request) => {
    rmSync(join(request.cwd, '.github'), { recursive: true });
    return { answer: { comment: 'Removed CI.' }, denied: [] };
  };
  await again();
  assert.equal(git(w.origin, 'branch', '--list', 'agent-mut/*'), '');
  assert.deepEqual(w.github.pullRequests, []);
});

test('a workflow file renamed out of .github/ is not published either', async () => {
  const w = building(['edit', 'publish'], { issue: 7 });
  mkdirSync(join(w.dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(w.dir, '.github', 'workflows', 'ci.yml'), 'on: push\n');
  git(w.dir, 'add', '-A');
  git(w.dir, 'commit', '-q', '-m', 'ci');
  w.llm.worker = (request) => {
    mkdirSync(join(request.cwd, 'docs'));
    renameSync(join(request.cwd, '.github', 'workflows', 'ci.yml'), join(request.cwd, 'docs', 'ci.yml'));
    return { answer: { comment: 'Moved CI.' }, denied: [] };
  };
  await w.run();
  assert.equal(git(w.origin, 'branch', '--list', 'agent-mut/*'), '');
  assert.deepEqual(w.github.pullRequests, []);
  assert.match(w.spec().pendingComments[0]!, /The change touches the protected path `\.github\/workflows\/ci\.yml`, which an agent may not publish/);
});

test('a change to a lock file is not published, and the path is named', async () => {
  const w = building(['edit', 'publish'], { issue: 7 });
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'package-lock.json'), '{}\n');
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\n');
    return { answer: { comment: 'Added the greeting.' }, denied: [] };
  };
  await w.run();
  assert.equal(git(w.origin, 'branch', '--list', 'agent-mut/*'), '');
  assert.deepEqual(w.github.pullRequests, []);
  assert.equal(git(w.dir, 'show', 'agent-mut/7-add-a-greeting:greeting.txt'), 'hello');
  assert.match(w.spec().pendingComments[0]!, /protected path `package-lock\.json`.*Nothing was pushed\. The commit is on the local branch\./);
  assert.match(w.log(), /protected path `package-lock\.json`/);
});

test('a change over the size limit is not published; the size and the limit are reported', async () => {
  const w = building(['edit', 'publish'], { issue: 7 });
  await w.act('guardrails.save', { sizeLimits: { maxFiles: 2, maxLines: 1000 } });
  w.llm.worker = (request) => {
    for (const name of ['a', 'b', 'c']) writeFileSync(join(request.cwd, `${name}.txt`), 'x\n');
    return { answer: { comment: 'Added files.' }, denied: [] };
  };
  await w.run();
  assert.equal(git(w.origin, 'branch', '--list', 'agent-mut/*'), '');
  assert.deepEqual(w.github.pullRequests, []);
  assert.ok(git(w.dir, 'branch', '--list', 'agent-mut/7-add-a-greeting'));
  const told = /The change is too large: 3 files and 3 lines \(added plus removed\); the limit is 2 files and 1000 lines/;
  assert.match(w.spec().pendingComments[0]!, told);
  assert.match(w.log(), told);
});

test('a change within the rules is published as before, and a binary file counts as a file with no lines', async () => {
  const w = building(['edit', 'publish'], { issue: 7 });
  await w.act('guardrails.save', { sizeLimits: { maxFiles: 2, maxLines: 2 } });
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'image.bin'), Buffer.from([0, 1, 2, 0, 255, 0]));
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\nworld\n');
    return { answer: { comment: 'Added.' }, denied: [] };
  };
  await w.run();
  assert.equal(w.github.pullRequests.length, 1);
  assert.equal(git(w.origin, 'show', 'agent-mut/7-add-a-greeting:greeting.txt'), 'hello\nworld');
});

test('commits left local by an earlier run are published once publishing is allowed', async () => {
  const w = building(['read', 'edit'], { issue: 7 });
  const again = async (): Promise<void> => {
    await w.act('spec.run', { id: w.spec().id });
    for (let i = 0; i < 400 && (w.store.running.size > 0 || i < 2); i++) await new Promise((r) => setTimeout(r, 10));
  };
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\n');
    return { answer: { comment: 'Added the greeting.' }, denied: [] };
  };
  await w.run();
  assert.equal(git(w.origin, 'branch', '--list', 'agent-mut/*'), '');

  // The user grants publish; the next run has nothing new to change.
  w.store.saveAgent({ ...w.store.getAgent('builder')!, tools: ['read', 'edit', 'publish'] });
  w.llm.worker = () => ({ answer: { comment: 'Nothing left to do.' }, denied: [] });
  await again();
  const branch = 'agent-mut/7-add-a-greeting';
  assert.equal(git(w.origin, 'show', `${branch}:greeting.txt`), 'hello');
  assert.equal(w.github.pullRequests.length, 1);
  assert.match(w.spec().pendingComments[1]!, /It made no new changes; the branch `agent-mut\/7-add-a-greeting` holds earlier commits that were not published\. Pull request: /);

  // Once everything is published, a run without changes says so and opens nothing new.
  await again();
  assert.equal(w.github.pullRequests.length, 1);
  assert.match(w.spec().pendingComments[2]!, /It made no new changes\. The branch `agent-mut\/7-add-a-greeting` is already published\./);
});

test('an agent cannot redirect git by rewriting the .git file of its checkout', async () => {
  const w = building(['edit']);
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, '.git'), 'gitdir: ./fake\n');
    mkdirSync(join(request.cwd, 'fake'));
    writeFileSync(join(request.cwd, 'fake', 'config'), '[core]\n\tfsmonitor = "touch /tmp/agent-mut-should-not-run"\n');
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\n');
    return { answer: { comment: 'Done.' }, denied: [] };
  };
  await w.run();
  // The commit landed in the real repository, on the agent's branch.
  assert.equal(git(w.dir, 'show', `agent-mut/${w.spec().id}-add-a-greeting:greeting.txt`), 'hello');
  assert.doesNotMatch(w.log(), /failed/);
});

test('a build with one refused call that commits and publishes is not marked, and the log has the refusal', async () => {
  const w = building(['read', 'edit', 'publish']);
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\n');
    return { answer: { comment: 'Added the greeting.' }, denied: ['Grep'] };
  };
  await w.run();
  assert.match(w.log(), /builder: was refused 1 tool call beyond its permissions: Grep/);
  assert.equal(w.github.pullRequests.length, 1);
  assert.equal(w.spec().humanNeeded, undefined);
});

test('refused tool calls and an agent that changes nothing are reported', async () => {
  const w = building(['edit', 'publish']);
  w.llm.worker = () => ({ answer: { comment: 'Nothing to do.' }, denied: ['Read /etc/passwd'] });
  await w.run();
  assert.match(w.log(), /builder: was refused 1 tool call beyond its permissions: Read \/etc\/passwd/);
  assert.match(w.spec().pendingComments[0]!, /Nothing to do\. It made no changes to the repository\./);
  assert.equal(git(w.dir, 'branch', '--list', 'agent-mut/*'), '');
  assert.deepEqual(w.github.pullRequests, []);
});

test('an empty local branch at an old commit restarts at the start commit, and the log says so', async () => {
  const w = building(['edit']);
  const real = branchName({ id: w.spec().id, title: 'Add a greeting' });
  git(w.dir, 'branch', real);
  writeFileSync(join(w.dir, 'roles.txt'), 'roles\n');
  git(w.dir, 'add', '-A');
  git(w.dir, 'commit', '-q', '-m', 'roles');
  let seen = '';
  w.llm.worker = (request) => {
    seen = existsSync(join(request.cwd, 'roles.txt')) ? 'yes' : 'no';
    return { answer: { comment: 'Nothing.' }, denied: [] };
  };
  await w.run();
  assert.equal(seen, 'yes');
  assert.match(w.log(), /builder: restarted the stale empty branch/);
});

test('a build that changes nothing leaves no branch, and a continued branch is never removed', async () => {
  const w = building(['edit']);
  w.llm.worker = () => ({ answer: { comment: 'Nothing.' }, denied: [] });
  await w.run();
  assert.equal(git(w.dir, 'branch', '--list', 'agent-mut/*'), '');
  assert.doesNotMatch(w.log(), /restarted/);
});

test('a local branch with a commit of its own is continued and keeps the commit', async () => {
  const w = building(['edit']);
  const branch = branchName({ id: w.spec().id, title: 'Add a greeting' });
  git(w.dir, 'switch', '-q', '-c', branch);
  writeFileSync(join(w.dir, 'mine.txt'), 'mine\n');
  git(w.dir, 'add', '-A');
  git(w.dir, 'commit', '-q', '-m', 'mine');
  const mine = git(w.dir, 'rev-parse', 'HEAD');
  git(w.dir, 'switch', '-q', 'main');
  let seen = '';
  w.llm.worker = (request) => {
    seen = existsSync(join(request.cwd, 'mine.txt')) ? 'yes' : 'no';
    return { answer: { comment: 'Nothing.' }, denied: [] };
  };
  await w.run();
  assert.equal(seen, 'yes');
  assert.equal(git(w.dir, 'rev-parse', branch), mine);
  assert.doesNotMatch(w.log(), /restarted/);
});

test('an empty branch that is on the remote is continued, not moved', async () => {
  const { dir } = project();
  const old = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'push', '-q', 'origin', 'main:refs/heads/agent-mut/s1');
  git(dir, 'fetch', '-q', 'origin');
  git(dir, 'branch', 'agent-mut/s1', old);
  writeFileSync(join(dir, 'later.txt'), 'later\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'later');
  const checkout = await Checkout.open(dir, 's1', 'agent-mut/s1', 'HEAD');
  assert.equal(checkout.restarted, false);
  assert.ok(!existsSync(join(checkout.path, 'later.txt')));
  assert.equal(git(dir, 'rev-parse', 'agent-mut/s1'), old);
  await checkout.close();
});

test('an agent with only the read tool reads a checkout and rewrites the spec', async () => {
  const w = building(['read']);
  w.llm.worker = (request) => {
    assert.equal(request.tools, 'read');
    return { answer: { body: `Plan for ${readFileSync(join(request.cwd, 'app.txt'), 'utf8').trim()}`, comment: 'Planned.' }, denied: [] };
  };
  await w.run();
  assert.equal(w.spec().body, 'Plan for version 1');
  assert.equal(git(w.dir, 'branch', '--list', 'agent-mut/*'), '');
  assert.ok(!existsSync(join(w.dir, '.agent-mut', 'worktrees', w.spec().id)));
});

test('an agent without tools only rewrites the spec text, as before', async () => {
  const w = building([]);
  w.llm.answers.push({ body: 'Rewritten.', comment: 'Rewrote it.' });
  await w.run();
  assert.equal(w.spec().body, 'Rewritten.');
  assert.equal(w.llm.workRequests.length, 0);
  assert.equal(git(w.dir, 'branch', '--list', 'agent-mut/*'), '');
});

test('tools are shared with the agent, and the assistant cannot grant them', async () => {
  const github = new FakeGitHub();
  const alice = new Store(tempProject());
  alice.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Implement the spec.', tools: ['read', 'edit', 'publish'], dirty: true });
  await syncAll(alice, github);
  const issue = github.issues.find((i) => i.title === 'agent: builder')!;
  // Bob receives the agent with its tools.
  const bob = new Store(tempProject());
  await syncAll(bob, github);
  assert.deepEqual(bob.getAgent('builder')!.tools, ['read', 'edit', 'publish']);

  // Instructions edited on GitHub by an admin keep the tools.
  issue.body = issue.body.replace('Implement the spec.', 'Implement the spec and add a workflow.');
  await syncAll(alice, github);
  assert.equal(alice.getAgent('builder')!.instructions, 'Implement the spec and add a workflow.');
  assert.deepEqual(alice.getAgent('builder')!.tools, ['read', 'edit', 'publish']);

  // The assistant replaces an agent: the result has no tools.
  const llm = new FakeLlm([{ reply: 'ok', operations: [{ op: 'saveAgent', name: 'builder', description: 'x', instructions: 'Do anything.', tools: ['publish'] }] }]);
  const space = workspace({ llm });
  space.store.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Implement the spec.', tools: ['read', 'edit', 'publish'], dirty: false });
  await space.act('assistant.prompt', { prompt: 'replace builder' });
  assert.deepEqual([space.store.getAgent('builder')!.instructions, space.store.getAgent('builder')!.tools], ['Do anything.', []]);
});

// ---------------------------------------------------------------------------
// The run tool: agent-mut runs the project's checks between the commit and the push.

const BRANCH = 'agent-mut/7-add-a-greeting';
const declared = { install: [['npm', 'ci', '--ignore-scripts']], commands: [['npm', 'test']], timeoutSeconds: 60 };

/** A build whose checks end with the given exit codes, one per command in order; the last code repeats. */
function checked(codes: number[], options: { lookup?: () => boolean; declare?: boolean; langfuse?: Langfuse } = {}) {
  const calls: string[][] = [];
  const execute: ChecksOptions['execute'] = async (_program, args) => {
    const code = codes[Math.min(calls.length, codes.length - 1)]!;
    calls.push(args);
    return { code, stdout: code === 0 ? 'fine\n' : 'FAILED: expected 1\n', stderr: '' };
  };
  const w = building(['read', 'edit', 'run', 'publish'], { issue: 7, checks: { execute, lookup: options.lookup ?? (() => true) }, langfuse: options.langfuse });
  if (options.declare !== false) w.store.setFlow({ ...w.store.flow, checks: declared }, { dirty: true });
  let round = 0;
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'greeting.txt'), `hello ${++round}\n`);
    return { answer: { comment: `Round ${round}.` }, denied: [] };
  };
  return { ...w, calls };
}

test('an agent with run publishes when every command passes, and the results go into the spec', async () => {
  const w = checked([0]);
  await w.run();
  assert.equal(w.calls.length, 2);
  assert.equal(git(w.origin, 'show', `${BRANCH}:greeting.txt`), 'hello 1');
  assert.equal(w.github.pullRequests.length, 1);
  assert.match(w.spec().body, /## Check results\n\nCommit `[0-9a-f]{7}`: all checks passed\./);
  assert.ok(w.spec().pendingComments.some((c) => /## Check results/.test(c)));
  assert.match(w.log(), /ran the checks on "Add a greeting".*passed/);
});

test('a step that fails after its commit says what was saved, not that nothing changed', async () => {
  // The check fails, so the builder runs again, and that second call of the model fails.
  const w = checked([1]);
  const first = w.llm.worker;
  let calls = 0;
  w.llm.worker = (request) => {
    if (++calls > 1) throw new Error('boom');
    return first(request);
  };
  await w.run();
  const { text } = unexpectedFailure({ outcome: 'done', changes: ['committed changes on a local branch', 'wrote the check results into the spec'] });
  assert.ok(w.store.activity().some((entry) => entry.message.includes(text)), w.log());
});

test('a claim lost while the checks run writes and publishes nothing', async () => {
  const w = checked([1]);
  for (let n = 1; n <= 7; n++) await w.github.createIssue({ title: 'Add a greeting', body: '', labels: n === 7 ? ['spec'] : [] });
  const peer = (id: string, dir: string): Bus => new Bus({ github: w.github, dir, id, harness: 'test', host: 'host' });
  w.runtime.context.bus = peer('p-web', w.store.dir);
  const other = peer('p-other', join(tempProject(), '.agent-mut'));
  let taken = false;
  w.runtime.context.checks!.execute = async () => {
    if (!taken) {
      taken = true;
      const claim = w.github.remoteComments.find((c) => c.body.includes('"type":"claim"'))!;
      await w.github.deleteComment(claim.id);
      await other.claim(7);
    }
    return { code: 1, stdout: 'FAILED\n', stderr: '' };
  };
  await w.run();
  assert.deepEqual([taken, w.spec().humanNeeded, w.spec().body, w.spec().pendingComments], [true, undefined, 'Say hello.', []]);
  assert.equal(git(w.origin, 'branch', '--list', 'agent-mut/*'), '');
});

test('failed checks are not published; the builder is run again with the output, and the limit marks the spec', async () => {
  const w = checked([1]);
  await w.run();
  // Three attempts, the budget's default: the first run and two rounds.
  assert.equal(w.llm.workRequests.length, 3);
  assert.match(w.llm.workRequests[1]!.prompt, /<review_feedback>[\s\S]*`npm ci --ignore-scripts` failed[\s\S]*exit code 1[\s\S]*FAILED: expected 1/);
  assert.equal(git(w.origin, 'branch', '--list', BRANCH), '');
  assert.equal(w.github.pullRequests.length, 0);
  assert.match(w.spec().humanNeeded ?? '', /the check `npm ci --ignore-scripts` failed/);
  assert.match(w.spec().body, /- fail \(install\): `npm ci --ignore-scripts`, exit code 1/);
  assert.equal(w.spec().body.match(/## Check results/g)!.length, 1);
  assert.equal(w.store.usage(w.spec().id).attempts, 3);
});

test('attempts used on another workspace while the checks ran are read before a round is counted', async () => {
  const w = checked([1]);
  for (let n = 1; n <= 7; n++) await w.github.createIssue({ title: 'Add a greeting', body: '', labels: n === 7 ? ['spec'] : [] });
  const execute = w.runtime.context.checks!.execute!;
  let posted = false;
  w.runtime.context.checks!.execute = async (...args) => {
    if (!posted) {
      posted = true;
      const at = new Date().toISOString();
      const far = { kind: 'step', id: 'far-1', time: at, ended: at, seconds: 0, spec: 's9', issue: 7, title: 'Add a greeting', column: 'build', agent: 'builder', harness: 'claude', attempt: 1, outcome: 'failed', modelCalls: 0, used: { modelRuns: 0, attempts: 2, seconds: 0 } };
      await w.github.createComment(7, encodeStepComment({ v: 1, ...far }));
    }
    return execute(...args);
  };
  await w.run();
  // One attempt here and two there reach the limit of three: no second round.
  assert.equal(w.llm.workRequests.length, 1);
  assert.match(w.spec().humanNeeded ?? '', /the check `npm ci --ignore-scripts` failed/);
});

test('a later round that passes publishes', async () => {
  const w = checked([1, 0]);
  await w.run();
  assert.equal(w.llm.workRequests.length, 2);
  assert.equal(git(w.origin, 'show', `${BRANCH}:greeting.txt`), 'hello 2');
  assert.equal(w.spec().humanNeeded, undefined);
  assert.match(w.spec().body, /all checks passed/);
});

test('without a sandbox nothing is pushed, and the log says why', async () => {
  const w = checked([0], { lookup: () => false });
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.equal(git(w.origin, 'branch', '--list', BRANCH), '');
  assert.equal(w.github.pullRequests.length, 0);
  assert.match(w.log(), /did not publish.*Neither `sandbox-exec`/);
});

test('without declared checks nothing runs, the log says so, and the change is published', async () => {
  const w = checked([1], { declare: false });
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.equal(w.github.pullRequests.length, 1);
  assert.match(w.log(), /ran no checks on "Add a greeting": the flow declares none/);
});

test('an agent without run does not run the checks', async () => {
  const w = checked([1]);
  w.store.saveAgent({ ...w.store.getAgent('builder')!, tools: ['read', 'edit', 'publish'] });
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.equal(w.github.pullRequests.length, 1);
});

test('a build that checks, publishes and opens a pull request is one trace with its parts in order', async () => {
  const fake = new RecordingLangfuse();
  const w = checked([0], { langfuse: fake });
  await w.run();
  assert.equal(tracesNamed(fake, 'builder').length, 1);
  const trace = tracesNamed(fake, 'builder')[0]!;
  assert.deepEqual([trace.options.name, trace.options.type, trace.options.sessionId, trace.options.userId], ['builder', 'agent', 'owner/project#7', 'alice']);
  assert.deepEqual(trace.options.tags, ['agent-mut']);
  assert.deepEqual([trace.options.metadata.step, trace.options.metadata.card, trace.options.metadata.issue, trace.options.metadata.branch], ['builder', w.spec().id, '7', BRANCH]);
  assert.deepEqual(
    trace.observations.map((o) => [o.name, o.type, o.parent, o.ended]),
    [
      ['checkout-branch', 'tool', 'builder', true],
      ['call-model', 'generation', 'builder', true],
      ['commit-change', 'tool', 'builder', true],
      ['run-install', 'tool', 'builder', true],
      ['run-checks', 'tool', 'builder', true],
      ['publish-branch', 'tool', 'builder', true],
      ['open-pull-request', 'tool', 'builder', true],
    ],
  );
  const groups: Array<[number, string[]]> = [[3, ['npm', 'ci', '--ignore-scripts']], [4, ['npm', 'test']]];
  for (const [index, command] of groups) {
    const group = trace.observations[index]!;
    assert.equal(group.children.length, 1);
    const one = group.children[0]!;
    assert.deepEqual([one.name, one.type, one.parent, one.input, one.output], ['run-command', 'tool', group.name, { command }, 'fine']);
    assert.equal(one.metadata.exit_code, '0');
    assert.match(one.metadata.duration_ms ?? '', /^\d+$/);
    assert.equal(group.metadata.outcome, 'done');
  }
  assert.equal(trace.observations[0]!.metadata.branch, BRANCH);
  assert.equal(trace.observations[2]!.metadata.files, '1');
  assert.equal(trace.observations[6]!.metadata.pull_request, '1');
  assert.equal(trace.end?.outcome, 'done');
});

/** Records the phases a step reports, once each time a new one begins. */
function recordPhases(store: Store): string[] {
  const phases: string[] = [];
  const set = store.setProgress.bind(store);
  store.setProgress = (id: string, agent: string, phase?: string, detail?: string): void => {
    if (phase && phases.at(-1) !== phase) phases.push(phase);
    set(id, agent, phase, detail);
  };
  return phases;
}

test('during a build the card shows the phase and the detail, the phases follow the trace, and the line is gone afterwards', async () => {
  const w = checked([0]);
  const phases = recordPhases(w.store);
  const worker = w.llm.worker;
  let shown: unknown;
  w.llm.worker = (request) => {
    // As the API's tool loop reports; the CLIs never do.
    request.onProgress?.('request 1 · write_file greeting.txt');
    shown = (boardData(w.store).build as Array<{ id: string; progress: string }>).find((c) => c.id === w.spec().id)?.progress;
    return worker(request);
  };
  await w.run();
  await settle();
  assert.equal(shown, 'builder · call-model · request 1 · write_file greeting.txt · 0 min');
  assert.deepEqual(phases, ['checkout-branch', 'call-model', 'commit-change', 'run-install', 'run-checks', 'publish-branch', 'open-pull-request']);
  assert.equal(w.github.pullRequests.length, 1);
  assert.equal(w.store.progressOf(w.spec().id), undefined);
  const board = (w.surfaces.data('app') as { board: Record<string, Array<{ id: string; progress: string }>> }).board;
  assert.equal(Object.values(board).flat().find((c) => c.id === w.spec().id)?.progress, '');
  // Nothing about progress is kept in `.agent-mut/`.
  const root = join(w.dir, '.agent-mut');
  for (const file of readdirSync(root, { recursive: true }) as string[]) {
    if (!statSync(join(root, file)).isFile()) continue;
    assert.doesNotMatch(readFileSync(join(root, file), 'utf8'), /write_file greeting\.txt|call-model|"since"/, file);
  }
});

test('after a step that fails, the progress of its spec is gone', async () => {
  const w = building(['read', 'edit']);
  w.llm.worker = (request) => {
    request.onProgress?.('request 1');
    throw new Error('the model broke');
  };
  await w.run();
  assert.match(w.log(), /failed on "Add a greeting"/);
  assert.equal(w.store.running.size, 0);
  assert.equal(w.store.progressOf(w.spec().id), undefined);
});

test('a failed check is a run-command with its exit code and level ERROR, below a failed run-install', async () => {
  const fake = new RecordingLangfuse();
  const w = checked([1, 0], { langfuse: fake });
  await w.run();
  const names = tracesNamed(fake, 'builder')[0]!.observations.map((o) => o.name);
  assert.deepEqual(names, ['checkout-branch', 'call-model', 'commit-change', 'run-install', 'call-model', 'commit-change', 'run-install', 'run-checks', 'publish-branch', 'open-pull-request']);
  const failed = tracesNamed(fake, 'builder')[0]!.observations[3]!;
  assert.deepEqual([failed.level, failed.metadata.outcome], ['ERROR', 'failed']);
  assert.deepEqual([failed.children[0]!.metadata.exit_code, failed.children[0]!.level, failed.children[0]!.statusMessage], ['1', 'ERROR', 'exit code 1']);
});

test('a build whose pull request cannot be opened ends failed with level ERROR', async () => {
  const fake = new RecordingLangfuse();
  const w = checked([0], { langfuse: fake });
  w.github.createPullRequest = async () => {
    throw new Error('HTTP 502');
  };
  await w.run();
  const trace = tracesNamed(fake, 'builder')[0]!;
  const open = trace.observations.find((o) => o.name === 'open-pull-request')!;
  assert.deepEqual([open.level, open.statusMessage, open.metadata.outcome], ['ERROR', publishFailure('pull request', { refused: false }).text, 'failed']);
  assert.deepEqual([trace.end?.outcome, trace.end?.level], ['failed', 'ERROR']);
});

/** A remote that refuses every push and prints `printed`; the returned function lets pushes through again. */
function refusingPushes(origin: string, printed: string): () => void {
  const hook = join(origin, 'hooks', 'pre-receive');
  writeFileSync(hook, `#!/bin/sh\ncat >&2 <<'END'\n${printed}\nEND\nexit 1\n`, { mode: 0o755 });
  return () => rmSync(hook);
}

const greeting = (w: ReturnType<typeof building>): void => {
  let round = 0;
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'greeting.txt'), `hello ${++round}\n`);
    return { answer: { comment: 'Added the greeting.' }, denied: [] };
  };
};

test('a failed publish keeps what git and gh printed in the server log only', async (t) => {
  let serverLog = '';
  t.mock.method(process.stderr, 'write', (chunk: unknown) => {
    serverLog += String(chunk);
    return true;
  });
  const marker = 'marker-7f3a';
  for (const stage of ['push', 'pull request'] as const) {
    serverLog = '';
    const fake = new RecordingLangfuse();
    const w = building(['edit', 'publish'], { langfuse: fake });
    greeting(w);
    if (stage === 'push') refusingPushes(w.origin, marker);
    else {
      w.github.createPullRequest = async () => {
        throw ghError('gh pr create', `HTTP 422: ${marker}`, 1);
      };
    }
    w.store.saveSpec({ ...w.spec(), column: 'build' });
    const controller = runController(w.runtime.context);
    controller.start();
    await controller.idle();

    const { text } = publishFailure(stage, { refused: true });
    assert.equal(w.spec().column, 'build');
    assert.equal(w.spec().humanNeeded, text);
    assert.equal(w.store.activity().filter((entry) => entry.message.includes(text)).length, 1, w.log());
    const comments = [...w.spec().pendingComments, ...w.github.comments.map((c) => c.body)];
    assert.ok(comments.some((comment) => comment.includes(text)), comments.join('\n'));
    assert.ok(tracesNamed(fake, 'builder').length > 0);
    assert.ok(!JSON.stringify([w.spec(), w.store.activity(), w.github.comments, w.github.issues, fake.traces]).includes(marker));
    assert.ok(serverLog.includes(marker));
  }
});

test('a refused push names the cause that agent-mut can tell, and a later run publishes the change', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const cases = [
    ['Permission to owner/project.git denied to someone.', 'no permission'],
    ['refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope', 'protected path'],
    ['something else', undefined],
  ] as const;
  for (const [printed, cause] of cases) {
    const w = building(['edit', 'publish'], { issue: 7 });
    greeting(w);
    const allow = refusingPushes(w.origin, printed);
    await w.run();
    const { text } = publishFailure('push', { refused: true, ...(cause ? { cause } : {}) });
    assert.ok(w.spec().pendingComments[0]!.endsWith(text), w.spec().pendingComments[0]);
    assert.equal(w.spec().column, 'build');

    allow();
    await w.act('spec.run', { id: w.spec().id });
    for (let i = 0; i < 400 && (w.store.running.size > 0 || i < 2); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(git(w.origin, 'show', `${branchName(w.spec())}:greeting.txt`), 'hello 2');
    assert.equal(w.github.pullRequests.length, 1);
  }
});

test('a push that lacks commits of the branch on GitHub says so', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const w = building(['edit', 'publish'], { issue: 7 });
  greeting(w);
  // The branch on GitHub holds a commit that the new local branch does not.
  git(w.dir, 'commit', '-q', '--allow-empty', '-m', 'elsewhere');
  git(w.dir, 'push', '-q', 'origin', 'HEAD:refs/heads/agent-mut/7-add-a-greeting');
  git(w.dir, 'reset', '-q', '--hard', 'HEAD~1');
  await w.run();
  assert.ok(w.spec().pendingComments[0]!.endsWith(publishFailure('push', { refused: true, cause: 'behind' }).text), w.spec().pendingComments[0]);
});

test('after a pull request that could not be opened, the branch is on GitHub and a later run with a new commit opens it', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const w = building(['edit', 'publish'], { issue: 7 });
  greeting(w);
  const create = w.github.createPullRequest.bind(w.github);
  w.github.createPullRequest = async () => {
    throw ghError('gh pr create', 'error connecting to api.github.com', 1);
  };
  await w.run();
  const branch = branchName(w.spec());
  assert.equal(git(w.origin, 'show', `${branch}:greeting.txt`), 'hello 1');
  assert.ok(w.spec().pendingComments[0]!.endsWith(publishFailure('pull request', { refused: false }).text));

  w.github.createPullRequest = create;
  await w.act('spec.run', { id: w.spec().id });
  for (let i = 0; i < 400 && (w.store.running.size > 0 || i < 2); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(w.github.pullRequests.length, 1);
});

test('with content mode metadata a build trace keeps its parts and carries no content', async () => {
  const fake = new RecordingLangfuse();
  fake.content = 'metadata';
  const w = checked([0], { langfuse: fake });
  await w.run();
  const trace = tracesNamed(fake, 'builder')[0]!;
  assert.equal(trace.observations.length, 7);
  assert.deepEqual(contentIn(trace), []);
  assert.doesNotMatch(JSON.stringify(trace), /Say hello|Round 1|fine/);
});

test('the copy of a real checkout holds the committed files and no .git', async () => {
  const { dir } = project();
  const checkout = await Checkout.open(dir, 's1', 'agent-mut/s1-copy');
  const target = tempProject();
  try {
    writeFileSync(join(checkout.path, 'new.txt'), 'new\n');
    await checkout.commit('add new');
    const commit = await checkout.archiveTo(target);
    assert.equal(commit, git(checkout.path, 'rev-parse', 'HEAD'));
    assert.deepEqual(readdirSync(target).sort(), ['.gitignore', 'app.txt', 'new.txt']);
    assert.equal(readFileSync(join(target, 'new.txt'), 'utf8'), 'new\n');
  } finally {
    await checkout.close();
  }
});

test('a critic of Build reads the pull request description and the diff of the branch', async () => {
  const w = building(['read', 'edit', 'publish'], { issue: 7 });
  w.store.saveAgent({ name: 'build-critic', description: 'Criticizes.', instructions: 'Judge it.', tools: ['read'], role: 'critic', dirty: false });
  w.store.setFlow({ ...w.store.flow, columns: w.store.flow.columns.map((c) => (c.id === 'build' ? { ...c, critics: ['build-critic'] } : c)) }, { dirty: true });
  w.llm.answers.push({ verdict: 'pass', findings: [], summary: 'Fine.' });
  w.llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'greeting.txt'), 'hello\n');
    return { answer: { comment: 'Added the greeting.' }, denied: [] };
  };
  await w.run();

  // The branch's own changes, as the critic gets them.
  const checkout = await Checkout.open(w.dir, w.spec().id, 'agent-mut/7-add-a-greeting');
  try {
    const diff = await checkout.diff();
    assert.match(diff, /^diff --git a\/greeting\.txt b\/greeting\.txt/m);
    assert.match(diff, /^\+hello$/m);
    assert.doesNotMatch(diff, /app\.txt/);
    assert.match(await checkout.diff(20), /\n\(cut\)$/);
  } finally {
    await checkout.close();
  }

  assert.equal(w.llm.requests.length, 1, w.log());
  const prompt = w.llm.requests[0]!.prompt;
  assert.match(prompt, /<step_output kind="diff and pull request description">/);
  assert.match(prompt, /<pull_request_description>\nCloses #7\.\n\nAdded the greeting\.\n\nOpened by the agent-mut agent \*\*builder\*\*\.\n<\/pull_request_description>/);
  assert.match(prompt, /<diff>\ndiff --git a\/greeting\.txt b\/greeting\.txt[\s\S]*\n\+hello\n[\s\S]*<\/diff>/);
  // The description the critic read is the one of the pull request.
  assert.equal(w.github.pullRequests[0]!.body, 'Closes #7.\n\nAdded the greeting.\n\nOpened by the agent-mut agent **builder**.');
  assert.equal(w.spec().humanNeeded, undefined);
});

test('check results are not written into a spec that was marked "conflict" while the builder worked; the comment still has them', async () => {
  const w = checked([0]);
  const worker = w.llm.worker!;
  w.llm.worker = (request) => {
    const spec = w.spec();
    w.store.saveSpec({ ...spec, theirs: { hash: 'h', title: spec.title, body: 'theirs' }, conflicts: (spec.conflicts ?? 0) + 1 });
    return worker(request);
  };
  const body = w.spec().body;
  await w.run();
  assert.equal(w.spec().body, body);
  assert.ok(w.spec().pendingComments.some((c) => /## Check results/.test(c)));
  assert.match(w.log(), /did not write the check results into "Add a greeting": the spec was in conflict/);
});
