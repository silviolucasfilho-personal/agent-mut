// Local paths are stripped from what goes to GitHub, and nowhere else.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runColumnAgentOutcome } from '../src/agents/builtin.ts';
import { normalizeProposals } from '../src/agents/chat.ts';
import { tail } from '../src/agents/checks.ts';
import { HarnessChain, HarnessError } from '../src/agents/harness.ts';
import { followStep } from '../src/agents/pipeline.ts';
import { delegate, handInTask, takeTask } from '../src/agents/session-tasks.ts';
import { Bus } from '../src/bus/bus.ts';
import { encodeComment, encodeStepComment, parseComment } from '../src/bus/marker.ts';
import { localPaths } from '../src/cli/commands.ts';
import { connect } from '../src/cli/connect.ts';
import { unexpectedFailure } from '../src/core/failures.ts';
import { cutReason } from '../src/core/ledger.ts';
import { cutText, localRoots, replaceLocalPaths, stripLocalPaths, useProjectPaths } from '../src/core/local-paths.ts';
import { Store } from '../src/core/store.ts';
import { createGitHub } from '../src/github/gh.ts';
import type { GitHub, RunResult } from '../src/github/gh.ts';
import { withoutLocalPaths } from '../src/github/pathless.ts';
import { joinIssueBody, splitIssueBody } from '../src/github/spec-block.ts';
import { extractJsonBlock, syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, tempProject, workspace } from './helpers.ts';

const HOME = '/Users/x';
const PROJECT = '/Users/x/workspace/agent-mut';
const roots = localRoots([PROJECT], { home: [HOME], temp: ['/tmp', '/private/tmp', '/var/folders/ab/T'] });
const replaced = (text: string): string => replaceLocalPaths(text, roots);

const CASES: Array<[string, string]> = [
  // Inside the project, with line and column numbers.
  [`at ${PROJECT}/src/a.ts:12`, 'at src/a.ts:12'],
  [`(${PROJECT}/src/a.ts:12:5)`, '(src/a.ts:12:5)'],
  // Worktrees and session checkouts, by name only: they need not exist.
  [`${PROJECT}/.agent-mut/worktrees/s3/src/a.ts:1`, 'src/a.ts:1'],
  [`${PROJECT}/.agent-mut/worktrees/s3-review/a.ts`, 'a.ts'],
  [`cwd ${PROJECT}/.agent-mut/sessions/s3`, 'cwd .'],
  // Home and temporary directories.
  [`${HOME}/.npmrc`, '~/.npmrc'],
  ['/tmp/agent-mut-x/out.log', '<tmp>/agent-mut-x/out.log'],
  ['/private/tmp/out.log', '<tmp>/out.log'],
  ['/var/folders/ab/T/out.log', '<tmp>/out.log'],
  // A root on its own, also before punctuation.
  [`"${PROJECT}", ${HOME}; /tmp!`, '".", ~; <tmp>!'],
  [`in ${PROJECT}: failed`, 'in .: failed'],
  [`HOME=${HOME}`, 'HOME=~'],
  // After a line break or a tab, real or written as an escape.
  [`one\n${PROJECT}/a\t${HOME}/b`, 'one\na\t~/b'],
  [`{"message":"one\\n${PROJECT}/a\\t${HOME}/b"}`, '{"message":"one\\na\\t~/b"}'],
  [`cc -I${PROJECT}/include`, 'cc -Iinclude'],
  // file:// URLs.
  [`file://${PROJECT}/src/a.ts`, 'src/a.ts'],
  [`file://${HOME}/notes.md`, '~/notes.md'],
  // A neighbour is not inside the project; it is under the home directory.
  [`${PROJECT}-old/a`, '~/workspace/agent-mut-old/a'],
  [`${PROJECT}.bak`, '~/workspace/agent-mut.bak'],
];

const UNTOUCHED = [
  'src/a.ts:12 and ./b',
  '/usr/bin/node and /opt/homebrew/bin/gh',
  '/Users/x-old/a and /Users/xavier',
  '/var/tmp/a and /backup/Users/x/a',
  `https://example.com${HOME}/a`,
  `https://example.com/?path=${HOME}/a`,
  'A spec body with no path of this machine.',
];

test('each path under a root is replaced, and nothing else', () => {
  for (const [text, expected] of CASES) assert.equal(replaced(text), expected, text);
  for (const text of UNTOUCHED) assert.equal(replaced(text), text);
});

