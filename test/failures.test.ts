import Anthropic from '@anthropic-ai/sdk';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AnthropicApi } from '../src/agents/anthropic-api.ts';
import type { ApiClient } from '../src/agents/anthropic-api.ts';
import { ClaudeCli, runPi } from '../src/agents/llm.ts';
import {
  classifyModelError,
  githubUnreachable,
  missingItem,
  modelTimeout,
  modelUnavailable,
  noPermission,
  partialRequest,
  publishFailure,
  refusedRequest,
  reportFailure,
  unexpectedFailure,
  unreadableAnswer,
} from '../src/core/failures.ts';
import type { Changed, Failure, ModelFailureKind } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import { publishProblem } from '../src/github/failure.ts';
import { ghError } from '../src/github/gh.ts';
import { tempProject } from './helpers.ts';

test('a failed publish is told apart as refused or not reachable, with a cause of a push only when it is sure', () => {
  const rejected = (reason: string): Error => new Error(`git push failed: To github.com:o/r.git\n ! [rejected]        a -> a (${reason})\nerror: failed to push some refs`);
  const push = (printed: string) => publishProblem(new Error(`git push failed: ${printed}`), 'push');
  for (const reason of ['fetch first', 'non-fast-forward']) {
    assert.deepEqual(publishProblem(rejected(reason), 'push'), { refused: true, cause: 'behind' });
  }
  assert.deepEqual(push("remote: Permission to o/r.git denied to someone.\nfatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403"), { refused: true, cause: 'no permission' });
  assert.deepEqual(push('! [remote rejected] a -> a (refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)'), { refused: true, cause: 'protected path' });
  assert.deepEqual(push('remote: error: GH013: Repository rule violations found for refs/heads/a.\nremote: - File path is restricted'), { refused: true, cause: 'protected path' });
  // A rejection that matches no cause is still a refusal.
  assert.deepEqual(push('! [remote rejected] a -> a (pre-receive hook declined)'), { refused: true });
  assert.deepEqual(push("fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com"), { refused: false });
  assert.deepEqual(push('something new'), { refused: false });
  assert.deepEqual(publishProblem(ghError('gh pr create', 'HTTP 422: Validation Failed', 1), 'pull request'), { refused: true });
  assert.deepEqual(publishProblem(ghError('gh pr create', 'error connecting to api.github.com', 1), 'pull request'), { refused: false });
});

test('the message of a failed publish names the stage, what is kept, and the server log when no cause is known', () => {
  for (const stage of ['push', 'pull request'] as const) {
    for (const refused of [true, false]) {
      const { what, why, changed, next, text } = publishFailure(stage, { refused });
      assert.equal(text, [what, why, changed, next].join(' '));
      assert.match(what, stage === 'push' ? /push of the branch/ : /open(ed)? the pull request|pull request could not be opened/);
      assert.match(changed, stage === 'push' ? /kept on the local branch/ : /branch is on GitHub and the pull request is not/);
      assert.match(next, /server log/);
    }
    assert.notEqual(publishFailure(stage, { refused: true }).text, publishFailure(stage, { refused: false }).text);
  }
  assert.match(publishFailure('push', { refused: true, cause: 'behind' }).why, /commits that the local branch lacks/);
  assert.match(publishFailure('push', { refused: true, cause: 'protected path' }).why, /protected path/);
  assert.match(publishFailure('push', { refused: true, cause: 'no permission' }).why, /no permission to push/);
});

const NOTHING: Changed = { outcome: 'nothing' };
const OUTCOMES: Changed[] = [NOTHING, { outcome: 'applied' }, { outcome: 'partial', leftOut: 1 }, { outcome: 'partial', leftOut: 3 }, { outcome: 'unknown' }];
/** Every outcome the four-part test builds its messages with. */
const ALL_OUTCOMES: Changed[] = [...OUTCOMES, { outcome: 'proposed', leftOut: 2 }];

/** No signal name, milliseconds or internal id. */
const RAW = /SIG[A-Z]+|\d\s*ms\b|millisecond|\b[cdp]-[0-9a-z]{2,}|\bs\d+\b|\brun-\d|_/;

