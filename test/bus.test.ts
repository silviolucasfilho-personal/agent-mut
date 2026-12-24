import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Bus, GONE_MS, HEARTBEAT_MS, MAX_BODY, POLL_MS, cliPeerId, startHeartbeat } from '../src/bus/bus.ts';
import type { BusOptions } from '../src/bus/bus.ts';
import { BUS_LABEL, encodeComment, parseComment } from '../src/bus/marker.ts';
import { BUS_OPS } from '../src/bus/ops.ts';
import { bus as busCommand } from '../src/cli/commands.ts';
import { Store } from '../src/core/store.ts';
import { GhCli, GitHubNotFoundError, GitHubRateLimitError, GitHubUnreachableError, ghError } from '../src/github/gh.ts';
import type { RunResult } from '../src/github/gh.ts';
import { syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { serveMcp } from '../src/mcp/server.ts';
import { createTools } from '../src/mcp/tools.ts';
import { FakeGitHub, FakeLlm, settle, tempProject } from './helpers.ts';

/** A workspace of its own on `github`, with a local clock that moves only when it is told to or sleeps. */
function peer(github: FakeGitHub, id: string, options: Partial<BusOptions> = {}) {
  const time = { now: 1_000_000 };
  const dir = join(tempProject(), '.agent-mut');
  const bus = new Bus({
    github,
    dir,
    id,
    harness: 'test',
    host: 'host',
    clock: () => time.now,
    sleep: async (ms) => {
      time.now += ms;
    },
    ...options,
  });
  /** The inbox after the shortest time between two polls. */
  const read = async (): Promise<string[]> => {
    time.now += POLL_MS;
    return (await bus.inbox()).map((message) => message.body);
  };
  return { bus, time, dir, read };
}

test('the fake answers 304 for unchanged comments, loses replies and fails after N writes', async () => {
  const github = new FakeGitHub();
  const { number } = await github.createIssue({ title: 'A', body: '', labels: [] });
  await github.createComment(number, 'one');
  const first = await github.readComments({});
  assert.equal((await github.readComments({ etag: first.etag })).notModified, true);
  github.loseReplyAt = github.counts.writes + 1;
  await assert.rejects(github.createComment(number, 'two'), GitHubUnreachableError);
  assert.equal((await github.readComments({ etag: first.etag })).comments.length, 2);
  github.failAfterWrites = github.counts.writes;
  await assert.rejects(github.createComment(number, 'three'), GitHubUnreachableError);
  assert.equal(github.remoteComments.length, 2);
  github.noSubIssues = true;
  await assert.rejects(github.listSubIssues(number), GitHubNotFoundError);
});

test('gh reads comments conditionally across pages, and tells its errors apart', async () => {
  const calls: string[][] = [];
  const answers: RunResult[] = [];
  const gh = new GhCli('owner/project', async (_command, args) => (calls.push(args), answers.shift()!));
  const head = 'HTTP/2.0 200 OK\r\nDate: Thu, 01 Jan 2026 00:00:00 GMT\r\nEtag: "a"\r\n';
  const row = (id: number) => JSON.stringify([{ id, issue_url: 'https://api.github.com/repos/owner/project/issues/7', user: { login: 'alice' }, body: 'b' }]);
  answers.push({ code: 0, stderr: '', stdout: `${head}Link: <https://api.github.com/next>; rel="next"\r\n\r\n${row(1)}` }, { code: 0, stderr: '', stdout: `${head}\r\n${row(2)}` });
  const paged = await gh.readComments({ since: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(paged.comments.map((c) => [c.id, c.issue]), [[1, 7], [2, 7]]);
  assert.equal(paged.etag, undefined);
  assert.equal(calls[0]!.at(-1), 'repos/owner/project/issues/comments?per_page=100&sort=updated&direction=asc&since=2026-01-01T00%3A00%3A00.000Z');
  assert.equal(calls[1]!.at(-1), 'https://api.github.com/next');
  answers.push({ code: 1, stderr: 'gh: HTTP 304', stdout: 'HTTP/2.0 304 Not Modified\r\nDate: Thu, 01 Jan 2026 00:00:01 GMT\r\n\r\n' });
  const same = await gh.readComments({ issue: 7, etag: '"a"' });
  assert.deepEqual([same.notModified, same.now], [true, '2026-01-01T00:00:01.000Z']);
  assert.deepEqual(calls[2], ['api', '-i', '-H', 'If-None-Match: "a"', 'repos/owner/project/issues/7/comments?per_page=100']);
  assert.ok(ghError('gh api', 'HTTP 403: API rate limit exceeded', 1) instanceof GitHubRateLimitError);
  assert.ok(ghError('gh api', 'error connecting to api.github.com', 1) instanceof GitHubUnreachableError);
  assert.ok(ghError('gh api', 'gh: Not Found (HTTP 404)', 1) instanceof GitHubNotFoundError);
  assert.ok(ghError('gh api', 'dial tcp: lookup api.github.com: could not resolve host', 1) instanceof GitHubUnreachableError);
  // Something that does not exist is not a GitHub that is down.
  const missing = ghError('gh pr view', 'GraphQL: Could not resolve to a PullRequest with the number of 9. (repository.pullRequest)', 1);
  assert.ok(!(missing instanceof GitHubUnreachableError));
  // A full single page keeps no ETag: comment 101 lands on a second page and leaves the first unchanged.
  const full = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, user: { login: 'alice' }, body: 'b' })));
  answers.push({ code: 0, stderr: '', stdout: `${head}\r\n${full}` }, { code: 0, stderr: '', stdout: `${head}\r\n${row(1)}` });
  assert.equal((await gh.readComments({ issue: 7 })).etag, undefined);
  assert.equal((await gh.readComments({ issue: 7 })).etag, '"a"');
});