test('replacing twice gives what replacing once gives', () => {
  for (const [text] of CASES) assert.equal(replaced(replaced(text)), replaced(text), text);
  for (const text of ['/tmp/tmp/a', `${HOME}${HOME}/a`, `${PROJECT}//tmp/a`]) assert.equal(replaced(replaced(text)), replaced(text), text);
});

test('the longest root goes first', () => {
  const nested = localRoots([`${HOME}/p`], { home: [HOME], temp: [] });
  assert.equal(replaceLocalPaths(`${HOME}/p/a ${HOME}/q`, nested), 'a ~/q');
});

test('a path with spaces is found in its file URL, percent encoded', () => {
  const spaced = localRoots([`${HOME}/my project`], { home: [HOME], temp: [] });
  assert.equal(replaceLocalPaths(`file://${HOME}/my%20project/a.ts and ${HOME}/my project/b.ts`, spaced), 'a.ts and b.ts');
});

test('roots are matched as written and resolved, and a removed worktree still matches', () => {
  const base = tempProject();
  const project = join(base, 'project');
  const link = join(base, 'link');
  const worktree = join(project, '.agent-mut', 'worktrees', 's1');
  mkdirSync(worktree, { recursive: true });
  symlinkSync(project, link);
  const linked = localRoots([link], { home: [], temp: [] });
  rmSync(worktree, { recursive: true });
  for (const root of [link, realpathSync(link)]) {
    assert.equal(replaceLocalPaths(`${root}/a.ts`, linked), 'a.ts');
    assert.equal(replaceLocalPaths(`${root}/.agent-mut/worktrees/s1/a.ts`, linked), 'a.ts');
  }
  // `/` is never a root.
  assert.deepEqual(localRoots(['/'], { home: ['/'], temp: [''] }), []);
});

const dir = tempProject();
useProjectPaths(dir);

/** What must not reach GitHub. */
const FORBIDDEN = [dir, realpathSync(dir), homedir(), tmpdir(), realpathSync(tmpdir())];
/** One path of each kind, and what a failure looks like with them. */
const PATHS = `Error in ${dir}/src/a.ts:3\n\tat ${homedir()}/.cache/x\n${tmpdir()}/out.log and ${realpathSync(dir)}/.agent-mut/worktrees/s1/b.ts`;
const clean = (sent: string): void => {
  for (const root of FORBIDDEN) assert.ok(!sent.includes(root), `${root} reached GitHub: ${sent}`);
};

const WRITES = new Set(['createIssue', 'editIssue', 'comment', 'createComment', 'editComment', 'createPullRequest', 'commentPullRequest', 'createProject', 'setFieldOptions', 'createSelectField', 'ensureLabels', 'createLabel', 'setState']);

