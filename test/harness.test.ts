import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { HARNESSES, checkAgentSave, ensureInstalled, harnessById } from '../src/agents/harness.ts';
import { Dashboard } from '../src/agents/dashboard.ts';
import { ClaudeCli, parsePiOutput, piArgs, runPi } from '../src/agents/llm.ts';
import { Surfaces } from '../src/a2ui/surfaces.ts';
import { Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, anyProgram, tempProject, workspace } from './helpers.ts';

const only = (...programs: string[]) => (program: string): boolean => programs.includes(program);

test('five harnesses are known but not offered, each with the reason', () => {
  assert.deepEqual(HARNESSES.filter((h) => !h.unavailable).map((h) => h.id), ['claude', 'pi', 'anthropic-api', 'agy']);
  assert.deepEqual(HARNESSES.filter((h) => h.kind === 'api').map((h) => h.id), ['anthropic-api']);
  assert.deepEqual(HARNESSES.filter((h) => h.unavailable).map((h) => h.id), ['codex', 'opencode', 'grok', 'muse', 'cursor-agent']);
  assert.match(harnessById('codex')!.unavailable!, /tools cannot be switched off/);
});

test('the install check names the harness when its program is missing', () => {
  assert.doesNotThrow(() => ensureInstalled('claude', only('claude')));
  assert.throws(() => ensureInstalled('claude', only('pi')), /Claude Code is not installed/);
  assert.throws(() => ensureInstalled('pi', only('claude')), /Pi is not installed/);
});

test('saving checks the harness, the tools and the program, in that order', () => {
  assert.doesNotThrow(() => checkAgentSave({ tools: [] }, only('claude')));
  assert.doesNotThrow(() => checkAgentSave({ harness: 'claude', tools: ['read'] }, only('claude')));
  assert.doesNotThrow(() => checkAgentSave({ harness: 'pi', tools: [] }, only('pi')));
  assert.throws(() => checkAgentSave({ harness: 'pi', tools: [] }, only('claude')), /Pi is not installed/);
  assert.throws(() => checkAgentSave({ harness: 'codex', tools: [] }, anyProgram), /Codex CLI is not available yet: its tools cannot be switched off/);
  assert.throws(() => checkAgentSave({ harness: 'pi', tools: ['read'] }, anyProgram), /tools are only for Claude Code, Google Antigravity and Anthropic API/);
  // The API has no program on the PATH, and its agents may have tools.
  assert.doesNotThrow(() => checkAgentSave({ harness: 'anthropic-api', tools: ['read', 'edit', 'run', 'publish', 'review', 'merge'] }, only()));
  assert.throws(() => checkAgentSave({ harness: 'nope', tools: [] }, anyProgram), /Unknown harness/);
});

test('an agent on Google Antigravity may read and edit, but not read traces', () => {
  assert.doesNotThrow(() => checkAgentSave({ harness: 'agy', tools: [] }, only('agy')));
  assert.doesNotThrow(() => checkAgentSave({ harness: 'agy', tools: ['read'] }, only('agy')));
  assert.doesNotThrow(() => checkAgentSave({ harness: 'agy', tools: ['read', 'edit'] }, only('agy')));
  assert.throws(() => checkAgentSave({ harness: 'agy', tools: ['read', 'traces'] }, anyProgram), /Google Antigravity cannot have the traces tool: its help shows no per-call MCP option, and whether --settings can give one was not determined\./);
  assert.throws(() => checkAgentSave({ harness: 'agy', tools: ['read'] }, only('claude')), /Google Antigravity is not installed/);
});

const form = (extra: Record<string, unknown>) => ({ name: 'writer', description: 'Writes.', instructions: 'Write the spec.', ...extra });
const failures = (space: ReturnType<typeof workspace>): string => space.store.activity().map((e) => e.message).join('\n');