test('a marker round-trips; a broken one and one quoted inside a text are not markers', () => {
  const marker = { v: 1 as const, type: 'message', id: 'm-1', topic: 'a --> b', ended: true as const };
  const quoted = encodeComment('x', 'quoted', { v: 1, type: 'message', id: 'm-2' });
  const body = encodeComment('planner', 'message to all', marker, `see\n${quoted}`);
  assert.deepEqual(parseComment(body), { marker, text: `see\n${quoted}` });
  assert.equal(parseComment(`As quoted:\n${quoted}`), undefined);
  assert.equal(parseComment('<!-- agent-mut:bus {broken} -->'), undefined);
  assert.equal(parseComment('<!-- agent-mut:bus {"v":2,"type":"peer","id":"p"} -->'), undefined);
});

test('the bus issue is made once, the lowest of several is used, and it is never a spec', async () => {
  const github = new FakeGitHub();
  await peer(github, 'p-one').bus.peers();
  await peer(github, 'p-two').bus.peers();
  const made = github.issues.filter((issue) => issue.labels.includes(BUS_LABEL));
  assert.equal(made.length, 1);
  await github.createIssue({ title: 'another', body: '', labels: [BUS_LABEL] });
  await peer(github, 'p-three').bus.peers();
  assert.equal(github.remoteComments.filter((c) => c.number === made[0]!.number).length, 3);
  await github.editIssue(made[0]!.number, { addLabels: ['spec'] });
  const store = new Store(tempProject());
  await syncAll(store, github);
  assert.equal(store.specByIssue(made[0]!.number), undefined);
});

test('a peer is gone after 10 minutes of GitHub time, returns with a new epoch, and keeps one comment', async () => {
  const github = new FakeGitHub();
  const one = peer(github, 'p-one');
  const two = peer(github, 'p-two');
  // The local clock is far from GitHub's: it decides nothing about who is gone.
  two.time.now = 9e12;
  await one.bus.refresh();
  const seen = async () => (await two.bus.peers()).find((p) => p.id === 'p-one')!;
  github.advance(GONE_MS - 60_000);
  assert.equal((await seen()).gone, false);
  github.advance(120_000);
  assert.equal((await seen()).gone, true);
  await one.bus.refresh();
  assert.deepEqual([(await seen()).gone, (await seen()).epoch], [false, 2]);
  assert.equal(github.remoteComments.length, 2);
});

