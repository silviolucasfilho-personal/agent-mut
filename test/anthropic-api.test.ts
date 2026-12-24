import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicApi, MAX_REQUESTS, OPEN_OBJECT_TEXT, STEP_TIMEOUT_MS, apiSchema, describeError, isOpenObject, strictSchema } from '../src/agents/anthropic-api.ts';
import type { ApiClient } from '../src/agents/anthropic-api.ts';
import { createFileTools } from '../src/agents/api-tools.ts';
import { generatedComponents } from '../src/agents/dashboard.ts';
import { HarnessError } from '../src/agents/harness.ts';
import { ClaudeCli } from '../src/agents/llm.ts';
import type { LlmMeta } from '../src/agents/llm.ts';
import { workspace } from './helpers.ts';

// No test here reads ANTHROPIC_API_KEY or builds a real client: the provider only gets this fake one.
const SECRET = 'sk-ant-test-secret';
const BETAS = ['server-side-fallback-2026-07-01'];
const schema = { type: 'object', properties: { body: { type: 'string' } }, required: ['body'], additionalProperties: false };

const message = (over: Record<string, unknown> = {}): never =>
  ({
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: 'claude-reported',
    content: [{ type: 'text', text: '{"body":"done"}' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
    ...over,
  }) as never;

const toolUse = (...calls: Array<{ id: string; name: string; input: unknown }>): never =>
  message({ stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: 't', signature: 's' }, ...calls.map((c) => ({ type: 'tool_use', ...c }))] });

