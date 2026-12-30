import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Checkout, branchName } from '../src/agents/repo.ts';
import { pipelineJudge } from '../src/agents/session-judge.ts';
import type { Report } from '../src/agents/session-judge.ts';
import { giveUp, handInWork, nextWork, takeSpec } from '../src/agents/session-work.ts';
import type { Judge, Judgement, Submission } from '../src/agents/session-work.ts';
import { stepsData } from '../src/agents/views/data.ts';
import { specHash } from '../src/bus/baseline.ts';
import { Bus } from '../src/bus/bus.ts';
import { unexpectedFailure } from '../src/core/failures.ts';
import { HUMAN_LABEL, columnLabel, effectiveBudgets } from '../src/core/flow.ts';
import { DEFAULT_STEPS_FILTER, buildStepsView } from '../src/core/stepsView.ts';
import { Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { createTools } from '../src/mcp/tools.ts';
import { FakeGitHub, FakeLlm, settle, tempProject, workspace } from './helpers.ts';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A project with one commit on `main`, pushed to a bare repository that stands in for GitHub. */
function project(): string {
  const origin = tempProject();
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const dir = tempProject();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'dev@example.com');
  git(dir, 'config', 'user.name', 'Dev');
  writeFileSync(join(dir, '.gitignore'), '.agent-mut/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}

/** A commit on the branch on GitHub that this machine has not fetched. Needs a local branch `elsewhere`. */
function pushed(dir: string, branch: string, file: string): string {
  git(dir, 'checkout', '-q', 'elsewhere');
  writeFileSync(join(dir, file), 'x\n');
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '-m', file);
  git(dir, 'push', '-q', 'origin', `elsewhere:refs/heads/${branch}`);
  git(dir, 'update-ref', '-d', `refs/remotes/origin/${branch}`);
  const head = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', 'main');
  return head;
}

/** Plan has an agent that rewrites, Build one that commits, Review one that only gives a verdict. */
async function board(specs: Array<{ title: string; column: string; body?: string }>) {
  const dir = project();
  const github = new FakeGitHub();
  const { store, runtime } = workspace({ dir, github });
  store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write the plan.', tools: [], dirty: true });
  store.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Build it.', tools: ['read', 'edit'], dirty: true });
  store.saveAgent({ name: 'reviewer', description: 'Reviews.', instructions: 'Review it.', tools: ['read', 'review'], dirty: true });
  const agents: Record<string, string> = { plan: 'writer', build: 'builder', review: 'reviewer' };
  store.setFlow({ ...store.flow, columns: store.flow.columns.map(({ agent: _agent, ...c }) => (agents[c.id] ? { ...c, agent: agents[c.id] } : c)) }, { dirty: true });
  const ids = specs.map(({ title, column, body }) => store.createSpec({ title, column, body: body ?? 'Text.' }).id);
  await syncAll(store, github);
  const issues = ids.map((id) => store.getSpec(id)!.issue!);
  const session = (id: string) => ({ ...runtime.context, bus: new Bus({ github, dir: tempProject(), id, harness: 'codex', host: 'host', clock: () => github.now() }) });
  /** Everything that was written to GitHub, as one text. */
  const written = () => JSON.stringify([github.issues, github.remoteComments, github.comments, github.pullRequests]);
  return { dir, github, store, ids, issues, session, written };
}

test('next_work lists the free specs of columns that rewrite or commit, the furthest first', async () => {
  const s = await board([
    { title: 'Idea', column: 'backlog' },
    { title: 'Planning', column: 'plan' },
    { title: 'Building', column: 'build' },
    { title: 'Reviewing', column: 'review' },
  ]);
  s.store.createSpec({ title: 'Not shared', column: 'plan' });
  const one = s.session('p-one');
  const offers = await nextWork(one);
  assert.deepEqual(
    offers.map((o) => [o.title, o.agent, o.handIn]),
    [['Building', 'builder', 'commits'], ['Planning', 'writer', 'spec']],
  );
  assert.match(offers[0]!.why, /nobody holds it/);
  await assert.rejects(takeSpec(one, `#${s.issues[3]}`), /no agent that rewrites the spec or commits/);
});

test('a spec blocked by a dependency, a budget or a full column is neither listed nor taken', async () => {
  const s = await board([
    { title: 'Waits', column: 'plan', body: 'Depends on #999' },
    { title: 'Spent', column: 'plan' },
  ]);
  s.store.addUsage(s.ids[1]!, { attempts: effectiveBudgets(s.store.flow).spec.attempts });
  const one = s.session('p-one');
  const before = s.written();
  assert.deepEqual(await nextWork(one), []);
  await assert.rejects(takeSpec(one, `#${s.issues[0]}`), /waits for a dependency/);
  await assert.rejects(takeSpec(one, `#${s.issues[1]}`), /budget is reached/);
  assert.equal(s.written(), before);

  const full = await board([{ title: 'Planned', column: 'plan' }, ...['A', 'B', 'C'].map((title) => ({ title, column: 'build' }))]);
  assert.ok(!(await nextWork(full.session('p-one'))).some((o) => o.title === 'Planned'));
  await assert.rejects(takeSpec(full.session('p-one'), `#${full.issues[0]}`), /next column is full/);
});

test("this server's own claim without a time limit keeps the spec off the list until it is released", async () => {
  const s = await board([{ title: 'Plan me', column: 'plan' }]);
  const issue = s.issues[0]!;
  const one = s.session('p-one');
  await one.bus.claim(issue);
  assert.deepEqual(await nextWork(one), []);
  await assert.rejects(takeSpec(one, `#${issue}`), /held by p-one.*call agent_mut_release for it first/);
  // Another session cannot release it, so it is not told to.
  await assert.rejects(takeSpec(s.session('p-two'), `#${issue}`), (error: Error) => !error.message.includes('agent_mut_release'));
  await one.bus.release(issue);
  assert.equal((await nextWork(one)).length, 1);
  await takeSpec(one, `#${issue}`);
});

test('a spec whose planned files another session leased is neither listed nor taken', async () => {
  const s = await board([
    { title: 'Leased', column: 'build', body: '## Files\n- `src/a.ts`' },
    { title: 'Other', column: 'plan' },
  ]);
  const two = s.session('p-two');
  await two.bus.claim(s.issues[1]!);
  await two.bus.lease(s.issues[1]!, ['src/a.ts']);
  const one = s.session('p-one');
  assert.deepEqual(await nextWork(one), []);
  await assert.rejects(takeSpec(one, `#${s.issues[0]}`), /files of its plan are leased/);
});

test('take refuses a spec that GitHub has closed, moved or marked "human needed"', async () => {
  const s = await board([
    { title: 'Closed', column: 'plan' },
    { title: 'Moved', column: 'plan' },
    { title: 'Marked', column: 'plan' },
  ]);
  const [closed, moved, marked] = s.issues as [number, number, number];
  await s.github.setState(closed, 'closed');
  await s.github.editIssue(moved, { removeLabels: [columnLabel('plan')], addLabels: [columnLabel('backlog')] });
  await s.github.editIssue(marked, { addLabels: [HUMAN_LABEL] });
  const one = s.session('p-one');
  await assert.rejects(takeSpec(one, `#${closed}`), /is closed on GitHub/);
  await assert.rejects(takeSpec(one, `#${moved}`), /changed on GitHub/);
  await assert.rejects(takeSpec(one, `#${marked}`), /changed on GitHub/);

  // A comment that waits to be posted does not hide what GitHub says.
  for (const id of [s.ids[1]!, s.ids[2]!]) s.store.saveSpec({ ...s.store.getSpec(id)!, dirty: true, pendingComments: ['A note.'] });
  await assert.rejects(takeSpec(one, `#${moved}`), /changed on GitHub/);
  await assert.rejects(takeSpec(one, `#${marked}`), /changed on GitHub/);

  // A column changed here and not shared yet wins over GitHub's label.
  s.store.saveSpec({ ...s.store.getSpec(s.ids[1]!)!, column: 'build' });
  assert.equal((await takeSpec(one, `#${moved}`)).column, 'Build');
  // So does a mark cleared here: the last sync saw it, the spec no longer has it.
  s.store.saveSpec({ ...s.store.getSpec(s.ids[2]!)!, seenRest: JSON.stringify(['plan', false, true]) });
  assert.equal((await takeSpec(one, `#${marked}`)).column, 'Plan');
});

test('the findings of take are those of the last verdict of a writer that asked for changes', async () => {
  const s = await board([{ title: 'Greet', column: 'build' }]);
  const issue = s.issues[0]!;
  const one = s.session('p-one');
  const findings = async (): Promise<string | undefined> => {
    const brief = await takeSpec(one, `#${issue}`);
    await giveUp(one, `#${issue}`, brief.claim, 'next');
    return brief.findings;
  };
  const critic = (verdict: string) => `**checker** (agent-mut critic): round 1 of 3, ${verdict} in Build. Summary.`;
  const review = (verdict: string) => `**reviewer** (agent-mut agent): ${verdict} at \`abc1234\`. Summary.`;

  await s.github.as('mallory').createComment(issue, critic('asked for changes'));
  assert.equal(await findings(), undefined);
  await s.github.createComment(issue, critic('asked for changes'));
  assert.equal(await findings(), critic('asked for changes'));
  await s.github.createComment(issue, critic('passed'));
  assert.equal(await findings(), undefined);
  await s.github.createComment(issue, review('Changes requested'));
  assert.equal(await findings(), review('Changes requested'));
  await s.github.createComment(issue, review('Approved'));
  assert.equal(await findings(), undefined);
});

test('a take that fails after winning the claim releases it and leaves the spec takeable', async () => {
  const s = await board([{ title: 'Greet', column: 'build' }]);
  const issue = s.issues[0]!;
  const one = s.session('p-one');
  const defaultBranch = s.github.defaultBranch;
  s.github.defaultBranch = async () => 'missing';
  await assert.rejects(takeSpec(one, `#${issue}`), /git fetch failed/);
  s.github.defaultBranch = defaultBranch;
  assert.ok(s.written().includes('lost'));
  assert.equal(await one.bus.stepBaseline(issue, 'build'), undefined);
  assert.equal((await nextWork(s.session('p-two'))).length, 1);
  await takeSpec(s.session('p-two'), `#${issue}`);
});

test('take returns the whole brief, with a checkout on the branch and the step record', async () => {
  const s = await board([{ title: 'Greet', column: 'build' }]);
  const issue = s.issues[0]!;
  await s.github.createComment(issue, '**checker** (agent-mut critic): round 1 of 3, asked for changes in Build. No test.\n\n1. Add one (app)');
  await s.session('p-sender').bus.send({ to: 'builder', body: 'mind the tests' });
  const brief = await takeSpec(s.session('p-one'), `#${issue}`);
  assert.match(brief.claim, /^c-/);
  assert.deepEqual(brief.spec, { id: s.ids[0], issue, title: 'Greet', text: 'Text.' });
  assert.equal(brief.column, 'Build');
  assert.deepEqual(brief.agent, { name: 'builder', description: 'Builds.', instructions: 'Build it.' });
  assert.match(brief.findings!, /No test\./);
  assert.deepEqual(brief.messages.map((m) => m.body), ['mind the tests']);
  assert.equal(brief.handIn, 'commits');
  assert.equal(git(brief.checkout.path, 'symbolic-ref', '--short', 'HEAD'), brief.checkout.branch);
  assert.deepEqual(await s.session('p-one').bus.stepBaseline(issue, 'build'), { head: git(brief.checkout.path, 'rev-parse', 'HEAD'), specHash: specHash('Text.') });
});

test('a second session is refused and writes no hash, also when it loses the race', async () => {
  const s = await board([{ title: 'Plan me', column: 'plan' }]);
  const issue = s.issues[0]!;
  const one = s.session('p-one');
  const two = s.session('p-two');
  const create = s.github.createComment.bind(s.github);
  // The first takes the spec between the second's checks and its claim; then a person edits the text.
  s.github.createComment = async (number, body) => {
    if (!body.includes('"type":"claim"')) return create(number, body);
    s.github.createComment = create;
    await takeSpec(one, `#${issue}`);
    await s.github.editIssue(issue, { body: 'Changed.' });
    return create(number, body);
  };
  await assert.rejects(takeSpec(two, `#${issue}`), /held by p-one/);
  assert.equal((await one.bus.stepBaseline(issue, 'plan'))!.specHash, specHash('Text.'));

  const writes = s.github.counts.writes;
  assert.deepEqual(await nextWork(two), []);
  await assert.rejects(takeSpec(two, `#${issue}`), /held by p-one/);
  assert.equal(s.github.counts.writes, writes);
  // The same process does not run the spec while its session holds it.
  await assert.rejects(one.bus.claim(issue), /held by p-one/);
});

test('give_up frees the spec, keeps the work, and its reason reaches no GitHub write', async () => {
  const s = await board([{ title: 'Greet', column: 'build' }]);
  const issue = s.issues[0]!;
  const one = s.session('p-one');
  const two = s.session('p-two');
  const first = await takeSpec(one, `#${issue}`);
  const head = git(first.checkout.path, 'rev-parse', 'HEAD');
  writeFileSync(join(first.checkout.path, 'hello.txt'), 'hello\n');
  git(first.checkout.path, 'add', '-A');
  git(first.checkout.path, 'commit', '-q', '-m', 'hello');

  await assert.rejects(giveUp(two, `#${issue}`, first.claim, 'mine now'), /not a claim of yours/);
  await assert.rejects(giveUp(one, `#${issue}`, 'c-none', 'x'), /not a claim of yours/);
  await giveUp(one, `#${issue}`, first.claim, 'SECRET-REASON');
  await assert.rejects(giveUp(one, `#${issue}`, first.claim, 'again'), /released already \(gave_up\)/);
  assert.ok(existsSync(join(first.checkout.path, 'hello.txt')));

  await s.github.editIssue(issue, { body: 'A person changed it.' });
  const second = await takeSpec(two, `#${issue}`);
  assert.equal(second.spec.text, 'A person changed it.');
  assert.equal(second.checkout.path, first.checkout.path);
  // The head of the first take is inherited, the hash is this taker's.
  assert.deepEqual(await two.bus.stepBaseline(issue, 'build'), { head, specHash: specHash('A person changed it.') });
  await syncAll(s.store, s.github);
  assert.ok(!s.written().includes('SECRET-REASON'));
  assert.ok(s.store.activity().some((entry) => entry.message.includes('SECRET-REASON')));
});

test('a step of agent-mut takes over a clean session checkout and leaves one with uncommitted work', async () => {
  const s = await board([{ title: 'Greet', column: 'build' }]);
  const brief = await takeSpec(s.session('p-one'), `#${s.issues[0]}`);
  const { path, branch } = brief.checkout;
  writeFileSync(join(path, 'draft.txt'), 'draft\n');
  await assert.rejects(Checkout.open(s.dir, s.ids[0]!, branch), /git (branch|worktree) failed/);
  assert.ok(existsSync(join(path, 'draft.txt')));
  git(path, 'add', '-A');
  git(path, 'commit', '-q', '-m', 'draft');
  const checkout = await Checkout.open(s.dir, s.ids[0]!, branch);
  assert.ok(existsSync(join(checkout.path, 'draft.txt')));
  assert.ok(!existsSync(path));
  await checkout.close();
});

test('an archived spec that is not synced yet cannot be taken, and nothing is written', async () => {
  const s = await board([{ title: 'Plan me', column: 'plan' }]);
  s.store.archiveSpec(s.ids[0]!);
  const before = s.written();
  const writes = s.github.counts.writes;
  await assert.rejects(takeSpec(s.session('p-one'), `#${s.issues[0]}`), /it is archived/);
  assert.equal(s.written(), before);
  assert.equal(s.github.counts.writes, writes);
});

test('take brings the local branch up to the one on GitHub, and refuses a diverged one', async () => {
  const s = await board([{ title: 'Greet', column: 'build' }]);
  const issue = s.issues[0]!;
  const one = s.session('p-one');
  const branch = branchName(s.store.getSpec(s.ids[0]!)!);
  git(s.dir, 'branch', branch);
  git(s.dir, 'branch', 'elsewhere');
  // Without a checkout yet.
  const newer = pushed(s.dir, branch, 'one.txt');
  const first = await takeSpec(one, `#${issue}`);
  assert.equal(git(first.checkout.path, 'rev-parse', 'HEAD'), newer);
  assert.equal((await one.bus.stepBaseline(issue, 'build'))!.head, newer);
  await giveUp(one, `#${issue}`, first.claim, 'next');

  // In the checkout that is there.
  const newest = pushed(s.dir, branch, 'two.txt');
  const second = await takeSpec(one, `#${issue}`);
  assert.equal(git(second.checkout.path, 'rev-parse', 'HEAD'), newest);
  await giveUp(one, `#${issue}`, second.claim, 'next');

  writeFileSync(join(second.checkout.path, 'local.txt'), 'local\n');
  git(second.checkout.path, 'add', '-A');
  git(second.checkout.path, 'commit', '-q', '-m', 'local');
  pushed(s.dir, branch, 'three.txt');
  await assert.rejects(takeSpec(one, `#${issue}`), /have diverged/);
  assert.equal((await nextWork(s.session('p-two'))).length, 1);
});

/** A spec taken and given up, so that its session checkout is there, with the branch `elsewhere` for `pushed`. */
async function checkedOut() {
  const s = await board([{ title: 'Greet', column: 'build' }]);
  const issue = s.issues[0]!;
  const one = s.session('p-one');
  git(s.dir, 'branch', 'elsewhere');
  const brief = await takeSpec(one, `#${issue}`);
  await giveUp(one, `#${issue}`, brief.claim, 'next');
  /** What the user's own checkout is at and holds. */
  const main = () => [git(s.dir, 'symbolic-ref', 'HEAD'), git(s.dir, 'rev-parse', 'HEAD'), git(s.dir, 'status', '--porcelain')];
  return { ...s, issue, one, ...brief.checkout, main };
}

test('a session checkout with a detached HEAD is kept, with its commits, by a take and by a step', async () => {
  const s = await checkedOut();
  git(s.path, 'checkout', '-q', '--detach');
  writeFileSync(join(s.path, 'detached.txt'), 'detached\n');
  git(s.path, 'add', '-A');
  git(s.path, 'commit', '-q', '-m', 'detached');
  const head = git(s.path, 'rev-parse', 'HEAD');
  const refused = (error: Error) => error.message.includes(s.path) && /detached HEAD.*on the branch/.test(error.message);

  await assert.rejects(takeSpec(s.one, `#${s.issue}`), refused);
  await assert.rejects(Checkout.open(s.dir, s.ids[0]!, s.branch), refused);
  assert.equal(git(s.path, 'rev-parse', 'HEAD'), head);
  assert.ok(existsSync(join(s.path, 'detached.txt')));
});

test('a clean session checkout on another branch is made again on the branch of the spec', async () => {
  const s = await checkedOut();
  git(s.path, 'checkout', '-q', '-b', 'other');
  writeFileSync(join(s.path, 'other.txt'), 'other\n');
  git(s.path, 'add', '-A');
  git(s.path, 'commit', '-q', '-m', 'other');
  const head = git(s.path, 'rev-parse', 'HEAD');

  await takeSpec(s.one, `#${s.issue}`);
  assert.equal(git(s.path, 'symbolic-ref', '--short', 'HEAD'), s.branch);
  assert.ok(!existsSync(join(s.path, 'other.txt')));
  assert.equal(git(s.dir, 'rev-parse', 'refs/heads/other'), head);
});

test('take runs nothing from the configuration that a session put in its checkout', async () => {
  const s = await checkedOut();
  const newer = pushed(s.dir, s.branch, 'one.txt');
  // The `.git` file is replaced by a repository of the session's own, on the same branch, with a command to run.
  const elsewhere = tempProject();
  const marker = join(elsewhere, 'ran');
  const script = join(elsewhere, 'monitor.sh');
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  rmSync(join(s.path, '.git'));
  git(s.path, 'init', '-q');
  git(s.path, 'symbolic-ref', 'HEAD', `refs/heads/${s.branch}`);
  git(s.path, 'config', 'core.fsmonitor', script);
  const before = s.main();

  await takeSpec(s.one, `#${s.issue}`);
  assert.ok(!existsSync(marker));
  assert.deepEqual(s.main(), before);
  // The project's repository was used: its branch is the one that moved.
  assert.equal(git(s.dir, 'rev-parse', `refs/heads/${s.branch}`), newer);
});

test('take refuses a session checkout whose `.git` is gone and leaves the main checkout alone', async () => {
  const s = await checkedOut();
  pushed(s.dir, s.branch, 'one.txt');
  rmSync(join(s.path, '.git'));
  const before = s.main();
  await assert.rejects(takeSpec(s.one, `#${s.issue}`), /is not a worktree of this project/);
  assert.deepEqual(s.main(), before);
});

test('a checkout with uncommitted work that is behind is neither moved nor cleaned', async () => {
  const s = await checkedOut();
  const head = git(s.path, 'rev-parse', 'HEAD');
  writeFileSync(join(s.path, 'draft.txt'), 'draft\n');
  pushed(s.dir, s.branch, 'one.txt');
  await takeSpec(s.one, `#${s.issue}`);
  assert.equal(git(s.path, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(s.path, 'draft.txt'), 'utf8'), 'draft\n');
});

/** A judge that answers in turn and keeps what it was given. */
function judgeOf(...answers: Array<Judgement['kind'] | Judge>) {
  const seen: Submission[] = [];
  const judge: Judge = async (submission, keep) => {
    seen.push(submission);
    const answer = answers.shift() ?? assert.fail('the judge was not to be called');
    return typeof answer === 'function' ? answer(submission, keep) : { kind: answer, message: answer };
  };
  return { judge, seen };
}

function commit(path: string, file: string): string {
  writeFileSync(join(path, file), 'x\n');
  git(path, 'add', '-A');
  git(path, 'commit', '-q', '-m', file);
  return git(path, 'rev-parse', 'HEAD');
}

/** A spec taken by `p-one`: in Build (commits) or in Plan (a rewritten spec). */
async function taken(column: 'build' | 'plan') {
  const s = await board([{ title: 'Greet', column }]);
  const issue = s.issues[0]!;
  const one = s.session('p-one');
  const brief = await takeSpec(one, `#${issue}`);
  const hand = (judge: Judge, text?: string, claim = brief.claim, who = one) => handInWork(who, `#${issue}`, claim, text, judge);
  /** Asserts that a hand-in is refused, calls no judge and writes nothing. */
  const refused = async (why: RegExp, text?: string, claim?: string, who?: typeof one) => {
    const before = s.written();
    const writes = s.github.counts.writes;
    await assert.rejects(hand(judgeOf().judge, text, claim, who), why);
    assert.equal(s.written(), before);
    assert.equal(s.github.counts.writes, writes);
  };
  return { ...s, issue, one, claim: brief.claim, path: brief.checkout.path, hand, refused };
}

const LAPSE = 31 * 60_000;

test('hand_in refuses uncommitted changes and a branch without a commit for the step', async () => {
  const s = await taken('build');
  await s.refused(/no commit for this step/);
  writeFileSync(join(s.path, 'draft.txt'), 'draft\n');
  await s.refused(/uncommitted changes/);
  commit(s.path, 'done.txt');
  await s.refused(/without a spec text/, 'A spec.');
});

test('committed work: changes keep the claim, a second hand-in passes, and no third one', async () => {
  const s = await taken('build');
  const first = commit(s.path, 'one.txt');
  const { judge, seen } = judgeOf('changes', 'moved');
  assert.equal((await s.hand(judge)).kind, 'changes');
  assert.equal((await s.one.bus.claimRecord(s.issue, s.claim))!.live, true);
  const record = await s.one.bus.stepBaseline(s.issue, 'build');
  assert.deepEqual([record!.head, record!.judged], [first, first]);
  await s.refused(/no commit for this step/);
  const second = commit(s.path, 'two.txt');
  assert.equal((await s.hand(judge)).kind, 'moved');
  assert.deepEqual(seen.map((work) => work.handIn === 'commits' && work.head), [first, second]);
  assert.equal((await s.one.bus.claimRecord(s.issue, s.claim))!.released, 'handed_in');
  await s.refused(/released by hand_in/);
});

test('a rewritten spec: an identical one and one against an edited spec are refused', async () => {
  const s = await taken('plan');
  const { judge } = judgeOf(async () => {
    await s.github.editIssue(s.issue, { body: 'Written.' });
    return { kind: 'changes', message: 'more', written: 'Written.' };
  }, 'changes', 'human');
  await s.hand(judge, 'First.');
  await s.refused(/judged already/, 'First.\n');
  // The text that agent-mut wrote is no edit of a person.
  await s.hand(judge, 'Second.');
  await s.github.editIssue(s.issue, { body: 'A person changed it.' });
  await s.refused(/changed on GitHub since your take/, 'Third.');
  await s.github.editIssue(s.issue, { body: 'Written.' });
  assert.equal((await s.hand(judge, 'Third.')).kind, 'human');
  await s.refused(/released by hand_in/, 'Fourth.');
});

test('hand_in follows the claim table', async () => {
  const s = await taken('plan');
  await s.refused(/not a claim of yours/, 'New.', 'c-none');
  await s.refused(/not a claim of yours/, 'New.', s.claim, s.session('p-two'));
  await giveUp(s.one, `#${s.issue}`, s.claim, 'later');
  await s.refused(/released by give_up/, 'New.');

  const { claim } = await takeSpec(s.one, `#${s.issue}`);
  s.github.advance(LAPSE);
  const two = s.session('p-two');
  const other = await takeSpec(two, `#${s.issue}`);
  await s.refused(/claimed again since/, 'New.', claim);
  await giveUp(two, `#${s.issue}`, other.claim, 'later');
  await s.refused(/claimed again since/, 'New.', claim);
});

test('a lapsed claim is claimed again under the same id, also after `changes`; a lost claim of another does not count', async () => {
  const s = await taken('plan');
  s.github.advance(LAPSE);
  const defaultBranch = s.github.defaultBranch;
  s.github.defaultBranch = async () => 'missing';
  await assert.rejects(takeSpec(s.session('p-two'), `#${s.issue}`), /git fetch failed/);
  s.github.defaultBranch = defaultBranch;

  const { judge } = judgeOf('changes', 'moved');
  await s.hand(judge, 'First.');
  assert.equal((await s.one.bus.claimRecord(s.issue, s.claim))!.live, true);
  assert.equal((await s.hand(judge, 'Second.')).kind, 'moved');
  assert.equal((await s.one.bus.claimRecord(s.issue, s.claim))!.released, 'handed_in');
});

test('while a hand-in is judged another is refused, and of two starting together one wins', async () => {
  const s = await taken('plan');
  let answer!: () => void;
  const waiting = new Promise<void>((resolve) => (answer = resolve));
  let called!: () => void;
  const judging = new Promise<void>((resolve) => (called = resolve));
  const first = s.hand(async () => {
    called();
    await waiting;
    return { kind: 'changes', message: 'more' };
  }, 'First.');
  await judging;
  await s.refused(/in progress/, 'Second.');
  answer();
  await first;

  const { judge, seen } = judgeOf('changes');
  const both = await Promise.allSettled([s.hand(judge, 'Third.'), s.hand(judge, 'Fourth.')]);
  assert.deepEqual(both.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(seen.length, 1);
});

test('the record of a hand-in that died lapses and allows a retry', async () => {
  const s = await taken('plan');
  await s.one.bus.startHandIn(s.issue, s.claim);
  await s.refused(/in progress/, 'New.');
  s.github.advance(LAPSE);
  assert.equal((await s.hand(judgeOf('moved').judge, 'New.')).kind, 'moved');
});

for (const [column, text, why] of [['build', undefined, /no commit for this step/], ['plan', 'New.', /judged already/]] as const) {
  test(`a hand-in in ${column} that wins only after another was judged is refused and judged by nobody`, async () => {
    const s = await taken(column);
    if (column === 'build') commit(s.path, 'one.txt');
    const create = s.github.createComment.bind(s.github);
    const { judge, seen } = judgeOf('changes');
    // The first call runs whole between the checks of the second and its record.
    s.github.createComment = async (number, body) => {
      if (!body.includes('"type":"hand-in"')) return create(number, body);
      s.github.createComment = create;
      await s.hand(judge, text);
      return create(number, body);
    };
    await assert.rejects(s.hand(judge, text), why);
    assert.equal(seen.length, 1);
    assert.equal(await s.one.bus.handingIn(s.issue, s.claim), false);
  });
}

for (const [how, end] of [
  ['give_up', async (s: Awaited<ReturnType<typeof taken>>) => void (await giveUp(s.one, `#${s.issue}`, s.claim, 'later'))],
  ['expiry', async (s: Awaited<ReturnType<typeof taken>>) => s.github.advance(LAPSE)],
] as const) {
  test(`after ${how} the next taker hands in committed work that nobody judged`, async () => {
    const s = await taken('build');
    const head = commit(s.path, 'one.txt');
    await end(s);
    const two = s.session('p-two');
    const { claim } = await takeSpec(two, `#${s.issue}`);
    const { judge, seen } = judgeOf('moved');
    await s.hand(judge, undefined, claim, two);
    assert.equal(seen[0]!.handIn === 'commits' && seen[0]!.head, head);
  });

  test(`after a person's edit, ${how} and a new take a rewritten spec is accepted`, async () => {
    const s = await taken('plan');
    await s.github.editIssue(s.issue, { body: 'A person changed it.' });
    await end(s);
    const two = s.session('p-two');
    const { claim } = await takeSpec(two, `#${s.issue}`);
    assert.equal((await s.hand(judgeOf('moved').judge, 'New.', claim, two)).kind, 'moved');
  });
}

/** Switches a column off with its cards in it, as only a sync can leave it. */
const columnOff = (store: Store, id: string): void =>
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((column) => (column.id === id ? { ...column, active: false as const } : column)) }, { dirty: true });
const agentOff = (store: Store, name: string): void => store.saveAgent({ ...store.getAgent(name)!, active: false, dirty: true });