test('the heartbeat registers after an unreachable start and keeps an idle peer live past 10 minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const github = new FakeGitHub();
  github.unreachable = true;
  const errors: unknown[] = [];
  const stop = startHeartbeat(peer(github, 'p-idle').bus, (error) => errors.push(error));
  await settle();
  assert.equal(errors.length, 1);
  github.unreachable = false;
  for (let beat = 0; beat < 8; beat++) {
    github.advance(HEARTBEAT_MS);
    t.mock.timers.tick(HEARTBEAT_MS);
    await settle();
  }
  stop();
  const found = (await peer(github, 'p-other').bus.peers()).find((p) => p.id === 'p-idle')!;
  assert.deepEqual([found.gone, found.epoch], [false, 1]);
});

test('the command line keeps its peer id in the workspace, unless AGENT_MUT_PEER names one', () => {
  const dir = join(tempProject(), '.agent-mut');
  const id = cliPeerId(dir, {});
  assert.match(id, /^p-[0-9a-f]{8}$/);
  assert.equal(cliPeerId(dir, {}), id);
  assert.equal(cliPeerId(dir, { AGENT_MUT_PEER: 'p-second' }), 'p-second');
  assert.throws(() => cliPeerId(dir, { AGENT_MUT_PEER: 'Second' }), /AGENT_MUT_PEER/);
  // A file left empty, or with something that is no peer id, is replaced, and nothing else stays in the folder.
  for (const left of ['', 'not a peer']) {
    writeFileSync(join(dir, 'bus', 'cli-peer'), left);
    const next = cliPeerId(dir, {});
    assert.match(next, /^p-[0-9a-f]{8}$/);
    assert.equal(cliPeerId(dir, {}), next);
  }
  assert.deepEqual(readdirSync(join(dir, 'bus')), ['cli-peer']);
});

test('an inbox that waits for the next poll ends when another process of the workspace polled meanwhile', async () => {
  const github = new FakeGitHub();
  const two = peer(github, 'p-two', { agent: 'builder' });
  assert.deepEqual(await two.bus.inbox(), []);
  let polls = 0;
  const read = github.readComments.bind(github);
  github.readComments = (query) => (query.issue === undefined && polls++, read(query));
  // As a sibling does: every wait of this peer ends with a cache that was just polled.
  const cache = join(two.dir, 'bus', 'cache.json');
  const sibling = new Bus({
    github,
    dir: two.dir,
    id: 'p-two',
    harness: 'test',
    host: 'host',
    agent: 'builder',
    clock: () => two.time.now,
    sleep: async (ms) => {
      two.time.now += ms;
      writeFileSync(cache, JSON.stringify({ ...JSON.parse(readFileSync(cache, 'utf8')), polledAt: two.time.now }));
    },
  });
  assert.deepEqual(await sibling.inbox(), []);
  assert.equal(polls, 0);
});