test('the Agents form saves Claude Code and Pi agents, refuses the rest, and looks the program up once per save', async () => {
  const lookups: string[] = [];
  const space = workspace({ lookup: (program) => (lookups.push(program), true) });
  await space.act('agent.save', form({ harness: ['pi'], model: ' some-model ', tools: [] }));
  assert.deepEqual(lookups, ['pi']);
  assert.equal(space.store.getAgent('writer')!.harness, 'pi');
  assert.equal(space.store.getAgent('writer')!.model, 'some-model');

  await space.act('agent.save', form({ harness: ['claude'], model: '', tools: ['read'] }));
  assert.deepEqual(lookups, ['pi', 'claude']);
  assert.equal(space.store.getAgent('writer')!.harness, undefined);
  assert.equal(space.store.getAgent('writer')!.model, undefined);
  assert.deepEqual(space.store.getAgent('writer')!.tools, ['read']);

  await space.act('agent.save', form({ harness: ['pi'], tools: ['read'] }));
  assert.match(failures(space), /Pi cannot have tools: tools are only for Claude Code, Google Antigravity and Anthropic API/);
  assert.equal(space.store.getAgent('writer')!.harness, undefined);

  await space.act('agent.save', form({ harness: ['anthropic-api'], tools: ['read', 'edit'] }));
  assert.equal(space.store.getAgent('writer')!.harness, 'anthropic-api');
  assert.deepEqual(space.store.getAgent('writer')!.tools, ['read', 'edit']);
  assert.deepEqual(lookups, ['pi', 'claude'], 'the API has no program to look up');

  await space.act('agent.save', form({ harness: ['cursor-agent'], tools: [] }));
  assert.match(failures(space), /Cursor CLI is not available yet: its tools cannot be switched off/);
});

test('an agent is refused on save when its program is not installed, Claude Code included', async () => {
  const space = workspace({ lookup: only('pi') });
  await space.act('agent.save', form({ harness: ['claude'] }));
  assert.equal(space.store.getAgent('writer'), undefined);
  assert.match(failures(space), /Claude Code is not installed/);
  await space.act('agent.save', form({ harness: ['pi'] }));
  assert.ok(space.store.getAgent('writer'));
});

test('the check also runs once at the start of a run, and the request carries the harness and model of a Pi agent only', async () => {
  const lookups: string[] = [];
  const llm = new FakeLlm([{ body: 'Done.', comment: 'ok' }, { body: 'Again.', comment: 'ok' }]);
  const space = workspace({ llm, lookup: (program) => (lookups.push(program), true) });
  space.store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write.', tools: [], dirty: true });
  space.store.setFlow({ ...space.store.flow, columns: space.store.flow.columns.map((c) => (c.id === 'build' ? { ...c, agent: 'writer' } : c)) }, { dirty: true });
  const spec = space.store.createSpec({ title: 'A spec', body: 'Text.' });
  const wait = () => new Promise((r) => setTimeout(r, 150));
  await space.act('spec.move', { card: spec.id, column: 'build' });
  await wait();
  assert.deepEqual(lookups, ['claude']);
  // A Claude Code agent behaves as before: nothing extra in the request.
  assert.equal('harness' in llm.requests[0]!, false);
  assert.equal('model' in llm.requests[0]!, false);

  space.store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write.', tools: [], harness: 'pi', model: 'm1', dirty: true });
  const second = space.store.createSpec({ title: 'Another spec', body: 'Text.' });
  await space.act('spec.move', { card: second.id, column: 'build' });
  await wait();
  assert.equal(lookups.length, 2);
  assert.equal(lookups[1], 'pi');
  assert.equal(llm.requests[1]!.harness, 'pi');
  assert.equal(llm.requests[1]!.model, 'm1');
});

test('a run whose harness program is missing fails with the model-unavailable message, which points to doctor', async () => {
  const space = workspace({ llm: new FakeLlm(), lookup: only() });
  space.store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write.', tools: [], harness: 'pi', dirty: true });
  space.store.setFlow({ ...space.store.flow, columns: space.store.flow.columns.map((c) => (c.id === 'build' ? { ...c, agent: 'writer' } : c)) }, { dirty: true });
  const spec = space.store.createSpec({ title: 'A spec', body: 'Text.' });
  await space.act('spec.move', { card: spec.id, column: 'build' });
  await new Promise((r) => setTimeout(r, 150));
  // The standard has one wording for a model that cannot be used; which program is missing is in the server log and in `agent-mut doctor`.
  assert.match(failures(space), /failed on "A spec": The model request failed\. The model was not available or did not accept the request\. Nothing was changed\. Run agent-mut doctor /);
});

// Sync

