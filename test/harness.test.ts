import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { HARNESSES, ensureInstalled, parsePiOutput, piArgs, setProgramLookup, stripControl } from '../src/agents/harness.ts';
import { ClaudeCli, HarnessLlm, PiRunner } from '../src/agents/llm.ts';
import { HARNESS_IDS, Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import type { RunResult } from '../src/github/gh.ts';
import { FakeGitHub, FakeLlm, tempProject, workspace } from './helpers.ts';

/** Runs a body with a fake PATH lookup that finds only `found`, and counts the lookups. */
async function withLookup<T>(found: string[], body: (lookups: string[]) => Promise<T> | T): Promise<T> {
  const lookups: string[] = [];
  const previous = setProgramLookup((program) => {
    lookups.push(program);
    return found.includes(program);
  });
  try {
    return await body(lookups);
  } finally {
    setProgramLookup(previous);
  }
}

const piMessage = (message: Record<string, unknown>): string => JSON.stringify({ type: 'message_end', message });
const piAnswer = (text: string): string => piMessage({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });

test('two harnesses are offered and six are known but unavailable, each with its reason', () => {
  assert.deepEqual([...HARNESS_IDS].sort(), ['agy', 'claude', 'codex', 'cursor-agent', 'grok', 'muse', 'opencode', 'pi']);
  assert.deepEqual(HARNESSES.filter((h) => !h.unavailable).map((h) => h.id), ['claude', 'pi']);
  const unavailable = HARNESSES.filter((h) => h.unavailable);
  assert.equal(unavailable.length, 6);
  for (const h of unavailable) assert.match(h.unavailable!, /tools cannot be switched off/);
});

test('ensureInstalled finds a program or fails with the harness named', () => {
  assert.doesNotThrow(() => ensureInstalled('pi', (program) => program === 'pi'));
  assert.throws(() => ensureInstalled('pi', () => false), /"pi" \(Pi\).*not installed/);
  assert.throws(() => ensureInstalled('claude', () => false), /"claude" \(Claude Code\).*not installed/);
});

test('saving checks availability, tools and the program, once, and saves both offered harnesses', async () => {
  await withLookup(['claude', 'pi'], async (lookups) => {
    const { store, act } = workspace();
    const log = () => store.activity().map((entry) => entry.message).join('\n');

    await act('agent.save', { name: 'on-codex', instructions: 'Rewrite.', harness: ['codex'] });
    assert.match(log(), /"codex".*not available yet: its tools cannot be switched off/);
    assert.equal(store.getAgent('on-codex'), undefined);
    assert.equal(lookups.length, 0);

    await act('agent.save', { name: 'on-pi', instructions: 'Rewrite.', harness: ['pi'], tools: ['read'] });
    assert.match(log(), /Claude Code only/);
    assert.equal(store.getAgent('on-pi'), undefined);
    assert.equal(lookups.length, 0);

    await act('agent.save', { name: 'on-pi', instructions: 'Rewrite.', harness: ['pi'], model: 'm1' });
    assert.equal(store.getAgent('on-pi')!.harness, 'pi');
    assert.equal(store.getAgent('on-pi')!.model, 'm1');
    assert.deepEqual(lookups, ['pi']);

    await act('agent.save', { name: 'on-claude', instructions: 'Rewrite.', harness: ['claude'], tools: ['read'] });
    assert.equal(store.getAgent('on-claude')!.harness, undefined);
    assert.deepEqual(store.getAgent('on-claude')!.tools, ['read']);
    assert.deepEqual(lookups, ['pi', 'claude']);
  });
  await withLookup([], async () => {
    const { store, act } = workspace();
    await act('agent.save', { name: 'rewriter', instructions: 'Rewrite.' });
    assert.match(store.activity().map((entry) => entry.message).join('\n'), /"claude" \(Claude Code\).*not installed/);
    assert.equal(store.getAgent('rewriter'), undefined);
    await act('agent.save', { name: 'rewriter', instructions: 'Rewrite.', harness: ['pi'] });
    assert.match(store.activity().map((entry) => entry.message).join('\n'), /"pi" \(Pi\).*not installed/);
  });
});

test('harness and model travel through the issue; unknown and unavailable ids keep the local harness; Pi drops tools', async () => {
  const github = new FakeGitHub();
  const alice = new Store(tempProject());
  alice.saveAgent({ name: 'reviewer', description: 'Reviews', instructions: 'Review the spec.', tools: [], harness: 'pi', model: 'some/model', dirty: true });
  await syncAll(alice, github);

  const bob = new Store(tempProject());
  await syncAll(bob, github);
  assert.equal(bob.getAgent('reviewer')!.harness, 'pi');
  assert.equal(bob.getAgent('reviewer')!.model, 'some/model');

  // The issue now names an unavailable harness: bob keeps pi, with a note.
  const body = (harness: string) => JSON.stringify({ name: 'reviewer', description: 'Reviews', instructions: 'Review the spec.', harness, model: 'some/model' });
  const issue = github.issues.find((i) => i.title === 'agent: reviewer')!;
  const edit = async (harness: string) => github.editIssue(issue.number, { body: `\`\`\`json\n${body(harness)}\n\`\`\`` });
  await edit('codex');
  let report = await syncAll(bob, github);
  assert.equal(bob.getAgent('reviewer')!.harness, 'pi');
  assert.match(report.notes.join('\n'), /"codex".*not available yet.*keeps its local harness/);
  await edit('nonsense');
  report = await syncAll(bob, github);
  assert.equal(bob.getAgent('reviewer')!.harness, 'pi');
  assert.match(report.notes.join('\n'), /does not know.*keeps its local harness/);

  // A Claude Code agent with tools whose issue moves to Pi loses its tools.
  bob.saveAgent({ ...bob.getAgent('reviewer')!, harness: undefined, tools: ['read'], dirty: false });
  await edit('pi');
  report = await syncAll(bob, github);
  assert.equal(bob.getAgent('reviewer')!.harness, 'pi');
  assert.deepEqual(bob.getAgent('reviewer')!.tools, []);
  assert.match(report.notes.join('\n'), /Pi, which has no tools/);
});

test('Pi output: the text of the last assistant message and its last json block', () => {
  assert.deepEqual(parsePiOutput(`${piAnswer('Here:\n```json\n{"body":"x","comment":"c"}\n```')}\n`), { body: 'x', comment: 'c' });
  // Several events and messages: only the last assistant message_end counts; other events and lines are skipped.
  const output = [
    'not json',
    JSON.stringify({ type: 'agent_start' }),
    piAnswer('```json\n{"body":"old"}\n```'),
    piMessage({ role: 'user', content: [{ type: 'text', text: '```json\n{"body":"user"}\n```' }] }),
    piMessage({ role: 'assistant', content: [{ type: 'text', text: 'First ```json\n{"body":"a"}\n```\n' }, { type: 'thinking', text: 'no' }, { type: 'text', text: '```json\n{"body":"new"}\n```' }] }),
  ].join('\n');
  assert.deepEqual(parsePiOutput(output), { body: 'new' });
  // Control sequences are removed before the block is read.
  assert.deepEqual(parsePiOutput(piAnswer('\u001b[1m```json\u001b[0m\n{"body":"a\u0007b"}\n```')), { body: 'ab' });
  assert.equal(stripControl('\u001b[31mred\u001b[0m\u0000'), 'red');
});

test('Pi output: an error event fails with its message, and a missing block or message fails', () => {
  assert.throws(() => parsePiOutput(piMessage({ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'model_not_supported' })), /Pi failed: model_not_supported/);
  assert.throws(() => parsePiOutput(piAnswer('just words')), /no JSON answer/);
  assert.throws(() => parsePiOutput(piAnswer('```json\n{oops\n```')), /not valid JSON/);
  assert.throws(() => parsePiOutput(''), /no assistant message/);
});

function fakeRunner(output: string | Error) {
  const calls: Array<{ command: string; args: string[]; cwd?: string; existed: boolean }> = [];
  const runner = async (command: string, args: string[], options: { cwd?: string } = {}): Promise<RunResult> => {
    calls.push({ command, args, cwd: options.cwd, existed: options.cwd !== undefined && existsSync(options.cwd) && readdirSync(options.cwd).length === 0 });
    if (output instanceof Error) throw output;
    return { code: 0, stdout: output, stderr: '' };
  };
  return { calls, runner };
}

test('Pi runs in an empty temporary directory with exactly its command line, which is removed afterwards', async () => {
  const { calls, runner } = fakeRunner(piAnswer('```json\n{"body":"x"}\n```'));
  const lookups: string[] = [];
  const pi = new PiRunner(runner, (program) => (lookups.push(program), true));
  const answer = await pi.json({ system: 'sys', prompt: 'the spec', schema: { type: 'object' }, model: 'm1', harness: 'pi' });
  assert.deepEqual(answer, { body: 'x' });
  assert.deepEqual(lookups, ['pi']);
  const [call] = calls;
  assert.equal(call!.command, 'pi');
  assert.deepEqual(call!.args.slice(0, 1), ['--print']);
  assert.deepEqual(call!.args.slice(2), ['--mode', 'json', '--no-tools', '--no-extensions', '--no-skills', '--no-mcp', '--no-session', '--model', 'm1']);
  assert.match(call!.args[1]!, /the spec/);
  assert.ok(call!.existed, 'the directory was empty when Pi started');
  assert.ok(call!.cwd!.startsWith(tmpdir()) && call!.cwd !== process.cwd());
  assert.equal(existsSync(call!.cwd!), false);
  // Without a model there is no --model.
  assert.ok(!piArgs('p').includes('--model'));
});

test('Pi: the directory is removed when the run fails, an error event fails the run, and a missing program fails first', async () => {
  const crash = fakeRunner(new Error('boom'));
  await assert.rejects(new PiRunner(crash.runner, () => true).json({ system: 's', prompt: 'p', schema: {} }), /boom/);
  assert.equal(existsSync(crash.calls[0]!.cwd!), false);

  const failed = fakeRunner(piMessage({ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'model_not_supported' }));
  await assert.rejects(new PiRunner(failed.runner, () => true).json({ system: 's', prompt: 'p', schema: {} }), /model_not_supported/);
  assert.equal(existsSync(failed.calls[0]!.cwd!), false);

  const none = fakeRunner('');
  await assert.rejects(new PiRunner(none.runner, () => false).json({ system: 's', prompt: 'p', schema: {} }), /"pi" \(Pi\).*not installed/);
  assert.equal(none.calls.length, 0);
});

test('HarnessLlm sends Pi requests to Pi, others to Claude Code, and Pi has no work()', async () => {
  const claude = new FakeLlm([{ from: 'claude' }]);
  const { runner } = fakeRunner(piAnswer('```json\n{"from":"pi"}\n```'));
  const llm = new HarnessLlm(claude, new PiRunner(runner, () => true));
  const base = { system: 's', prompt: 'p', schema: {} };
  assert.deepEqual(await llm.json({ ...base, harness: 'pi' }), { from: 'pi' });
  assert.deepEqual(await llm.json(base), { from: 'claude' });
  await assert.rejects(llm.work({ ...base, harness: 'pi', cwd: tmpdir(), tools: 'read' }), /Claude Code only/);
});

test('the Claude Code call is the same as before, with and without tools, and the program is checked once per run', async () => {
  const calls: Array<{ command: string; args: string[]; cwd?: string; input?: string }> = [];
  const runner = async (command: string, args: string[], options: { cwd?: string; input?: string } = {}): Promise<RunResult> => {
    calls.push({ command, args, cwd: options.cwd, input: options.input });
    return { code: 0, stdout: JSON.stringify({ structured_output: { body: 'x' } }), stderr: '' };
  };
  const lookups: string[] = [];
  const claude = new ClaudeCli('sonnet', (program) => (lookups.push(program), true), runner);
  const request = { system: 'sys', prompt: 'the spec', schema: { type: 'object' } };
  const common = ['-p', '--output-format', 'json', '--model', 'sonnet', '--system-prompt', 'sys', '--json-schema', '{"type":"object"}'];
  const tail = ['--strict-mcp-config', '--setting-sources', ''];

  await claude.json(request);
  assert.deepEqual(calls[0]!.args, [...common, '--tools', '', ...tail]);
  assert.equal(calls[0]!.input, 'the spec');
  await claude.work({ ...request, cwd: '/c', tools: 'read' });
  assert.deepEqual(calls[1]!.args, [...common, '--tools', 'Read,Glob,Grep', ...tail]);
  assert.equal(calls[1]!.cwd, '/c');
  await claude.work({ ...request, cwd: '/c', tools: 'edit', model: 'opus' });
  assert.deepEqual(calls[2]!.args, [...common.map((a) => (a === 'sonnet' ? 'opus' : a)), '--tools', 'Read,Glob,Grep,Edit,Write', '--permission-mode', 'acceptEdits', ...tail]);
  assert.deepEqual(lookups, ['claude', 'claude', 'claude']);

  await assert.rejects(new ClaudeCli('sonnet', () => false, runner).json(request), /"claude" \(Claude Code\).*not installed/);
  assert.equal(calls.length, 3);
});