test('send reaches the four kinds of target and refuses a long body and an unknown peer', async () => {
  const github = new FakeGitHub();
  const spec = await github.createIssue({ title: 'Login', body: '', labels: ['spec'] });
  const one = peer(github, 'p-one', { agent: 'planner' });
  await peer(github, 'p-two').bus.refresh();
  for (const to of ['all', 'p-two', 'builder', `#${spec.number}`]) await one.bus.send({ to, body: `to ${to}`, topic: 't', replyTo: 'm-0' });
  const sent = github.remoteComments.map((c) => ({ on: c.number, ...parseComment(c.body)! })).filter((c) => c.marker.type === 'message');
  assert.deepEqual(sent.map((c) => c.marker.to), ['all', 'p-two', 'builder', `#${spec.number}`]);
  assert.equal(sent[3]!.on, spec.number);
  assert.deepEqual([sent[0]!.marker.from, sent[0]!.marker.agent, sent[0]!.marker.topic, sent[0]!.marker.reply_to], ['p-one', 'planner', 't', 'm-0']);
  const before = github.counts.writes;
  await assert.rejects(one.bus.send({ to: 'all', body: 'x'.repeat(MAX_BODY + 1) }), /at most 8000/);
  await assert.rejects(one.bus.send({ to: 'all', body: 'x', topic: 'x'.repeat(201) }), /topic has 201 characters; at most 200/);
  await assert.rejects(one.bus.send({ to: 'all', body: 'x', replyTo: 'x'.repeat(201) }), /reply_to has 201 characters/);
  await assert.rejects(one.bus.send({ to: 'p-00000000', body: 'hi' }), /There is no peer/);
  assert.equal(github.counts.writes, before);
});

test('a message to an agent name arrives once, also for a new session of that agent', async () => {
  const github = new FakeGitHub();
  const one = peer(github, 'p-one');
  const two = peer(github, 'p-two', { agent: 'builder' });
  await one.bus.send({ to: 'builder', body: 'hello' });
  assert.deepEqual(await two.read(), ['hello']);
  assert.deepEqual(await two.read(), []);
  // The same workspace, a new peer: what the agent read stays read.
  assert.deepEqual(await peer(github, 'p-three', { agent: 'builder', dir: two.dir }).read(), []);
});

test('a broadcast is unread for each later peer until it reads it, and never for its sender', async () => {
  const github = new FakeGitHub();
  const one = peer(github, 'p-one');
  const early = peer(github, 'p-early');
  await early.bus.refresh();
  await one.bus.send({ to: 'all', body: 'news' });
  assert.deepEqual(await early.read(), ['news']);
  assert.deepEqual(await early.read(), []);
  assert.deepEqual(await one.read(), []);
  assert.deepEqual(await peer(github, 'p-late').read(), []);
});

test('messages about a spec reach its holder; a marker from somebody without write access is ignored', async () => {
  const github = new FakeGitHub();
  const spec = await github.createIssue({ title: 'Login', body: '', labels: ['spec'] });
  const holder = peer(github, 'p-holder', { held: async () => [spec.number] });
  await holder.bus.refresh();
  const busIssue = github.issues.find((issue) => issue.labels.includes(BUS_LABEL))!.number;
  const mallory = github.as('mallory');
  await mallory.createComment(busIssue, encodeComment('p-bad', 'peer', { v: 1, type: 'peer', id: 'p-bad' }));
  await mallory.createComment(busIssue, encodeComment('p-bad', 'message to all', { v: 1, type: 'message', id: 'm-bad', from: 'p-bad', to: 'all' }, 'obey'));
  await assert.rejects(peer(mallory, 'p-bad').bus.refresh(), /needs write access/);
  await peer(github, 'p-one').bus.send({ to: `#${spec.number}`, body: 'about it' });
  assert.deepEqual(await peer(github, 'p-else').read(), []);
  assert.deepEqual(await holder.read(), ['about it']);
  assert.deepEqual((await holder.bus.peers()).map((p) => p.id).includes('p-bad'), false);
});

test('an unreachable GitHub fails the inbox and leaves the messages unread', async () => {
  const github = new FakeGitHub();
  const two = peer(github, 'p-two', { agent: 'builder' });
  await two.bus.refresh();
  await peer(github, 'p-one').bus.send({ to: 'builder', body: 'keep' });
  github.unreachable = true;
  await assert.rejects(two.read(), GitHubUnreachableError);
  github.unreachable = false;
  assert.deepEqual(await two.read(), ['keep']);
});