test('next_work and take leave out a switched-off agent and a switched-off column', async () => {
  const s = await board([
    { title: 'Planning', column: 'plan' },
    { title: 'Building', column: 'build' },
  ]);
  const one = s.session('p-one');
  const titles = async (): Promise<string[]> => (await nextWork(one)).map((offer) => offer.title);
  assert.deepEqual(await titles(), ['Building', 'Planning']);
  const before = s.written();
  agentOff(s.store, 'writer');
  assert.deepEqual(await titles(), ['Building']);
  await assert.rejects(takeSpec(one, `#${s.issues[0]}`), /no agent that rewrites the spec or commits/);
  columnOff(s.store, 'build');
  assert.deepEqual(await titles(), []);
  await assert.rejects(takeSpec(one, `#${s.issues[1]}`), /no agent that rewrites the spec or commits/);
  assert.equal(s.written(), before);
});

for (const [what, off] of [
  ['a switched-off agent', (store: Store) => agentOff(store, 'writer')],
  ['a switched-off column', (store: Store) => columnOff(store, 'plan')],
] as const) {
  test(`a take in-session passes ${what}, from before it and from its column`, async () => {
    const s = await board([
      { title: 'Idea', column: 'backlog' },
      { title: 'Planning', column: 'plan' },
    ]);
    off(s.store);
    const one = s.session('p-one');
    const offers = await nextWork(one, { inSession: true });
    assert.deepEqual(offers.map((o) => [o.title, o.agent]).sort(), [['Idea', 'builder'], ['Planning', 'builder']]);
    assert.ok(offers.every((offer) => offer.why.endsWith('the take moves it to Build')));
    for (const [index, issue] of s.issues.entries()) {
      assert.equal((await takeSpec(s.session(`p-take-${index}`), `#${issue}`, { inSession: true })).column, 'Build');
      assert.equal(s.store.getSpec(s.ids[index]!)!.column, 'build');
    }
  });
}