/** Records every request (copied, because the loop keeps adding to its messages) and answers from a queue; a function answer may throw or wait. */
function fakeClient(answers: Array<unknown | (() => Promise<unknown>)>) {
  const calls: Array<{ via: 'create' | 'stream'; body: Record<string, any>; signal?: AbortSignal }> = [];
  const next = async (): Promise<any> => {
    const answer = answers.shift();
    if (typeof answer === 'function') return answer();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const client: ApiClient = {
    beta: {
      messages: {
        create: (body, options) => (calls.push({ via: 'create', body: structuredClone(body), signal: options?.signal }), next()),
        stream: (body, options) => (calls.push({ via: 'stream', body: structuredClone(body), signal: options?.signal }), { finalMessage: () => next() }),
      },
    },
  };
  return { client, calls };
}

const apiError = (Class: { prototype: object }, extra: Record<string, unknown> = {}): Error =>
  Object.assign(Object.create(Class.prototype), { message: `failed with ${SECRET}`, ...extra });

test('json sends the single request of the spec and returns the parsed answer', async () => {
  const { client, calls } = fakeClient([message()]);
  const metas: LlmMeta[] = [];
  const api = new AnthropicApi(client, Anthropic);
  const answer = await api.json({ system: 'S', prompt: 'P', schema, onMeta: (m) => metas.push(m) });
  assert.deepEqual(answer, { body: 'done' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.via, 'create');
  assert.deepEqual(calls[0]!.body, {
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    betas: BETAS,
    fallbacks: 'default',
    system: 'S',
    messages: [{ role: 'user', content: 'P' }],
    output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
  });
  for (const forbidden of ['thinking', 'temperature', 'top_p', 'top_k', 'tool_choice', 'tools']) assert.equal(forbidden in calls[0]!.body, false, forbidden);
  assert.deepEqual(metas, [{ model: 'claude-reported', usage: { input: 10, output: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } }]);
});

test('json: the agent model, the default model and the stop reasons', async () => {
  const one = fakeClient([message(), message()]);
  const api = new AnthropicApi(one.client, Anthropic, 'env-model');
  await api.json({ system: 'S', prompt: 'P', schema });
  await api.json({ system: 'S', prompt: 'P', schema, model: 'own-model' });
  assert.deepEqual(one.calls.map((c) => c.body.model), ['env-model', 'own-model']);

  const fail = (response: unknown) => new AnthropicApi(fakeClient([response]).client, Anthropic).json({ system: 'S', prompt: 'P', schema });
  await assert.rejects(fail(message({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [] })), /The model declined: cyber$/);
  await assert.rejects(fail(message({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"bo' }] })), /max_tokens/);
  await assert.rejects(fail(message({ stop_reason: 'pause_turn' })), /pause_turn/);
  await assert.rejects(fail(message({ content: [{ type: 'text', text: 'not json' }] })), /not valid JSON/);
});

test('describeError gives one sentence per SDK class, most specific first, and never the message of the error', () => {
  const sentences = [
    describeError(apiError(Anthropic.AuthenticationError), Anthropic),
    describeError(apiError(Anthropic.RateLimitError), Anthropic),
    describeError(apiError(Anthropic.BadRequestError), Anthropic),
    describeError(apiError(Anthropic.APIConnectionError), Anthropic),
    describeError(apiError(Anthropic.APIError, { status: 500 }), Anthropic),
    describeError(new Error(`boom ${SECRET}`), Anthropic),
  ];
  assert.equal(new Set(sentences).size, sentences.length);
  assert.match(sentences[0]!, /key/);
  assert.match(sentences[1]!, /rate/);
  assert.match(sentences[2]!, /invalid/);
  assert.match(sentences[3]!, /could not be reached/);
  assert.match(sentences[4]!, /status 500/);
  // A subclass is described by its most specific known parent, not by the general one.
  assert.equal(describeError(apiError(Anthropic.APIConnectionTimeoutError), Anthropic), sentences[3]);
  assert.equal(describeError(apiError(Anthropic.NotFoundError, { status: 404 }), Anthropic), 'The Anthropic API failed with status 404.');
  for (const sentence of sentences) {
    assert.ok(!sentence.includes(SECRET));
    assert.equal(sentence.split(/[.!?]\s/).length, 1);
  }
});

test('an API error fails the step with its sentence, and the key is nowhere in it', async () => {
  const run = (error: Error) => new AnthropicApi(fakeClient([error]).client, Anthropic).json({ system: 'S', prompt: 'P', schema });
  for (const Class of [Anthropic.AuthenticationError, Anthropic.RateLimitError, Anthropic.BadRequestError, Anthropic.APIConnectionError, Anthropic.APIError]) {
    await assert.rejects(run(apiError(Class)), (error: Error) => error.message.startsWith('The Anthropic API') && !error.message.includes(SECRET));
  }
});

test('a missing credit and a refused key are told apart, so that the next harness of a list is tried', async () => {
  const noCredit = 'The Anthropic API refused the request: the credit balance is too low.';
  const paid = apiError(Anthropic.APIError, { status: 402 });
  const said = apiError(Anthropic.BadRequestError, { status: 400, message: 'Your credit balance is too low to access the API.' });
  for (const error of [paid, said]) assert.equal(describeError(error, Anthropic), noCredit);
  for (const [error, kind] of [[paid, 'out-of-credit'], [said, 'out-of-credit'], [apiError(Anthropic.AuthenticationError), 'not-signed-in']] as const) {
    const api = new AnthropicApi(fakeClient([error]).client, Anthropic);
    await assert.rejects(api.json({ system: 'S', prompt: 'P', schema }), (thrown) => thrown instanceof HarnessError && thrown.kind === kind, kind);
  }
});

test('strictSchema adds additionalProperties and required at every level, on a copy', () => {
  const loose = { type: 'object', properties: { a: { type: 'string' }, list: { type: 'array', items: { type: 'object', properties: { b: { type: 'number' } } } }, kind: { enum: ['x', 'y'] } }, required: ['a'] };
  const before = JSON.stringify(loose);
  const strict = strictSchema(loose) as any;
  assert.equal(JSON.stringify(loose), before);
  assert.equal(strict.additionalProperties, false);
  assert.deepEqual(strict.required, ['a', 'list', 'kind']);
  assert.equal(strict.properties.list.items.additionalProperties, false);
  assert.deepEqual(strict.properties.list.items.required, ['b']);
  assert.deepEqual(strict.properties.kind, { enum: ['x', 'y'] });
  assert.deepEqual(strictSchema(schema), schema);
});

// Free-form objects travel as text

const open = {
  type: 'object',
  properties: { reply: { type: 'string' }, components: { type: 'array', items: { type: 'object' } }, extra: { type: 'object', properties: {} }, kept: { type: 'object', properties: { a: { type: 'string' } } } },
  required: ['reply'],
};

test('a free-form object is sent as a string, the answer is decoded back, and a schema without one is sent as before', async () => {
  assert.deepEqual([isOpenObject({ type: 'object' }), isOpenObject({ type: 'object', properties: {} }), isOpenObject({ type: 'object', properties: { a: { type: 'string' } } }), isOpenObject({ type: 'string' })], [true, true, false, false]);
  const text = JSON.stringify({ reply: 'ok', components: [JSON.stringify({ id: 'root', component: 'Text', text: 'Hello' })], extra: '{"x":1}', kept: { a: 'b' } });
  const { client, calls } = fakeClient([message({ content: [{ type: 'text', text }] })]);
  const answer = await new AnthropicApi(client, Anthropic).json({ system: 'S', prompt: 'P', schema: open });
  assert.deepEqual(answer, { reply: 'ok', components: [{ id: 'root', component: 'Text', text: 'Hello' }], extra: { x: 1 }, kept: { a: 'b' } });
  assert.deepEqual(calls[0]!.body.output_config.format.schema, {
    type: 'object',
    properties: {
      reply: { type: 'string' },
      components: { type: 'array', items: OPEN_OBJECT_TEXT },
      extra: OPEN_OBJECT_TEXT,
      kept: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false, required: ['a'] },
    },
    required: ['reply', 'components', 'extra', 'kept'],
    additionalProperties: false,
  });
  // The original schema is not changed, and a schema without free-form objects gives exactly what strictSchema gives.
  assert.deepEqual(open.properties.components.items, { type: 'object' });
  for (const plain of [schema, { type: 'object', properties: { list: { type: 'array', items: { type: 'object', properties: { b: { type: 'number' } } } } } }]) {
    assert.equal(JSON.stringify(apiSchema(plain)), JSON.stringify(strictSchema(plain)));
  }
  // The root object is never replaced.
  assert.deepEqual(apiSchema({ type: 'object' }), strictSchema({ type: 'object' }));
});

test('a free-form object that is not valid JSON, or not an object, fails the call with one sentence naming the field', async () => {
  const run = (components: unknown[]) =>
    new AnthropicApi(fakeClient([message({ content: [{ type: 'text', text: JSON.stringify({ reply: 'ok', components, extra: '{}', kept: { a: '' } }) }] })]).client, Anthropic).json({ system: 'S', prompt: 'P', schema: open });
  await assert.rejects(run(['{}', '{"id":']), (error: Error) => error.message === 'The Anthropic API returned invalid JSON for components[1].');
  await assert.rejects(run(['[1,2]']), /invalid JSON for components\[0\]\.$/);
  // work() decodes the same way.
  const { client } = fakeClient([message({ content: [{ type: 'text', text: JSON.stringify({ reply: 'ok', components: ['{"id":"root"}'], extra: '{}', kept: { a: '' } }) }] })]);
  const result = await new AnthropicApi(client, Anthropic).work({ system: 'S', prompt: 'P', schema: open, cwd: project(), tools: 'read' });
  assert.deepEqual(result.answer, { reply: 'ok', components: [{ id: 'root' }], extra: {}, kept: { a: '' } });
});

test('through the API, the assistant\'s showSurface components reach the screen with their properties', async () => {
  const components = [
    { id: 'root', component: 'Card', child: 'hello' },
    { id: 'hello', component: 'Text', text: 'Hello' },
  ];
  const operation = { op: 'showSurface', components: components.map((c) => JSON.stringify(c)), columns: [], id: '', title: '', body: '', column: '', name: '', description: '', instructions: '', harness: '', model: '' };
  const { client, calls } = fakeClient([message({ content: [{ type: 'text', text: JSON.stringify({ reply: 'Here it is.', operations: [operation] }) }] })]);
  const llm = new ClaudeCli('sonnet', undefined, new AnthropicApi(client, Anthropic));
  const { surfaces, act } = workspace({ llm, apiKeySet: true });
  await act('assistant.prompt', { prompt: 'show a panel with the text Hello' });
  const shown = surfaces.snapshot().flatMap((m) => ('createSurface' in m && m.createSurface.surfaceId.startsWith('gen_') ? [generatedComponents(m.createSurface.components ?? [])] : []));
  assert.deepEqual(shown, [components]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.body.output_config.format.schema.properties.operations.items.properties.components, { type: 'array', items: OPEN_OBJECT_TEXT });
  assert.equal((surfaces.data('app') as { status: string }).status, 'Here it is.');
});

/** An assistant workspace on the API through the fake client; `answer` queues one operation with every other field empty, as the API sends it. */
function assistantOnApi() {
  const blank = { op: '', columns: [], id: '', title: '', body: '', column: '', name: '', description: '', instructions: '', components: [], harness: '', model: '' };
  const answers: unknown[] = [];
  const { client, calls } = fakeClient(answers);
  const llm = new ClaudeCli('sonnet', undefined, new AnthropicApi(client, Anthropic));
  const space = workspace({ llm, apiKeySet: true });
  const answer = (operation: Record<string, unknown>): void => {
    answers.push(message({ content: [{ type: 'text', text: JSON.stringify({ reply: 'ok', operations: [{ ...blank, ...operation }] }) }] }));
  };
  const status = (): string => (space.surfaces.data('app') as { status: string }).status;
  return { ...space, calls, answer, status };
}

test('through the API, an empty body or column in updateSpec changes nothing, and a body changes the body', async () => {
  const { store, calls, answer, status, act } = assistantOnApi();
  const spec = store.createSpec({ title: 'Login', body: 'The body.', column: 'review' });
  const fields = () => {
    const s = store.getSpec(spec.id)!;
    return [s.title, s.body, s.column];
  };
  // Only the title changes: the body stays and the card does not move.
  answer({ op: 'updateSpec', id: spec.id, title: 'Login page' });
  await act('assistant.prompt', { prompt: 'rename the login spec' });
  assert.equal(status(), 'ok');
  assert.deepEqual(fields(), ['Login page', 'The body.', 'review']);
  // A body changes it; the empty title and column keep the title and the column.
  answer({ op: 'updateSpec', id: spec.id, body: 'The new body.' });
  await act('assistant.prompt', { prompt: 'rewrite the login spec' });
  assert.equal(status(), 'ok');
  assert.deepEqual(fields(), ['Login page', 'The new body.', 'review']);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.via === 'create'));
});

test('through the API, a createSpec with an empty column lands in the first column', async () => {
  const { store, calls, answer, status, act } = assistantOnApi();
  answer({ op: 'createSpec', title: 'Signup', body: 'Sign up with email.' });
  await act('assistant.prompt', { prompt: 'add a signup spec' });
  assert.equal(status(), 'ok');
  const created = store.specs().find((s) => s.title === 'Signup')!;
  assert.deepEqual([created.body, created.column], ['Sign up with email.', store.flow.columns[0]!.id]);
  assert.equal(calls.length, 1);
});

// work()

function project() {
  const cwd = mkdtempSync(join(tmpdir(), 'agent-mut-api-'));
  writeFileSync(join(cwd, 'a.txt'), 'hello\n');
  return cwd;
}

test('work: a loop of requests with exact shapes, tool results in one user message, refusals in denied, summed usage once', async () => {
  const cwd = project();
  const first = toolUse({ id: 't1', name: 'read_file', input: { path: 'a.txt', offset: 1, limit: 10 } }, { id: 't2', name: 'read_file', input: { path: '../x', offset: 1, limit: 10 } });
  const { client, calls } = fakeClient([first, toolUse({ id: 't3', name: 'list_files', input: { pattern: '*.txt' } }), message()]);
  const metas: LlmMeta[] = [];
  const result = await new AnthropicApi(client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'read', onMeta: (m) => metas.push(m) });

  assert.deepEqual(result, { answer: { body: 'done' }, denied: ['read_file ../x'] });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.via === 'stream'));
  assert.deepEqual(calls[0]!.body, {
    model: 'claude-opus-5-5',
    max_tokens: 64000,
    betas: BETAS,
    fallbacks: 'default',
    cache_control: { type: 'ephemeral' },
    system: 'S',
    tools: createFileTools(cwd, 'read').tools,
    output_config: { effort: 'high', format: { type: 'json_schema', schema } },
    messages: [{ role: 'user', content: 'P' }],
  });
  // The assistant message is the response content unchanged, thinking block included; both results are in one user message.
  const second = calls[1]!.body.messages;
  assert.equal(second.length, 3);
  assert.deepEqual(second[1], { role: 'assistant', content: (first as any).content });
  assert.equal(second[2].role, 'user');
  assert.deepEqual(second[2].content.map((r: any) => [r.type, r.tool_use_id, r.is_error ?? false]), [['tool_result', 't1', false], ['tool_result', 't2', true]]);
  assert.match(second[2].content[0].content, /hello/);
  assert.equal(calls[2]!.body.messages.length, 5);
  // Usage of the three requests, reported once, with the model the API reports and no cost.
  assert.deepEqual(metas, [{ model: 'claude-reported', usage: { input: 30, output: 15, cache_read_input_tokens: 9, cache_creation_input_tokens: 6 } }]);
  assert.equal('cost' in metas[0]!, false);
});

