import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { test } from 'node:test';
import { promptStatus, pushPrompts } from '../src/agents/prompts.ts';
import { noopStepRecorder, recordStep, requireAdminStep, stepRecorder } from '../src/agents/step-trace.ts';
import { SYNC_FAILED, syncAll } from '../src/github/sync.ts';
import { langfuseFailed, unexpectedFailure } from '../src/core/failures.ts';
import { readBudgets, readRules } from '../src/core/flow.ts';
import { checkPrompt } from '../src/agents/instructions.ts';
import { guarded, langfuseConfig, MAX_TRACE_TEXT, noopLangfuse, scrubSecrets, traceValue, truncateText } from '../src/langfuse.ts';
import { metaOf } from '../src/agents/llm.ts';
import { runColumnAgentOutcome, runController } from '../src/agents/builtin.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { Store } from '../src/core/store.ts';
import { shouldExportSpan } from '../src/langfuse-real.ts';
import { createApp } from '../src/server.ts';
import { contentModeOf } from '../src/trace-content.ts';
import { checksObserver, outcomeLevel, runTrace, seedTraceId, stepMetadata, stepTrace, traceSession, traceTags, tracedPart } from '../src/trace-step.ts';
import { FakeGitHub, FakeLlm, RecordingLangfuse, anyProgram, contentIn, settle, tempProject, tracesNamed, workspace } from './helpers.ts';

const SECRET = 'sk-lf-secret';

test('Langfuse is on only with the three variables and without AGENT_MUT_LANGFUSE=off', () => {
  const env = { LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: SECRET, LANGFUSE_BASE_URL: 'https://cloud.langfuse.com' };
  assert.deepEqual(langfuseConfig(env), { publicKey: 'pk', secretKey: SECRET, baseUrl: 'https://cloud.langfuse.com' });
  assert.equal(langfuseConfig({ ...env, AGENT_MUT_LANGFUSE: 'off' }), undefined);
  assert.equal(langfuseConfig({ ...env, LANGFUSE_BASE_URL: undefined }), undefined);
  assert.equal(langfuseConfig({}), undefined);
});

test('only the entry point reads the Langfuse environment, and only it imports the real client', () => {
  for (const file of ['src/langfuse.ts', 'src/agents/builtin.ts', 'src/agents/runtime.ts', 'src/agents/prompts.ts', 'src/server.ts', 'src/agents/dashboard.ts', 'src/agents/step-trace.ts', 'src/github/sync.ts', 'src/github/autosync.ts']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /process\.env/, file);
    // Import statements only: a comment may name the real module.
    const imports = source.split('\n').filter((line) => /^\s*import\b|\bimport\(/.test(line)).join('\n');
    assert.doesNotMatch(imports, /langfuse-real|@langfuse|@opentelemetry/, file);
  }
  const entry = readFileSync(new URL('../bin/agent-mut.ts', import.meta.url), 'utf8');
  // Dynamic import only: a static import would load the SDK without keys.
  assert.doesNotMatch(entry, /^import .*langfuse-real/m);
  assert.match(entry, /await import\('\.\.\/src\/langfuse-real\.ts'\)/);
});