test('the WIP limit of the next active column holds a spec back', async () => {
  const s = await board([
    { title: 'Planning', column: 'plan' },
    { title: 'Reviewing', column: 'review' },
  ]);
  s.store.setFlow({ ...s.store.flow, columns: s.store.flow.columns.map((column) => (column.id === 'review' ? { ...column, wipLimit: 1 } : column)) }, { dirty: true });
  columnOff(s.store, 'build');
  const one = s.session('p-one');
  assert.deepEqual(await nextWork(one), []);
  await assert.rejects(takeSpec(one, `#${s.issues[0]}`), /next column is full \(Review holds its limit of 1\)/);
});

for (const [what, off, to] of [
  ['its agent', (store: Store) => agentOff(store, 'writer'), 'build'],
  ['its column', (store: Store) => columnOff(store, 'plan'), 'build'],
  ['the next column', (store: Store) => columnOff(store, 'build'), 'review'],
] as const) {
  test(`work taken before ${what} was switched off is handed in and moves to the next active column`, async () => {
    const s = await taken('plan');
    off(s.store);
    const judge = pipelineJudge(s.one, s.claim, { summary: 'Did it.' }, () => syncAll(s.store, s.github));
    assert.equal((await s.hand(judge, 'New.')).kind, 'moved');
    assert.equal(s.store.getSpec(s.ids[0]!)!.column, to);
  });
}

