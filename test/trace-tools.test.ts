import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicApi } from '../src/agents/anthropic-api.ts';
import type { ApiClient } from '../src/agents/anthropic-api.ts';
import { createFileTools } from '../src/agents/api-tools.ts';
import type { ToolResult } from '../src/agents/api-tools.ts';
import { tracesChoiceLabel } from '../src/agents/dashboard.ts';
import { checkAgentSave, toolUnavailable } from '../src/agents/harness.ts';
import { ClaudeCli } from '../src/agents/llm.ts';
import type { Llm, WorkRequest, WorkResult } from '../src/agents/llm.ts';
import { openTraceBridge } from '../src/agents/trace-bridge.ts';
import { TRACE_SERVER, TRACE_SOCKET_ENV, TRACE_TOKEN_ENV } from '../src/agents/trace-definitions.ts';
import { MAX_TREE_TEXT, UNTRUSTED_NOTE, createTraceTools } from '../src/agents/trace-tools.ts';
import { normalizeTools } from '../src/core/store.ts';
import type { Tool } from '../src/core/store.ts';
import { COSTS_NOT_READ, TRACES_SLOW, TRACES_UNREADABLE, rateLimitMessage, showCommand, traceRows, traceRowsText, tracesCommand } from '../src/langfuse-commands.ts';
import { RateLimited } from '../src/langfuse-read.ts';
import type { Observation } from '../src/langfuse-read.ts';
import type { ContentMode } from '../src/trace-content.ts';
import { plainMarkdown } from '../src/markdown/text.ts';
import { FakeGitHub, FakeLangfuseReader, FakeLlm, RecordingLangfuse, anyProgram, contentIn, tempProject, traceServer, tracesNamed, until, workspace } from './helpers.ts';
import { written } from './written.ts';

// No test here reaches Langfuse or the Anthropic API: a fake reader and a fake client only.
const SECRET = 'sk-lf-secret';
const REPO = 'owner/project';

/** An observation that ended `seconds` after it started. */
const obs = (fields: Partial<Observation> & Pick<Observation, 'id' | 'traceId' | 'name' | 'type' | 'startTime'>, seconds = 2): Observation => ({
  endTime: new Date(Date.parse(fields.startTime) + seconds * 1000).toISOString(),
  metadata: {},
  ...fields,
});

/** `count` `move-card` traces of issue #7, one a minute, each with a generation that cost $0.25. */
function issueTraces(reader: FakeLangfuseReader, count: number): void {
  for (let i = 0; i < count; i++) {
    const at = new Date(Date.UTC(2026, 0, 1, 10, i)).toISOString();
    const traceId = `t${String(i).padStart(2, '0')}`;
    reader.rows.push(obs({ id: `r${traceId}`, traceId, name: 'move-card', type: 'span', startTime: at, sessionId: `${REPO}#7`, metadata: { step: 'move-card', issue: '7', outcome: 'done' } }));
    reader.rows.push(obs({ id: `g${traceId}`, traceId, parentId: `r${traceId}`, name: 'call-model', type: 'generation', startTime: at, cost: 0.25 }));
  }
}

/** A reader whose reads never answer, as a Langfuse that hangs. */
class HangingReader extends FakeLangfuseReader {
  override roots(): Promise<Observation[]> {
    return new Promise(() => {});
  }

  override observations(): Promise<Observation[]> {
    return new Promise(() => {});
  }
}

// The permission

test('traces is a tool of its own, off unless named, and it brings reading with it', () => {
  assert.deepEqual(normalizeTools(['traces']), ['read', 'traces']);
  assert.deepEqual(normalizeTools(['edit', 'traces']), ['read', 'edit', 'traces']);
  assert.deepEqual(normalizeTools(['read']), ['read']);
  assert.deepEqual(normalizeTools(['merge']), ['read', 'review', 'merge']);
  assert.deepEqual(normalizeTools([]), []);
});

