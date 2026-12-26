import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessChain, HarnessError, checkAgentSave, classifyFailure, harnessList, readHarness } from '../src/agents/harness.ts';
import type { FailureKind, ProgramLookup } from '../src/agents/harness.ts';
import { ClaudeCli } from '../src/agents/llm.ts';
import type { LlmRequest } from '../src/agents/llm.ts';
import { configOf } from '../src/cli/config.ts';
import { modelUnavailable } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import { parseAgentIssue, renderAgentIssue } from '../src/github/agent-issue.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, anyProgram, tempProject, until, workspace } from './helpers.ts';

const only = (...programs: string[]) => (program: string): boolean => programs.includes(program);
const form = (extra: Record<string, unknown>) => ({ name: 'writer', description: 'Writes.', instructions: 'Write the spec.', ...extra });
const activity = (store: Store): string => store.activity().map((entry) => entry.message).join('\n');

test('a harness is an id or a non-empty list, and both are read as a list', () => {
  assert.deepEqual(readHarness('agy'), ['agy']);
  assert.deepEqual(readHarness(''), ['claude']);
  assert.deepEqual(readHarness(['claude', 'agy', 'claude']), ['claude', 'agy']);
  for (const value of [[], ['claude', ''], [1], 5]) assert.throws(() => readHarness(value), /non-empty list/, JSON.stringify(value));
  assert.deepEqual(harnessList({}), ['claude']);
  assert.deepEqual(harnessList({ fallbacks: ['agy'] }), ['claude', 'agy']);
});

test('agent.save keeps a list or a single id, refuses an empty list, and the list survives a reload', async () => {
  const space = workspace();
  await space.act('agent.save', form({ harness: ['claude', 'agy'] }));
  assert.deepEqual(harnessList(space.store.getAgent('writer')!), ['claude', 'agy']);
  assert.deepEqual(harnessList(new Store(space.store.dir.replace(/[\\/]\.agent-mut$/, '')).getAgent('writer')!), ['claude', 'agy']);
  assert.deepEqual((configOf(space.store, {}).agents as Record<string, { harness?: unknown }>).writer!.harness, ['claude', 'agy']);

  await space.act('agent.save', form({ harness: [] }));
  assert.match(activity(space.store), /non-empty list/);
  assert.deepEqual(harnessList(space.store.getAgent('writer')!), ['claude', 'agy']);

  await space.act('agent.save', form({ harness: 'pi' }));
  assert.equal(space.store.getAgent('writer')!.harness, 'pi');
  assert.equal(space.store.getAgent('writer')!.fallbacks, undefined);
});

test('every entry of a list is checked, and one installed program is enough', () => {
  assert.throws(() => checkAgentSave({ harness: 'claude', fallbacks: ['codex'], tools: [] }, anyProgram), /Codex CLI is not available yet/);
  assert.throws(() => checkAgentSave({ harness: 'claude', fallbacks: ['pi'], tools: ['read'] }, anyProgram), /Pi cannot have tools/);
  assert.doesNotThrow(() => checkAgentSave({ harness: 'claude', fallbacks: ['agy'], tools: ['read'] }, only('agy')));
  assert.throws(() => checkAgentSave({ harness: 'claude', fallbacks: ['agy'], tools: [] }, only()), /Claude Code is not installed.*Google Antigravity is not installed/);
});

test('an agent issue carries the list, and refuses a list with a refused harness', async () => {
  const agent = { name: 'writer', description: 'Writes.', instructions: 'Write.', tools: [], fallbacks: ['agy'], dirty: true };
  const parsed = parseAgentIssue(renderAgentIssue(agent));
  assert.ok(parsed.kind === 'valid');
  assert.deepEqual([parsed.agent.harness, parsed.agent.fallbacks], ['claude', ['agy']]);
  const refused = parseAgentIssue(renderAgentIssue({ ...agent, fallbacks: ['codex'] }));
  assert.ok(refused.kind === 'invalid' && /Codex CLI is not available/.test(refused.reason));

  const github = new FakeGitHub();
  const alice = new Store(tempProject());
  alice.saveAgent(agent);
  await syncAll(alice, github);
  const bob = new Store(tempProject());
  await syncAll(bob, github);
  assert.deepEqual(harnessList(bob.getAgent('writer')!), ['claude', 'agy']);
});