const agentIssue = (github: FakeGitHub, definition: Record<string, unknown>): void => {
  const body = '```json\n' + JSON.stringify({ name: 'writer', description: 'Writes.', instructions: 'Write the spec.', ...definition }) + '\n```';
  github.issues.push({ number: 1, title: 'agent: writer', body, labels: ['agent-mut:agent'], state: 'open', updatedAt: '2026-01-01T00:00:00Z', url: '', assignees: [] });
};

test('the harness and model travel through the agent issue', async () => {
  const github = new FakeGitHub();
  const alice = new Store(tempProject());
  alice.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write the spec.', tools: [], harness: 'pi', model: 'm1', dirty: true });
  await syncAll(alice, github);
  const issue = github.issues.find((i) => i.labels.includes('agent-mut:agent') && i.body.includes('"id": "writer"'));
  assert.ok(issue);
  assert.match(issue.body, /"harness": "pi"/);
  assert.match(issue.body, /"model": "m1"/);
  const bob = new Store(tempProject());
  await syncAll(bob, github);
  assert.equal(bob.getAgent('writer')!.harness, 'pi');
  assert.equal(bob.getAgent('writer')!.model, 'm1');
});

test('an unknown harness id from an issue is ignored with a note, and the local harness stays', async () => {
  const github = new FakeGitHub();
  agentIssue(github, { harness: 'mystery' });
  const store = new Store(tempProject());
  store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Old.', tools: [], harness: 'pi', dirty: false });
  const report = await syncAll(store, github);
  assert.match(report.notes.join(), /unknown harness/);
  assert.equal(store.getAgent('writer')!.harness, 'pi');
  assert.equal(store.getAgent('writer')!.instructions, 'Write the spec.');
});

test('an unavailable harness from an issue keeps the local one, with a note in the activity log', async () => {
  const github = new FakeGitHub();
  agentIssue(github, { harness: 'codex' });
  const store = new Store(tempProject());
  await syncAll(store, github);
  assert.equal(store.getAgent('writer')!.harness, undefined);
  assert.match(store.activity().map((e) => e.message).join('\n'), /Codex CLI, which is not available yet/);
});

test('an agent that arrives on Pi has its tools dropped', async () => {
  const github = new FakeGitHub();
  agentIssue(github, { harness: 'pi' });
  const store = new Store(tempProject());
  store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write the spec.', tools: ['read', 'edit'], dirty: false });
  const report = await syncAll(store, github);
  assert.equal(store.getAgent('writer')!.harness, 'pi');
  assert.deepEqual(store.getAgent('writer')!.tools, []);
  assert.match(report.notes.join(), /no tools/);
});

test('an agent that arrives on the Anthropic API keeps its tools', async () => {
  const github = new FakeGitHub();
  agentIssue(github, { harness: 'anthropic-api' });
  const store = new Store(tempProject());
  store.saveAgent({ name: 'writer', description: 'Writes.', instructions: 'Write the spec.', tools: ['read', 'edit'], dirty: false });
  await syncAll(store, github);
  assert.equal(store.getAgent('writer')!.harness, 'anthropic-api');
  assert.deepEqual(store.getAgent('writer')!.tools, ['read', 'edit']);
});

test('the Agents tab lists the Anthropic API as not available without its key', () => {
  const listed = (apiKeySet: boolean): string => {
    const store = new Store(tempProject());
    const surfaces = new Surfaces();
    const dashboard = new Dashboard(store, surfaces, 'test');
    dashboard.apiKeySet = apiKeySet;
    dashboard.start();
    return JSON.stringify(surfaces.snapshot());
  };
  assert.match(listed(false), /Anthropic API \(not available: ANTHROPIC_API_KEY is not set\)/);
  assert.doesNotMatch(listed(true), /ANTHROPIC_API_KEY is not set/);
  assert.match(listed(true), /Anthropic API/);
});

test('a step on the Anthropic API fails with the missing key as the reason, and with a key goes to the provider', async () => {
  const request = { system: 'S', prompt: 'P', schema: {}, harness: 'anthropic-api' };
  await assert.rejects(new ClaudeCli('sonnet').json(request), /Anthropic API is not available: ANTHROPIC_API_KEY is not set/);
  const api = new FakeLlm([{ ok: true }]);
  assert.deepEqual(await new ClaudeCli('sonnet', undefined, api).json(request), { ok: true });
  assert.equal(api.requests[0]!.harness, 'anthropic-api');
});

