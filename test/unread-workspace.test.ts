// A workspace that is slow to answer, or whose read fails, is not taken for a stopped one: `render`, `status`,
// `run status` and a dry run of `flow.use`, against a small server that answers late, wrongly or not at all.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { RequestListener, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dryRun } from '../src/cli/change.ts';
import { UNREAD_NEXT, UNREAD_WORKSPACE } from '../src/cli/live.ts';
import { Store } from '../src/core/store.ts';
import { OLD_SNAPSHOT } from '../src/old-client.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm, tempProject } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

/** Not synchronous: the server that the command asks is in this process. */
function cli(cwd: string, port: number, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile('node', [bin, ...args, '--port', String(port), '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off', AGENT_MUT_DEBUG: '' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
    child.stdin?.end('');
  });
}

async function listen(t: TestContext, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

/** A port on which nothing listens. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const SLOW: Array<[string, RequestListener]> = [
  ['no answer', () => {}],
  ['a body that does not end', (_request, response) => void response.writeHead(200).write('{')],
];

const FAILED: Array<[string, RequestListener]> = [
  ['an error status', (_request, response) => void response.writeHead(500).end('No.')],
  ['an answer that is not JSON', (_request, response) => void response.end('not JSON')],
  ['an answer that names no project', (_request, response) => void response.end('{}')],
  ['a broken connection', (request) => void request.socket.destroy()],
];

/** A project with a card and a run that its files record as going. */
function project(): string {
  const dir = tempProject();
  const store = new Store(dir);
  store.createSpec({ title: 'Login' });
  store.saveRun({ id: 'r1', status: 'running', startedAt: '2026-01-15T12:00:00.000Z', limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 0, seconds: 0, modelRuns: 0 } });
  return dir;
}

/** Every folder and file of the project, each file with its content. */
const contents = (dir: string): string[][] =>
  readdirSync(dir, { encoding: 'utf8', recursive: true })
    .sort()
    .map((path) => [path, statSync(join(dir, path)).isFile() ? readFileSync(join(dir, path), 'utf8') : '']);

const NOT_RUNNING = /the workspace is not running/;

async function assertUnread(dir: string, port: number, message: string): Promise<void> {
  const before = contents(dir);
  const run = await cli(dir, port, ['run', 'status']);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^Run r1 running/);
  assert.ok(run.stdout.endsWith(`\n${message}\n`), run.stdout);
  assert.doesNotMatch(run.stdout, /stopped|interrupted|No run/);
  assert.deepEqual(contents(dir), before);

  const status = await cli(dir, port, ['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /^Backlog/);
  assert.ok(status.stdout.endsWith(`\n${message}\n`), status.stdout);

  for (const args of [['render'], ['render', '--surface', 'chat']]) {
    const render = await cli(dir, port, args);
    assert.equal(render.code, 0, render.stderr);
    assert.ok(render.stdout.endsWith(`\n_${message}_\n`), render.stdout);
    assert.doesNotMatch(render.stdout, NOT_RUNNING);
  }
}

for (const [kind, answer] of SLOW) {
  test(`a slow workspace (${kind}) is read from the files and said to be slow`, { timeout: 60_000 }, async (t) => {
    await assertUnread(project(), await listen(t, createServer(answer)), UNREAD_WORKSPACE.slow);
  });
}

for (const [kind, answer] of FAILED) {
  test(`a failed read (${kind}) is read from the files and said to have failed`, async (t) => {
    await assertUnread(project(), await listen(t, createServer(answer)), UNREAD_WORKSPACE.failed);
  });
}

test('a stopped workspace, or another project on the port, is not running', async (t) => {
  const other = await listen(t, createServer((_request, response) => void response.end(JSON.stringify({ project: tempProject(), open: [] }))));
  for (const port of [await closedPort(), other]) {
    const dir = project();
    const render = await cli(dir, port, ['render']);
    assert.match(render.stdout, /_read from \.agent-mut \(the workspace is not running\)_\n$/, render.stderr);
    const status = await cli(dir, port, ['status']);
    assert.match(status.stdout, /^Backlog/);
    assert.doesNotMatch(status.stdout, /read from/);
    const run = await cli(dir, port, ['run', 'status']);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /^Run r1 /);
    assert.doesNotMatch(run.stdout, /read from/);
  }
});

test("another project's workspace of an earlier version on the port is not running", async (t) => {
  // By the one path that says whose workspace it is, for each kind of earlier version; `/api/snapshot` is not there.
  for (const [path, body] of [['/api/steps', { entries: [] }], [OLD_SNAPSHOT, { messages: [] }]] as const) {
    const other = tempProject();
    const port = await listen(t, createServer((request, response) => {
      if (request.url === path) return void response.end(JSON.stringify({ project: other, ...body }));
      response.writeHead(404).end('Not found');
    }));
    const status = await cli(project(), port, ['status']);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /^Backlog/, path);
    assert.doesNotMatch(status.stdout, /read from/, path);
  }
});

/** The app of the project, listening as a running workspace does. */
const running = (t: TestContext, dir: string): Promise<number> => listen(t, createApp({ store: new Store(dir), llm: new FakeLlm(), github: undefined }).server);

test('a workspace that is read is shown without a word about the files', async (t) => {
  const dir = project();
  const port = await running(t, dir);
  for (const args of [['render'], ['status'], ['run', 'status']]) {
    const result = await cli(dir, port, args);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /read from \.agent-mut/, args.join(' '));
  }
});

test('a dry run of flow.use says when it could not tell what is busy', async (t) => {
  const dir = project();
  const store = new Store(dir);
  const tryUse = (port: number) => dryRun({ store, github: undefined, llm: new FakeLlm(), port }, 'flow.use', { id: 'board' });
  const stopped = await tryUse(await closedPort());
  assert.equal(stopped.code, 0, stopped.text);
  assert.doesNotMatch(stopped.text, /Could not tell/);
  assert.deepEqual(await tryUse(await running(t, dir)), stopped);
  for (const [kind, answer] of [SLOW[0]!, FAILED[0]!]) {
    const unread = await tryUse(await listen(t, createServer(answer)));
    assert.deepEqual(unread, { code: 0, text: `${stopped.text}\nCould not tell whether a run or agent is busy. ${UNREAD_NEXT}` }, kind);
  }
});