const request: LlmRequest = { system: 'S', prompt: 'P', schema: { type: 'object' } };
const printed = (stdout: string, stderr = '') => async () => ({ code: 1, stdout, stderr });
const missing = async (): Promise<never> => {
  throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
};

test('failures of each harness are classified from what the harness itself reports', async () => {
  const claude = (result: string, isError = true) => printed(JSON.stringify({ is_error: isError, result }));
  const pi = (errorMessage: string) => printed(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage } }));
  const cases: Array<[string | undefined, ReturnType<typeof printed>, FailureKind]> = [
    [undefined, missing, 'not-installed'],
    ['pi', missing, 'not-installed'],
    ['agy', missing, 'not-installed'],
    [undefined, claude('Invalid API key · Please run /login'), 'not-signed-in'],
    [undefined, claude('Credit balance is too low'), 'out-of-credit'],
    [undefined, claude('Claude AI usage limit reached|1760000000'), 'out-of-credit'],
    [undefined, claude('Overloaded'), 'other'],
    // The model's own words, without `is_error`, never count.
    [undefined, claude('The page says you are not logged in.', false), 'other'],
    ['pi', pi('401 Unauthorized'), 'not-signed-in'],
    ['pi', pi('insufficient_quota'), 'out-of-credit'],
    ['pi', pi('model_not_supported'), 'other'],
    ['agy', printed('', 'Error: not logged in'), 'not-signed-in'],
    ['agy', printed(JSON.stringify({ status: 'ERROR', response: 'quota exceeded' })), 'out-of-credit'],
    ['agy', printed(JSON.stringify({ status: 'ERROR', response: 'boom' })), 'other'],
    ['agy', printed(JSON.stringify({ status: 'ERROR', response: 'You are not logged in.' })), 'not-signed-in'],
    // A project's own "not installed", and an answer that only mentions an error, are ordinary failures.
    ['agy', printed(JSON.stringify({ status: 'ERROR', response: 'The dependency left-pad is not installed.' })), 'other'],
    ['agy', printed(JSON.stringify({ status: 'ERROR', response: 'boom' }), 'sh: eslint: command not found'), 'other'],
    ['agy', printed(JSON.stringify({ status: 'ERROR', response: 'I now handle the quota exceeded case.' })), 'other'],
    ['agy', printed(JSON.stringify({ status: 'ERROR', response: `Quota exceeded is handled now. ${'More. '.repeat(40)}` })), 'other'],
    [undefined, claude('left-pad is not installed'), 'other'],
  ];
  for (const [harness, spawn, kind] of cases) {
    await assert.rejects(new ClaudeCli('sonnet', spawn).json({ ...request, harness }), (error) => error instanceof HarnessError && error.kind === kind, `${harness ?? 'claude'} ${kind}`);
  }
  assert.equal(classifyFailure('The check failed at line 401.'), 'other');
});

/** A model whose harness `claude` fails with `error`; the others answer. */
class Failing extends FakeLlm {
  private readonly errors: Record<string, Error>;

  constructor(errors: Record<string, Error>) {
    super();
    this.errors = errors;
  }

  override async json(asked: LlmRequest): Promise<unknown> {
    this.requests.push(asked);
    const error = this.errors[asked.harness ?? 'claude'];
    if (error) throw error;
    return { body: 'Done.', comment: 'ok' };
  }
}

