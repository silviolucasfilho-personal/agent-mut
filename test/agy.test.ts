import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ClaudeCli, agyArgs, parseAgyOutput, runAgy } from '../src/agents/llm.ts';
import type { LlmMeta } from '../src/agents/llm.ts';

// Every test spawns through a fake: none of them starts the real `agy`.

const request = { system: 'S', prompt: 'P', schema: { type: 'object' }, harness: 'agy' };
const success = (answer: unknown, extra: Record<string, unknown> = {}): string => JSON.stringify({ status: 'SUCCESS', structured_output: answer, ...extra });

interface Call {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs?: number;
  existed: boolean;
  empty: boolean;
}

/** A fake program that records each call and prints `stdout`. */
const fake = (stdout: string, calls: Call[] = []) => async (command: string, args: string[], options: { cwd?: string; timeoutMs?: number }) => {
  const cwd = options.cwd!;
  calls.push({ command, args, cwd, timeoutMs: options.timeoutMs, existed: existsSync(cwd), empty: existsSync(cwd) && readdirSync(cwd).length === 0 });
  return { code: 0, stdout, stderr: '' };
};

/** An error of the language model, whose message also matches `pattern` when given. */
const modelError = (pattern?: RegExp) => (error: unknown): boolean =>
  error instanceof Error && error.message.startsWith('The language model') && (!pattern || pattern.test(error.message));

test('Google Antigravity: the command line is exactly the specified one, the prompt last', () => {
  assert.deepEqual(agyArgs({ system: '', prompt: 'P', schema: { type: 'object' } }, 'plan'), [
    '--no-server',
    '--disable-slash-commands',
    '--output-format', 'json',
    '--json-schema', '{"type":"object"}',
    '--sandbox',
    '--mode', 'plan',
    '-p=P',
  ]);
  const args = agyArgs({ ...request, model: 'gemini-x' }, 'accept-edits');
  assert.deepEqual(args, [
    '--no-server',
    '--disable-slash-commands',
    '--output-format', 'json',
    '--json-schema', '{"type":"object"}',
    '--sandbox',
    '--mode', 'accept-edits',
    '--model', 'gemini-x',
    '-p=S\n\nP',
  ]);
  assert.equal(agyArgs(request, 'plan').includes('--model'), false);
  assert.equal(agyArgs(request, 'plan').at(-1), '-p=S\n\nP');
});

test('Google Antigravity: json() runs in plan mode in an empty temporary directory that is removed afterwards', async () => {
  const calls: Call[] = [];
  const llm = new ClaudeCli('sonnet', fake(success({ body: 'b', comment: 'c' }), calls));
  assert.deepEqual(await llm.json({ ...request, model: 'm1' }), { body: 'b', comment: 'c' });
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.command, 'agy');
  assert.deepEqual(call.args, agyArgs({ ...request, model: 'm1' }, 'plan'));
  assert.ok(call.args.join(' ').includes('--sandbox --mode plan'));
  assert.equal(call.timeoutMs, 300_000);
  assert.ok(call.existed && call.empty);
  assert.ok(call.cwd.startsWith(join(tmpdir(), 'agent-mut-agy-')));
  assert.equal(existsSync(call.cwd), false);
});

test('Google Antigravity: the directory of json() is removed also when the call fails', async () => {
  const calls: Call[] = [];
  await assert.rejects(new ClaudeCli('sonnet', fake('not json', calls)).json(request), modelError());
  assert.equal(existsSync(calls[0]!.cwd), false);

  let dir = '';
  const crash = async (_c: string, _a: string[], options: { cwd?: string }) => {
    dir = options.cwd!;
    throw new Error('agy was stopped (SIGTERM) after 1 ms');
  };
  await assert.rejects(new ClaudeCli('sonnet', crash).json(request), modelError(/stopped/));
  assert.ok(dir.startsWith(join(tmpdir(), 'agent-mut-agy-')));
  assert.equal(existsSync(dir), false);
});

