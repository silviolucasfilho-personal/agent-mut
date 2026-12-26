import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { ToolResult } from '../src/agents/api-tools.ts';
import { ClaudeCli } from '../src/agents/llm.ts';
import type { WorkRequest } from '../src/agents/llm.ts';
import { openTraceBridge } from '../src/agents/trace-bridge.ts';
import { TRACE_SERVER, TRACE_SOCKET_ENV, TRACE_TOKEN_ENV, TRACE_TOOLS } from '../src/agents/trace-definitions.ts';
import { createTraceTools } from '../src/agents/trace-tools.ts';
import { FailureError } from '../src/core/failures.ts';
import { TRACES_UNREADABLE } from '../src/langfuse-commands.ts';
import { FakeLangfuseReader, traceServer as server } from './helpers.ts';

const REPO = 'owner/project';

const echo = async (name: string, input: unknown): Promise<ToolResult> => ({ text: `${name} ${JSON.stringify(input)}`, isError: false });

/** What the bridge answers to these lines before it drops the connection or goes quiet. */
function talk(socketPath: string, lines: unknown[]): Promise<string> {
  return new Promise((resolve) => {
    let said = '';
    const socket = createConnection(socketPath, () => socket.write(lines.map((line) => `${JSON.stringify(line)}\n`).join('')));
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => (said += chunk));
    socket.on('error', () => {});
    socket.on('close', () => resolve(said));
    setTimeout(() => socket.destroy(), 500);
  });
}

test('the socket is in a directory of its owner only, a wrong or missing token gets nothing, and close removes both', async () => {
  let ran = 0;
  const bridge = await openTraceBridge(async (name, input) => (ran++, echo(name, input)));
  const dir = dirname(bridge.socketPath);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(bridge.socketPath).mode & 0o777, 0o600);

  const call = { id: 1, name: 'list_traces', input: {} };
  assert.equal(await talk(bridge.socketPath, [{ token: 'wrong' }, call]), '');
  assert.equal(await talk(bridge.socketPath, [call]), '');
  assert.equal(ran, 0);
  assert.equal(bridge.ready(), false);

  await bridge.close();
  assert.equal(existsSync(dir), false);
});

test('a long temporary directory still gives a socket', async () => {
  const long = join(mkdtempSync(join(tmpdir(), 'agent-mut-')), 'x'.repeat(120));
  const bridge = await openTraceBridge(echo, long);
  assert.ok(Buffer.byteLength(bridge.socketPath) <= 100);
  await bridge.close();
});

test('the trace server lists only the two tools and passes the results of createTraceTools through unchanged', async () => {
  const reader = new FakeLangfuseReader();
  for (const tools of [createTraceTools(reader, REPO), createTraceTools(undefined, REPO)]) {
    const bridge = await openTraceBridge(tools.execute);
    const mcp = server(bridge.socketPath, bridge.token);
    try {
      assert.equal((await mcp.request('initialize', { protocolVersion: '2025-06-18' })).protocolVersion, '2025-06-18');
      const listed = await mcp.request('tools/list');
      assert.deepEqual(listed.tools, TRACE_TOOLS.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.input_schema })));
      for (const [name, args] of [['list_traces', { issue: 7 }], ['get_trace', { trace: 'nope' }], ['list_traces', { shell: 'ls' }]] as const) {
        const direct = await tools.execute(name, args);
        assert.deepEqual(await mcp.request('tools/call', { name, arguments: args }), { content: [{ type: 'text', text: direct.text }], isError: direct.isError });
      }
      assert.equal(bridge.ready(), true);
      assert.equal(await mcp.end(), 0);
      // The server closed the connection itself: nothing was lost.
      assert.equal(bridge.lost(), undefined);
    } finally {
      await bridge.close();
    }
  }
  assert.equal((await createTraceTools(undefined, REPO).execute('list_traces', {})).text, TRACES_UNREADABLE);
});

test('the trace server exits with an error when it cannot reach the socket or its token is wrong', async () => {
  assert.equal(await server('/tmp/agent-mut-no-such-socket', 'token').exited, 1);
  const bridge = await openTraceBridge(echo);
  try {
    assert.equal(await server(bridge.socketPath, 'wrong').exited, 1);
  } finally {
    await bridge.close();
  }
});

const request: WorkRequest = { system: 'S', prompt: 'P', schema: { type: 'object' }, cwd: tmpdir(), tools: 'read' };
const ANSWER = JSON.stringify({ structured_output: { body: 'done' } });

interface Launch {
  args: string[];
  env?: Record<string, string>;
}

/** Stands in for `claude`: it starts the trace server of its arguments, lists the tools and reads as `reads` says. */
function claude(launches: Launch[], reads: number, end: () => Promise<string> = async () => ANSWER) {
  return async (_command: string, args: string[], options: { env?: Record<string, string> }) => {
    launches.push({ args, env: options.env });
    const at = args.indexOf('--mcp-config');
    if (at >= 0) {
      const { env } = JSON.parse(args[at + 1]!).mcpServers[TRACE_SERVER];
      const mcp = server(env[TRACE_SOCKET_ENV], env[TRACE_TOKEN_ENV]);
      await mcp.request('tools/list');
      for (let i = 0; i < reads; i++) await mcp.request('tools/call', { name: 'list_traces', arguments: { limit: i + 1 } });
      await mcp.end();
    }
    return { code: 0, stdout: await end(), stderr: '' };
  };
}

const socketOf = (launch: Launch): string => JSON.parse(launch.args[launch.args.indexOf('--mcp-config') + 1]!).mcpServers[TRACE_SERVER].env[TRACE_SOCKET_ENV];