test('traces is available on the Anthropic API and Claude Code: Pi and Google Antigravity are refused with the reason', () => {
  assert.equal(toolUnavailable('anthropic-api', 'traces'), undefined);
  assert.equal(toolUnavailable('claude', 'traces'), undefined);
  assert.match(toolUnavailable('pi', 'traces')!, /^not available on Pi: /);
  assert.match(toolUnavailable('agy', 'traces')!, /^not available on Google Antigravity: /);

  assert.doesNotThrow(() => checkAgentSave({ harness: 'anthropic-api', tools: ['read', 'traces'] }, anyProgram));
  assert.doesNotThrow(() => checkAgentSave({ harness: 'claude', fallbacks: ['anthropic-api'], tools: ['read', 'traces'] }, anyProgram));
  assert.throws(() => checkAgentSave({ harness: 'claude', fallbacks: ['agy'], tools: ['read', 'traces'] }, anyProgram), /Google Antigravity cannot have the traces tool: its help shows no per-call MCP option/);
  // Pi has no tools at all, which is said first.
  assert.throws(() => checkAgentSave({ harness: 'pi', tools: ['read', 'traces'] }, anyProgram), /Pi cannot have tools/);
  assert.equal(
    tracesChoiceLabel(),
    "Read Langfuse traces (not available on Pi: one trace server per call, without the user's configuration, is not possible; Google Antigravity: its help shows no per-call MCP option, and whether --settings can give one was not determined)",
  );
});

test('the Agents tab offers traces, off by default, and agent.save stores it only when it is sent', async () => {
  const space = workspace({ apiKeySet: true });
  const app = space.state.data('app') as { agentDraft: { tools: unknown[] } };
  assert.deepEqual(app.agentDraft.tools, []);
  // The picker of the form, with the choice not marked.
  assert.ok(written(space, 'app', { tab: 'agents' }).includes(`☐ ${plainMarkdown(tracesChoiceLabel())}`));

  const form = { name: 'tracer', description: 'Reads traces.', instructions: 'Explain the last step.', harness: ['anthropic-api'] };
  await space.act('agent.save', { ...form, tools: ['read'] });
  assert.deepEqual(space.store.getAgent('tracer')!.tools, ['read']);
  await space.act('agent.save', { ...form, tools: ['traces'] });
  assert.deepEqual(space.store.getAgent('tracer')!.tools, ['read', 'traces']);
  await space.act('agent.save', { ...form, harness: ['agy'], tools: ['traces'] });
  assert.match(space.store.activity().map((e) => e.message).join('\n'), /Google Antigravity cannot have the traces tool/);
  assert.equal(space.store.getAgent('tracer')!.harness, 'anthropic-api');
  // Claude Code is stored as no harness at all.
  await space.act('agent.save', { ...form, harness: ['claude'], tools: ['traces'] });
  assert.deepEqual([space.store.getAgent('tracer')!.harness, space.store.getAgent('tracer')!.tools], [undefined, ['read', 'traces']]);
});

// The two tools

test('the two tools say that their content is untrusted, and only list_traces takes optional filters', () => {
  const { tools } = createTraceTools(new FakeLangfuseReader(), REPO);
  assert.deepEqual(tools.map((tool) => tool.name), ['list_traces', 'get_trace']);
  for (const tool of tools) {
    assert.ok(tool.description!.includes(UNTRUSTED_NOTE), tool.name);
    assert.match(tool.description!, /Read-only/);
  }
  assert.deepEqual(tools[0]!.input_schema.required, []);
  assert.deepEqual(tools[1]!.input_schema.required, ['trace']);
});

test('list_traces gives the rows of langfuse traces for the same filters: newest first, 20 by default, at most 50', async () => {
  const reader = new FakeLangfuseReader();
  issueTraces(reader, 60);
  const { execute } = createTraceTools(reader, REPO);

  // The table of the command without --cost, and once the line that says the costs were not read.
  const twenty = await execute('list_traces', { issue: 7 });
  assert.equal(twenty.isError, false);
  assert.equal(twenty.text, `${(await tracesCommand(reader, REPO, { issue: 7 })).text}\n${COSTS_NOT_READ}`);
  const lines = twenty.text.split('\n');
  assert.equal(lines.length, 22);
  assert.match(lines[1]!, /t59$/);
  assert.match(lines[20]!, /t40$/);
  assert.doesNotMatch(twenty.text, /COST|\$0/);

  const capped = await execute('list_traces', { issue: 7, limit: 500 });
  assert.equal(capped.text, `${(await tracesCommand(reader, REPO, { issue: 7, limit: 50 })).text}\n${COSTS_NOT_READ}`);
  assert.equal(capped.text.split('\n').length, 52);
  assert.equal((await execute('list_traces', { issue: 7, limit: 0 })).text.split('\n').length, 3);
  assert.equal((await execute('list_traces', { issue: 99 })).text, 'No traces match.');

  // Each filter reaches the reader as the command's does.
  reader.queries.length = 0;
  await execute('list_traces', { card: 's3', step: 'move-card', run: 'r1', outcome: 'blocked', actor: 'user', limit: 3 });
  await tracesCommand(reader, REPO, { card: 's3', step: 'move-card', run: 'r1', outcome: 'blocked', actor: 'user', limit: 3 });
  assert.equal(reader.queries.length, 2);
  assert.deepEqual(reader.queries[0], reader.queries[1]);
  assert.equal(`${traceRowsText((await traceRows(reader, REPO, { issue: 7 })).rows)}\n${COSTS_NOT_READ}`, twenty.text);

  for (const input of [{ issue: '7' }, { issue: 7, shell: 'ls' }, { limit: 2.5 }, 'issue 7']) {
    const result = await execute('list_traces', input);
    assert.equal(result.isError, true, JSON.stringify(input));
    assert.match(result.text, /^invalid input: /);
  }
});