/** A fake GitHub behind the wrapper, with everything that reached it through a write. */
function guarded() {
  const fake = new FakeGitHub();
  const sent: Array<{ method: string; args: string }> = [];
  const spy = new Proxy(fake, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (WRITES.has(String(property))) sent.push({ method: String(property), args: JSON.stringify(args) });
        return (value as (...given: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const github: GitHub = withoutLocalPaths(spy);
  const writes = () => sent.filter((call) => call.method !== 'ensureLabels');
  return { fake, github, sent, writes };
}

test('no write to GitHub holds a local path', async () => {
  const { fake, github, sent } = guarded();
  const { store, runtime } = workspace({ dir, github });
  store.saveAgent({ name: 'helper', description: 'Helps.', instructions: `Read ${dir}/docs.`, tools: [], dirty: true });
  // A "human needed" stop: the reason and the questions in the hidden block.
  const spec = store.createSpec({ title: `Login in ${dir}`, column: 'plan', body: PATHS });
  store.saveSpec({
    ...store.getSpec(spec.id)!,
    humanNeeded: `the step failed:\n${PATHS}`,
    humanQuestions: { askedBy: 'planner', askedAt: '2026-01-01T00:00:00.000Z', questions: [{ id: 'q1', text: `Keep ${dir}/a?`, kind: 'text' }] },
  });
  await syncAll(store, github);
  const issue = store.getSpec(spec.id)!.issue!;
  // A step's record, a pull request, its review and a bus message.
  await github.createComment(issue, encodeStepComment({ v: 1, id: 'r-1', agent: 'planner', title: PATHS }));
  await github.createPullRequest({ head: 'b', base: 'main', title: `Fix ${dir}/a`, body: PATHS });
  await github.commentPullRequest(1, PATHS);
  const bus = (id: string, harness: string) => new Bus({ github, dir: tempProject(), id, harness, host: 'host', clock: () => fake.now() });
  const session = (peer: string, harness: string) => ({ ...runtime.context, bus: bus(peer, harness) });
  await bus('p-one', 'codex').send({ to: 'all', body: PATHS });
  // A delegated task's request and result.
  const { task } = await delegate(session('p-asker', 'claude-code'), { request: PATHS, harness: 'codex', spec: `#${issue}` });
  const worker = session('p-worker', 'codex');
  const brief = await takeTask(worker, task);
  await handInTask(worker, task, brief.claim, PATHS, { summary: PATHS });

  assert.ok(sent.length > 8);
  for (const call of sent) clean(call.args);
  assert.ok(sent.some((call) => call.args.includes('src/a.ts:3')));
  // The local record keeps the full path.
  assert.equal(store.getSpec(spec.id)!.humanNeeded, `the step failed:\n${PATHS}`);
  assert.equal(store.getSpec(spec.id)!.body, PATHS);
});

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('a failed step, a failed check and a critic comment reach GitHub without local paths', async () => {
  const repo = tempProject();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'dev@example.com');
  git(repo, 'config', 'user.name', 'Dev');
  writeFileSync(join(repo, '.gitignore'), '.agent-mut/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'first');
  useProjectPaths(repo);
  const paths = `Error in ${repo}/src/a.ts:3\n\tat ${homedir()}/.cache/x`;
  const { github, sent } = guarded();
  const llm = new FakeLlm([{ body: 'Plan.', comment: 'Planned.' }, { verdict: 'pass', findings: [], summary: paths }]);
  const execute = async (): Promise<RunResult> => ({ code: 1, stdout: paths, stderr: '' });
  const { store, runtime } = workspace({ dir: repo, github, llm, checks: { execute, developerDir: null } });
  store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write.', tools: [], dirty: true });
  store.saveAgent({ name: 'judge', description: 'Judges.', instructions: 'Judge.', tools: ['read'], role: 'critic', dirty: true });
  store.saveAgent({ name: 'builder', description: 'Builds.', instructions: 'Build.', tools: ['read', 'edit', 'run'], dirty: true });
  const columns = store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, agent: 'writer', critics: ['judge'] } : c.id === 'build' ? { ...c, agent: 'builder', critics: [] } : c));
  store.setFlow({ ...store.flow, columns, checks: { install: [], commands: [['npm', 'test']], timeoutSeconds: 5 } }, { dirty: true });
  const [judged, failing, built] = (['plan', 'plan', 'build'] as const).map((column, i) => store.createSpec({ title: `Spec ${i}`, body: 'Text.', column }).id) as [string, string, string];
  await syncAll(store, github);

  // The critic's comment.
  await runColumnAgentOutcome(runtime.context, judged);
  // A step that fails, and the "human needed" stop that follows it.
  llm.json = async () => {
    throw new Error(paths);
  };
  const outcome = await runColumnAgentOutcome(runtime.context, failing);
  const column = store.flow.columns.find((c) => c.id === 'plan')!;
  await followStep(runtime.context, failing, { flow: store.flow, column, outcome, rounds: 0, maxRounds: 3, actor: 'writer', critics: {} });
  // A check that fails on the builder's change until the attempts run out.
  llm.worker = (request) => {
    writeFileSync(join(request.cwd, 'new.txt'), 'new\n');
    return { answer: { comment: 'Done.' }, denied: [] };
  };
  await runColumnAgentOutcome(runtime.context, built);
  await syncAll(store, github);

  const all = sent.map((call) => call.args).join('\n');
  for (const call of sent) clean(call.args);
  assert.match(all, /\(agent-mut critic\)/);
  // The raw error of the failed step is not sent at all.
  assert.match(all, /Something went wrong\. An unexpected error occurred\./);
  assert.match(all, /The end of its output/);
  // The failed step has the public message only; the local record of the check keeps the full paths.
  const failure = unexpectedFailure({ outcome: 'nothing' }).text;
  assert.ok(store.steps().some((step) => step.kind === 'step' && step.spec === failing && step.reason === failure));
  assert.equal(store.getSpec(failing)!.humanNeeded, failure);
  assert.ok(store.getSpec(built)!.body.includes(`${repo}/src/a.ts:3`));
});