test('work of an agent that was switched off can be given up, and is then not offered again', async () => {
  const s = await taken('plan');
  agentOff(s.store, 'writer');
  await giveUp(s.one, `#${s.issue}`, s.claim, 'later');
  assert.deepEqual(await nextWork(s.one), []);
  await assert.rejects(takeSpec(s.one, `#${s.issue}`), /no agent that rewrites the spec or commits/);
});

const PASS = { verdict: 'pass', findings: [], summary: 'Fine.' };
const CHANGES = { verdict: 'changes', findings: [{ problem: 'No test.', where: 'app' }], summary: 'Add a test.' };

/** A board where the column has the critic "checker", the flow a check, and the builder may run and publish. */
async function gated(column: 'build' | 'plan', criticRounds = 2) {
  const s = await board([{ title: 'Greet', column }]);
  s.store.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Build it.', tools: ['read', 'edit', 'run', 'publish'], dirty: true });
  s.store.saveAgent({ name: 'checker', description: 'Criticizes.', instructions: 'Judge it.', tools: [], role: 'critic', dirty: true });
  const columns = s.store.flow.columns.map((c) => (c.id === column ? { ...c, critics: ['checker'], criticRounds } : c));
  s.store.setFlow({ ...s.store.flow, columns, checks: { install: [], commands: [['npm', 'test']], timeoutSeconds: 60 } }, { dirty: true });
  await syncAll(s.store, s.github);
  /** The exit codes of the checks, in turn; 0 when none is left. */
  const exits: number[] = [];
  const checks = { execute: async () => ({ code: exits.shift() ?? 0, stdout: '', stderr: '' }), developerDir: null };
  const one = { ...s.session('p-one'), checks };
  const answers = (one.llm as FakeLlm).answers;
  const issue = s.issues[0]!;
  const brief = await takeSpec(one, `#${issue}`);
  const hand = (text?: string, report: Partial<Report> = {}) =>
    handInWork(one, `#${issue}`, brief.claim, text, pipelineJudge(one, brief.claim, { summary: 'Did it.', ...report }, () => syncAll(s.store, s.github)));
  const external = () => s.store.steps().flatMap((e) => (e.kind === 'step' && e.peer ? [e] : []));
  return { ...s, one, issue, claim: brief.claim, path: brief.checkout.path, hand, answers, exits, external, spec: () => s.store.getSpec(s.ids[0]!)! };
}