test('claude gets one MCP server and its two tools only with trace tools; without them its arguments are as before', async () => {
  const launches: Launch[] = [];
  const details: string[] = [];
  const llm = new ClaudeCli('sonnet', claude(launches, 2));
  await llm.work(request);
  await llm.work({ ...request, traceTools: createTraceTools(new FakeLangfuseReader(), REPO), onProgress: (detail) => details.push(detail) });

  const [plain, traced] = launches as [Launch, Launch];
  assert.deepEqual(plain.args, [
    '-p', '--output-format', 'json', '--model', 'sonnet', '--system-prompt', 'S', '--json-schema', '{"type":"object"}',
    '--tools', 'Read,Glob,Grep', '--strict-mcp-config', '--setting-sources', '',
  ]);
  const added = traced.args.filter((_, i) => i >= 11 && i < 15);
  assert.deepEqual(added.slice(0, 3), ['--allowedTools', `mcp__${TRACE_SERVER}__list_traces,mcp__${TRACE_SERVER}__get_trace`, '--mcp-config']);
  assert.deepEqual(Object.keys(JSON.parse(added[3]!).mcpServers), [TRACE_SERVER]);
  assert.deepEqual([...traced.args.slice(0, 11), ...traced.args.slice(15)], plain.args);
  assert.deepEqual(details, ['request 1 · list_traces', 'request 2 · list_traces']);
  assert.equal(existsSync(dirname(socketOf(traced))), false);
});

test('the socket is gone however the step ends', async () => {
  for (const end of [
    async (): Promise<string> => JSON.stringify({ is_error: true, result: 'boom' }),
    async (): Promise<string> => Promise.reject(new Error('claude was stopped (SIGTERM) after 1800000 ms')),
    async (): Promise<string> => Promise.reject(new Error('claude was stopped')),
  ]) {
    const launches: Launch[] = [];
    const llm = new ClaudeCli('sonnet', claude(launches, 0, end));
    await assert.rejects(llm.work({ ...request, traceTools: createTraceTools(undefined, REPO) }));
    assert.equal(existsSync(dirname(socketOf(launches[0]!))), false);
  }
});

test('a step whose trace server is never used fails with the standard message', async () => {
  const llm = new ClaudeCli('sonnet', async () => ({ code: 0, stdout: ANSWER, stderr: 'server failed' }));
  await assert.rejects(llm.work({ ...request, traceTools: createTraceTools(undefined, REPO) }), (error) => {
    assert.ok(error instanceof FailureError);
    assert.match(error.message, /^The trace server did not work\./);
    assert.doesNotMatch(error.message, /server failed/);
    assert.match(error.detail!, /server failed/);
    return true;
  });
});

test('a connection that the bridge drops after its token fails the step; the detail is for the server log only', async () => {
  const broken = { ...createTraceTools(undefined, REPO), execute: async (): Promise<ToolResult> => Promise.reject(new Error('marker detail')) };
  const cases = [
    { traceTools: broken, input: {}, detail: /a call failed: marker detail/ },
    // A call too long to be read.
    { traceTools: createTraceTools(undefined, REPO), input: { card: 'x'.repeat(300_000) }, detail: /a line was longer than/ },
  ];
  for (const { traceTools, input, detail } of cases) {
    const llm = new ClaudeCli('sonnet', async (_command, args) => {
      const { env } = JSON.parse(args[args.indexOf('--mcp-config') + 1]!).mcpServers[TRACE_SERVER];
      const mcp = server(env[TRACE_SOCKET_ENV], env[TRACE_TOKEN_ENV]);
      await mcp.request('tools/list');
      assert.equal((await mcp.request('tools/call', { name: 'list_traces', arguments: input })).isError, true);
      await mcp.end();
      return { code: 0, stdout: ANSWER, stderr: '' };
    });
    await assert.rejects(llm.work({ ...request, traceTools }), (error) => {
      assert.ok(error instanceof FailureError);
      assert.match(error.message, /^The trace server did not work\./);
      assert.doesNotMatch(error.message, detail);
      assert.match(error.detail!, detail);
      return true;
    });
  }

  // A line that is no JSON object, before the token and after it.
  const bridge = await openTraceBridge(echo);
  try {
    await talk(bridge.socketPath, ['nonsense']);
    assert.equal(bridge.lost(), undefined);
    await talk(bridge.socketPath, [{ token: bridge.token }, 'nonsense']);
    assert.match(bridge.lost()!, /not a JSON object/);
  } finally {
    await bridge.close();
  }
});

test('the Langfuse keys reach neither claude nor the trace server', async () => {
  const names = ['LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'OTEL_EXPORTER_OTLP_HEADERS'];
  const before = names.map((name) => process.env[name]);
  const markers = ['pk-lf-marker-public', 'sk-lf-marker-secret'];
  const basic = Buffer.from(markers.join(':')).toString('base64');
  try {
    [process.env.LANGFUSE_PUBLIC_KEY, process.env.LANGFUSE_SECRET_KEY] = markers;
    process.env.OTEL_EXPORTER_OTLP_HEADERS = `Authorization=Basic ${basic}`;
    const launches: Launch[] = [];
    const llm = new ClaudeCli('sonnet', claude(launches, 1));
    await llm.work({ ...request, traceTools: createTraceTools(new FakeLangfuseReader(), REPO) });
    await llm.work(request);
    for (const launch of launches) {
      const given = JSON.stringify(launch);
      for (const secret of [...markers, basic]) assert.ok(!given.includes(secret), secret);
      // The server inherits this environment and adds only its socket and token.
      assert.ok(launch.env);
    }
  } finally {
    names.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i])));
  }
});
