import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CommandContext } from '../src/cli/commands.ts';
import { work } from '../src/cli/commands.ts';
import { HELP } from '../src/cli/help.ts';
import { Store } from '../src/core/store.ts';
import type { PullRequest, PullRequestStatus } from '../src/github/gh.ts';
import { syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { createTools } from '../src/mcp/tools.ts';
import { Bus } from '../src/bus/bus.ts';
import { FakeLlm, ReviewGitHub, tempProject, workspace } from './helpers.ts';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** GitHub whose pull requests are those that were opened, at the head that the bare repository has. */
class Hub extends ReviewGitHub {
  private readonly origin: string;
  constructor(origin: string) {
    super();
    this.origin = origin;
  }
  private headOf(branch: string): string {
    return git(this.origin, 'rev-parse', `refs/heads/${branch}`);
  }
  override async createPullRequest(input: { head: string; base: string; title: string; body: string }): Promise<{ url: string }> {
    const made = await super.createPullRequest(input);
    if (!this.open.some((pr) => pr.head === input.head)) this.open.push({ ...input, number: this.pullRequests.length, url: made.url, headOid: '', draft: false, fork: false });
    return made;
  }
  override async pullRequestsClosing(issue: number): Promise<PullRequest[]> {
    const found = await super.pullRequestsClosing(issue);
    return found.filter((pr) => this.pullRequestStates.get(pr.number) !== 'merged').map((pr) => ({ ...pr, headOid: this.headOf(pr.head) }));
  }
  override async pullRequestStatus(number: number): Promise<PullRequestStatus> {
    const pr = this.open.find((p) => p.number === number)!;
    return { headOid: this.headOf(pr.head), mergeable: true, checks: 'none', ...this.statuses.get(number) };
  }
}

/** A flow whose Spec, Plan, Build and Review columns have agents, with one spec in `column`. */
async function board(column = 'spec', critics: string[] = []) {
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

  const github = new Hub(origin);
  const { store } = workspace({ dir, github });
  const agent = (name: string, tools: Array<'read' | 'edit' | 'publish' | 'review' | 'merge'>) => store.saveAgent({ name, description: `The ${name}.`, instructions: `Be the ${name}.`, tools, dirty: true });
  agent('writer', []);
  agent('builder', ['read', 'edit', 'publish']);
  agent('reviewer', ['read', 'review', 'merge']);
  if (critics.length > 0) store.saveAgent({ name: 'checker', description: 'Criticizes.', instructions: 'Judge it.', tools: [], role: 'critic', dirty: true });
  const agents: Record<string, string> = { spec: 'writer', plan: 'writer', build: 'builder', review: 'reviewer' };
  store.setFlow({ ...store.flow, columns: store.flow.columns.map(({ agent: _agent, ...c }) => ({ ...c, ...(agents[c.id] ? { agent: agents[c.id] } : {}), ...(c.id === column && critics.length > 0 ? { critics } : {}) })) }, { dirty: true });
  const id = store.createSpec({ title: 'Greet', column, body: 'Text.' }).id;
  await syncAll(store, github);
  const issue = store.getSpec(id)!.issue!;
  /** Any call of it fails: it has no answer and no worker. */
  const llm = new FakeLlm();

  /** One `agent-mut work …`, as a process of its own: it loads the workspace from the files. */
  const run = async (args: string[], values: Record<string, string | boolean> = {}) => {
    const fresh = new Store(dir);
    const ctx = {
      values,
      positionals: ['work', ...args],
      store: fresh,
      github,
      langfuse: noopLangfuse,
      newLlm: () => llm,
      shareNow: async () => void (await syncAll(fresh, github)),
    } as unknown as CommandContext;
    let out = '';
    let err = '';
    const code = await work(ctx, {}, (text) => (out += text), (text) => (err += text));
    return { code, out, err };
  };
  /** A successful command with `--in-session`, answering its JSON. */
  const ok = async (args: string[], values: Record<string, string> = {}) => {
    const done = await run(args, { 'in-session': true, json: true, ...values });
    assert.equal(done.code, 0, done.err);
    return JSON.parse(done.out);
  };
  const file = (content: string): string => {
    const path = join(tempProject(), 'in.txt');
    writeFileSync(path, content);
    return path;
  };
  const spec = () => new Store(dir).getSpec(id)!;
  return { dir, github, issue, ref: String(issue), llm, run, ok, file, spec };
}

/** Takes the card in Build, commits and hands it in: it ends in Review with an open pull request. */
async function built(s: Awaited<ReturnType<typeof board>>, text = 'hello\n') {
  const brief = await s.ok(['take', s.ref]);
  const path = brief.checkout.path as string;
  writeFileSync(join(path, 'hello.txt'), text);
  git(path, 'add', '-A');
  git(path, 'commit', '-q', '-m', 'hello');
  const handed = await s.ok(['hand-in', s.ref], { claim: brief.claim, summary: 'Said hello.' });
  assert.equal(handed.result, 'moved', handed.message);
  assert.equal(s.spec().column, 'review');
}

/**
 * The MCP tools on the board of `s`, as a server of their own; a call answers its structured content. `checks` runs
 * the check commands in place of a sandbox, and `told` gets the text of each answer.
 */
function mcp(s: Awaited<ReturnType<typeof board>>, { checks, told }: Pick<Parameters<typeof createTools>[0], 'checks'> & { told?: string[] } = {}) {
  const tools = createTools({
    ...(checks ? { checks, lookup: () => true } : {}),
    projectDir: s.dir,
    port: 1,
    github: s.github,
    newLlm: () => s.llm,
    apiKeySet: false,
    langfuse: noopLangfuse,
    reader: undefined,
    share: async (store) => void (await syncAll(store, s.github)),
    newBus: () => new Bus({ github: s.github, dir: join(s.dir, '.agent-mut'), id: 'p-mcp', harness: 'codex', host: 'host', clock: () => s.github.now() }),
  });
  return async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    const answer = await tools.call(`agent_mut_${name}`, args as never, 'mcp:test')!;
    assert.equal(answer.isError, undefined, answer.content[0]!.text);
    told?.push(answer.content[0]!.text);
    return JSON.parse(JSON.stringify(answer.structuredContent));
  };
}