test('a rewritten spec: `changes` of a critic keeps the claim, the next hand-in passes and the card moves', async () => {
  const s = await gated('plan');
  s.answers.push(CHANGES, PASS);
  const first = await s.hand('First.');
  assert.equal(first.kind, 'changes');
  assert.match(first.message, /Add a test\./);
  assert.equal((await s.one.bus.claimRecord(s.issue, s.claim))!.live, true);
  assert.equal((await s.github.getIssue(s.issue)).body.startsWith('First.'), true);
  assert.deepEqual(await s.one.bus.stepBaseline(s.issue, 'plan'), {
    head: (await s.one.bus.stepBaseline(s.issue, 'plan'))!.head,
    specHash: specHash('First.'),
    judged: specHash('First.'),
    written: specHash('First.'),
    rounds: 1,
  });

  assert.equal((await s.hand('Second.', { tokensIn: 100, tokensOut: 20, cost: 0.5 })).kind, 'moved');
  assert.equal(s.spec().column, 'build');
  assert.equal((await s.one.bus.claimRecord(s.issue, s.claim))!.released, 'handed_in');

  const [without, withCost] = s.external();
  assert.deepEqual([without!.harness, without!.peer, without!.host, without!.outcome], ['codex', 'p-one', 'host', 'rejected']);
  assert.ok(!('tokens' in without!) && !('cost' in without!));
  assert.deepEqual([withCost!.tokens, withCost!.cost], [{ input: 100, output: 20 }, 0.5]);
  // Only the two calls of the critic count against the budget, with and without a reported cost.
  assert.equal(s.store.usage(s.ids[0]!).modelRuns, 2);

  const view = buildStepsView(s.store.steps(), { ...DEFAULT_STEPS_FILTER, agent: 'writer' }, 50);
  const blank = view.rows.find((row) => row.outcome === 'rejected')!;
  assert.deepEqual([blank.agent, blank.tokensIn, blank.tokensOut, blank.cost], ['writer (codex on host)', '', '', '']);
  const reported = view.rows.find((row) => row.outcome === 'done')!;
  assert.ok(reported.tokensIn && reported.tokensOut && reported.cost);
  const data = stepsData(view).rows as unknown as Array<{ tokens: string; cost: string; outcome: string }>;
  assert.deepEqual(data.filter((row) => row.outcome === 'rejected').map((row) => [row.tokens, row.cost]), [['', '']]);
});