// Pi

const event = (message: Record<string, unknown>): string => JSON.stringify({ type: 'message_end', message });
const answer = (text: string, extra: Record<string, unknown> = {}) => event({ role: 'assistant', content: [{ type: 'text', text }], ...extra });

test('Pi: the answer is the last json block of the last assistant message', () => {
  const output = [
    JSON.stringify({ type: 'agent_start' }),
    event({ role: 'user', content: [{ type: 'text', text: '```json\n{"x":0}\n```' }] }),
    answer('First.\n```json\n{"body":"old"}\n```'),
    'not json',
    answer('Thinking.\n```json\n{"body":"one"}\n```\nAnd finally:\n```json\n{"body":"two","comment":"c"}\n```'),
  ].join('\n');
  assert.deepEqual(parsePiOutput(output), { body: 'two', comment: 'c' });
});

test('Pi: text parts are joined, and terminal control sequences are removed', () => {
  const output = event({
    role: 'assistant',
    content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: '\x1b[32m```json\n{"body":' }, { type: 'text', text: '"hi\x1b[0m"}\r\n```\x07' }],
  });
  assert.deepEqual(parsePiOutput(output), { body: 'hi' });
});

test('Pi: an error event fails with Pi\'s message; no answer and no block fail too', () => {
  assert.throws(() => parsePiOutput(answer('', { stopReason: 'error', errorMessage: 'model_not_supported' })), /model_not_supported/);
  assert.throws(() => parsePiOutput(''), /no answer/);
  assert.throws(() => parsePiOutput(answer('just words')), /no JSON answer/);
  assert.throws(() => parsePiOutput(answer('```json\n{oops\n```')), /not valid JSON/);
});

test('Pi: the command line is exactly the specified one', () => {
  assert.deepEqual(piArgs('P'), ['--print', 'P', '--mode', 'json', '--no-tools', '--no-extensions', '--no-skills', '--no-mcp', '--no-session']);
  assert.deepEqual(piArgs('P', 'm1').slice(-2), ['--model', 'm1']);
  assert.equal(piArgs('P', 'm1').length, 11);
});

const request = { system: 'S', prompt: 'P', schema: { type: 'object' }, harness: 'pi' };

test('Pi runs in an empty temporary directory that is removed afterwards', async () => {
  const calls: Array<{ command: string; args: string[]; cwd: string; existed: boolean; empty: boolean }> = [];
  const spawn = async (command: string, args: string[], options: { cwd?: string }) => {
    calls.push({ command, args, cwd: options.cwd!, existed: existsSync(options.cwd!), empty: readdirSync(options.cwd!).length === 0 });
    return { code: 0, stdout: answer('```json\n{"body":"b","comment":"c"}\n```'), stderr: '' };
  };
  const result = await runPi({ ...request, model: 'm1' }, spawn);
  assert.deepEqual(result, { body: 'b', comment: 'c' });
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.command, 'pi');
  assert.deepEqual(call.args.slice(2), ['--mode', 'json', '--no-tools', '--no-extensions', '--no-skills', '--no-mcp', '--no-session', '--model', 'm1']);
  assert.match(call.args[1]!, /^S\n\nP\n/);
  assert.ok(call.existed && call.empty);
  assert.ok(call.cwd.startsWith(tmpdir()));
  assert.notEqual(call.cwd, process.cwd());
  assert.equal(existsSync(call.cwd), false);
});

test('Pi: the directory is removed also when the program fails, and an error event fails the run', async () => {
  let dir = '';
  const crash = async (_c: string, _a: string[], options: { cwd?: string }) => {
    dir = options.cwd!;
    throw new Error('pi was stopped (SIGTERM) after 1 ms');
  };
  await assert.rejects(runPi(request, crash), /stopped/);
  assert.equal(existsSync(dir), false);

  const failing = async (_c: string, _a: string[], options: { cwd?: string }) => {
    dir = options.cwd!;
    return { code: 0, stdout: answer('', { stopReason: 'error', errorMessage: 'model_not_supported' }), stderr: '' };
  };
  await assert.rejects(runPi(request, failing), /model_not_supported/);
  assert.equal(existsSync(dir), false);
});