test('an edit of one field on GitHub leaves the full paths of the others', async () => {
  const { fake, github } = guarded();
  const store = new Store(tempProject());
  const project = store.projectDir;
  useProjectPaths(project);
  const spec = store.createSpec({ title: 'Login', body: `See ${project}/src/a.ts.` });
  store.saveAgent({ name: 'helper', description: 'Helps.', instructions: `Read ${project}/docs.`, tools: [], dirty: true });
  store.setFlow({ ...store.flow, checks: { install: [], commands: [[`${project}/bin/check`]], timeoutSeconds: 5 } }, { dirty: true });
  await syncAll(store, github);
  await fake.editIssue(store.getSpec(spec.id)!.issue!, { title: 'Sign in' });
  const agent = await fake.getIssue(store.getAgent('helper')!.issue!);
  await fake.editIssue(agent.number, { body: agent.body.replaceAll('Helps.', 'Helps more.') });
  const [shared] = await fake.listIssues('agent-mut:flow', 'open');
  const flow = extractJsonBlock(shared!.body) as { columns: Array<{ title: string }> };
  flow.columns[0]!.title = 'Ideas';
  await fake.editIssue(shared!.number, { body: '```json\n' + JSON.stringify(flow) + '\n```' });
  await syncAll(store, github);

  assert.deepEqual([store.getSpec(spec.id)!.title, store.getSpec(spec.id)!.body], ['Sign in', `See ${project}/src/a.ts.`]);
  assert.deepEqual([store.getAgent('helper')!.description, store.getAgent('helper')!.instructions], ['Helps more.', `Read ${project}/docs.`]);
  assert.equal(store.flow.columns[0]!.title, 'Ideas');
  assert.deepEqual(store.flow.checks!.commands, [[`${project}/bin/check`]]);
});

test('a cut of the errors of unavailable harnesses leaves no half of a root', async () => {
  const chain = new HarnessChain(['claude-code', 'pi'], () => true);
  const failing = async (): Promise<never> => {
    throw new HarnessError(`${'x'.repeat(70)} ${dir}/a`, 'out-of-credit');
  };
  // Nothing of the path is left: the cut fell inside it, so the whole of it went.
  await assert.rejects(chain.call(failing), (error: Error) => error.message.includes('x'.repeat(70)) && !error.message.includes('/'));
});

test('the real client lists the comments of issues and of pull requests with their reviews, reading only', async () => {
  const calls: string[][] = [];
  const gh = createGitHub('owner/project', dir, async (_command, args): Promise<RunResult> => {
    calls.push(args);
    const path = args[1]!.replace('repos/owner/project/', '').split('?')[0]!;
    const rows: Record<string, unknown[]> = {
      'issues/comments': [{ html_url: 'u1', body: 'one' }],
      'pulls/comments': [{ html_url: 'u2', body: 'two' }],
      pulls: [{ number: 7 }],
      'pulls/7/reviews': [{ html_url: 'u3', body: null }],
    };
    // `--slurp` gives one list per page.
    return { code: 0, stdout: JSON.stringify([rows[path] ?? []]), stderr: '' };
  });
  assert.deepEqual(await gh.listPostedComments(), [
    { url: 'u1', body: 'one' },
    { url: 'u2', body: 'two' },
    { url: 'u3', body: '' },
  ]);
  assert.equal(calls.length, 4);
  for (const args of calls) assert.deepEqual([args[0], ...args.slice(2)], ['api', '--paginate', '--slurp']);
});

test('a sync after such a post posts nothing, changes nothing and marks no spec as changed', async () => {
  const { github, writes } = guarded();
  const store = new Store(tempProject());
  useProjectPaths(store.projectDir);
  const spec = store.createSpec({ title: 'Login', body: `See ${store.projectDir}/src/a.ts.` });
  store.saveSpec({ ...store.getSpec(spec.id)!, humanNeeded: `failed in ${store.projectDir}/src` });
  await syncAll(store, github);
  const before = writes().length;
  const local = store.getSpec(spec.id)!;
  for (let round = 0; round < 2; round++) {
    const changed: string[] = [];
    await syncAll(store, github, { record: (found) => void changed.push(found.id) });
    assert.deepEqual(changed, []);
  }
  assert.equal(writes().length, before);
  const after = store.getSpec(spec.id)!;
  assert.deepEqual(
    [after.title, after.body, after.humanNeeded, after.updatedAt, after.theirs, after.dirty],
    [local.title, local.body, local.humanNeeded, local.updatedAt, undefined, false],
  );
});

test('a path after a newline or a tab is replaced inside the hidden block and a bus message', () => {
  const value = `one\n${dir}/a\ttwo\t${homedir()}/b`;
  const expected = 'one\na\ttwo\t~/b';
  const { block } = splitIssueBody(joinIssueBody('Text', { humanNeeded: value }, false));
  assert.deepEqual(block, { state: 'valid', fields: { humanNeeded: expected } });
  assert.equal(parseComment(encodeComment('x', 'hello', { v: 1, type: 'message', id: 'm-1', note: value }))!.marker.note, expected);
});