test('a hand-in that reaches the round limit of the column marks the spec "human needed" and releases the claim', async () => {
  const s = await gated('plan', 1);
  s.answers.push(CHANGES, CHANGES);
  assert.equal((await s.hand('First.')).kind, 'changes');
  const last = await s.hand('Second.');
  assert.equal(last.kind, 'human');
  assert.match(s.spec().humanNeeded!, /still asks for changes after 1 round/);
  assert.ok((await s.github.getIssue(s.issue)).labels.includes(HUMAN_LABEL));
  assert.equal((await s.one.bus.claimRecord(s.issue, s.claim))!.released, 'handed_in');
  assert.equal(await s.one.bus.stepBaseline(s.issue, 'plan'), undefined);
});

const MARKER = 'marker-4b7d';
const boom = async (): Promise<never> => {
  throw new Error(MARKER);
};

/** The server log, from here on. */
function serverLogOf(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => lines.push(String(line)) > 0);
  return lines;
}

/** `what` starts `entries` Activity entries, and the raw error is in the server log only. */
function assertHidden(store: Store, serverLog: string[], what: string, entries = 1): void {
  assert.equal(store.activity().filter((entry) => entry.message.startsWith(what)).length, entries, what);
  assert.ok(store.activity().every((entry) => !entry.message.includes(MARKER)), what);
  assert.ok(serverLog.some((line) => line.includes(MARKER)), what);
}

for (const [method, kind, what] of [
  ['releaseClaim', 'moved', (issue: number) => `The claim of #${issue} could not be released.`],
  ['judgeStep', 'changes', (issue: number) => `The step record of #${issue} could not be updated.`],
  ['endHandIn', 'moved', (issue: number) => `The hand-in record of #${issue} could not be ended; it lapses.`],
] as const) {
  test(`a failed ${method} of a hand-in leaves its raw error in the server log only`, async (t) => {
    const serverLog = serverLogOf(t);
    const s = await taken('plan');
    s.one.bus[method] = boom;
    await s.hand(judgeOf(kind).judge, 'New.');
    assertHidden(s.store, serverLog, what(s.issue));
  });
}

test('a failed renewal during a hand-in leaves its raw error in the server log only', async (t) => {
  const serverLog = serverLogOf(t);
  const s = await taken('plan');
  t.mock.timers.enable({ apis: ['setInterval'] });
  await s.hand(async () => {
    s.one.bus.renewClaim = boom;
    t.mock.timers.tick(10 * 60_000);
    await settle();
    return { kind: 'changes', message: 'more' };
  }, 'New.');
  assertHidden(s.store, serverLog, `The claim of #${s.issue} could not be renewed.`);
});