test('Google Antigravity: work() runs in the checkout, plan mode to read and accept-edits to edit', async () => {
  const cwd = join(tmpdir(), 'a-checkout');
  const calls: Call[] = [];
  const llm = new ClaudeCli('sonnet', fake(success({ body: 'done' }), calls));

  assert.deepEqual(await llm.work({ ...request, cwd, tools: 'read' }), { answer: { body: 'done' }, denied: [] });
  assert.equal(calls[0]!.command, 'agy');
  assert.equal(calls[0]!.cwd, cwd);
  assert.equal(calls[0]!.timeoutMs, 1_800_000);
  assert.ok(calls[0]!.args.join(' ').includes('--sandbox --mode plan'));

  assert.deepEqual(await llm.work({ ...request, cwd, tools: 'edit' }), { answer: { body: 'done' }, denied: [] });
  assert.equal(calls[1]!.cwd, cwd);
  assert.ok(calls[1]!.args.join(' ').includes('--sandbox --mode accept-edits'));
  assert.equal(calls[1]!.args.at(-1), '-p=S\n\nP');
});

test('Google Antigravity: the usage goes to onMeta as input, output and cache-read tokens', async () => {
  const metas: LlmMeta[] = [];
  const stdout = success({ ok: true }, { usage: { input_tokens: 120, output_tokens: 30, cache_read_tokens: 7 } });
  const output = await runAgy({ ...request, onMeta: (meta) => metas.push(meta) }, 'plan', tmpdir(), fake(stdout), 1000);
  assert.deepEqual(output.structured_output, { ok: true });
  const expected: LlmMeta[] = [{ usage: { input: 120, output: 30, cache_read_input_tokens: 7 } }];
  assert.deepEqual(metas, expected);

  // Without usage, onMeta is not called.
  await runAgy({ ...request, onMeta: (meta) => metas.push(meta) }, 'plan', tmpdir(), fake(success({ ok: true })), 1000);
  assert.equal(metas.length, 1);
});

test('Google Antigravity: without structured_output the answer is the JSON in response', async () => {
  const fenced = JSON.stringify({ status: 'SUCCESS', response: 'Here it is:\n```json\n{"body":"b"}\n```\n' });
  assert.deepEqual(await new ClaudeCli('sonnet', fake(fenced)).json(request), { body: 'b' });
  assert.deepEqual(parseAgyOutput(JSON.stringify({ status: 'SUCCESS', response: ' {"body":"plain"} ' })).structured_output, { body: 'plain' });
  // A missing status is not an error.
  assert.deepEqual(parseAgyOutput(JSON.stringify({ structured_output: { x: 1 } })).structured_output, { x: 1 });
});

test('Google Antigravity: a missing program, unreadable output, a failed status and no answer fail as the language model', async () => {
  const missing = async (): Promise<never> => {
    throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
  };
  await assert.rejects(new ClaudeCli('sonnet', missing).json(request), modelError(/Google Antigravity is not installed/));
  await assert.rejects(new ClaudeCli('sonnet', missing).work({ ...request, cwd: tmpdir(), tools: 'read' }), modelError(/Google Antigravity is not installed/));

  await assert.rejects(new ClaudeCli('sonnet', fake('Error: not logged in')).json(request), modelError(/no readable answer/));
  await assert.rejects(new ClaudeCli('sonnet', fake(JSON.stringify({ status: 'ERROR', response: 'quota exceeded' }))).json(request), modelError(/ERROR quota exceeded/));
  await assert.rejects(new ClaudeCli('sonnet', fake(JSON.stringify({ status: 'SUCCESS', response: 'just words' }))).json(request), modelError(/no structured answer/));
  await assert.rejects(new ClaudeCli('sonnet', fake(JSON.stringify({ status: 'SUCCESS' }))).work({ ...request, cwd: tmpdir(), tools: 'edit' }), modelError(/no structured answer/));
});
