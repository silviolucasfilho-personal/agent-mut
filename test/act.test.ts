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
import { APP_SURFACE, agentSurfaceId } from '../src/agents/dashboard.ts';
import { bus, project } from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { postAction } from '../src/cli/live.ts';
import { modelTimeout, noPermission, refusedRequest, unexpectedFailure } from '../src/core/failures.ts';
import { PlainRefusal } from '../src/core/refusal.ts';
import { Store } from '../src/core/store.ts';
import { ghError } from '../src/github/gh.ts';
import { LANGFUSE_OFF } from '../src/langfuse-commands.ts';
import { createApp } from '../src/server.ts';
import { anyProgram, FakeGitHub, FakeLlm, tempProject } from './helpers.ts';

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
  assert.equal(result.stderr, line(refusedRequest({ outcome: 'nothing' }, { reason: LANGFUSE_OFF }).text));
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

test('a harness that does not exist is a refused request, with the valid ids after it', async () => {
  const { text } = refusedRequest({ outcome: 'nothing' }, { reason: 'There is no harness "x".' });
  for (const args of [['skill', 'install'], ['mcp', 'install'], ['mcp', 'uninstall']]) {
    // A temporary home too: an install must never reach the files of the person who runs the tests.
    const result = await cli(tempProject(), 1, [...args, '--harness', 'x'], { HOME: tempProject() });
    assert.equal(result.code, 1, args.join(' '));
    assert.ok(result.stderr.startsWith(`${text}\nValid ids: claude, `), result.stderr);
  }
});

test('an error of a bus command that is not a refusal is an unexpected failure, without its raw text', async (t) => {
  const logged: string[] = [];
  t.mock.method(process.stderr, 'write', (text: string) => logged.push(text) > 0);
  const github = new FakeGitHub();
  github.listIssues = async () => {
    throw new TypeError('cannot read what a bug left');
  };
  const printed: string[] = [];
  const ctx = { values: {} as never, positionals: ['bus', 'peers'], store: new Store(tempProject()), github };
  const code = await bus(ctx, { AGENT_MUT_PEER: 'p-me' }, () => {}, (text) => void printed.push(text));
  assert.equal(code, 1);
  assert.deepEqual(printed, [line(unexpectedFailure({ outcome: 'unknown' }).text)]);
  assert.match(logged.join(''), /cannot read what a bug left/);
});

test('an error of project connect that is not a refusal is an unexpected failure, without its raw text', async (t) => {
  const written: string[] = [];
  t.mock.method(process.stderr, 'write', (text: string) => written.push(text) > 0);
  const github = new FakeGitHub();
  github.projectAccess = async () => {
    throw new TypeError('cannot read what a bug left');
  };
  const ctx = { values: {}, positionals: ['project', 'connect'], store: new Store(tempProject()), github } as unknown as CommandContext;
  assert.equal(await project(ctx), 1);
  const printed = written.filter((text) => !text.startsWith('agent-mut: '));
  assert.deepEqual(printed, [line(unexpectedFailure({ outcome: 'unknown' }).text)]);
});

test('a rate limit of GitHub is told without the text of gh, and without saying that nothing changed', async (t) => {
  const logged: string[] = [];
  t.mock.method(process.stderr, 'write', (text: string) => logged.push(text) > 0);
  const github = new FakeGitHub();
  github.listIssues = async () => {
    throw ghError('gh api', 'HTTP 403: API rate limit exceeded for user ID 12345', 1);
  };
  const printed: string[] = [];
  const ctx = { values: {} as never, positionals: ['bus', 'peers'], store: new Store(tempProject()), github };
  assert.equal(await bus(ctx, { AGENT_MUT_PEER: 'p-me' }, () => {}, (text) => void printed.push(text)), 1);
  assert.deepEqual(printed, [line(refusedRequest({ outcome: 'unknown' }, { reason: "GitHub's rate limit is reached; try again later." }).text)]);
  assert.match(logged.join(''), /user ID 12345/);
});

test('a split refused after the text of the spec was written does not say that nothing changed', async () => {
  const github = new FakeGitHub();
  await github.createIssue({ title: 'Login', body: 'Text.', labels: ['spec'] });
  github.noSubIssues = true;
  // Somebody writes over the text as soon as the tasks are in it.
  const edit = github.editIssue.bind(github);
  github.editIssue = async (number, input) => {
    const done = await edit(number, input);
    await edit(number, { body: 'Text.' });
    return done;
  };
  const printed: string[] = [];
  const ctx = { values: {} as never, positionals: ['bus', 'task_split', '{"spec":"#1","tasks":["A"]}'], store: new Store(tempProject()), github };
  assert.equal(await bus(ctx, { AGENT_MUT_PEER: 'p-me' }, () => {}, (text) => void printed.push(text)), 1);
  const reason = 'The text of #1 changed while the tasks were written; run the split again.';
  assert.deepEqual(printed, [line(refusedRequest({ outcome: 'unknown' }, { reason }).text)]);
});

test('a refused argument of a bus command reads as one sentence, with the fields', async () => {
  const printed: string[] = [];
  const ctx = { values: {} as never, positionals: ['bus', 'send', '{}'], store: new Store(tempProject()), github: undefined };
  assert.equal(await bus(ctx, {}, () => {}, (text) => void printed.push(text)), 1);
  const reason = 'The input of agent_mut_send is not accepted: field to: missing; expected a string. field body: missing; expected a string.';
  assert.deepEqual(printed, [line(refusedRequest({ outcome: 'nothing' }, { reason }).text)]);
});