test('get_trace gives the tree text of langfuse show, cut at 20,000 characters with a visible cut line', async () => {
  const reader = new FakeLangfuseReader();
  const start = '2026-01-01T10:00:00.000Z';
  reader.rows.push(
    obs({ id: 'a', traceId: 'short', name: 'builder', type: 'agent', startTime: start }, 10),
    obs({ id: 'b', traceId: 'short', parentId: 'a', name: 'call-model', type: 'generation', startTime: start, model: 'claude-x', inputTokens: 10, outputTokens: 2, cost: 0.01 }, 3),
  );
  reader.rows.push(obs({ id: 'root', traceId: 'long', name: 'builder', type: 'agent', startTime: start }, 60));
  for (let i = 0; i < 300; i++) {
    reader.rows.push(obs({ id: `c${i}`, traceId: 'long', parentId: 'root', name: `read-${'x'.repeat(100)}-${i}`, type: 'tool', startTime: new Date(Date.parse(start) + i).toISOString() }, 0.1));
  }
  const { execute } = createTraceTools(reader, REPO);

  const short = await execute('get_trace', { trace: 'short' });
  assert.deepEqual(short, { text: (await showCommand(reader, REPO, { trace: 'short' })).text, isError: false });

  const full = (await showCommand(reader, REPO, { trace: 'long' })).text;
  assert.ok(full.length > MAX_TREE_TEXT);
  const long = await execute('get_trace', { trace: 'long' });
  assert.equal(long.isError, false);
  assert.ok(long.text.startsWith(full.slice(0, MAX_TREE_TEXT)));
  assert.equal(long.text, `${full.slice(0, MAX_TREE_TEXT)}\n… cut: ${full.length - MAX_TREE_TEXT} more characters were left out`);

  assert.deepEqual(await execute('get_trace', { trace: 'nope' }), { text: 'There is no trace nope in Langfuse.', isError: true });
  assert.equal((await execute('get_trace', { trace: '  ' })).isError, true);
  assert.equal((await execute('get_trace', {})).isError, true);
  assert.deepEqual(await execute('write_trace', { trace: 'short' }), { text: 'unknown tool write_trace', isError: true });
});

test('a throwing reader, a hanging reader and Langfuse off give a fixed sentence with is_error, never an error text or a key', async () => {
  const failing = new FakeLangfuseReader();
  failing.failing = `Langfuse answered 401 to https://langfuse.test/api/public/v2/observations with pk-lf-public:${SECRET}`;
  const readers = [failing, new HangingReader(), undefined];
  for (const reader of readers) {
    const { execute } = createTraceTools(reader, REPO, undefined, 20);
    const text = reader instanceof HangingReader ? TRACES_SLOW : TRACES_UNREADABLE;
    for (const [name, input] of [['list_traces', { issue: 7 }], ['get_trace', { trace: 't1' }]] as const) {
      const result = await execute(name, input);
      assert.deepEqual(result, { text, isError: true }, `${name} with ${reader ? reader.constructor.name : 'no reader'}`);
    }
  }
  assert.doesNotMatch(TRACES_UNREADABLE, /sk-lf|pk-lf|https?:/);
});

// The Anthropic API harness