test('text over 200,000 characters is cut with a note, and a secret never stays in a value', () => {
  const long = 'x'.repeat(MAX_TRACE_TEXT + 5);
  const cut = truncateText(long);
  assert.equal(cut.startsWith('x'.repeat(MAX_TRACE_TEXT)), true);
  assert.match(cut, /\[cut: 5 more characters/);
  assert.equal(truncateText('short'), 'short');
  assert.equal(scrubSecrets(`the key ${SECRET} leaked`, [SECRET]), 'the key [hidden] leaked');
  assert.deepEqual(traceValue([{ content: `a ${SECRET} b` }], [SECRET]), [{ content: 'a [hidden] b' }]);
  assert.match(String(traceValue({ text: long }, [SECRET])), /\[cut:/);
});

test('the claude JSON output gives the model, usage and cost', () => {
  assert.deepEqual(
    metaOf({ usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 }, total_cost_usd: 0.0001, modelUsage: { 'claude-sonnet-4-5-20250929': {} } }),
    { model: 'claude-sonnet-4-5-20250929', usage: { input: 12, output: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 }, cost: 0.0001 },
  );
  assert.deepEqual(metaOf({}), {});
});

const agentNamed = (name: string) => ({ name, description: '', instructions: 'local', tools: [], dirty: false });

test('a text prompt is compared with the instructions; a chat prompt is ignored and a missing one is told apart', async () => {
  const fake = new RecordingLangfuse();
  fake.prompts.set('agent-mut/a', { text: 'other', version: 4, type: 'text' });
  fake.prompts.set('agent-mut/b', { text: 'chat', version: 1, type: 'chat' });
  fake.prompts.set('agent-mut/d', { text: 'local\r\n', version: 2, type: 'text' });
  assert.deepEqual(await checkPrompt(fake, agentNamed('a')), { kind: 'differs', version: 4, text: 'other' });
  assert.deepEqual(await checkPrompt(fake, agentNamed('b')), { kind: 'unknown' });
  assert.deepEqual(await checkPrompt(fake, agentNamed('c')), { kind: 'missing' });
  assert.equal((await checkPrompt(fake, agentNamed('d'))).kind, 'same');
  assert.deepEqual(await checkPrompt(noopLangfuse, agentNamed('a')), { kind: 'unknown' });
});

test('a failing fetch is reported once and a hanging one is cut at the timeout', async () => {
  const fake = new RecordingLangfuse();
  const reports: string[] = [];
  const safe = guarded(fake, (message) => reports.push(message), 50);
  fake.failing = `HTTP 401 for ${SECRET}`;
  for (let i = 0; i < 3; i++) assert.equal((await safe.getPrompt('agent-mut/a', 'local')).isFallback, true);
  assert.equal(reports.length, 1);
  assert.doesNotMatch(reports[0]!, new RegExp(SECRET));

  fake.failing = undefined;
  fake.hanging = true;
  const started = Date.now();
  assert.equal((await safe.getPrompt('agent-mut/a', 'local')).text, 'local');
  assert.ok(Date.now() - started < 1000);
  assert.equal(reports.length, 1);
});

test('a column agent step is one agent observation with a call-model generation', async () => {
  const fake = new RecordingLangfuse();
  const llm = new FakeLlm([{ body: 'New body.', comment: 'Done it.' }]);
  const { store, act } = workspace({ llm, langfuse: fake });
  const spec = store.createSpec({ title: 'Login', body: 'idea' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();

  // The move is a trace of its own; the agent's step is one more.
  assert.deepEqual(fake.traces.map((t) => t.options.name), ['move-card', 'spec-writer']);
  const { options, generations, end } = tracesNamed(fake, 'spec-writer')[0]!;
  assert.deepEqual([options.name, options.type], ['spec-writer', 'agent']);
  assert.equal(options.traceId, seedTraceId(`${options.sessionId}:local:2`));
  assert.deepEqual(options.input, { title: 'Login', text: 'idea' });
  assert.match(options.sessionId!, new RegExp(`:${spec.id}$`));
  assert.deepEqual({ ...options.metadata }, {
    step: 'spec-writer',
    card: spec.id,
    spec: spec.id,
    column: 'spec',
    actor: 'agent:spec-writer',
    agent: 'spec-writer',
    harness: 'claude',
    tools: 'none',
    attempt: '1',
  });
  assert.deepEqual(options.tags, ['agent-mut']);
  assert.equal(generations.length, 1);
  const messages = generations[0]!.start.input as Array<{ role: string; content: string }>;
  assert.deepEqual(messages.map((m) => m.role), ['system', 'user']);
  assert.equal(messages[0]!.content, llm.requests[0]!.system);
  assert.equal(messages[1]!.content, llm.requests[0]!.prompt);
  assert.deepEqual(generations[0]!.end?.output, { body: 'New body.', comment: 'Done it.' });
  assert.deepEqual([end?.outcome, end?.error], ['done', undefined]);
  // The output is the line the agent left in the activity log, without its trace id.
  assert.equal(end?.output, 'updated "Login": Done it.');
});

test("an agent step's log line ends with its trace id and keeps it; without Langfuse the line is unchanged", async () => {
  const fake = new RecordingLangfuse();
  const { store, act } = workspace({ llm: new FakeLlm([{ body: 'New body.', comment: 'Done it.' }]), langfuse: fake });
  const spec = store.createSpec({ title: 'Login', body: 'idea' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();
  const { options } = tracesNamed(fake, 'spec-writer')[0]!;
  // The move is step 1 of the spec, the agent's step is step 2.
  const id = seedTraceId(`${basename(store.projectDir)}:${spec.id}:local:2`);
  assert.equal(options.traceId, id);
  const line = store.activity().filter((entry) => entry.agent === 'spec-writer').at(-1)!;
  assert.deepEqual([line.message, line.traceId], [`updated "Login": Done it. · trace ${id}`, id]);

  const off = workspace({ llm: new FakeLlm([{ body: 'New body.', comment: 'Done it.' }]) });
  const other = off.store.createSpec({ title: 'Login', body: 'idea' });
  await off.act('spec.move', { card: other.id, column: 'spec' });
  await settle();
  const plain = off.store.activity().filter((entry) => entry.agent === 'spec-writer').at(-1)!;
  assert.deepEqual([plain.message, plain.traceId], ['updated "Login": Done it.', undefined]);
  assert.equal(off.store.getSpec(other.id)!.traceCount, undefined);
});

test('push skips an agent when Langfuse could not be reached', async () => {
  const fake = new RecordingLangfuse();
  fake.failing = 'down';
  const { store } = workspace({ langfuse: fake });
  const safe = guarded(fake, () => {}, 50);
  const text = await pushPrompts(store, safe);
  assert.match(text, /agent-mut\/spec-writer: skipped/);
  assert.equal(fake.created.length, 0);
});

test('the generation carries the model, usage and cost the model reported', async () => {
  const fake = new RecordingLangfuse();
  const llm = new FakeLlm();
  llm.json = async (request) => {
    request.onMeta?.({ model: 'claude-x', usage: { input: 12, output: 3 }, cost: 0.5 });
    return { body: 'B', comment: 'c' };
  };
  const { store, act } = workspace({ llm, langfuse: fake });
  const spec = store.createSpec({ title: 'Login' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();
  const end = tracesNamed(fake, 'spec-writer')[0]!.generations[0]!.end!;
  assert.deepEqual([end.model, end.usage, end.cost], ['claude-x', { input: 12, output: 3 }, 0.5]);
});

test('a failed step is traced with an error, and the model call is too', async () => {
  const fake = new RecordingLangfuse();
  const { store, act } = workspace({ llm: new FakeLlm([]), langfuse: fake });
  const spec = store.createSpec({ title: 'Login', body: 'idea' });
  await act('spec.move', { card: spec.id, column: 'plan' });
  await settle();
  const trace = tracesNamed(fake, 'planner')[0]!;
  assert.equal(trace.end?.outcome, 'failed');
  assert.equal(trace.end?.level, 'ERROR');
  assert.equal(trace.end?.error, unexpectedFailure({ outcome: 'nothing' }).text);
  assert.match(trace.generations[0]!.end?.error ?? '', /no answer queued/);
});

test('a step links the Langfuse prompt that is a copy of the instructions', async () => {
  const fake = new RecordingLangfuse();
  const llm = new FakeLlm([{ body: 'One.', comment: 'c' }]);
  const { store, act } = workspace({ llm, langfuse: fake });
  fake.prompts.set('agent-mut/spec-writer', { text: store.getAgent('spec-writer')!.instructions, version: 3, type: 'text' });
  const spec = store.createSpec({ title: 'Login' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();
  assert.deepEqual(tracesNamed(fake, 'spec-writer')[0]!.generations[0]!.start.prompt, { name: 'agent-mut/spec-writer', version: 3 });
});

test('a step succeeds when Langfuse cannot be reached, and the failure is logged once', async () => {
  const fake = new RecordingLangfuse();
  fake.failing = `down ${SECRET}`;
  const llm = new FakeLlm([
    { body: 'One.', comment: 'c' },
    { body: 'Two.', comment: 'c' },
  ]);
  const { store, act } = workspace({ llm, langfuse: fake });
  const spec = store.createSpec({ title: 'Login' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();
  await act('spec.move', { card: spec.id, column: 'backlog' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();

  assert.equal(store.getSpec(spec.id)!.body, 'Two.');
  const lines = store.activity().filter((entry) => entry.agent === 'langfuse');
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0]!.message, new RegExp(SECRET));
  assert.doesNotMatch(JSON.stringify(store.activity()), new RegExp(SECRET));
});

test('a Langfuse failure of the agent steps keeps its raw text out of the activity log', async (t) => {
  const logged: string[] = [];
  t.mock.method(process.stderr, 'write', (text: string) => logged.push(text) > 0);
  const fake = new RecordingLangfuse();
  fake.failing = `marker-7f3a in /home/someone ${SECRET}`;
  const { store, act } = workspace({ llm: new FakeLlm([{ body: 'One.', comment: 'c' }]), langfuse: fake });
  const spec = store.createSpec({ title: 'Login' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();

  assert.deepEqual(store.activity().filter((entry) => entry.agent === 'langfuse').map((entry) => entry.message), [langfuseFailed().text]);
  assert.doesNotMatch(JSON.stringify(store.activity()), /marker-7f3a/);
  assert.match(logged.join(''), /agent-mut: langfuse: Langfuse failed \(marker-7f3a in \/home\/someone \[hidden\]\)/);
  assert.doesNotMatch(logged.join(''), new RegExp(SECRET));
});

test('the assistant and an agent draft are root generations with fixed names', async () => {
  const fake = new RecordingLangfuse();
  const llm = new FakeLlm([
    { reply: 'ok', operations: [] },
    { name: 'tester', description: 'd', instructions: 'i' },
  ]);
  const { act } = workspace({ llm, langfuse: fake });
  await act('assistant.prompt', { prompt: 'hello' });
  await act('agent.draft', { description: 'tests' });
  assert.deepEqual(fake.traces.map((t) => [t.options.name, t.options.type]), [['assistant', 'generation'], ['agent-draft', 'generation']]);
  assert.equal(fake.traces[0]!.generations.length, 1);
});

test('saving changed instructions creates a prompt version; push skips agents that have a prompt', async () => {
  const fake = new RecordingLangfuse();
  const { store, act } = workspace({ langfuse: fake });
  const writer = store.getAgent('spec-writer')!;
  await act('agent.save', { name: 'spec-writer', description: writer.description, instructions: 'Changed.' });
  assert.deepEqual(fake.created, [{ name: 'agent-mut/spec-writer', text: 'Changed.' }]);

  // The same instructions again are no new version.
  await act('agent.save', { name: 'spec-writer', description: writer.description, instructions: 'Changed.' });
  assert.equal(fake.created.length, 1);

  const text = await pushPrompts(store, fake);
  assert.match(text, /agent-mut\/spec-writer: exists \(v1\)/);
  assert.equal(fake.created.filter((c) => c.name === 'agent-mut/spec-writer').length, 1);
  assert.ok(fake.created.some((c) => c.name === 'agent-mut/planner'));

  const status = await promptStatus(store, fake);
  assert.match(status, /spec-writer: Langfuse agent-mut\/spec-writer v1/);
});

test('the Agents tab says where the instructions come from', async () => {
  const fake = new RecordingLangfuse();
  fake.prompts.set('agent-mut/spec-writer', { text: 'From Langfuse.', version: 2, type: 'text' });
  const { store, surfaces, act } = workspace({ llm: new FakeLlm([{ body: 'B', comment: 'c' }]), langfuse: fake });
  const instructionsOf = (name: string): unknown => ((surfaces.data('app') as { agents: Array<{ name: string; instructions: string }> }).agents.find((a) => a.name === name)?.instructions);
  assert.equal(instructionsOf('spec-writer'), 'Instructions: local');
  const spec = store.createSpec({ title: 'Login' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();
  assert.equal(instructionsOf('spec-writer'), 'Instructions: local · the Langfuse prompt agent-mut/spec-writer v2 differs');
});

// ---------------------------------------------------------------------------
// The trace model: step rules, content mode, parts of a step.

test('outcomes map to levels, metadata is strings without empty values, and sessions and tags follow the rules', () => {
  assert.deepEqual(outcomeLevel('failed', 'it broke'), { level: 'ERROR', statusMessage: 'it broke' });
  assert.deepEqual(outcomeLevel('blocked', 'Review can only move to Build or Done'), { level: 'WARNING', statusMessage: 'Review can only move to Build or Done' });
  for (const outcome of ['done', 'approved', 'rejected', 'merged', 'human-needed', 'budget-stopped'] as const) assert.deepEqual(outcomeLevel(outcome, 'why'), {});
  assert.deepEqual(stepMetadata({ step: 'move-card', card: 's3', issue: 12, run: undefined, branch: '' }), { step: 'move-card', card: 's3', issue: '12' });
  assert.equal(traceSession('owner/project', { id: 's3', issue: 12 }), 'owner/project#12');
  assert.equal(traceSession('owner/project', { id: 's3' }), 'project:s3');
  assert.deepEqual(traceTags(undefined), ['agent-mut']);
  assert.deepEqual(traceTags('r1'), ['agent-mut', 'autonomous']);
});

test('the content mode is full by default, and an unknown value means metadata with a warning', () => {
  assert.deepEqual(contentModeOf(undefined), { mode: 'full' });
  assert.deepEqual(contentModeOf(' FULL '), { mode: 'full' });
  assert.deepEqual(contentModeOf('metadata'), { mode: 'metadata' });
  const unknown = contentModeOf('none');
  assert.equal(unknown.mode, 'metadata');
  assert.match(unknown.warning ?? '', /neither "full" nor "metadata"/);
});

test('a part of a step is a tool observation; one that throws ends failed with level ERROR and the reason', async () => {
  const fake = new RecordingLangfuse();
  await fake.trace({ name: 'builder', type: 'agent', input: {}, metadata: {} }, async (recorder) => {
    await assert.rejects(tracedPart(recorder, 'publish-branch', { metadata: { branch: 'b' } }, async () => { throw new Error('push refused'); }), /push refused/);
    assert.equal(await tracedPart(recorder, 'commit-change', {}, async () => 3, (files) => ({ metadata: { files: String(files) } })), 3);
  });
  const [publish, commit] = fake.traces[0]!.observations;
  assert.deepEqual([publish!.name, publish!.type, publish!.parent, publish!.level, publish!.statusMessage], ['publish-branch', 'tool', 'builder', 'ERROR', 'push refused']);
  assert.deepEqual(publish!.metadata, { branch: 'b', outcome: 'failed' });
  assert.deepEqual([commit!.name, commit!.level, commit!.metadata], ['commit-change', undefined, { files: '3', outcome: 'done' }]);
});

test('checks that throw still end their open observation and running command as failed', async () => {
  const fake = new RecordingLangfuse();
  await fake.trace({ name: 'builder', type: 'agent', input: {}, metadata: {} }, async (recorder) => {
    const observer = checksObserver(recorder);
    observer.command('install', ['npm', 'ci'])({ step: 'install', command: ['npm', 'ci'], status: 'passed', exitCode: 0, output: 'ok' });
    const late = observer.command('check', ['npm', 'test']);
    observer.close('the sandbox broke');
    observer.close();
    // A result that arrives after the close does not end the command again.
    late({ step: 'check', command: ['npm', 'test'], status: 'passed', exitCode: 0, output: 'late' });
  });
  const [install, checks] = fake.traces[0]!.observations;
  assert.deepEqual([install!.name, install!.ended, install!.metadata.outcome, install!.level], ['run-install', true, 'done', undefined]);
  assert.deepEqual([checks!.name, checks!.ended, checks!.metadata.outcome, checks!.level, checks!.statusMessage], ['run-checks', true, 'failed', 'ERROR', 'the sandbox broke']);
  const [command] = checks!.children;
  assert.deepEqual([command!.name, command!.parent, command!.ended, command!.metadata.outcome, command!.level, command!.output], ['run-command', 'run-checks', true, 'failed', 'ERROR', undefined]);
});

test('with content mode metadata no spec text, prompt, answer or output reaches the client', async () => {
  const fake = new RecordingLangfuse();
  fake.content = 'metadata';
  const llm = new FakeLlm([
    { body: 'Hidden body.', comment: 'Hidden comment.' },
    { reply: 'ok', operations: [] },
    { name: 'tester', description: 'd', instructions: 'i' },
  ]);
  const { store, act } = workspace({ llm, langfuse: fake });
  const spec = store.createSpec({ title: 'Login', body: 'hidden idea' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();
  await act('assistant.prompt', { prompt: 'hello' });
  await act('agent.draft', { description: 'tests' });
  await act('spec.save', { id: spec.id, title: 'Login', body: 'hidden idea, edited' });
  assert.deepEqual(fake.traces.map((t) => t.options.name), ['move-card', 'spec-writer', 'assistant', 'agent-draft', 'edit-spec']);
  for (const trace of fake.traces) assert.deepEqual(contentIn(trace), [], trace.options.name);
  assert.doesNotMatch(JSON.stringify(fake.traces), /hidden idea|Hidden body|Hidden comment/);
  // Names, ids and outcomes remain.
  const step = tracesNamed(fake, 'spec-writer')[0]!;
  assert.equal(step.options.metadata.card, spec.id);
  assert.equal(step.end?.outcome, 'done');
  assert.equal(step.generations.length, 1);
  assert.deepEqual([tracesNamed(fake, 'edit-spec')[0]!.options.metadata.changed, tracesNamed(fake, 'edit-spec')[0]!.end?.outcome], ['body', 'done']);
});

test('the header shows the content mode when Langfuse is on; the host gave way to the Langfuse button', () => {
  const fake = new RecordingLangfuse();
  fake.content = 'metadata';
  const app = createApp({ store: new Store(tempProject()), llm: new FakeLlm(), github: undefined, lookup: anyProgram, langfuse: fake });
  const info = (app.surfaces.data(APP_SURFACE) as { info: string }).info;
  assert.match(info, / · trace content: metadata$/);
  assert.doesNotMatch(info, /Langfuse: /);
});

test('a recording client that throws neither fails a step nor delays it', async () => {
  const fake = new RecordingLangfuse();
  fake.throwing = true;
  const { store, runtime } = workspace({ llm: new FakeLlm([{ body: 'New body.', comment: 'c' }]), langfuse: fake });
  const spec = store.createSpec({ title: 'Login', column: 'spec' });
  const started = Date.now();
  const outcome = await runColumnAgentOutcome(runtime.context, spec.id);
  assert.ok(Date.now() - started < 5000);
  assert.equal(outcome.ok, true);
  assert.equal(store.getSpec(spec.id)!.body, 'New body.');
  assert.equal(store.activity().filter((entry) => entry.agent === 'langfuse').length, 1);
});

test("the Anthropic SDK's own spans are not exported, so a model request is one generation", () => {
  assert.equal(shouldExportSpan({ otelSpan: { name: 'anthropic.messages.create', instrumentationScope: { name: '@anthropic-ai/sdk' } } }), false);
  assert.equal(shouldExportSpan({ otelSpan: { name: 'messages.create', instrumentationScope: { name: 'opentelemetry-instrumentation-anthropic' } } }), false);
  assert.equal(shouldExportSpan({ otelSpan: { name: 'anthropic.messages.create', instrumentationLibrary: { name: 'unknown' } } }), false);
  assert.equal(shouldExportSpan({ otelSpan: { name: 'call-model', instrumentationScope: { name: 'langfuse-sdk' } } }), true);
  assert.equal(shouldExportSpan({ otelSpan: { name: 'builder', instrumentationScope: { name: 'langfuse-sdk' } } }), true);
});

// ---------------------------------------------------------------------------
// Standalone steps, blocked steps and runs.

test('a step context names the session with and without an issue, leaves missing metadata out and tags a run', () => {
  const caller = { repo: 'owner/project', login: 'alice', actor: 'user' };
  assert.deepEqual(stepTrace('move-card', { id: 's3', column: 'backlog' }, caller, 1, { to_column: 'spec', branch: undefined }), {
    sessionId: 'project:s3',
    userId: 'alice',
    tags: ['agent-mut'],
    metadata: { step: 'move-card', card: 's3', column: 'backlog', actor: 'user', to_column: 'spec' },
    seed: 'project:s3:alice:1',
  });
  assert.deepEqual(stepTrace('claim-spec', { id: 's3', issue: 12, column: 'build' }, { ...caller, actor: 'run', run: 'r1' }, 4), {
    sessionId: 'owner/project#12',
    userId: 'alice',
    tags: ['agent-mut', 'autonomous'],
    metadata: { step: 'claim-spec', card: 's3', issue: '12', column: 'build', actor: 'run', run: 'r1' },
    seed: 'owner/project#12:alice:4',
  });
  // Without GitHub there is no login.
  assert.equal(stepTrace('edit-spec', { id: 's3' }, { repo: 'project', actor: 'user' }, 2).seed, 'project:s3:local:2');
  assert.deepEqual(runTrace('r1', 'alice'), {
    sessionId: 'run:r1',
    userId: 'alice',
    tags: ['agent-mut', 'autonomous'],
    metadata: { step: 'autonomous-run', actor: 'run', run: 'r1' },
    seed: 'run:r1',
  });
  // What createTraceId("abc") of @langfuse/tracing returns: the first 32 hex digits of the SHA-256 of the seed.
  assert.equal(seedTraceId('abc'), 'ba7816bf8f01cfea414140de5dae2223');
});

test('the counter n of a spec starts at 1, counts every traced step and survives a reload', () => {
  const dir = tempProject();
  const store = new Store(dir);
  const spec = store.createSpec({ title: 'Login' });
  assert.equal(spec.traceCount, undefined);
  assert.equal(store.countTrace(spec.id), 1);
  assert.equal(store.countTrace(spec.id), 2);
  assert.equal(new Store(dir).getSpec(spec.id)!.traceCount, 2);
  assert.equal(new Store(dir).countTrace(spec.id), 3);
  assert.equal(store.countTrace('s99'), 0);
});

test('a standalone step is one span trace with its outcome, and its trace id ends the activity log line', async () => {
  const fake = new RecordingLangfuse();
  const { store, runtime } = workspace({ langfuse: fake });
  const spec = store.createSpec({ title: 'Login' });
  const session = `${basename(store.projectDir)}:${spec.id}`;
  const id = await recordStep(runtime.context, spec, 'move-card', { outcome: 'blocked', reason: 'no room', metadata: { to_column: 'spec' }, input: 'why', log: { agent: 'spec', message: 'tried to move "Login"' } });
  assert.equal(id, seedTraceId(`${session}:local:1`));
  assert.equal(fake.traces.length, 1);
  const [trace] = fake.traces;
  assert.deepEqual(trace!.options, {
    name: 'move-card',
    type: 'span',
    traceId: id,
    sessionId: session,
    tags: ['agent-mut'],
    input: 'why',
    metadata: { step: 'move-card', card: spec.id, column: spec.column, actor: 'user', to_column: 'spec', outcome: 'blocked' },
    level: 'WARNING',
    statusMessage: 'no room',
  });
  assert.deepEqual(trace!.end, { outcome: 'blocked', level: 'WARNING', error: 'no room' });
  assert.deepEqual(trace!.observations, []);
  assert.equal(store.activity().at(-1)!.message, `tried to move "Login" · trace ${id}`);
  assert.equal(store.getSpec(spec.id)!.traceCount, 1);
});

test('a throwing or unreachable client does not fail a step, and without Langfuse nothing is traced or counted', async () => {
  const fake = new RecordingLangfuse();
  const { store, act } = workspace({ langfuse: fake });
  const spec = store.createSpec({ title: 'Login' });
  fake.throwing = true;
  await act('spec.save', { id: spec.id, title: 'Login 2' });
  fake.throwing = false;
  fake.failing = 'down';
  await act('spec.save', { id: spec.id, title: 'Login 3' });
  assert.equal(store.getSpec(spec.id)!.title, 'Login 3');
  assert.equal(store.activity().filter((entry) => entry.agent === 'langfuse').length, 1);

  const off = workspace();
  const other = off.store.createSpec({ title: 'Login' });
  assert.equal(await recordStep(off.runtime.context, other, 'create-spec', { outcome: 'done', log: { agent: 'spec', message: 'made "Login"' } }), undefined);
  assert.equal(off.store.activity().at(-1)!.message, 'made "Login"');
  assert.equal(off.store.getSpec(other.id)!.traceCount, undefined);
});

test('moving a card and saving an edit make one trace each, in the session of the issue or of the card', async () => {
  const fake = new RecordingLangfuse();
  const { store, act } = workspace({ github: new FakeGitHub(), langfuse: fake });
  const created = store.createSpec({ title: 'Login' });
  store.saveSpec({ ...created, issue: 12 });
  await act('spec.move', { card: created.id, column: 'build' });
  await settle();
  const moves = tracesNamed(fake, 'move-card');
  assert.equal(moves.length, 1);
  const move = moves[0]!.options;
  assert.deepEqual([move.type, move.sessionId, move.userId, move.traceId, move.tags], ['span', 'owner/project#12', 'alice', seedTraceId('owner/project#12:alice:1'), ['agent-mut']]);
  assert.deepEqual(move.metadata, { step: 'move-card', card: created.id, issue: '12', column: created.column, to_column: 'build', actor: 'user', outcome: 'done' });
  assert.equal(moves[0]!.end?.outcome, 'done');
  assert.ok(store.activity().some((entry) => entry.message.startsWith('moved "Login" to ') && entry.message.endsWith(` · trace ${move.traceId}`)));

  // A spec without an issue: its session is `<repo>:<card id>`.
  const draft = store.createSpec({ title: 'Draft' });
  await act('spec.save', { id: draft.id, title: 'Draft', body: 'Now with text.' });
  await settle();
  const edits = tracesNamed(fake, 'edit-spec');
  assert.equal(edits.length, 1);
  const edit = edits[0]!.options;
  assert.deepEqual([edit.type, edit.sessionId, edit.traceId], ['span', `project:${draft.id}`, seedTraceId(`project:${draft.id}:alice:1`)]);
  assert.deepEqual(edit.metadata, { step: 'edit-spec', card: draft.id, column: draft.column, actor: 'user', changed: 'body', outcome: 'done' });
  assert.deepEqual(edit.input, { title: 'Draft', text: 'Now with text.' });
  assert.equal(fake.traces.length, 2);
});

test('answering the questions of a mark and clearing a mark make one trace each', async () => {
  const fake = new RecordingLangfuse();
  const { store, act } = workspace({ langfuse: fake });
  const asked = store.createSpec({ title: 'Pay' });
  store.setHumanNeeded(asked.id, 'which provider?');
  await act('spec.answer', { id: asked.id, answers: { q1: { text: 'Use Stripe.' } } });
  const marked = store.createSpec({ title: 'Ship' });
  store.setHumanNeeded(marked.id, 'checks failed');
  await act('spec.clear', { id: marked.id });
  assert.deepEqual(fake.traces.map((t) => [t.options.name, t.options.type, t.options.metadata.card, t.end?.outcome]), [
    ['answer-questions', 'span', asked.id, 'done'],
    ['clear-human-needed', 'span', marked.id, 'done'],
  ]);
  assert.deepEqual(fake.traces[0]!.options.metadata, { step: 'answer-questions', card: asked.id, column: asked.column, actor: 'user', answered: '1', questions: '1', outcome: 'done' });
  assert.match(String(fake.traces[0]!.options.input), /Use Stripe\./);
  assert.deepEqual(fake.traces[1]!.options.metadata, { step: 'clear-human-needed', card: marked.id, column: marked.column, actor: 'user', outcome: 'done' });
  assert.match(store.activity().at(-1)!.message, /^cleared the "human needed" mark of "Ship" · trace [0-9a-f]{32}$/);
});

test('creating and archiving a spec make one trace each', async () => {
  const fake = new RecordingLangfuse();
  const { store, act } = workspace({ langfuse: fake });
  await act('spec.create', { title: 'Login', body: 'idea', open: false });
  const spec = store.specs().find((s) => s.title === 'Login')!;
  await act('spec.archiveConfirm', { id: spec.id });
  assert.deepEqual(fake.traces.map((t) => [t.options.name, t.options.type, t.options.metadata.card, t.options.metadata.actor, t.end?.outcome]), [
    ['create-spec', 'span', spec.id, 'user', 'done'],
    ['archive-spec', 'span', spec.id, 'user', 'done'],
  ]);
  assert.deepEqual(fake.traces[0]!.options.input, { title: 'Login', text: 'idea' });
  assert.equal(store.getSpec(spec.id)!.traceCount, 2);
});

test('a move refused by a flow rule or a column limit is one blocked trace with level WARNING and the reason', async () => {
  const fake = new RecordingLangfuse();
  const { store, act } = workspace({ langfuse: fake });
  const spec = store.createSpec({ title: 'Login' });
  store.setFlow({ ...store.flow, rules: readRules({ allowedMoves: { [spec.column]: ['spec'] } }, store.flow.columns) }, { dirty: true });
  await act('spec.move', { card: spec.id, column: 'build' });
  assert.equal(store.getSpec(spec.id)!.column, spec.column);
  assert.equal(fake.traces.length, 1);
  const rule = fake.traces[0]!;
  // The Activity line words the refusal for a person; the trace keeps the rule's own sentence.
  const refusal = store.activity().at(-1)!.message.replace(/^The request was refused\. /, '').replace(/ Nothing was changed\..*$/, '');
  assert.match(refusal, /can only move to/);
  assert.deepEqual([rule.options.name, rule.options.level, rule.options.statusMessage, rule.options.metadata.outcome, rule.options.metadata.to_column], ['move-card', 'WARNING', refusal, 'blocked', 'build']);
  assert.deepEqual(rule.end, { outcome: 'blocked', level: 'WARNING', error: refusal });
  assert.equal(store.getSpec(spec.id)!.traceCount, 1);

  store.setFlow({ ...store.flow, rules: undefined, columns: store.flow.columns.map((c) => (c.id === 'build' ? { ...c, wipLimit: 1 } : c)) }, { dirty: true });
  store.createSpec({ title: 'Other', column: 'build' });
  await act('spec.move', { card: spec.id, column: 'build' });
  assert.equal(fake.traces.length, 2);
  assert.deepEqual([fake.traces[1]!.options.level, fake.traces[1]!.end?.outcome], ['WARNING', 'blocked']);
  assert.match(fake.traces[1]!.options.statusMessage ?? '', /already holds its limit of 1 specs/);
  assert.equal(store.getSpec(spec.id)!.traceCount, 2);
});

test('a change refused for want of the admin role is one blocked trace; n counts it only when a spec is involved', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  github.user = 'carol';
  const { store, runtime, act } = workspace({ github, langfuse: fake });
  const spec = store.createSpec({ title: 'Login' });
  await act('budget.save', { spec: { attempts: 9 } });
  await settle();
  const reason = 'Only an admin can change the budgets. You are a member. Ask an admin: alice.';
  assert.equal(fake.traces.length, 1);
  const refused = fake.traces[0]!;
  const { options } = refused;
  assert.deepEqual(
    [options.name, options.type, options.sessionId, options.userId, options.traceId, options.tags, options.level, options.statusMessage],
    ['change-budgets', 'span', 'owner/project:workspace', 'carol', undefined, ['agent-mut'], 'WARNING', reason],
  );
  assert.deepEqual(options.metadata, { step: 'change-budgets', actor: 'user', outcome: 'blocked' });
  assert.deepEqual(refused.end, { outcome: 'blocked', level: 'WARNING', error: reason });
  assert.equal(store.getSpec(spec.id)!.traceCount, undefined);

  // About a spec: in the spec's session, with its card, and counted in its n.
  await assert.rejects(requireAdminStep(runtime.context, 'save-agent', 'change agents', spec), /^Error: The action was not allowed\./);
  await settle();
  assert.equal(fake.traces.length, 2);
  const about = fake.traces[1]!.options;
  assert.deepEqual(
    [about.name, about.type, about.sessionId, about.traceId, about.level, about.statusMessage],
    ['save-agent', 'span', `project:${spec.id}`, seedTraceId(`project:${spec.id}:carol:1`), 'WARNING', 'Only an admin can change agents. You are a member. Ask an admin: alice.'],
  );
  assert.deepEqual(about.metadata, { step: 'save-agent', card: spec.id, column: spec.column, actor: 'user', outcome: 'blocked' });
  assert.equal(store.getSpec(spec.id)!.traceCount, 1);
});

test('an agent step refused by the spec budget is one blocked trace of that step', async () => {
  const fake = new RecordingLangfuse();
  const { store, runtime } = workspace({ langfuse: fake });
  const spec = store.createSpec({ title: 'Login', column: 'spec' });
  store.addUsage(spec.id, { attempts: 3 });
  const outcome = await runColumnAgentOutcome(runtime.context, spec.id);
  assert.equal(outcome.budget?.scope, 'spec');
  assert.equal(fake.traces.length, 1);
  const [trace] = fake.traces;
  assert.deepEqual([trace!.options.name, trace!.options.type, trace!.options.level, trace!.options.statusMessage], ['spec-writer', 'span', 'WARNING', 'budget reached, spec: attempts 3/3']);
  assert.deepEqual(trace!.options.metadata, { step: 'spec-writer', card: spec.id, column: 'spec', actor: 'agent:spec-writer', outcome: 'blocked' });
  assert.deepEqual(trace!.end, { outcome: 'blocked', level: 'WARNING', error: 'budget reached, spec: attempts 3/3' });
  assert.equal(store.getSpec(spec.id)!.traceCount, 1);
});

test('an autonomous run is one trace in session run:<id> with an event per decision; its steps stay in their own sessions', async () => {
  const fake = new RecordingLangfuse();
  const { store, runtime, act } = workspace({ llm: new FakeLlm([{ body: 'Planned.', comment: 'Planned it.' }]), langfuse: fake });
  const marked = store.createSpec({ title: 'Marked' });
  store.setHumanNeeded(marked.id, 'a person decides');
  const waiting = store.createSpec({ title: 'Waiting', body: 'Depends on: #99' });
  const picked = store.createSpec({ title: 'Picked', column: 'plan' });
  const controller = runController(runtime.context);
  const run = controller.start();
  await controller.idle();
  await settle();

  const runs = tracesNamed(fake, 'autonomous-run');
  assert.equal(runs.length, 1);
  const { options, observations, end } = runs[0]!;
  assert.deepEqual([options.type, options.sessionId, options.traceId, options.tags], ['span', `run:${run.id}`, seedTraceId(`run:${run.id}`), ['agent-mut', 'autonomous']]);
  assert.deepEqual(options.metadata, { step: 'autonomous-run', actor: 'run', run: run.id });
  assert.deepEqual(observations.map((o) => [o.name, o.type, o.parent, o.metadata.card, o.metadata.reason]), [
    ['skip-spec', 'event', 'autonomous-run', marked.id, 'marked'],
    ['skip-spec', 'event', 'autonomous-run', waiting.id, 'dependency'],
    ['pick-spec', 'event', 'autonomous-run', picked.id, undefined],
  ]);
  assert.equal(end?.outcome, 'done');

  // The agent step and the moves of the run are in the spec's own session, with the run and the tag autonomous.
  const session = `${basename(store.projectDir)}:${picked.id}`;
  const planner = tracesNamed(fake, 'planner')[0]!.options;
  assert.deepEqual([planner.sessionId, planner.metadata.run, planner.metadata.actor, planner.tags], [session, run.id, 'agent:planner', ['agent-mut', 'autonomous']]);
  const moves = tracesNamed(fake, 'move-card').map((t) => t.options);
  assert.deepEqual(moves.map((m) => [m.sessionId, m.metadata.column, m.metadata.to_column, m.metadata.actor, m.metadata.run]), [
    [session, 'plan', 'build', 'run', run.id],
    [session, 'build', 'review', 'run', run.id],
  ]);
  for (const move of moves) assert.deepEqual(move.tags, ['agent-mut', 'autonomous']);

  // A step outside a run has neither.
  await act('spec.move', { card: waiting.id, column: 'build' });
  const outside = tracesNamed(fake, 'move-card').at(-1)!.options;
  assert.deepEqual([outside.metadata.actor, outside.metadata.run, outside.tags], ['user', undefined, ['agent-mut']]);
});

test('a run stopped by its budget records stop-run and ends budget-stopped', async () => {
  const fake = new RecordingLangfuse();
  const answer = { body: 'A spec.', comment: 'Done.' };
  const { store, runtime } = workspace({ llm: new FakeLlm([answer, answer]), langfuse: fake });
  store.createSpec({ title: 'First', column: 'plan' });
  store.createSpec({ title: 'Second', column: 'plan' });
  store.setFlow({ ...store.flow, budgets: readBudgets({ run: { modelRuns: 1 } }) }, { dirty: true });
  const controller = runController(runtime.context);
  controller.start();
  await controller.idle();
  const trace = tracesNamed(fake, 'autonomous-run')[0]!;
  const stop = trace.observations.filter((o) => o.name === 'stop-run');
  assert.equal(stop.length, 1);
  assert.deepEqual([stop[0]!.type, stop[0]!.parent, stop[0]!.metadata], ['event', 'autonomous-run', { outcome: 'budget-stopped', reason: 'run: model runs 1/1' }]);
  assert.equal(trace.end?.outcome, 'budget-stopped');
});

test('a run claims and releases a spec with one trace each, actor run, in the session of its issue', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  const { store, runtime } = workspace({ github, langfuse: fake });
  const { number } = await github.createIssue({ title: 'Ship', body: '', labels: ['spec'] });
  const created = store.createSpec({ title: 'Ship', column: 'build' });
  store.saveSpec({ ...created, issue: number });
  const controller = runController(runtime.context);
  const run = controller.start();
  await controller.idle();
  await settle();
  const steps = fake.traces.filter((t) => t.options.name !== 'autonomous-run').map((t) => [t.options.name, t.options.sessionId, t.options.userId, t.options.metadata.actor, t.options.metadata.run]);
  assert.deepEqual(steps, [
    ['claim-spec', `owner/project#${number}`, 'alice', 'run', run.id],
    ['move-card', `owner/project#${number}`, 'alice', 'run', run.id],
    ['release-spec', `owner/project#${number}`, 'alice', 'run', run.id],
  ]);
});

// ---------------------------------------------------------------------------
// The sync-spec step.

test('the step recorder of a workspace without Langfuse is the no-op: nothing is traced, counted or logged', () => {
  const off = workspace();
  const record = stepRecorder(off.runtime.context);
  assert.equal(record, noopStepRecorder);
  const spec = off.store.createSpec({ title: 'Login' });
  const logged = off.store.activity().length;
  record(spec, 'sync-spec', { outcome: 'done', actor: 'sync', metadata: { changed: 'title' }, log: { agent: 'sync', message: 'synced "Login": title' } });
  assert.equal(off.store.activity().length, logged);
  assert.equal(off.store.getSpec(spec.id)!.traceCount, undefined);
});

test('a sync records one sync-spec trace per spec it pulled or pushed and changed, and none when nothing changed', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  const login = store.createSpec({ title: 'Login', body: 'v1' });
  const pay = store.createSpec({ title: 'Pay', body: 'Card payments.' });
  // A caller without Langfuse passes no recorder: nothing is recorded.
  await syncAll(store, github);
  const record = stepRecorder({ store, github, langfuse: fake });
  const loginIssue = store.getSpec(login.id)!.issue!;
  const payIssue = store.getSpec(pay.id)!.issue!;

  // Login changes on GitHub and is pulled; Pay moves here and is pushed.
  await github.editIssue(loginIssue, { title: 'Login with SSO', body: 'v2' });
  store.saveSpec({ ...store.getSpec(pay.id)!, column: 'build', dirty: true, updatedAt: 'later' });
  await syncAll(store, github, { record });
  await settle();
  const loginId = seedTraceId(`owner/project#${loginIssue}:alice:1`);
  const payId = seedTraceId(`owner/project#${payIssue}:alice:1`);
  assert.equal(fake.traces.length, 2);
  assert.deepEqual(tracesNamed(fake, 'sync-spec').map((t) => t.options), [
    {
      name: 'sync-spec',
      type: 'span',
      traceId: loginId,
      sessionId: `owner/project#${loginIssue}`,
      userId: 'alice',
      tags: ['agent-mut'],
      input: { title: 'Login with SSO', text: 'v2' },
      metadata: { step: 'sync-spec', card: login.id, issue: String(loginIssue), column: login.column, actor: 'sync', changed: 'title,body', outcome: 'done' },
    },
    {
      name: 'sync-spec',
      type: 'span',
      traceId: payId,
      sessionId: `owner/project#${payIssue}`,
      userId: 'alice',
      tags: ['agent-mut'],
      input: { title: 'Pay', text: 'Card payments.' },
      metadata: { step: 'sync-spec', card: pay.id, issue: String(payIssue), column: 'build', actor: 'sync', changed: 'column', outcome: 'done' },
    },
  ]);
  for (const trace of fake.traces) assert.deepEqual(trace.end, { outcome: 'done' });
  assert.deepEqual([store.getSpec(login.id)!.traceCount, store.getSpec(pay.id)!.traceCount], [1, 1]);
  const lines = store.activity().map((entry) => entry.message);
  assert.ok(lines.includes(`synced "Login with SSO": title, body · trace ${loginId}`));
  assert.ok(lines.includes(`synced "Pay": column · trace ${payId}`));

  // A spec pushed for the first time is traced in the session of its new issue.
  const docs = store.createSpec({ title: 'Docs', body: 'Write them.' });
  await syncAll(store, github, { record });
  await settle();
  const docsIssue = store.getSpec(docs.id)!.issue!;
  assert.deepEqual(tracesNamed(fake, 'sync-spec').slice(2).map((t) => [t.options.sessionId, t.options.traceId, t.options.metadata.changed]), [
    [`owner/project#${docsIssue}`, seedTraceId(`owner/project#${docsIssue}:alice:1`), 'title,body,labels,column,state'],
  ]);

  // Synced again, twice, with nothing changed: no trace.
  await syncAll(store, github, { record });
  await syncAll(store, github, { record });
  await settle();
  assert.equal(fake.traces.length, 3);
});

test('a spec the sync fails on is one failed sync-spec trace with level ERROR and the reason, and the sync goes on', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  const spec = store.createSpec({ title: 'Login' });
  await syncAll(store, github);
  store.saveSpec({ ...store.getSpec(spec.id)!, column: 'build', dirty: true, updatedAt: 'later', pendingComments: ['planned'] });
  github.comment = async () => {
    throw new Error('HTTP 502');
  };
  const report = await syncAll(store, github, { record: stepRecorder({ store, github, langfuse: fake }) });
  await settle();
  assert.match(report.notes.join(), /Spec "Login" was not shared: HTTP 502/);
  assert.equal(fake.traces.length, 1);
  const { options, end } = tracesNamed(fake, 'sync-spec')[0]!;
  assert.deepEqual(
    [options.level, options.statusMessage, options.metadata.changed, options.metadata.actor, options.metadata.outcome],
    ['ERROR', 'HTTP 502', 'column', 'sync', 'failed'],
  );
  assert.deepEqual(end, { outcome: 'failed', level: 'ERROR', error: 'HTTP 502' });
  assert.ok(store.activity().some((entry) => entry.message === `could not sync "Login": HTTP 502 · trace ${options.traceId}`));
});

test('under the content mode metadata no title, body, comment or failure reason of a sync reaches Langfuse', async () => {
  const fake = new RecordingLangfuse();
  fake.content = 'metadata';
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  const plan = store.createSpec({ title: 'Secret plan', body: 'hidden body' });
  const launch = store.createSpec({ title: 'Secret launch', body: 'hidden launch' });
  await syncAll(store, github);
  const planIssue = store.getSpec(plan.id)!.issue!;
  await github.editIssue(planIssue, { title: 'Secret plan v2', body: 'hidden body v2' });
  github.remoteComments.push({ number: planIssue, id: 1, author: 'bob', bot: false, body: 'hidden comment', createdAt: '2026-02-01T00:00:01Z', updatedAt: '2026-02-01T00:00:01Z' });
  store.saveSpec({ ...store.getSpec(launch.id)!, column: 'build', dirty: true, updatedAt: 'later' });
  github.editIssue = async () => {
    throw new Error('could not edit "Secret launch"');
  };
  await syncAll(store, github, { record: stepRecorder({ store, github, langfuse: fake }) });
  await settle();
  const traces = tracesNamed(fake, 'sync-spec');
  assert.deepEqual(traces.map((t) => [t.options.metadata.card, t.options.metadata.changed, t.end?.outcome]), [
    [plan.id, 'title,body,comments', 'done'],
    [launch.id, undefined, 'failed'],
  ]);
  for (const trace of traces) assert.deepEqual(contentIn(trace), []);
  assert.deepEqual([traces[1]!.options.statusMessage, traces[1]!.end?.error], [SYNC_FAILED, SYNC_FAILED]);
  assert.doesNotMatch(JSON.stringify(fake.traces), /Secret|hidden/);
  // The real reason stays on this machine, in the activity log.
  assert.ok(store.activity().some((entry) => entry.message.startsWith('could not sync "Secret launch": could not edit "Secret launch" · trace ')));
});

test('a recorder that throws, or a broken client, never fails a sync', async () => {
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  const spec = store.createSpec({ title: 'Login' });
  const report = await syncAll(store, github, {
    record: () => {
      throw new Error('the recorder broke');
    },
  });
  assert.deepEqual(report.notes, []);
  assert.equal(store.getSpec(spec.id)!.dirty, false);

  const fake = new RecordingLangfuse();
  fake.throwing = true;
  store.saveSpec({ ...store.getSpec(spec.id)!, title: 'Login 2', dirty: true, updatedAt: 'later' });
  const again = await syncAll(store, github, { record: stepRecorder({ store, github, langfuse: fake }) });
  await settle();
  assert.deepEqual(again.notes, []);
  assert.equal(github.issues.find((issue) => issue.number === store.getSpec(spec.id)!.issue)!.title, 'Login 2');
});