/** Every variant of every constructor, for one outcome. */
function variants(changed: Changed): Failure[] {
  return [
    ...[undefined, 'Pick a period: day, week.'].map((reason) => refusedRequest(changed, { reason })),
    refusedRequest(changed, { unknownAction: true }),
    ...(['agent', 'spec', 'flow column', 'run'] as const).flatMap((item) => [missingItem(changed, item), missingItem(changed, item, 'Review')]),
    modelTimeout(changed, 300_000),
    modelTimeout(changed, 30_000),
    modelTimeout(changed),
    modelUnavailable(changed),
    unreadableAnswer(changed),
    noPermission(changed),
    githubUnreachable(changed),
    unexpectedFailure(changed),
    unexpectedFailure(changed, { cause: 'lost connection' }),
  ];
}

test('a message has its four parts apart, and as one text in their order', () => {
  const message = unreadableAnswer(NOTHING);
  assert.deepEqual(message, {
    what: 'The model gave no usable answer.',
    why: 'Its answer was empty or could not be read.',
    changed: 'Nothing was changed.',
    next: 'Try again, or ask in other words.',
    text: 'The model gave no usable answer. Its answer was empty or could not be read. Nothing was changed. Try again, or ask in other words.',
  });
});

test('each outcome has its own sentence, and a partial one says how many changes were left out', () => {
  assert.deepEqual(OUTCOMES.map((changed) => noPermission(changed).changed), [
    'Nothing was changed.',
    'The changes were made.',
    'Some changes were made and 1 change was left out.',
    'Some changes were made and 3 changes were left out.',
    'It is not known whether anything changed.',
  ]);
  assert.equal(partialRequest({ outcome: 'proposed', leftOut: 1 }, 'Why.').changed, 'The other changes are proposed and wait for Apply, and 1 change was left out.');
});

test('a timeout says its limit in minutes or seconds', () => {
  const why = (ms?: number): string => modelTimeout(NOTHING, ms).why;
  assert.equal(why(300_000), 'The request took longer than 5 minutes.');
  assert.equal(why(60_000), 'The request took longer than 1 minute.');
  assert.equal(why(30_000), 'The request took longer than 30 seconds.');
  assert.equal(why(90_000), 'The request took longer than 90 seconds.');
  assert.equal(why(10), 'The request took longer than 1 second.');
  assert.equal(why(), 'The request took too long.');
});

test('every message has four full sentences without a signal name, milliseconds or an internal id', () => {
  for (const message of ALL_OUTCOMES.flatMap(variants)) {
    for (const part of [message.what, message.why, message.changed, message.next]) assert.match(part, /^[A-Z].*\.$/, message.text);
    assert.doesNotMatch(message.text, RAW);
    assert.equal(message.text, `${message.what} ${message.why} ${message.changed} ${message.next}`);
  }
});

// The errors are thrown by the real code of each harness, with fakes for the programs and the client.
const request = { system: 'S', prompt: 'P', schema: { type: 'object' } };

async function thrown(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (error) {
    return error;
  }
  assert.fail('the call did not fail');
}

const exits = (stdout: string, stderr = '') => async () => ({ code: 1, stdout, stderr });
const rejects = (message: string, code?: string) => async (): Promise<never> => {
  throw Object.assign(new Error(message), code ? { code } : {});
};

const cli = (spawn: ReturnType<typeof exits> | ReturnType<typeof rejects>) => thrown(new ClaudeCli('sonnet', spawn).json(request));
const pi = (spawn: ReturnType<typeof exits> | ReturnType<typeof rejects>) => thrown(runPi(request, spawn));
const piSays = (text: string, more: Record<string, unknown> = {}) => exits(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], ...more } }));

function api(create: () => Promise<unknown>): Promise<unknown> {
  const client = { beta: { messages: { create, stream: () => ({ finalMessage: create }) } } } as unknown as ApiClient;
  return thrown(new AnthropicApi(client, Anthropic).json(request));
}
const apiFails = (Class: { prototype: object }, more: Record<string, unknown> = {}) =>
  api(async () => {
    throw Object.assign(Object.create(Class.prototype), { message: 'raw', ...more });
  });
const apiAnswers = (stop_reason: string, text: string) => api(async () => ({ stop_reason, content: [{ type: 'text', text }] }));