const message = (over: Record<string, unknown> = {}): never =>
  ({
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: 'claude-reported',
    content: [{ type: 'text', text: '{"body":"done"}' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 5 },
    ...over,
  }) as never;

/** A fake client that records the requests (copied) and answers from a queue. */
function fakeClient(answers: unknown[]) {
  const calls: Array<Record<string, any>> = [];
  const next = async (): Promise<any> => answers.shift();
  const client: ApiClient = {
    beta: {
      messages: {
        create: (body) => (calls.push(structuredClone(body)), next()),
        stream: (body) => (calls.push(structuredClone(body)), { finalMessage: () => next() }),
      },
    },
  };
  return { client, calls };
}

const schema = { type: 'object', properties: { body: { type: 'string' } }, required: ['body'], additionalProperties: false };

test('through the API, the trace tools follow the file tools only when the request carries them, and a call goes through the same loop', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agent-mut-traces-'));
  writeFileSync(join(cwd, 'a.txt'), 'hello\n');
  const plain = fakeClient([message()]);
  await new AnthropicApi(plain.client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'read' });
  assert.deepEqual(plain.calls[0]!.tools, createFileTools(cwd, 'read').tools);

  const reader = new FakeLangfuseReader();
  issueTraces(reader, 3);
  const traceTools = createTraceTools(reader, REPO);
  const call = message({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'list_traces', input: { issue: 7 } }] });
  const granted = fakeClient([call, message()]);
  const result = await new AnthropicApi(granted.client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'read', traceTools });
  assert.deepEqual(result, { answer: { body: 'done' }, denied: [] });
  assert.equal(granted.calls.length, 2);
  assert.deepEqual(granted.calls[0]!.tools.map((t: { name: string }) => t.name), ['read_file', 'list_files', 'search_files', 'list_traces', 'get_trace']);
  const [answered] = granted.calls[1]!.messages[2].content;
  assert.deepEqual(answered, { type: 'tool_result', tool_use_id: 't1', content: `${(await tracesCommand(reader, REPO, { issue: 7 })).text}\n${COSTS_NOT_READ}` });
});

// The column agent's step

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A project with one commit on `main`, pushed to a bare repository. */
function gitProject(): string {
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
  return dir;
}

/** Stands in for the model: when the request carries the trace tools, it lists the traces of issue #7 once. */
class TracingLlm extends FakeLlm {
  readonly results: ToolResult[] = [];

  override async work(request: WorkRequest): Promise<WorkResult> {
    this.workRequests.push(request);
    if (request.traceTools) this.results.push(await request.traceTools.execute('list_traces', { issue: 7 }));
    return { answer: { body: 'Rewritten.', comment: 'Read the traces.' }, denied: [] };
  }
}