/** Sets the column of the board of `s` to be worked by a session. */
function setSession(dir: string, id: string): void {
  const store = new Store(dir);
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((column) => (column.id === id ? { ...column, worker: 'session' as const } : column)) }, { dirty: true });
}

test('in a session column work next offers the same with and without --in-session, a review too', async () => {
  const s = await board('review');
  const next = async (values: Record<string, boolean> = {}) => JSON.parse((await s.run(['next'], { json: true, ...values })).out);
  // While its agent works the column, a review is offered only in-session.
  assert.deepEqual((await next()).specs, []);

  setSession(s.dir, 'review');
  const plain = await next();
  assert.deepEqual(plain.specs.map((offer: { handIn: string }) => offer.handIn), ['review']);
  assert.deepEqual(plain, await next({ 'in-session': true }));
});

test('in a session column work take gives the same with and without --in-session', async () => {
  const s = await board('spec', ['checker']);
  setSession(s.dir, 'spec');
  const take = async (values: Record<string, boolean>) => {
    const done = await s.run(['take', s.ref], { json: true, ...values });
    assert.equal(done.code, 0, done.err);
    const { claim, until: _until, messages: _messages, ...brief } = JSON.parse(done.out);
    await s.ok(['give-up', s.ref], { claim, reason: 'Again.' });
    return brief;
  };
  const plain = await take({});
  assert.deepEqual(plain.critics.map((critic: { name: string }) => critic.name), ['checker']);
  assert.deepEqual(plain, await take({ 'in-session': true }));
  assert.equal(s.llm.requests.length, 0);
});