test('work: reports each request and each tool call with the tool and its path or pattern, never content or model text', async () => {
  const cwd = project();
  const { client } = fakeClient([
    toolUse({ id: 't1', name: 'write_file', input: { path: 'new.txt', content: 'FILE CONTENT' } }),
    toolUse({ id: 't2', name: 'list_files', input: { pattern: '*.txt' } }, { id: 't3', name: 'search_files', input: { text: 'SEARCHED', glob: '**' } }),
    message({ content: [{ type: 'text', text: '{"body":"MODEL TEXT"}' }] }),
  ]);
  const details: string[] = [];
  const result = await new AnthropicApi(client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'edit', onProgress: (detail) => details.push(detail) });
  assert.deepEqual(result.answer, { body: 'MODEL TEXT' });
  assert.deepEqual(details, ['request 1', 'request 1 · write_file new.txt', 'request 2', 'request 2 · list_files *.txt', 'request 2 · search_files', 'request 3']);
  assert.doesNotMatch(details.join('\n'), /FILE CONTENT|SEARCHED|MODEL TEXT/);
});

test('work: with read the writing tools are not in the request, and a writing call the model makes anyway is refused', async () => {
  const cwd = project();
  const { client, calls } = fakeClient([toolUse({ id: 't1', name: 'write_file', input: { path: 'new.txt', content: 'x' } }), message()]);
  const result = await new AnthropicApi(client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'read' });
  assert.deepEqual(calls[0]!.body.tools.map((t: any) => t.name), ['read_file', 'list_files', 'search_files']);
  assert.deepEqual(result.denied, ['write_file new.txt']);
  assert.equal(calls[1]!.body.messages[2].content[0].is_error, true);
  assert.equal(existsSync(join(cwd, 'new.txt')), false);

  const edit = fakeClient([message()]);
  await new AnthropicApi(edit.client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'edit' });
  assert.deepEqual(edit.calls[0]!.body.tools.map((t: any) => t.name), ['read_file', 'list_files', 'search_files', 'write_file', 'edit_file']);
});

