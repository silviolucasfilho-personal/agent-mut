import Anthropic from '@anthropic-ai/sdk';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { AnthropicApi } from '../src/agents/anthropic-api.ts';
import type { ApiClient } from '../src/agents/anthropic-api.ts';
import { ClaudeCli, runPi } from '../src/agents/llm.ts';
import { validateChanges } from '../src/core/customize.ts';
import { FIELDS, validateView } from '../src/core/dataview.ts';
import {
  GENERAL_REASON,
  classifyModelError,
  githubUnreachable,
  invalidScreen,
  missingItem,
  modelTimeout,
  modelUnavailable,
  noPermission,
  partialRequest,
  publishFailure,
  refusedRequest,
  reportFailure,
  translateReason,
  unexpectedFailure,
  unreadableAnswer,
} from '../src/core/failures.ts';
import type { Changed, Failure, ModelFailureKind } from '../src/core/failures.ts';
import { screenProblems } from '../src/core/screen-check.ts';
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

/** Every reason the validators give, with its sentence. */
const REASONS: Array<[string, string]> = [
  ['components must be a non-empty array', 'The screen has no parts.'],
  ['every component needs a string `id` and a string `component`', 'A part of the screen lacks a name or a type.'],
  ['invalid id "a-b" (letters, digits and _ only)', 'A part of the screen has a name that is not allowed.'],
  ['duplicate id "s12_row"', 'Two parts of the screen share one name.'],
  ['"s12_row": a view works on a component whose children are {"path": "/specs", "componentId"}', 'Only a list of specs can be filtered or sorted on this screen.'],
  ['"s12_row": unknown component "Chart"', 'The screen uses a kind of part that does not exist.'],
  ['"s12_row": Text requires `text`', 'A part of the screen lacks a setting it needs.'],
  ['"s12_row": Text has no property `color`', 'A part of the screen has a setting it cannot have.'],
  ['"s12_row": variant must be one of h1, body', 'A part of the screen has a value that is not allowed.'],
  ['"root" refers to missing component "s12_row"', 'A part of the screen points to a part that does not exist.'],
  ['one component must have the id "root"', 'The screen has no starting part.'],
  ['too large', 'The screen is too large.'],
  ['"sys_save" uses an id that is reserved for agent-mut\'s controls', "A part of the screen uses a name that is kept for agent-mut's own controls."],
  ['"s12_row" sets `hiddenText`, which only agent-mut sets', 'A part of the screen has a setting that only agent-mut may set.'],
  ['"s12_row" sends the action "spec.move", which a screen may not send', 'A part of the screen does something that a screen is not allowed to do.'],
  ['"s12_row" binds to "/nothing", which is not in the data of the screen', 'A part of the screen shows information that the screen does not have.'],
  ['view must be an object', 'The way to show the list could not be read.'],
  ['view has an unknown part "group"', 'The way to show the list asks for something that is not supported.'],
  ['limit must be a whole number from 0 to 500', 'The limit of a list must be a whole number from 0 to 500.'],
  ['withNeighbors must be true or false', 'The choice to include neighbouring items must be yes or no.'],
  ['sort must be a list of at most 5 fields', 'A list can be sorted by at most 5 values.'],
  ['each sort needs a field', 'Each sort needs a value to sort by.'],
  ['a sort direction must be asc or desc', 'A sort must be either ascending or descending.'],
  ['unknown field "size" (use: title, cost)', 'The list has no value of that name to filter or sort by.'],
  ['a filter must be an object', 'A filter could not be read.'],
  ['the filter is nested deeper than 4', 'The filter has too many levels of conditions.'],
  ['"all" must be a non-empty list of conditions', 'A group of filter conditions is empty or could not be read.'],
  ['"any" must be a non-empty list of conditions', 'A group of filter conditions is empty or could not be read.'],
  ['"not" takes one condition', 'A reversed filter must have exactly one condition.'],
  ['the filter has more than 20 conditions', 'The filter has too many conditions.'],
  ['unknown operator "like" (use: eq, ne)', 'The filter uses a comparison that does not exist.'],
  ['a condition needs a field', 'A filter condition does not say which value to check.'],
  ['"contains" works on text fields, and cost is number', 'Searching for a part of a text works only on text.'],
  ['"gte" works on number and date fields, and title is text', 'Comparing by size works only on numbers and dates.'],
  ['"in" on title needs a list of 1 to 50 text values', 'A filter that matches several values needs a list of suitable values.'],
  ['the value for cost must be a number value', 'A filter compares with a value of the wrong type.'],
  ['the changes must be a list', 'The changes could not be read.'],
  ['there are more than 200 changes', 'There are too many changes at once.'],
  ['change 1: the operation must be one of hide, show, move, set, add, data', 'A change asks for something that is not supported.'],
  ['change 1: target must be a component id', 'A change does not say which part of the screen it is for.'],
  ['change 1: parent must be a component id', 'A change does not say which part of the screen it is for.'],
  ['change 1: the controls "sys_reset" cannot be changed', 'The controls of agent-mut cannot be changed.'],
  ['the file is not valid JSON', 'Its file could not be read.'],
  ['the file holds no screen', 'Its file holds no screen.'],
  ['change 1: index must be a whole number, 0 or more', 'A change does not say a valid position.'],
  ['change 1: a component cannot be moved into itself', 'A part cannot be moved into itself.'],
  ['change 1: props must say what to set', 'A change does not say what to set.'],
  ['change 1: "action" cannot be set (only text, label and style properties)', 'Only texts, labels and style can be set.'],
  ['change 1: "text" must be plain text, a number or true/false, not a binding', 'A new value must be plain text, a number, or yes or no.'],
  ['change 1: the added component "s12_row" must have an id starting with "user_"', 'An added part has a name that is not allowed.'],
  ['change 1: "steps_rows" shows its data through "children"', 'A change to how a list is shown names the wrong part of that list.'],
  ['change 1: "s12_row" cannot show a data view (only the lists and trees)', 'That part of the screen cannot be filtered or sorted.'],
  ['the moves of "s12_row" make a cycle', 'The moves would put parts of the screen inside each other.'],
];