test('the command line alone takes a card from Backlog to Done, without an agent or a model call', async () => {
  const s = await board('backlog');
  const [offer] = (await s.ok(['next'])).specs;
  assert.deepEqual([offer.column, offer.handIn], ['Backlog', 'spec']);
  assert.match(offer.why, /the take moves it to Spec$/);
  for (const text of ['The spec.', 'The spec.\n\n## Plan\nSay hello.']) {
    const brief = await s.ok(['take', s.ref]);
    assert.equal((await s.ok(['hand-in', s.ref], { claim: brief.claim, summary: 'Wrote it.', 'text-file': s.file(text) })).result, 'moved');
  }
  await built(s);
  assert.equal((await s.ok(['next'])).specs[0].handIn, 'review');
  const review = await s.ok(['take', s.ref]);
  assert.equal(review.agent.instructions, 'Be the reviewer.');
  assert.equal(review.review.pullRequest.number, 1);
  assert.match(review.review.diffRange, /^origin\/main\.\.\.[0-9a-f]{40}$/);
  const handed = await s.ok(['hand-in', s.ref], { claim: review.claim, summary: 'Reviewed.', verdict: 'approve', 'text-file': s.file('Fine.') });
  assert.equal(handed.result, 'moved', handed.message);

  assert.equal(s.spec().column, 'done');
  assert.deepEqual(s.github.merged.map((m) => m.number), [1]);
  assert.match(s.github.reviews[0]!.body, /Approved at `\w{7}`\. Reviewed\.\n\nFine\./);
  assert.deepEqual([s.llm.requests.length, s.llm.workRequests.length], [0, 0]);
  for (const entry of new Store(s.dir).steps()) {
    assert.equal(entry.kind, 'step');
    assert.ok(entry.kind === 'step' && entry.peer !== undefined && !entry.modelCalls);
  }
});

test('a take that the WIP limit refuses leaves the card in Backlog', async () => {
  const s = await board('backlog');
  const store = new Store(s.dir);
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'spec' ? { ...c, wipLimit: 1 } : c)) }, { dirty: true });
  store.createSpec({ title: 'Busy', column: 'spec', body: 'Text.' });
  const refused = await s.run(['take', s.ref], { 'in-session': true });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /next column is full.*Nothing was changed\./);
  assert.equal(s.spec().column, 'backlog');
});

test('without --in-session a card in Backlog is neither offered nor taken', async () => {
  const s = await board('backlog');
  assert.equal((await s.run(['next'])).out, 'Nothing to take.\n');
  assert.match((await s.run(['take', s.ref])).err, /has no agent that rewrites the spec or commits/);
  assert.equal(s.spec().column, 'backlog');
});

test('a review with `changes` posts the findings and moves the card to Build', async () => {
  const s = await board('build');
  await built(s);
  const review = await s.ok(['take', s.ref]);
  const handed = await s.ok(['hand-in', s.ref], { claim: review.claim, summary: 'Reviewed.', verdict: 'changes', 'text-file': s.file('No test.') });
  assert.equal(handed.result, 'moved', handed.message);
  assert.equal(s.spec().column, 'build');
  assert.equal(s.github.merged.length, 0);
  // As for agent-mut's own reviewer: on the pull request, and on the issue with the next sync.
  assert.match(s.github.reviews[0]!.body, /Changes requested at `\w{7}`\. Reviewed\.\n\nNo test\./);
  assert.ok(s.github.comments.some((c) => c.number === s.issue && c.body.includes('No test.')));
  assert.deepEqual([s.llm.requests.length, s.llm.workRequests.length], [0, 0]);
});

test('an approval is refused after a push since the take, and nothing is posted or merged', async () => {
  const s = await board('build');
  await built(s);
  const review = await s.ok(['take', s.ref]);
  const path = review.checkout.path as string;
  writeFileSync(join(path, 'late.txt'), 'late\n');
  git(path, 'add', '-A');
  git(path, 'commit', '-q', '-m', 'late');
  git(path, 'push', '-q', 'origin', review.checkout.branch);
  const refused = await s.run(['hand-in', s.ref], { 'in-session': true, claim: review.claim, summary: 'Reviewed.', verdict: 'approve', 'text-file': s.file('Fine.') });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /^The request was refused\. .*changed since your take.*Nothing was changed\./);
  assert.deepEqual([s.github.merged.length, s.github.reviews.length], [0, 0]);
});