test('failed writes of the judge of a hand-in leave their raw errors in the server log only', async (t) => {
  const serverLog = serverLogOf(t);
  const s = await gated('plan');
  s.answers.push(PASS);
  s.one.bus.judgeStep = boom;
  s.one.bus.clearStep = boom;
  const create = s.github.createComment.bind(s.github);
  s.github.createComment = async (number, body) => (body.startsWith('<!-- agent-mut:step ') ? boom() : create(number, body));
  await handInWork(s.one, `#${s.issue}`, s.claim, 'New.', pipelineJudge(s.one, s.claim, { summary: 'Did it.' }, boom));

  // Shared before and after the judging.
  assertHidden(s.store, serverLog, `The hand-in of #${s.issue} could not be shared.`, 2);
  assertHidden(s.store, serverLog, `The step record of #${s.issue} could not be updated.`);
  assertHidden(s.store, serverLog, `The step record of #${s.issue} could not be cleared.`);
  assertHidden(s.store, serverLog, 'a step is not posted yet');
});

test('committed work: checks that cannot run give a failure message, with the raw error in the server log only', async (t) => {
  const written = t.mock.method(process.stderr, 'write', () => true);
  const s = await gated('build');
  commit(s.path, 'one.txt');
  // The directory for the copy of the files does not exist.
  Object.assign(s.one.checks, { baseDir: join(s.path, 'no-such-dir') });
  assert.equal((await s.hand()).kind, 'human');
  const message = unexpectedFailure({ outcome: 'nothing' }).text;
  assert.equal(s.spec().humanNeeded, message);
  assert.equal(s.store.activity().filter((entry) => entry.message.includes(message)).length, 1);
  assert.ok(s.spec().pendingComments.concat((await s.github.getIssue(s.issue)).body).every((text) => !text.includes('ENOENT')));
  assert.doesNotMatch(JSON.stringify(s.store.activity()), /ENOENT|no-such-dir/);
  assert.match(written.mock.calls.map((call) => String(call.arguments[0])).join(''), /ENOENT.*no-such-dir/);
  assert.equal(s.github.pullRequests.length, 0);
});

test('committed work: a failed check answers like `changes`, then the pull request opens and the card moves', async () => {
  const s = await gated('build');
  commit(s.path, 'one.txt');
  s.exits.push(1);
  const first = await s.hand();
  assert.equal(first.kind, 'changes');
  assert.match(first.message, /`npm test` failed/);
  assert.equal(s.github.pullRequests.length, 0);
  assert.equal((await s.one.bus.stepBaseline(s.issue, 'build'))!.rounds, 1);

  commit(s.path, 'two.txt');
  s.answers.push(PASS);
  assert.equal((await s.hand()).kind, 'moved');
  assert.equal(s.github.pullRequests.length, 1);
  assert.equal(s.spec().column, 'review');
  // The checkout is the session's: it stays.
  assert.ok(existsSync(join(s.path, 'two.txt')));
});

test('`keep` renews the claim and the record of a hand-in past their first time limit', async () => {
  const s = await taken('plan');
  await s.hand(async (_submission, keep) => {
    s.github.advance(LAPSE - 11 * 60_000);
    await keep();
    s.github.advance(LAPSE - 11 * 60_000);
    assert.equal((await s.one.bus.claimRecord(s.issue, s.claim))!.live, true);
    assert.equal(await s.one.bus.handingIn(s.issue, s.claim), true);
    return { kind: 'moved', message: 'moved' };
  }, 'New.');
  assert.equal(await s.one.bus.handingIn(s.issue, s.claim), false);
});

for (const [sharing, share] of [
  ['a share with nothing unshared does nothing', async (s: Awaited<ReturnType<typeof board>>) => (s.store.unshared() ? syncAll(s.store, s.github) : undefined)],
  ['automatic sync is off', async () => undefined],
] as const) {
  test(`a person's edit made before take is no conflict after the hand-in when ${sharing}`, async () => {
    const s = await board([{ title: 'Greet', column: 'plan' }]);
    const issue = s.issues[0]!;
    await s.github.editIssue(issue, { body: 'A person changed it.' });
    const one = s.session('p-one');
    const { claim } = await takeSpec(one, `#${issue}`);
    const judge = pipelineJudge(one, claim, { summary: 'Did it.' }, () => share(s));
    assert.equal((await handInWork(one, `#${issue}`, claim, 'New.', judge)).kind, 'moved');
    await syncAll(s.store, s.github);
    assert.equal(s.store.getSpec(s.ids[0]!)!.theirs, undefined);
    assert.equal((await s.github.getIssue(issue)).body.startsWith('New.'), true);
  });

  test(`check results of committed work are written into the newest text when ${sharing}`, async () => {
    const s = await gated('build');
    await s.github.editIssue(s.issue, { body: 'A person changed it.' });
    commit(s.path, 'one.txt');
    s.answers.push(PASS);
    const judge = pipelineJudge(s.one, s.claim, { summary: 'Did it.' }, () => share(s));
    assert.equal((await handInWork(s.one, `#${s.issue}`, s.claim, undefined, judge)).kind, 'moved');
    await syncAll(s.store, s.github);
    assert.equal(s.spec().theirs, undefined);
    assert.equal((await s.github.getIssue(s.issue)).body.startsWith('A person changed it.'), true);
  });
}