test('a cut inside a path leaves no half of a root, and the tail of an output keeps whole lines', () => {
  const text = `failed: ${dir}/src/a.ts`;
  for (let max = 'failed: '.length; max < 'failed: '.length + dir.length; max++) assert.equal(cutText(text, max), 'failed: ');
  assert.equal(stripLocalPaths(cutText(text, text.length - 2)), 'failed: src/a.');
  assert.equal(stripLocalPaths(tail(`${dir}/one\n${dir}/two`, 1)), 'two');
});

test('a chat proposal and a step reason cut inside a path keep no half of a root', () => {
  // The limit falls a few characters into the root.
  const at = (max: number, fill = 'x'): string => `${fill.repeat(max - 10)} ${dir}/src/a.ts`;
  const [proposal] = normalizeProposals([{ title: at(200), body: at(8_000) }]);
  assert.deepEqual([proposal!.title, proposal!.body], [`${'x'.repeat(190)} `, `${'x'.repeat(7_990)} `]);
  // The title's limit counts code points, so no surrogate pair is split.
  assert.equal(normalizeProposals([{ title: at(200, '😀'), body: '' }])[0]!.title, `${'😀'.repeat(190)} `);
  assert.equal(cutReason(at(500)), `${'x'.repeat(490)} `);
});

test('connecting without GitHub names the project, for the texts cut before a later sync', async () => {
  const store = new Store(tempProject());
  await connect(store, undefined, false);
  assert.equal(stripLocalPaths(`${store.projectDir}/a.ts`), 'a.ts');
});

test('the real client sends no local path to gh, in any write', async () => {
  const sent: string[] = [];
  const comment = JSON.stringify({ id: 5, user: { login: 'alice' }, body: 'b' });
  const issue = JSON.stringify({ number: 1, title: 't', body: 'b' });
  const gh = createGitHub('owner/project', dir, async (_command, args, options): Promise<RunResult> => {
    sent.push(JSON.stringify([args, options?.input ?? '']));
    const all = args.join(' ');
    const stdout = all.startsWith('pr list')
      ? '[]'
      : all.startsWith('project create')
        ? '{"number":1}'
        : all.startsWith('api graphql')
          ? '{"data":{"createProjectV2Field":{"projectV2Field":{}},"updateProjectV2Field":{"projectV2Field":{"options":[]}}}}'
          : all.includes('comments')
            ? comment
            : issue;
    return { code: 0, stdout, stderr: '' };
  });
  const option = { name: PATHS, color: 'GRAY', description: PATHS };
  await gh.createIssue({ title: PATHS, body: PATHS, labels: [] });
  await gh.editIssue(1, { title: PATHS, body: PATHS });
  await gh.comment(1, PATHS);
  await gh.createComment(1, PATHS);
  await gh.editComment(5, PATHS);
  await gh.createPullRequest({ head: 'b', base: 'main', title: PATHS, body: PATHS });
  await gh.commentPullRequest(1, PATHS);
  await gh.createProject(PATHS);
  await gh.createSelectField('p', PATHS, [option]);
  await gh.setFieldOptions('f', [option]);
  await gh.ensureLabels([{ name: 'spec', color: '000000', description: PATHS }]);
  assert.ok(sent.length >= 11);
  for (const call of sent) clean(call);
});

test('local-paths lists the comments that hold a local path and changes nothing', async () => {
  const fake = new FakeGitHub();
  const { number } = await fake.createIssue({ title: 'A', body: '', labels: [] });
  const bad = await fake.createComment(number, `failed in ${dir}/src`);
  await fake.createComment(number, 'failed in src, see /usr/bin/node');
  fake.reviewComments.push({ url: 'https://github.com/owner/project/pull/2#discussion_r1', body: `${homedir()}/x` });
  const writes = fake.counts.writes;
  let out = '';
  assert.equal(await localPaths({ store: new Store(dir), github: fake }, (text) => (out += text)), 0);
  assert.equal(out, `2 comments hold a local path of this machine:\nhttps://github.com/owner/project/issues/${number}#issuecomment-${bad.id}\nhttps://github.com/owner/project/pull/2#discussion_r1\n`);
  assert.equal(fake.counts.writes, writes);
  assert.equal(fake.remoteComments[0]!.body, `failed in ${dir}/src`);
});