test('a missing critic verdict is refused, `changes` keeps the column and `pass` moves the card', async () => {
  const s = await board('plan', ['checker']);
  const brief = await s.ok(['take', s.ref]);
  assert.deepEqual(brief.critics, [{ name: 'checker', description: 'Criticizes.', instructions: 'Judge it.' }]);
  const hand = (text: string, critics?: string) =>
    s.run(['hand-in', s.ref], { 'in-session': true, json: true, claim: brief.claim, summary: 'Planned.', 'text-file': s.file(text), ...(critics ? { 'critics-file': s.file(critics) } : {}) });
  const missing = await hand('First.');
  assert.equal(missing.code, 1);
  assert.match(missing.err, /lacks the verdict of the critic "checker"/);
  assert.equal(s.spec().body, 'Text.');

  const changes = await hand('First.', JSON.stringify([{ critic: 'checker', verdict: 'changes', text: 'Name the risks.' }]));
  assert.equal(JSON.parse(changes.out).result, 'changes', changes.err);
  assert.equal(s.spec().column, 'plan');
  const passed = await hand('Second.', JSON.stringify([{ critic: 'checker', verdict: 'pass', text: 'Fine.' }]));
  assert.equal(JSON.parse(passed.out).result, 'moved', passed.err);
  assert.equal(s.spec().column, 'build');
  assert.equal(s.llm.requests.length, 0);
});

test('a hand-in in the other mode than its take is refused, and the matching one then succeeds', async () => {
  for (const inSession of [true, false]) {
    const s = await board('plan');
    const taken = await s.run(['take', s.ref], { 'in-session': inSession, json: true });
    const { claim } = JSON.parse(taken.out);
    const values = { claim, summary: 'Planned.', 'text-file': s.file('The plan.') };
    const writes = s.github.counts.writes;
    const refused = await s.run(['hand-in', s.ref], { ...values, 'in-session': !inSession });
    assert.equal(refused.code, 1);
    assert.match(refused.err, /^The request was refused\. .*--in-session.*Nothing was changed\./);
    assert.equal(s.github.counts.writes, writes);
    if (inSession) assert.equal((await s.run(['hand-in', s.ref], { ...values, 'in-session': true })).code, 0);
    else assert.equal((await s.run(['give-up', s.ref], { claim, reason: 'later' })).code, 0);
  }
});

test('without --in-session a review column is not offered', async () => {
  const s = await board('review');
  assert.equal((await s.run(['next'])).out, 'Nothing to take.\n');
  assert.match((await s.run(['take', s.ref])).err, /has no agent that rewrites the spec or commits/);
});

test('`work` is in the help, and a failure has the standard wording', async () => {
  for (const verb of ['next', 'take', 'hand-in', 'give-up']) assert.ok(HELP.includes(`agent-mut work ${verb}`), verb);
  const s = await board('plan');
  const failed = await s.run(['take', '999']);
  assert.equal(failed.code, 1);
  assert.equal(failed.err, 'The request was refused. There is no spec "999"; agent-mut work next lists what you may take. Nothing was changed. Check what you asked for and try again.\n');
});

test('after a stopped base merge an approval merges nothing and asks a person; `changes` is accepted', async () => {
  for (const verdict of ['approve', 'changes']) {
    const s = await board('build');
    await built(s);
    // The branch now breaks a publish rule, and the base has advanced, so that the take has a merge to publish.
    const store = new Store(s.dir);
    store.setFlow({ ...store.flow, guardrails: { protectedPaths: ['hello.txt'], sizeLimits: { maxFiles: 50, maxLines: 1000 } } }, { dirty: true });
    writeFileSync(join(s.dir, 'other.txt'), 'other\n');
    git(s.dir, 'add', 'other.txt');
    git(s.dir, 'commit', '-q', '-m', 'other');
    git(s.dir, 'push', '-q', 'origin', 'main');

    const review = await s.ok(['take', s.ref]);
    assert.match(review.review.note, /protected path `hello\.txt`/);
    const handed = await s.ok(['hand-in', s.ref], { claim: review.claim, summary: 'Reviewed.', verdict, 'text-file': s.file('Seen.') });
    assert.equal(s.github.merged.length, 0);
    assert.ok(s.github.comments.some((c) => c.number === s.issue && c.body.includes('protected path')));
    if (verdict === 'changes') {
      assert.equal(s.spec().column, 'build', handed.message);
      continue;
    }
    assert.equal(handed.result, 'human', handed.message);
    assert.equal(s.spec().column, 'review');
    assert.ok(s.spec().humanNeeded !== undefined);
    assert.equal(s.github.reviews.length, 0);
  }
});