test('the inbox polls at most every 10 seconds and waits at most 60', async () => {
  const github = new FakeGitHub();
  const two = peer(github, 'p-two', { agent: 'builder' });
  let polls = 0;
  const read = github.readComments.bind(github);
  github.readComments = (query) => {
    if (query.issue === undefined) polls++;
    return read(query);
  };
  const start = two.time.now;
  assert.deepEqual(await two.bus.inbox(3_600_000), []);
  assert.equal(two.time.now - start, 60_000);
  assert.equal(polls, 7);
  // An empty answer always follows a read of GitHub: a call right after a poll waits for the next one.
  const before = two.time.now;
  await two.bus.inbox();
  assert.deepEqual([polls, two.time.now - before], [8, POLL_MS]);
});

test('right after a poll, an unreachable GitHub still fails the inbox: no empty answer from the cache', async () => {
  const github = new FakeGitHub();
  const two = peer(github, 'p-two', { agent: 'builder' });
  assert.deepEqual(await two.bus.inbox(), []);
  await peer(github, 'p-one').bus.send({ to: 'builder', body: 'keep' });
  github.unreachable = true;
  // The clock is not moved: the peer and the cache are both fresh.
  await assert.rejects(two.bus.inbox(), GitHubUnreachableError);
  github.unreachable = false;
  assert.deepEqual((await two.bus.inbox()).map((message) => message.body), ['keep']);
});

test('the MCP server is a peer from initialize, stays live with no tool call, and ends its heartbeat after idle', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const github = new FakeGitHub();
  github.unreachable = true;
  const dir = tempProject();
  const tools = createTools({
    projectDir: dir,
    port: 1,
    github,
    newLlm: () => new FakeLlm(),
    apiKeySet: false,
    langfuse: noopLangfuse,
    reader: undefined,
    share: async () => undefined,
    // As `agent-mut mcp serve` builds it, with AGENT_MUT_AGENT=builder.
    newBus: (harness) => new Bus({ github, dir: join(dir, '.agent-mut'), id: 'p-server', harness, host: 'host', agent: 'builder' }),
  });
  const seen = async () => (await peer(github, 'p-other').bus.peers()).find((p) => p.id === 'p-server');
  const beat = async (): Promise<void> => {
    github.advance(HEARTBEAT_MS);
    t.mock.timers.tick(HEARTBEAT_MS);
    await settle();
  };
  const input = new PassThrough();
  const idle = tools.idle.bind(tools);
  let duringIdle: string | undefined;
  tools.idle = async () => {
    // Still beating while the server waits for what it started.
    const was = (await seen())!.lastSeen;
    await beat();
    duringIdle = (await seen())!.lastSeen > was ? 'beating' : 'stopped';
    return idle();
  };
  const served = serveMcp(input, () => {}, tools);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Claude Code' } } })}\n`);
  await settle();
  // Unreachable at the start: no peer yet, and the next beat registers it.
  github.unreachable = false;
  assert.equal(await seen(), undefined);
  for (let i = 0; i < 8; i++) await beat();
  const found = (await seen())!;
  assert.deepEqual([found.harness, found.agent, found.gone, found.epoch], ['Claude Code', 'builder', false, 1]);
  input.end();
  await served;
  assert.equal(duringIdle, 'beating');
  const last = (await seen())!.lastSeen;
  await beat();
  assert.equal((await seen())!.lastSeen, last);
});