test('a commit made while the checks run is not pushed', async () => {
  const s = await gated('build');
  const checked = commit(s.path, 'one.txt');
  let late: string | undefined;
  s.one.checks = {
    execute: async () => {
      late ??= commit(s.path, 'late.txt');
      return { code: 0, stdout: '', stderr: '' };
    },
    developerDir: null,
  };
  s.answers.push(PASS);
  assert.equal((await s.hand()).kind, 'moved');
  const branch = branchName(s.spec());
  assert.ok(late);
  assert.equal(git(s.dir, 'ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0], checked);
  assert.equal(git(s.dir, 'rev-parse', `refs/heads/${branch}`), late);
});

test('committed work: after `changes` of a critic the next hand-in uses the open pull request', async () => {
  const s = await gated('build');
  commit(s.path, 'one.txt');
  s.answers.push(CHANGES, PASS);
  assert.equal((await s.hand()).kind, 'changes');
  assert.equal(s.github.pullRequests.length, 1);
  const second = commit(s.path, 'two.txt');
  assert.equal((await s.hand()).kind, 'moved');
  assert.equal(s.github.pullRequests.length, 1);
  assert.equal(git(s.dir, 'ls-remote', 'origin', `refs/heads/${branchName(s.spec())}`).split('\t')[0], second);
});

test('a hand-in whose card stays keeps the claim, and the same text can be handed in once there is room', async () => {
  const s = await taken('plan');
  const full = ['A', 'B', 'C'].map((title) => s.store.createSpec({ title, column: 'build' }).id);
  const hand = () => handInWork(s.one, `#${s.issue}`, s.claim, 'New.', pipelineJudge(s.one, s.claim, { summary: 'Did it.' }, () => syncAll(s.store, s.github)));
  const first = await hand();
  assert.equal(first.kind, 'stays');
  assert.match(first.message, /holds its limit/);
  assert.equal((await s.one.bus.claimRecord(s.issue, s.claim))!.live, true);
  for (const id of full) s.store.archiveSpec(id);
  assert.equal((await hand()).kind, 'moved');
});

for (const sync of ['on', 'off']) {
  test(`a hand-in does not overwrite a local edit that is not shared, with automatic sync ${sync}`, async () => {
    const s = await taken('plan');
    const id = s.ids[0]!;
    s.store.saveSpec({ ...s.store.getSpec(id)!, body: 'Edited here.', dirty: true });
    const share = async () => (sync === 'on' ? syncAll(s.store, s.github) : undefined);
    const judge = pipelineJudge(s.one, s.claim, { summary: 'Did it.' }, share);
    const writes = s.github.counts.writes;
    await assert.rejects(handInWork(s.one, `#${s.issue}`, s.claim, 'New.', judge), /local edit of its text that is not shared yet/);
    assert.equal(s.github.counts.writes, writes);
    assert.equal(s.store.getSpec(id)!.body, 'Edited here.');
  });
}

test('with automatic sync off, a second round passes over the rewrite of the first that is only here', async () => {
  const s = await gated('plan');
  s.answers.push(CHANGES, PASS);
  const hand = (text: string) => handInWork(s.one, `#${s.issue}`, s.claim, text, pipelineJudge(s.one, s.claim, { summary: 'Did it.' }, async () => undefined));
  assert.equal((await hand('\nFirst.\n')).kind, 'changes');
  assert.equal((await s.github.getIssue(s.issue)).body.startsWith('First.'), false);
  assert.equal((await hand('Second.')).kind, 'moved');
  assert.equal(s.spec().body, 'Second.');
});

test('a running workspace does not undo the rewrite and the move of a hand-in when it next saves the spec', async () => {
  const s = await taken('plan');
  const id = s.ids[0]!;
  const running = new Store(s.dir);
  const other = new Store(s.dir);
  const context = { ...s.one, store: other };
  const judge = pipelineJudge(context, s.claim, { summary: 'Did it.' }, async () => undefined);
  assert.equal((await handInWork(context, `#${s.issue}`, s.claim, 'New.', judge)).kind, 'moved');
  running.saveSpec({ ...running.getSpec(id)!, dirty: true });
  const saved = new Store(s.dir).getSpec(id)!;
  assert.deepEqual([saved.body, saved.column], ['New.', 'build']);
});

test('the text that `share` returns is logged', async () => {
  const s = await taken('plan');
  const judge = pipelineJudge(s.one, s.claim, { summary: 'Did it.' }, async () => 'Not shared yet, GitHub could not be reached: down');
  await s.hand(judge, 'New.');
  assert.ok(s.store.activity().some((entry) => entry.message.includes('GitHub could not be reached: down')));
});

/** The MCP tools of a server whose peer is of `harness`, with a `call` that fails the test on a tool error. */
function mcp(s: Awaited<ReturnType<typeof board>>, harness: string) {
  const tools = createTools({
    projectDir: s.dir,
    port: 1,
    github: s.github,
    newLlm: () => new FakeLlm([PASS]),
    apiKeySet: false,
    langfuse: noopLangfuse,
    reader: undefined,
    share: async (store) => void (await syncAll(store, s.github)),
    newBus: () => new Bus({ github: s.github, dir: join(s.dir, '.agent-mut'), id: 'p-mcp', harness, host: 'host', clock: () => s.github.now() }),
    lookup: () => true,
    checks: { execute: async () => ({ code: 0, stdout: '', stderr: '' }), developerDir: null },
  });
  return async (name: string, args: Record<string, string> = {}) => {
    const answer = await tools.call(`agent_mut_${name}`, args, 'mcp:test')!;
    assert.equal(answer.isError, undefined, answer.content[0]!.text);
    return answer.structuredContent;
  };
}

test('over MCP: next_work, take, a commit and hand_in run the checks and the critic, and the card moves on', async () => {
  const s = await gated('build');
  await giveUp(s.one, `#${s.issue}`, s.claim, 'for the server');
  const call = mcp(s, 'codex');
  const spec = `#${s.issue}`;
  assert.equal(((await call('next_work')).specs as unknown[]).length, 1);
  const brief = await call('take', { spec });
  commit((brief.checkout as { path: string }).path, 'hello.txt');
  const handed = await call('hand_in', { spec, claim: brief.claim as string, summary: 'Said hello.' });
  assert.equal(handed.result, 'moved', handed.message as string);
  const store = new Store(s.dir);
  assert.equal(store.getSpec(s.ids[0]!)!.column, 'review');
  assert.ok(store.steps().some((e) => e.kind === 'step' && e.agent === 'checker' && e.verdict === 'pass'));
  assert.equal(s.github.pullRequests.length, 1);
  assert.match(s.written(), /ran the project's checks/);
});

for (const harness of ['codex', 'opencode', 'grok', 'muse', 'cursor-agent']) {
  test(`a session of ${harness} takes a step and hands it in`, async () => {
    const s = await board([{ title: 'Plan me', column: 'plan' }]);
    const call = mcp(s, harness);
    const spec = `#${s.issues[0]}`;
    const brief = await call('take', { spec });
    assert.equal((await call('hand_in', { spec, claim: brief.claim as string, summary: 'Planned.', text: 'The plan.' })).result, 'moved');
    const step = new Store(s.dir).steps().find((e) => e.kind === 'step' && e.peer === 'p-mcp');
    assert.equal(step?.kind === 'step' && step.harness, harness);
  });
}

test('the MCP tools next_work, take and give_up', async () => {
  const s = await board([{ title: 'Plan me', column: 'plan' }]);
  const tools = createTools({
    projectDir: s.dir,
    port: 1,
    github: s.github,
    newLlm: () => new FakeLlm(),
    apiKeySet: false,
    langfuse: noopLangfuse,
    reader: undefined,
    share: async () => undefined,
    newBus: (harness) => new Bus({ github: s.github, dir: join(s.dir, '.agent-mut'), id: 'p-mcp', harness, host: 'host', clock: () => s.github.now() }),
  });
  const call = (name: string, args: Record<string, string> = {}) => tools.call(`agent_mut_${name}`, args, 'mcp:test')!;
  const spec = `#${s.issues[0]}`;
  assert.match((await call('next_work')).content[0]!.text, /Plan me \(Plan, writer; hand in spec\)/);
  const taken = await call('take', { spec });
  assert.equal(taken.isError, undefined, taken.content[0]!.text);
  assert.match(taken.content[0]!.text, /Write the plan\.[\s\S]*<spec-\w+>\nText\./);
  assert.equal((await call('take', { spec })).isError, true);
  const moved = await call('spec_move', { card: s.ids[0]!, column: 'build' });
  assert.equal(moved.isError, true);
  assert.match(moved.content[0]!.text, /That claim is yours: call agent_mut_give_up/);
  const given = await call('give_up', { spec, claim: taken.structuredContent.claim as string, reason: 'later' });
  assert.equal(given.isError, undefined, given.content[0]!.text);
  assert.match((await call('next_work')).content[0]!.text, /Plan me/);
});