test('`changes` is accepted while a check and the merge would fail', async () => {
  const s = await board('build');
  await built(s);
  const store = new Store(s.dir);
  store.setFlow({ ...store.flow, checks: { install: [], commands: [['false']], timeoutSeconds: 5 } }, { dirty: true });
  s.github.statuses.set(1, { checks: 'failing', mergeable: false });
  const review = await s.ok(['take', s.ref]);
  const handed = await s.ok(['hand-in', s.ref], { claim: review.claim, summary: 'Reviewed.', verdict: 'changes', 'text-file': s.file('Broken.') });
  assert.equal(handed.result, 'moved', handed.message);
  assert.equal(s.spec().column, 'build');
});

test('an approval merges only when the checks pass', async () => {
  const s = await board('build');
  await built(s);
  const store = new Store(s.dir);
  store.setFlow({ ...store.flow, checks: { install: [], commands: [['npm', 'test']], timeoutSeconds: 60 } }, { dirty: true });
  let code = 1;
  const told: string[] = [];
  const call = mcp(s, { checks: { execute: async () => ({ code, stdout: '', stderr: '' }), developerDir: null }, told });
  const { claim } = await call('take', { spec: s.ref, inSession: true });
  const approve = () => call('hand_in', { spec: s.ref, claim, summary: 'Reviewed.', verdict: 'approve', text: 'Fine.', inSession: true });

  const failed = await approve();
  assert.equal(failed.result, 'changes', failed.message);
  assert.match(told.at(-1)!, /hand in your review with changes as `verdict`/);
  assert.deepEqual([s.github.merged.length, s.github.reviews.length], [0, 0]);
  assert.equal(s.spec().column, 'review');

  code = 0;
  const passed = await approve();
  assert.equal(passed.result, 'moved', passed.message);
  assert.equal(s.github.merged.length, 1);
  assert.equal(s.spec().column, 'done');
});

test('the third review with `changes` asks a person instead of moving the card back', async () => {
  const s = await board('build');
  for (const round of [1, 2, 3]) {
    await built(s, `hello ${round}\n`);
    const review = await s.ok(['take', s.ref]);
    const handed = await s.ok(['hand-in', s.ref], { claim: review.claim, summary: 'Reviewed.', verdict: 'changes', 'text-file': s.file('Again.') });
    assert.equal(handed.result, round < 3 ? 'moved' : 'human', handed.message);
  }
  assert.equal(s.spec().column, 'review');
  assert.match(s.spec().humanNeeded!, /rejected the change 3 times/);
});

test('`give-up` of an in-session claim starts no agent', async () => {
  const s = await board('backlog');
  const brief = await s.ok(['take', s.ref]);
  const done = await s.run(['give-up', s.ref], { claim: brief.claim, reason: 'later' });
  assert.equal(done.code, 0, done.err);
  assert.equal(s.spec().column, 'spec');
  assert.deepEqual([s.llm.requests.length, s.llm.workRequests.length, new Store(s.dir).steps().length], [0, 0, 0]);
});

test('`next`, `take` and `give-up` answer the same on the command line as over MCP', async () => {
  const s = await board('plan', ['checker']);
  const call = mcp(s);
  assert.deepEqual(await s.ok(['next']), await call('next_work', { inSession: true }));
  // The claim and its end are of the take; everything else of a brief is of the card.
  const same = ({ claim: _claim, until: _until, ...brief }: Record<string, unknown>) => brief;
  const giveUp = async (claim: string) => JSON.parse((await s.run(['give-up', s.ref], { json: true, claim, reason: 'later' })).out);
  const first = await s.ok(['take', s.ref]);
  const gaveUp = await giveUp(first.claim);
  const second = await call('take', { spec: s.ref, inSession: true });
  assert.deepEqual(same(second), same(first));
  assert.deepEqual(await call('give_up', { spec: s.ref, claim: second.claim, reason: 'later' }), gaveUp);
});