/** Runs an agent with the list claude, agy and the model m1 on a spec, and returns its ledger line. */
async function step(llm: FakeLlm, lookup: ProgramLookup = anyProgram, single = false) {
  const space = workspace({ llm, lookup });
  space.store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write.', tools: [], ...(single ? {} : { fallbacks: ['agy'] }), model: 'm1', dirty: true });
  space.store.setFlow({ ...space.store.flow, columns: space.store.flow.columns.map((c) => (c.id === 'build' ? { ...c, agent: 'writer' } : c)) }, { dirty: true });
  const spec = space.store.createSpec({ title: 'A spec', body: 'Text.' });
  const appended: Array<{ kind: string; harness?: string; model?: string; outcome?: string; reason?: string }> = [];
  const append = space.store.appendStep.bind(space.store);
  space.store.appendStep = (entry) => {
    if (entry.kind === 'step') appended.push(entry as (typeof appended)[number]);
    append(entry);
  };
  await space.act('spec.move', { card: spec.id, column: 'build' });
  await until(() => appended.length > 0);
  return { store: space.store, line: appended[0]! };
}

test('a list runs on agy when claude is not installed, without the model, and the step says so', async (t) => {
  const written = t.mock.method(process.stderr, 'write', () => true);
  const llm = new Failing({});
  const { line, store } = await step(llm, only('agy'));
  assert.deepEqual([llm.requests.length, llm.requests[0]!.harness, llm.requests[0]!.model], [1, 'agy', undefined]);
  assert.deepEqual([line.harness, line.model, line.outcome], ['agy', undefined, 'done']);
  assert.match(activity(store), /Claude Code is not available; trying Google Antigravity/);
  // The text of the harness's error is in the server log only.
  assert.doesNotMatch(activity(store), /was not found on the PATH/);
  assert.match(written.mock.calls.map((call) => String(call.arguments[0])).join(''), /Claude Code is not installed: the `claude` program was not found on the PATH\./);
});

test('a list moves on when a harness is out of credit; only the first entry gets the model', async () => {
  const llm = new Failing({ claude: new HarnessError('Credit balance is too low', 'out-of-credit') });
  const { line } = await step(llm);
  assert.deepEqual(llm.requests.map((r) => [r.harness, r.model]), [[undefined, 'm1'], ['agy', undefined]]);
  assert.deepEqual([line.harness, line.outcome], ['agy', 'done']);
});

test('any other failure does not fall back', async () => {
  const llm = new Failing({ claude: new HarnessError('boom', 'other') });
  const { line } = await step(llm);
  assert.equal(llm.requests.length, 1);
  assert.deepEqual([line.harness, line.model, line.outcome], ['claude', 'm1', 'failed']);
});

test('when no harness of the list can run, the step fails and the server log names each one', async (t) => {
  const written = t.mock.method(process.stderr, 'write', () => true);
  const llm = new Failing({ claude: new HarnessError('not logged in', 'not-signed-in'), agy: new HarnessError('quota exceeded', 'out-of-credit') });
  const { line } = await step(llm);
  assert.equal(line.outcome, 'failed');
  assert.equal(line.reason, modelUnavailable({ outcome: 'nothing' }).text);
  const serverLog = written.mock.calls.map((call) => String(call.arguments[0])).join('');
  assert.match(serverLog, /No harness of the list can run\. Claude Code: not logged in; Google Antigravity: quota exceeded/);
});

test('long errors are shortened, so that the reason of a step keeps every harness name', async () => {
  const chain = new HarnessChain(['claude', 'pi', 'anthropic-api', 'agy'], anyProgram);
  const fails = async (): Promise<never> => {
    throw new HarnessError(`The language model failed: ${'not logged in '.repeat(30)}`, 'not-signed-in');
  };
  await assert.rejects(chain.call(fails), (error: Error) => {
    // What `describeOutcome` keeps: 300 characters, after "<agent> failed: " with a name of up to 40.
    assert.ok(error.message.length <= 300 - 49, String(error.message.length));
    for (const name of ['Claude Code', 'Pi', 'Anthropic API', 'Google Antigravity']) assert.ok(error.message.includes(`${name}: not logged in`), name);
    return true;
  });
});

test('a single harness fails as before', async () => {
  const llm = new Failing({ claude: new HarnessError('not logged in', 'not-signed-in') });
  const { line } = await step(llm, anyProgram, true);
  assert.equal(llm.requests.length, 1);
  assert.deepEqual([line.harness, line.outcome], ['claude', 'failed']);
  assert.equal(line.reason, modelUnavailable({ outcome: 'nothing' }).text);
});