/** Runs the agent of the Build column, with the given harness and tools, on one spec. */
async function step(harness: string | undefined, tools: Tool[], content?: ContentMode) {
  const llm = new TracingLlm();
  const reader = new FakeLangfuseReader();
  issueTraces(reader, 2);
  const langfuse = content ? Object.assign(new RecordingLangfuse(), { content }) : undefined;
  // The fake GitHub names the repository `owner/project`, so the sessions of the tools are those of the fake reader.
  const space = workspace({ dir: gitProject(), llm, reader, langfuse, github: new FakeGitHub() });
  space.store.saveAgent({ name: 'tracer', description: 'Reads traces.', instructions: 'Explain the last step.', tools, harness, dirty: true });
  space.store.setFlow({ ...space.store.flow, columns: space.store.flow.columns.map((c) => (c.id === 'build' ? { ...c, agent: 'tracer' } : c)) }, { dirty: true });
  const spec = space.store.createSpec({ title: 'Explain', body: 'Why did the build fail?' });
  await space.act('spec.move', { card: spec.id, column: 'build' });
  for (let i = 0; i < 400 && (space.store.running.size > 0 || i < 2); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(llm.workRequests.length, 1, space.store.activity().map((e) => e.message).join('\n'));
  return { llm, reader, langfuse, request: llm.workRequests[0]! };
}

test('a column agent gets the trace tools only with traces on a harness that offers it; without them its request is as before', async () => {
  const without = await step('anthropic-api', ['read']);
  assert.equal('traceTools' in without.request, false);
  assert.equal(without.request.tools, 'read');

  const onClaude = await step(undefined, ['read', 'traces']);
  assert.deepEqual(onClaude.request.traceTools!.tools.map((tool) => tool.name), ['list_traces', 'get_trace']);

  const granted = await step('anthropic-api', ['read', 'traces']);
  assert.deepEqual(granted.request.traceTools!.tools.map((tool) => tool.name), ['list_traces', 'get_trace']);
  assert.deepEqual(granted.llm.results, [{ text: `${(await tracesCommand(granted.reader, REPO, { issue: 7 })).text}\n${COSTS_NOT_READ}`, isError: false }]);
});

test('the calls are tool observations of the step; under metadata content they carry no result text', async () => {
  const full = await step('anthropic-api', ['read', 'traces'], 'full');
  const [fullTrace] = tracesNamed(full.langfuse!, 'tracer');
  const listed = fullTrace!.observations.find((o) => o.name === 'list-traces')!;
  assert.equal(listed.type, 'tool');
  assert.equal(listed.ended, true);
  assert.equal(listed.metadata.outcome, 'done');
  assert.equal(listed.output, full.llm.results[0]!.text);

  const quiet = await step('anthropic-api', ['read', 'traces'], 'metadata');
  const [quietTrace] = tracesNamed(quiet.langfuse!, 'tracer');
  const hidden = quietTrace!.observations.find((o) => o.name === 'list-traces')!;
  assert.equal(hidden.type, 'tool');
  assert.equal(hidden.metadata.outcome, 'done');
  assert.equal(hidden.output, undefined);
  assert.equal(hidden.input, undefined);
  assert.deepEqual(contentIn(quietTrace!), []);
  assert.ok(!JSON.stringify(quietTrace).includes('move-card'), 'no row of the result reached the trace');
});

// The column agent's step through the trace server of a CLI

/** A reader that Langfuse limits. */
class LimitedReader extends FakeLangfuseReader {
  override async roots(): Promise<Observation[]> {
    throw new RateLimited(45);
  }

  override async observations(): Promise<Observation[]> {
    throw new RateLimited(45);
  }
}

/** A reader whose list answers later than its trees, so that a second call would overtake the first. */
class SlowListReader extends FakeLangfuseReader {
  override async roots(...args: Parameters<FakeLangfuseReader['roots']>): Promise<Observation[]> {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return super.roots(...args);
  }
}

const READS = [
  { name: 'list_traces', input: { issue: 7 } },
  { name: 'get_trace', input: { trace: 't00' } },
];

interface ClaudeLaunch {
  args: string[];
  env?: Record<string, string>;
  input?: string;
}

/** Stands in for `claude`: it makes both reads of `READS` through its trace server, the second before the first answered. */
function readingClaude(launches: ClaudeLaunch[]) {
  return async (_command: string, args: string[], options: { env?: Record<string, string>; input?: string }) => {
    launches.push({ args, env: options.env, input: options.input });
    const { env } = JSON.parse(args[args.indexOf('--mcp-config') + 1]!).mcpServers[TRACE_SERVER];
    const mcp = traceServer(env[TRACE_SOCKET_ENV], env[TRACE_TOKEN_ENV], options.env ?? process.env);
    await mcp.request('tools/list');
    await Promise.all(READS.map(({ name, input }) => mcp.request('tools/call', { name, arguments: input })));
    await mcp.end();
    return { code: 0, stdout: JSON.stringify({ structured_output: { body: 'Rewritten.', comment: 'Read the traces.' } }), stderr: '' };
  };
}

/** Runs the Build column's agent with `traces` on `llm`, until its step is in the ledger. */
async function tracedStep(llm: Llm, harness: string | undefined, reader = new FakeLangfuseReader()) {
  issueTraces(reader, 2);
  const langfuse = new RecordingLangfuse();
  const space = workspace({ dir: gitProject(), llm, reader, langfuse, github: new FakeGitHub() });
  space.store.saveAgent({ name: 'tracer', description: 'Reads traces.', instructions: 'Explain the last step.', tools: ['read', 'traces'], harness, dirty: true });
  space.store.setFlow({ ...space.store.flow, columns: space.store.flow.columns.map((c) => (c.id === 'build' ? { ...c, agent: 'tracer' } : c)) }, { dirty: true });
  const spec = space.store.createSpec({ title: 'Explain', body: 'Why did the build fail?' });
  await space.act('spec.move', { card: spec.id, column: 'build' });
  const ledger = () => space.store.steps().filter((entry) => entry.kind === 'step' && entry.agent === 'tracer');
  await until(() => space.store.running.size === 0 && ledger().length > 0, { timeoutMs: 10_000 });
  const [trace] = tracesNamed(langfuse, 'tracer');
  const reads = trace!.observations.filter((o) => o.type === 'tool');
  return { space, spec, langfuse, reads, ledger: ledger() };
}

test('each read through the CLI is recorded once, in call order, as one through the API, in the trace and in the step ledger', async () => {
  const cli = await tracedStep(new ClaudeCli('sonnet', readingClaude([])), undefined, new SlowListReader());
  const uses = READS.map(({ name, input }, i) => message({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t${i}`, name, input }] }));
  const api = new AnthropicApi(fakeClient([...uses, message()]).client, Anthropic);
  const direct = await tracedStep(new ClaudeCli('sonnet', async () => assert.fail('claude was started'), api), 'anthropic-api');

  assert.deepEqual(cli.reads.map((o) => [o.name, o.ended]), [['list-traces', true], ['get-trace', true]]);
  assert.deepEqual(cli.reads, direct.reads);
  // What Steps shows and Insights counts, without the times, the harness and what only one of them reports.
  const shown = (entries: typeof cli.ledger) =>
    entries.map((entry) => {
      const { kind, title, column, agent, attempt, outcome, reason } = entry as unknown as Record<string, unknown>;
      return { kind, title, column, agent, attempt, outcome, reason };
    });
  assert.equal(cli.ledger.length, 1);
  assert.deepEqual(shown(cli.ledger), shown(direct.ledger));
});

test('a slow, unreachable or rate-limited Langfuse gives the trace server the wording of the API', async () => {
  const unreachable = new FakeLangfuseReader();
  unreachable.failing = 'connect ECONNREFUSED';
  for (const [reader, text] of [[new HangingReader(), TRACES_SLOW], [unreachable, TRACES_UNREADABLE], [new LimitedReader(), rateLimitMessage(45)]] as const) {
    const tools = createTraceTools(reader, REPO, undefined, 20);
    const bridge = await openTraceBridge(tools.execute);
    const mcp = traceServer(bridge.socketPath, bridge.token);
    try {
      await mcp.request('tools/list');
      for (const { name, input } of READS) {
        assert.deepEqual(await tools.execute(name, input), { text, isError: true });
        assert.deepEqual(await mcp.request('tools/call', { name, arguments: input }), { content: [{ type: 'text', text }], isError: true });
      }
      await mcp.end();
    } finally {
      await bridge.close();
    }
  }
});

test('the Langfuse keys are in no launch, prompt, step trace, Activity line or error message of a CLI step', async () => {
  const names = ['LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY'];
  const before = names.map((name) => process.env[name]);
  const markers = ['pk-lf-marker-public', 'sk-lf-marker-secret'];
  const secrets = [...markers, Buffer.from(markers.join(':')).toString('base64')];
  try {
    [process.env.LANGFUSE_PUBLIC_KEY, process.env.LANGFUSE_SECRET_KEY] = markers;
    const launches: ClaudeLaunch[] = [];
    // A Langfuse whose error text holds the keys.
    const failing = new FakeLangfuseReader();
    failing.failing = `401 for ${markers.join(':')}`;
    const read = await tracedStep(new ClaudeCli('sonnet', readingClaude(launches)), undefined, failing);
    // A step that fails because its trace server is never used.
    const unused = await tracedStep(new ClaudeCli('sonnet', async () => ({ code: 0, stdout: '{"structured_output":{"body":"done"}}', stderr: 'server failed' })), undefined);

    assert.equal(launches.length, 1);
    assert.ok(launches[0]!.input);
    assert.equal(read.reads.length, 2);
    assert.match(unused.space.store.activity().map((e) => e.message).join('\n'), /The trace server did not work\./);
    for (const { space, spec, langfuse, ledger } of [read, unused]) {
      const seen = JSON.stringify([launches, langfuse.traces, space.store.activity(), ledger, space.store.getSpec(spec.id)]);
      for (const secret of secrets) assert.ok(!seen.includes(secret), secret);
    }
  } finally {
    names.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i])));
  }
});