test('the MCP hand-in takes the verdicts of the critics', async () => {
  const s = await board('plan', ['checker']);
  const call = mcp(s);
  const { claim } = await call('take', { spec: s.ref, inSession: true });
  const hand = (text: string, verdict: string) => call('hand_in', { spec: s.ref, claim, summary: 'Planned.', text, inSession: true, critics: [{ critic: 'checker', verdict, text: 'Seen.' }] });
  assert.equal((await hand('First.', 'changes')).result, 'changes');
  assert.equal(s.spec().column, 'plan');
  assert.equal((await hand('Second.', 'pass')).result, 'moved');
  assert.equal(s.spec().column, 'build');
  assert.equal(s.llm.requests.length, 0);
});

/** Switches the agent `name` off in the workspace of `s`. */
function switchAgentOff(s: Awaited<ReturnType<typeof board>>, name: string): void {
  const store = new Store(s.dir);
  store.saveAgent({ ...store.getAgent(name)!, active: false, dirty: true });
}

test('a critic switched off since the take is not asked for, its verdict does not count, and a new brief leaves it out', async () => {
  for (const given of [undefined, JSON.stringify([{ critic: 'checker', verdict: 'changes', text: 'Name the risks.' }])]) {
    const s = await board('plan', ['checker']);
    const brief = await s.ok(['take', s.ref]);
    switchAgentOff(s, 'checker');
    const handed = await s.ok(['hand-in', s.ref], { claim: brief.claim, summary: 'Planned.', 'text-file': s.file('The plan.'), ...(given ? { 'critics-file': s.file(given) } : {}) });
    assert.equal(handed.result, 'moved', handed.message);
    assert.equal(s.spec().column, 'build');
  }
  const s = await board('plan', ['checker']);
  switchAgentOff(s, 'checker');
  assert.ok(!('critics' in (await s.ok(['take', s.ref]))));
});

test('the MCP tools do not offer the work of a switched-off agent', async () => {
  const s = await board('review');
  assert.equal((await mcp(s)('next_work', { inSession: true })).specs.length, 1);
  switchAgentOff(s, 'reviewer');
  // A server of its own, which loads the switch from the files.
  assert.deepEqual((await mcp(s)('next_work', { inSession: true })).specs, []);
});

test('a review with `changes` passes a switched-off column on the way back', async () => {
  const s = await board('build');
  await built(s);
  const store = new Store(s.dir);
  // Plan gets an agent that commits, and Build, the nearer one, is switched off.
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, agent: 'builder' } : c.id === 'build' ? { ...c, active: false as const } : c)) }, { dirty: true });
  const review = await s.ok(['take', s.ref]);
  const handed = await s.ok(['hand-in', s.ref], { claim: review.claim, summary: 'Reviewed.', verdict: 'changes', 'text-file': s.file('No test.') });
  assert.equal(handed.result, 'moved', handed.message);
  assert.equal(s.spec().column, 'plan');
});

test('a review handed in over MCP gives the same result as on the command line', async () => {
  for (const verdict of ['approve', 'changes']) {
    const results = [];
    for (const front of ['cli', 'mcp']) {
      const s = await board('build');
      await built(s);
      if (front === 'cli') {
        const review = await s.ok(['take', s.ref]);
        const handed = await s.ok(['hand-in', s.ref], { claim: review.claim, summary: 'Reviewed.', verdict, 'text-file': s.file('Seen.') });
        results.push([handed.result, handed.message, s.spec().column, s.github.merged.length]);
        continue;
      }
      const call = mcp(s);
      const review = await call('take', { spec: s.ref, inSession: true });
      const handed = await call('hand_in', { spec: s.ref, claim: review.claim as string, summary: 'Reviewed.', verdict, text: 'Seen.', inSession: true });
      results.push([handed.result, handed.message, s.spec().column, s.github.merged.length]);
    }
    assert.deepEqual(results[0], results[1]);
  }
});