/** Every variant of every constructor, for one outcome. */
function variants(changed: Changed): Failure[] {
  const reasons = [undefined, GENERAL_REASON, ...REASONS.map(([, sentence]) => sentence)];
  return [
    ...reasons.map((reason) => refusedRequest(changed, { reason })),
    refusedRequest(changed, { unknownAction: true }),
    ...[undefined, 'Specs table'].flatMap((name) => reasons.map((reason) => invalidScreen(changed, { name, reason }))),
    ...(['screen', 'flow column', 'preview', 'run'] as const).flatMap((item) => [missingItem(changed, item), missingItem(changed, item, 'Review')]),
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

test('each validator reason is put in plain words', () => {
  for (const [reason, sentence] of REASONS) {
    assert.deepEqual(translateReason(reason), { sentence }, reason);
    assert.doesNotMatch(sentence, RAW);
  }
  assert.deepEqual(translateReason('"s12_row": view: each sort needs a field'), { sentence: 'Each sort needs a value to sort by.' });
  assert.deepEqual(translateReason('change 2: unknown field "size" (use: title)'), { sentence: 'The list has no value of that name to filter or sort by.' });
});

test('the reasons that the validators give now are recognised', () => {
  const reasons = [
    ...validateComponents([]),
    ...validateComponents([1, { id: 'a-b', component: 'Chart' }, { id: 'x', component: 'Text' }, { id: 'x', component: 'Text', text: 't', color: 'red' }, { id: 'c', component: 'Card', child: 'gone' }], { requireRoot: true }),
    ...screenProblems([{ id: 'root', component: 'Text', text: { '@path': '/gone' } }, { id: 'sys_x', component: 'Button', child: 'root', action: { event: { name: 'spec.move' } } }], {}),
    ...validateView({ group: 1, limit: -1, withNeighbors: 1, sort: [{}], filter: { all: [] } }, FIELDS.spec),
    ...validateView({ filter: { field: 'title', op: 'like' } }, FIELDS.spec),
    ...validateView({ filter: { field: 'title', op: 'gt', value: 1 } }, FIELDS.spec),
    ...validateChanges([{ op: 'nope' }, { op: 'move', target: 'a', parent: 'a' }, { op: 'set', target: 'sys_x', props: {} }, { op: 'data', target: 'gone' }]),
  ];
  assert.ok(reasons.length > 15);
  for (const reason of reasons) assert.equal(translateReason(reason).raw, undefined, reason);
});

test('an unrecognised reason gives the general sentence, and itself for the server log', () => {
  assert.deepEqual(translateReason('s12 broke'), { sentence: GENERAL_REASON, raw: 's12 broke' });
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