test('a refused value of config set reads as one sentence, with the field and an example', async () => {
  const result = await cli(tempProject(), 1, ['config', 'set', 'budgets', '{"spec":{"modelRuns":0}}']);
  assert.equal(result.code, 1);
  assert.match(
    result.stderr,
    /^The request was refused\. The input of config set budgets is not accepted: field spec\.modelRuns: got 0; expected a whole number[^\n]*\. Expected a value like: [^\n]*\. Nothing was changed\. Check what you asked for and try again\.\n$/,
  );
});

test('the refusals of project connect are full sentences that say once what was changed', async (t) => {
  const written: string[] = [];
  t.mock.method(process.stderr, 'write', (text: string) => written.push(text) > 0);
  const connect = async (github: FakeGitHub): Promise<string[]> => {
    written.length = 0;
    const ctx = { values: {}, positionals: ['project', 'connect', '7'], store: new Store(tempProject()), github } as unknown as CommandContext;
    assert.equal(await project(ctx), 1);
    return written.filter((text) => !text.startsWith('agent-mut: '));
  };

  const missing = new FakeGitHub();
  missing.getProject = async () => {
    throw new PlainRefusal('owner has no project #7');
  };
  const unused = 'GitHub Project #7 cannot be used: owner has no project #7.';
  assert.deepEqual(await connect(missing), [line(refusedRequest({ outcome: 'unknown' }, { reason: unused }).text)]);

  const readOnly = new FakeGitHub();
  readOnly.projectReadOnly = true;
  const scope = 'The GitHub Project cannot be connected: the token lacks the project scope (run `gh auth refresh -s project`).';
  assert.deepEqual(await connect(readOnly), [line(refusedRequest({ outcome: 'nothing' }, { reason: scope }).text)]);
});

test('project connect by a member reads as no permission, and who to ask goes to the server log', async (t) => {
  const written: string[] = [];
  t.mock.method(process.stderr, 'write', (text: string) => written.push(text) > 0);
  const github = new FakeGitHub();
  github.permissions.set(github.user, 'write');
  const ctx = { values: {}, positionals: ['project', 'connect'], store: new Store(tempProject()), github } as unknown as CommandContext;
  assert.equal(await project(ctx), 1);
  const printed = written.filter((text) => !text.startsWith('agent-mut: '));
  assert.deepEqual(printed, [line(noPermission({ outcome: 'nothing' }).text)]);
  assert.match(written.join(''), /Only an admin can connect a GitHub Project/);
});

test('a partial failure exits 0 from the other commands too, with the message on stderr', async (t) => {
  const dir = tempProject();
  const partial = report({ status: 'Added one.', failure: 'Part was left out.', applied: true });
  const port = await fake(t, dir, (_id, _stream, response) => void response.end(partial));
  const commands: Array<[string[], string]> = [
    [['spec', 'new', 'Login'], 'Added one.\n'],
    [['sync'], 'Added one.\n'],
    [['run', 'stop'], 'Added one.\n'],
    [['iteration', 'start', 'One'], 'Added one.\n'],
    [['config', 'set', 'budgets', '{"spec":{"modelRuns":30}}'], 'Added one. (through the running workspace; run `agent-mut sync` to share it)\n'],
  ];
  for (const [args, stdout] of commands) {
    const result = await cli(dir, port, args);
    assert.deepEqual(result, { code: 0, stdout, stderr: 'Part was left out.\n' }, args.join(' '));
  }
});

test('a failure with nothing applied exits 1 from the other commands', async (t) => {
  const dir = tempProject();
  const port = await fake(t, dir, (_id, _stream, response) => void response.end(report({ status: '⚠ Refused.', failure: 'Refused.', applied: false })));
  assert.deepEqual(await cli(dir, port, ['sync']), { code: 1, stdout: '', stderr: 'Refused.\n' });
});

test('a non-2xx answer shows the message of the server, from act and from postAction', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const dir = tempProject();
  const port = await fake(t, dir, (_id, _stream, response) => {
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'The workspace is closing.' }));
  });
  assert.deepEqual(await cli(dir, port, ['act', 'spec.create', '{"title":"Login"}']), { code: 1, stdout: '', stderr: 'The workspace is closing.\n' });
  assert.deepEqual(await postAction(port, APP_SURFACE, 'sync.run', {}), { error: 'The workspace is closing.' });
});

test('a wrong option and an unknown command are refused requests with exit 1', async () => {
  for (const args of [['status', '--nope'], ['nope']]) {
    const result = await cli(tempProject(), 1, args);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, /^The request was refused\. /, args.join(' '));
  }
});

test('an unknown option and a missing value read as full sentences', async () => {
  const stderr = (why: string): string => `${refusedRequest({ outcome: 'nothing' }, { reason: why }).text}\nagent-mut --help lists the commands and their options.\n`;
  const unknown = await cli(tempProject(), 1, ['status', '--nope']);
  assert.deepEqual(unknown, { code: 1, stdout: '', stderr: stderr('Unknown option --nope.') });
  // Without `cli`, which puts its own options after these: the option with no value has to be the last one.
  const missing = await new Promise<{ code: unknown; stderr: string }>((resolve) => {
    execFile('node', [bin, 'act', 'spec.create', '--surface'], { cwd: tempProject(), env: { ...process.env, AGENT_MUT_DEBUG: '' } }, (error, _stdout, text) => resolve({ code: error?.code, stderr: text }));
  });
  assert.deepEqual(missing, { code: 1, stderr: stderr('The option --surface needs a value.') });
});