test('work: stop reasons fail the step, and the usage so far is still reported', async () => {
  const cwd = project();
  const run = (response: unknown, metas: LlmMeta[] = []) => new AnthropicApi(fakeClient([response]).client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'read', onMeta: (m) => metas.push(m) });
  const metas: LlmMeta[] = [];
  await assert.rejects(run(message({ stop_reason: 'refusal', stop_details: { category: 'bio' } }), metas), /The model declined: bio/);
  assert.equal(metas.length, 1);
  await assert.rejects(run(message({ stop_reason: 'max_tokens' })), /max_tokens/);
  await assert.rejects(run(message({ stop_reason: 'pause_turn' })), /pause_turn/);
  await assert.rejects(run(message({ stop_reason: 'tool_use', content: [] })), /no call/);
  await assert.rejects(run(apiError(Anthropic.RateLimitError)), /limiting the rate/);
});

test('work: stops at 200 requests', async () => {
  const cwd = project();
  const answers = Array.from({ length: MAX_REQUESTS + 5 }, (_, i) => toolUse({ id: `t${i}`, name: 'list_files', input: { pattern: '*' } }));
  const { client, calls } = fakeClient(answers);
  await assert.rejects(new AnthropicApi(client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'read' }), /all 200 requests/);
  assert.equal(calls.length, MAX_REQUESTS);
});

test('work: stops on the signal of the request, also while a request waits', async () => {
  const cwd = project();
  const stop = new AbortController();
  const waiting = fakeClient([() => new Promise(() => {})]);
  const running = new AnthropicApi(waiting.client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'read', signal: stop.signal });
  await new Promise((resolve) => setImmediate(resolve));
  stop.abort();
  await assert.rejects(running, /The step was stopped/);
  assert.equal(waiting.calls[0]!.signal?.aborted, true);

  const before = new AbortController();
  before.abort();
  const never = fakeClient([message()]);
  await assert.rejects(new AnthropicApi(never.client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'read', signal: before.signal }), /stopped/);
  assert.equal(never.calls.length, 0);
});

test('work: stops after 30 minutes', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const cwd = project();
    const waiting = fakeClient([() => new Promise(() => {})]);
    const running = new AnthropicApi(waiting.client, Anthropic).work({ system: 'S', prompt: 'P', schema, cwd, tools: 'read' });
    const outcome = assert.rejects(running, /longer than 30 minutes/);
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(STEP_TIMEOUT_MS);
    await outcome;
  } finally {
    mock.timers.reset();
  }
});