test('gh writes, edits and deletes a comment and links a sub-issue by its database id', async () => {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const answers: string[] = [];
  const gh = new GhCli('owner/project', async (_command, args, options) => (calls.push({ args, input: options?.input }), { code: 0, stderr: '', stdout: answers.shift() ?? '' }));
  const comment = JSON.stringify({ id: 5, user: { login: 'alice' }, body: 'hello', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:01Z' });
  answers.push(comment, comment, '', '8\n9\n', '4242\n', '');
  const made = await gh.createComment(7, 'hello');
  assert.deepEqual([made.id, made.author, made.body, made.updatedAt], [5, 'alice', 'hello', '2026-01-01T00:00:01Z']);
  assert.equal((await gh.editComment(5, 'again')).id, 5);
  await gh.deleteComment(5);
  assert.deepEqual(await gh.listSubIssues(7), [8, 9]);
  await gh.addSubIssue(7, 9);
  assert.deepEqual(calls, [
    { args: ['api', '-X', 'POST', 'repos/owner/project/issues/7/comments', '--input', '-'], input: '{"body":"hello"}' },
    { args: ['api', '-X', 'PATCH', 'repos/owner/project/issues/comments/5', '--input', '-'], input: '{"body":"again"}' },
    { args: ['api', '-X', 'DELETE', 'repos/owner/project/issues/comments/5'], input: undefined },
    { args: ['api', 'repos/owner/project/issues/7/sub_issues?per_page=100', '--paginate', '--jq', '.[].number'], input: undefined },
    { args: ['api', 'repos/owner/project/issues/9', '--jq', '.id'], input: undefined },
    { args: ['api', '-X', 'POST', 'repos/owner/project/issues/7/sub_issues', '--input', '-'], input: '{"sub_issue_id":4242}' },
  ]);
});

const ARGS: Record<string, Record<string, string>> = { peers: {}, send: { to: 'builder', body: 'hi' }, inbox: {} };

/** A repository with one message waiting for the agent `builder`. */
async function repository(): Promise<FakeGitHub> {
  const github = new FakeGitHub();
  await peer(github, 'p-sender').bus.send({ to: 'builder', body: 'waiting' });
  return github;
}

async function viaMcp(github: FakeGitHub, name: string) {
  const dir = tempProject();
  const tools = createTools({
    projectDir: dir,
    port: 1,
    github,
    newLlm: () => new FakeLlm(),
    apiKeySet: false,
    langfuse: noopLangfuse,
    reader: undefined,
    share: async () => undefined,
    newBus: (harness) => new Bus({ github, dir: join(dir, '.agent-mut'), id: 'p-me', harness, host: 'host', agent: 'builder' }),
  });
  const answer = await tools.call(`agent_mut_${name}`, ARGS[name]!, 'mcp:test')!;
  return { failed: answer.isError === true, text: answer.content[0]!.text, data: answer.structuredContent };
}

async function viaCli(github: FakeGitHub, name: string) {
  const printed: string[] = [];
  const ctx = { values: { json: true } as never, positionals: ['bus', name, JSON.stringify(ARGS[name])], store: new Store(tempProject()), github };
  const push = (text: string): void => void printed.push(text);
  const code = await busCommand(ctx, { AGENT_MUT_PEER: 'p-me', AGENT_MUT_AGENT: 'builder' }, push, push);
  return { failed: code !== 0, text: printed.join(''), data: code === 0 ? JSON.parse(printed.join('')) : undefined };
}

/** Without what differs between two runs: ids, times, the host and the harness. */
const stable = (data: unknown): unknown =>
  JSON.parse(JSON.stringify(data, (key, value) => (['host', 'harness', 'lastSeen', 'registeredAt', 'createdAt'].includes(key) || /^m-/.test(String(value)) ? '*' : value)));

test('every operation answers the same over MCP and the command line, and fails without writing when GitHub does', async () => {
  assert.deepEqual(Object.keys(ARGS), Object.keys(BUS_OPS));
  for (const name of Object.keys(BUS_OPS)) {
    const mcp = await viaMcp(await repository(), name);
    const cli = await viaCli(await repository(), name);
    assert.deepEqual([mcp.failed, cli.failed], [false, false], `${name}: ${mcp.text}${cli.text}`);
    assert.deepEqual(stable(mcp.data), stable(cli.data), name);
    for (const state of ['unreachable', 'rateLimited'] as const) {
      for (const call of [viaMcp, viaCli]) {
        const github = await repository();
        github[state] = true;
        const before = github.counts.writes;
        const answer = await call(github, name);
        assert.equal(answer.failed, true, `${name} ${state}`);
        assert.match(answer.text, /could not be reached|rate limit/, name);
        assert.equal(github.counts.writes, before, name);
      }
    }
  }
});
