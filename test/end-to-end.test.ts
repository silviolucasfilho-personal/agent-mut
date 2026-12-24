// The whole promise in one run: two workspaces that share nothing but GitHub, and a session of another harness that does
// the work over MCP. GitHub, the harnesses and the model are fakes; git runs on local repositories only.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Bus } from '../src/bus/bus.ts';
import { Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { serveMcp } from '../src/mcp/server.ts';
import { createTools } from '../src/mcp/tools.ts';
import { FakeGitHub, FakeLlm, anyProgram, tempProject, workspace } from './helpers.ts';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A checkout of the project's code with no `.agent-mut/`, and a bare repository that stands in for GitHub's. */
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

test('a spec made in one workspace is worked on over MCP from another, passes the critic and comes back', async (t) => {
  const github = new FakeGitHub();
  const peer = (dir: string, id: string, harness: string) => new Bus({ github, dir: join(dir, '.agent-mut'), id, harness, host: `host-${id}`, clock: () => github.now() });

  // 1. Workspace A: a spec, an external agent for its column, and a critic on that column.
  const a = workspace({ github });
  a.store.saveAgent({ name: 'outside', description: 'Plans outside.', instructions: 'Write the plan.', tools: [], external: true, harness: 'codex', dirty: true });
  a.store.saveAgent({ name: 'checker', description: 'Criticizes.', instructions: 'Judge the plan.', tools: [], role: 'critic', harness: 'pi', dirty: true });
  const columns = a.store.flow.columns.map(({ agent: _agent, ...column }) => (column.id === 'plan' ? { ...column, agent: 'outside', critics: ['checker'] } : column));
  a.store.setFlow({ ...a.store.flow, columns }, { dirty: true });
  const card = a.store.createSpec({ title: 'Greet', body: 'Say hello.', column: 'plan' }).id;
  await syncAll(a.store, github);
  const issue = a.store.getSpec(card)!.issue!;
  // A is on the bus before B sends, so that B can address it.
  const aBus = peer(a.store.projectDir, 'p-a', 'claude');
  await aBus.refresh();

  // 2. Workspace B: the code and nothing else; all it knows of the workspace it reads from GitHub.
  const dir = project();
  assert.equal(existsSync(join(dir, '.agent-mut')), false);
  const critic = new FakeLlm([{ verdict: 'pass', findings: [], summary: 'Fine.' }]);
  const tools = createTools({
    projectDir: dir,
    // No web app listens here.
    port: 1,
    github,
    newLlm: () => critic,
    apiKeySet: false,
    langfuse: noopLangfuse,
    reader: undefined,
    share: async (store) => void (await syncAll(store, github)),
    newBus: (harness) => peer(dir, 'p-b', harness),
    lookup: anyProgram,
  });
  const input = new PassThrough();
  const waiting = new Map<number, (reply: any) => void>();
  const served = serveMcp(input, (line) => {
    const reply = JSON.parse(line);
    waiting.get(reply.id)?.(reply);
  }, tools);
  t.after(() => void input.end());
  let next = 0;
  const request = (method: string, params: unknown): Promise<any> =>
    new Promise((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const call = async (name: string, args: Record<string, string> = {}): Promise<any> => {
    const reply = await request('tools/call', { name: `agent_mut_${name}`, arguments: args });
    assert.equal(reply.error, undefined, reply.error?.message);
    assert.equal(reply.result.isError, undefined, reply.result.content[0].text);
    return reply.result.structuredContent;
  };

  await request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'codex' } });
  await call('sync');
  const b = new Store(dir);
  assert.equal(b.specByIssue(issue)?.column, 'plan');
  assert.deepEqual([b.getAgent('outside')?.external, b.getAgent('checker')?.role], [true, 'critic']);
  assert.deepEqual(b.flow.columns.find((column) => column.id === 'plan')?.critics, ['checker']);

  // 3. B takes the spec as an external worker, sends a message and hands the work in.
  const spec = `#${issue}`;
  assert.deepEqual((await call('next_work')).specs.map((offer: { issue: number; agent: string }) => [offer.issue, offer.agent]), [[issue, 'outside']]);
  const brief = await call('take', { spec });
  assert.deepEqual([brief.agent.name, brief.handIn, brief.spec.text], ['outside', 'spec', 'Say hello.']);
  await call('send', { to: 'p-a', body: 'The plan is on its way.' });
  const handed = await call('hand_in', { spec, claim: brief.claim, summary: 'Planned.', text: 'The plan.' });
  assert.equal(handed.result, 'moved', handed.message);

  // 4. The critic of A's flow ran, on its own harness, and the card moved.
  assert.equal(critic.requests.length, 1);
  assert.equal(critic.requests[0]!.harness, 'pi');
  assert.match(critic.requests[0]!.system, /You are "checker"/);
  assert.match(critic.requests[0]!.prompt, /The plan\./);
  assert.equal(new Store(dir).specByIssue(issue)?.column, 'build');
  input.end();
  await served;

  // 5. After a sync, A sees the move, the step and the message.
  assert.equal(a.store.getSpec(card)!.column, 'plan');
  await syncAll(a.store, github);
  const moved = a.store.getSpec(card)!;
  assert.deepEqual([moved.column, moved.body], ['build', 'The plan.']);
  const steps = a.store.steps().flatMap((entry) => (entry.kind === 'step' && entry.issue === issue ? [entry] : []));
  const work = steps.find((step) => step.agent === 'outside');
  assert.deepEqual([work?.harness, work?.peer, work?.host, work?.outcome], ['codex', 'p-b', 'host-p-b', 'done']);
  assert.equal(steps.find((step) => step.agent === 'checker')?.verdict, 'pass');
  assert.deepEqual((await aBus.inbox()).map((message) => [message.from, message.body]), [['p-b', 'The plan is on its way.']]);
});