test('the errors of the Claude CLI, the API and Pi are classified', async () => {
  const samples: Array<[ModelFailureKind, Promise<unknown> | Error]> = [
    ['model-timeout', cli(rejects('claude was stopped (SIGTERM) after 300000 ms'))],
    ['model-timeout', pi(rejects('pi was stopped (SIGTERM) after 300000 ms'))],
    ['model-timeout', new Error('The step took longer than 30 minutes and was stopped.')],
    ['model-unavailable', cli(rejects('spawn claude ENOENT', 'ENOENT'))],
    ['model-unavailable', cli(exits(JSON.stringify({ is_error: true, result: 'API Error: 500 Internal server error' })))],
    ['model-unavailable', cli(exits(JSON.stringify({ is_error: true, result: 'Invalid API key · Please run /login' })))],
    ['model-unavailable', pi(rejects('spawn pi ENOENT', 'ENOENT'))],
    ['model-unavailable', pi(piSays('', { stopReason: 'error', errorMessage: 'model_not_supported' }))],
    ['model-unavailable', pi(piSays('', { stopReason: 'error', errorMessage: '401 unauthorized' }))],
    ['model-unavailable', apiFails(Anthropic.APIConnectionError)],
    ['model-unavailable', apiFails(Anthropic.APIError, { status: 500 })],
    ['model-unavailable', apiFails(Anthropic.AuthenticationError)],
    ['unreadable-answer', cli(exits('not json'))],
    ['unreadable-answer', cli(exits(JSON.stringify({ result: '' })))],
    ['unreadable-answer', cli(exits(JSON.stringify({})))],
    ['unreadable-answer', pi(piSays('just words'))],
    ['unreadable-answer', pi(piSays('```json\n{oops\n```'))],
    ['unreadable-answer', pi(exits(''))],
    ['unreadable-answer', apiAnswers('end_turn', 'not json')],
    ['unreadable-answer', apiAnswers('end_turn', '')],
    ['unreadable-answer', apiAnswers('max_tokens', '{"bo')],
    ['unreadable-answer', new Error('The model gave no reply.')],
  ];
  for (const [kind, sample] of samples) {
    const error = await sample;
    assert.equal(classifyModelError(error), kind, (error as Error).message);
  }
});

test('a prose answer of the Claude CLI is an unreadable answer', async () => {
  const error = await cli(exits(JSON.stringify({ result: 'Here is what I would change.' })));
  assert.equal(classifyModelError(error), 'unreadable-answer');
});

test('a failed request of the Claude CLI without a result is a failed request', async () => {
  for (const output of [{ is_error: true }, { is_error: true, result: '' }]) {
    assert.equal(classifyModelError(await cli(exits(JSON.stringify(output)))), 'model-unavailable', JSON.stringify(output));
  }
});

test('a request timeout of the API is a model timeout', async () => {
  assert.equal(classifyModelError(await apiFails(Anthropic.APIConnectionTimeoutError)), 'model-timeout');
});

test('an unrecognised error is an unexpected failure', () => {
  assert.equal(classifyModelError(new Error('boom')), 'unexpected');
  assert.equal(classifyModelError('boom'), 'unexpected');
  assert.equal(classifyModelError(undefined), 'unexpected');
});

test('the message of a classified error holds no signal name, milliseconds or internal id of it', () => {
  const build: Record<ModelFailureKind, (changed: Changed) => Failure> = {
    'model-timeout': (changed) => modelTimeout(changed, 300_000),
    'model-unavailable': modelUnavailable,
    'unreadable-answer': unreadableAnswer,
    unexpected: unexpectedFailure,
  };
  for (const message of [
    'claude was stopped (SIGKILL) after 300000 ms',
    'The language model failed: run-7 of s12 (claim c-ab12) got SIGTERM after 5000 ms',
    'The language model gave no readable answer: s12 SIGTERM 5000 ms',
    'step s12 of run-7 ended with SIGTERM after 5000 ms',
  ]) {
    assert.doesNotMatch(build[classifyModelError(new Error(message))](NOTHING).text, RAW);
  }
});

test('reporting writes the public text to the Activity log and the raw detail to the server log only', () => {
  const store = new Store(tempProject());
  const lines: string[] = [];
  const message = modelUnavailable(NOTHING);
  reportFailure(store, 'chat', message, new Error('raw s12 SIGTERM'), (line) => lines.push(line));
  const log = readFileSync(join(store.dir, 'activity.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(log.map((entry) => [entry.agent, entry.message]), [['chat', message.text]]);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /raw s12 SIGTERM/);
  assert.doesNotMatch(JSON.stringify(log), /raw s12/);
});
