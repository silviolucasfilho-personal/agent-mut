// How the command line reports failures: `act` waits for `actionResult`, and every command says a failure the same way.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Json } from '../src/a2ui/protocol.ts';
import { agentSurfaceId } from '../src/agents/dashboard.ts';
import { modelTimeout, unexpectedFailure } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import { LANGFUSE_OFF } from '../src/langfuse-commands.ts';
import { createApp } from '../src/server.ts';
import { anyProgram, FakeLlm, tempProject } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, port: number, args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile('node', [bin, ...args, '--port', String(port), '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off', AGENT_MUT_DEBUG: '', ...env } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
    child.stdin?.end('');
  });
}

async function listen(t: TestContext, server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

/** A workspace that answers `act` as `play` says: what goes on the stream, and in the answer to the request. */
async function fake(t: TestContext, dir: string, play: (id: string, stream: ServerResponse, response: ServerResponse) => void): Promise<number> {
  let stream: ServerResponse | undefined;
  const server = createServer((request, response) => {
    if (request.url === '/a2ui/snapshot') return void response.end(JSON.stringify({ project: dir, messages: [] }));
    if (request.url === '/a2ui/stream') {
      stream = response;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      return void response.write('retry: 1000\n\n');
    }
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => play((JSON.parse(body) as { action: { id: string } }).action.id, stream!, response));
  });
  return await listen(t, server);
}

const report = (extra: object = {}): string => JSON.stringify({ status: null, running: 0, ...extra });
const event = (id: string, applied: boolean, failure?: string): string => `data: ${JSON.stringify({ version: '1.0', actionResult: { id, applied, failure } })}\n\n`;
const line = (text: string): string => `${text}\n`;

test('act says that the connection was lost and the outcome is unknown when it drops before the result', async (t) => {
  const dir = tempProject();
  const port = await fake(t, dir, (_id, stream, response) => {
    stream.destroy();
    response.destroy();
  });
  const result = await cli(dir, port, ['act', 'spec.create', '{"title":"Login"}']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, line(unexpectedFailure({ outcome: 'unknown' }, { cause: 'lost connection' }).text));
});

test('act prints the unexpected failure when the run ends without a result', async (t) => {
  const dir = tempProject();
  const port = await fake(t, dir, (_id, _stream, response) => void response.end(report()));
  const result = await cli(dir, port, ['act', 'spec.create', '{"title":"Login"}']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, line(unexpectedFailure({ outcome: 'unknown' }).text));
});

test('act prints the unexpected failure when nothing was applied and no message says why', async (t) => {
  const dir = tempProject();
  const port = await fake(t, dir, (id, stream, response) => {
    response.end(report({ answered: true }));
    stream.write(event(id, false));
  });
  const result = await cli(dir, port, ['act', 'spec.create', '{"title":"Login"}']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, line(unexpectedFailure({ outcome: 'nothing' }).text));
});

test('act waits for a result that comes after the answer, and does not report success before it', async (t) => {
  const dir = tempProject();
  const port = await fake(t, dir, (id, stream, response) => {
    response.end(report({ answered: true }));
    setTimeout(() => stream.write(event(id, false, 'Refused late.')), 100);
  });
  const result = await cli(dir, port, ['act', 'spec.create', '{"title":"Login"}']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Refused late.\n');
});

test('act writes the message of a partial failure to stderr, the result to stdout, and exits 0', async (t) => {
  const dir = tempProject();
  const port = await fake(t, dir, (id, stream, response) => {
    stream.write(event(id, true, 'Part was left out.'));
    response.end(report({ answered: true, status: 'Added one.' }));
  });
  const result = await cli(dir, port, ['act', 'spec.create', '{"title":"Login"}']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'Added one.\n');
  assert.equal(result.stderr, 'Part was left out.\n');
});

test('a failed action from the command line makes one Activity entry with the printed text', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const dir = tempProject();
  const store = new Store(dir);
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  const port = await listen(t, app.server);

  const result = await cli(dir, port, ['act', 'spec.move', '{"card":"s9","column":"build"}']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(store.activity().map((entry) => line(entry.message)), [result.stderr]);
});

test('act through a running workspace reports a refusal made with context.answer(false)', async (t) => {
  const dir = tempProject();
  const app = createApp({ store: new Store(dir), llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  const port = await listen(t, app.server);

  // Langfuse is off: the handler answers false without throwing.
  const result = await cli(dir, port, ['act', 'langfuse.traces', '{"issue":"121"}']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, line(LANGFUSE_OFF));
});

test('a model timeout reads from act as elsewhere, without a signal name or milliseconds', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const dir = tempProject();
  const store = new Store(dir);
  class TimingOut extends FakeLlm {
    override async json(): Promise<never> {
      throw new Error('claude was stopped (SIGTERM) after 300000 ms');
    }
  }
  const app = createApp({ store, llm: new TimingOut(), github: undefined, lookup: anyProgram });
  const components: Json = [
    { id: 'root', component: 'Column', children: ['go'] },
    { id: 'label', component: 'Text', text: 'Go' },
    { id: 'go', component: 'Button', child: 'label', action: { event: { name: 'helper.go', context: {} } } },
  ];
  await app.runtime.dispatch({ name: 'agent.save', context: { name: 'helper', description: 'Helps.', instructions: 'Help.', interface: components } });
  const port = await listen(t, app.server);

  const result = await cli(dir, port, ['act', 'helper.go', '--surface', agentSurfaceId('helper')]);
  const { text } = modelTimeout({ outcome: 'nothing' }, 300_000);
  assert.equal(result.code, 1);
  assert.equal(result.stderr, line(text));
  assert.doesNotMatch(result.stderr, /SIGTERM|300000/);
  assert.equal(store.activity().filter((entry) => entry.message === text).length, 1);
});

test('an uncaught exception prints the unexpected failure, and the raw detail only with AGENT_MUT_DEBUG=1', async () => {
  const dir = tempProject();
  // A directory where the log is read: the command does not expect that error.
  mkdirSync(join(dir, '.agent-mut', 'activity.jsonl'), { recursive: true });
  const message = line(unexpectedFailure({ outcome: 'unknown' }).text);

  const quiet = await cli(dir, 1, ['activity']);
  assert.equal(quiet.code, 1);
  assert.equal(quiet.stderr, message);

  const loud = await cli(dir, 1, ['activity'], { AGENT_MUT_DEBUG: '1' });
  assert.equal(loud.code, 1);
  assert.ok(loud.stderr.startsWith(message), loud.stderr);
  assert.match(loud.stderr, /EISDIR/);
});

test('a wrong option and an unknown command are refused requests with exit 1', async () => {
  for (const args of [['status', '--nope'], ['nope']]) {
    const result = await cli(tempProject(), 1, args);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, /^The request was refused\. /, args.join(' '));
  }
});
