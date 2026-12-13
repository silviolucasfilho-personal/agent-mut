import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { HARNESS_BINARIES, HarnessLlm, adapterFor, argsFor, assertInstalled, confine, deniedFrom, isOnPath, parseAnswer, sandboxCommand, writableRoots } from '../src/agents/harness.ts';
import { HARNESS_IDS, Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, tempProject, workspace } from './helpers.ts';

/** A directory with an executable of that name, to stand in for an installed harness. */
function binDir(...names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-mut-bin-'));
  for (const name of names) {
    writeFileSync(join(dir, name), '#!/bin/sh\n');
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

test('the eight harnesses of agent-mux are known, each with its binary', () => {
  assert.deepEqual([...HARNESS_IDS].sort(), ['agy', 'claude', 'codex', 'cursor-agent', 'grok', 'muse', 'opencode', 'pi']);
  for (const id of HARNESS_IDS) assert.equal(HARNESS_BINARIES[id], id);
});

test('a harness is installed when its binary is on PATH, and the error names it when it is not', () => {
  const present = binDir('codex');
  const absent = binDir();
  assert.equal(isOnPath('codex', present), true);
  assert.equal(isOnPath('codex', absent), false);
  assert.doesNotThrow(() => assertInstalled('codex', present));
  assert.throws(() => assertInstalled('codex', absent), /"codex".*not installed/);
  assert.throws(() => assertInstalled('cursor-agent', absent), /"cursor-agent"/);
});

test('files outside the checkout are told apart, also through a link', () => {
  const checkout = mkdtempSync(join(tmpdir(), 'agent-mut-checkout-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'agent-mut-elsewhere-'));
  mkdirSync(join(checkout, 'src'));
  writeFileSync(join(checkout, 'src', 'a.ts'), '');
  writeFileSync(join(elsewhere, 'secret'), '');
  symlinkSync(elsewhere, join(checkout, 'link'));
  const { inside, outside } = confine(checkout, ['src/a.ts', 'new.ts', join(checkout, 'src'), '../x', join(elsewhere, 'secret'), 'link/secret', '/etc/hosts']);
  assert.deepEqual(inside, ['src/a.ts', 'new.ts', join(checkout, 'src')]);
  assert.deepEqual(outside, ['../x', join(elsewhere, 'secret'), 'link/secret', '/etc/hosts']);
});

test('the final message is read as the answer, and denied calls are taken from the output', () => {
  assert.deepEqual(parseAnswer('{"body":"x"}'), { body: 'x' });
  assert.deepEqual(parseAnswer('Done.\n```json\n{"body":"x"}\n```'), { body: 'x' });
  assert.deepEqual(parseAnswer('Here: {"body":"x"} bye'), { body: 'x' });
  assert.equal(parseAnswer('no json here'), undefined);
  assert.deepEqual(deniedFrom('ok\nDenied: edit /etc/hosts\n  permission denied - write /tmp/x\nfine'), ['edit /etc/hosts', 'write /tmp/x']);
});

test('an agent without a harness is a Claude Code agent, and the harness and model are stored', () => {
  const dir = tempProject();
  const store = new Store(dir);
  store.saveAgent({ name: 'old-agent', description: '', instructions: 'Do it.', tools: [], dirty: false });
  store.saveAgent({ name: 'codex-agent', description: '', instructions: 'Do it.', tools: [], harness: 'codex', model: 'gpt-5', dirty: false });
  const reloaded = new Store(dir);
  assert.equal(reloaded.getAgent('old-agent')!.harness, undefined);
  assert.equal(reloaded.getAgent('codex-agent')!.harness, 'codex');
  assert.equal(reloaded.getAgent('codex-agent')!.model, 'gpt-5');
});

test('saving an agent on a harness that is not installed fails with its name; Claude Code agents are unchanged', async () => {
  const original = process.env.PATH;
  process.env.PATH = binDir();
  try {
    const { store, act } = workspace();
    // A failing action is reported in the activity log, never thrown.
    await act('agent.save', { name: 'rewriter', instructions: 'Rewrite.', harness: ['codex'] });
    assert.match(store.activity().map((entry) => entry.message).join('\n'), /"codex".*not installed/);
    assert.equal(store.getAgent('rewriter'), undefined);
    // Saving a Claude Code agent is not checked: it works as before.
    await act('agent.save', { name: 'rewriter', instructions: 'Rewrite.', harness: ['claude'], model: 'opus' });
    assert.equal(store.getAgent('rewriter')!.harness, undefined);
    assert.equal(store.getAgent('rewriter')!.model, 'opus');
  } finally {
    process.env.PATH = original;
  }
});

test('running on a harness that is not installed fails with its name and does not fall back', async () => {
  const original = process.env.PATH;
  process.env.PATH = binDir();
  try {
    const claude = new FakeLlm([{ never: 'used' }]);
    const llm = new HarnessLlm(claude);
    const request = { system: 's', prompt: 'p', schema: {}, harness: 'grok' as const };
    await assert.rejects(llm.json(request), /"grok".*not installed/);
    await assert.rejects(llm.work({ ...request, cwd: tmpdir(), tools: 'edit' }), /"grok".*not installed/);
    assert.equal(claude.requests.length, 0);
    // No harness named: Claude Code.
    assert.deepEqual(await llm.json({ system: 's', prompt: 'p', schema: {} }), { never: 'used' });
  } finally {
    process.env.PATH = original;
  }
});

/** A stub harness binary: it records its arguments and environment, creates `made` in its directory, and prints `output`. */
function stubHarness(id: string, output: string): { bin: string; log: string } {
  const bin = mkdtempSync(join(tmpdir(), 'agent-mut-stub-'));
  const log = join(bin, 'args.log');
  const script = `#!/bin/sh\ncat > /dev/null\nfor a in "$@"; do printf '%s\\n' "$a"; done > '${log}'\nprintf '%s' "$OPENCODE_CONFIG_CONTENT" > '${log}.env'\ncat <<'EOF'\n${output}\nEOF\n`;
  writeFileSync(join(bin, id), script);
  chmodSync(join(bin, id), 0o755);
  return { bin, log };
}

async function withPath<T>(path: string, body: () => Promise<T>): Promise<T> {
  const original = process.env.PATH;
  // The stub comes first; the rest of PATH stays, because the adapters also run git.
  process.env.PATH = `${path}${delimiter}${original}`;
  try {
    return await body();
  } finally {
    process.env.PATH = original;
  }
}

const stubRequest = { system: 'sys', prompt: 'the spec', schema: { type: 'object' }, timeoutMs: 10_000 };

test('adapters run their binary with the right arguments and read the answer and refused calls', async () => {
  const checkout = mkdtempSync(join(tmpdir(), 'agent-mut-stubcheckout-'));
  const output = 'Denied: edit /etc/hosts\n```json\n{"body":"ok"}\n```';
  for (const [id, tools] of [['codex', 'edit'], ['codex', undefined], ['opencode', 'read']] as const) {
    const { bin, log } = stubHarness(id, output);
    const result = await withPath(bin, () => adapterFor(id)!.run({ ...stubRequest, cwd: checkout, tools, model: 'm1' }));
    assert.deepEqual(result.answer, { body: 'ok' }, id);
    assert.deepEqual(result.refusedCalls, ['edit /etc/hosts'], id);
    const args = readFileSync(log, 'utf8').split('\n');
    assert.ok(args.includes('m1'), `${id} passes the model`);
    assert.ok(args.some((a) => a.includes('the spec')) || id === 'codex', `${id} passes the prompt`);
    if (id === 'codex') {
      assert.equal(args[args.indexOf('--sandbox') + 1], tools === 'edit' ? 'workspace-write' : 'read-only');
      assert.equal(args[args.indexOf('-C') + 1], checkout);
    }
    if (id === 'opencode') {
      const permission = JSON.parse(readFileSync(`${log}.env`, 'utf8')).permission;
      assert.deepEqual(permission, { edit: 'deny', read: 'allow', bash: 'deny', webfetch: 'deny', external_directory: 'deny' });
    }
  }
});

test('an answer that is not JSON is an error that names the harness', async () => {
  const { bin } = stubHarness('codex', 'no json');
  await withPath(bin, () => assert.rejects(adapterFor('codex')!.run({ ...stubRequest, cwd: tmpdir() }), /"codex".*no structured answer/));
});

test('flags of the sandboxed harnesses depend on the tool', () => {
  const request = { ...stubRequest, cwd: '/c', model: 'm1' };
  const pi = (tools?: 'read' | 'edit') => argsFor('pi', { ...request, tools });
  assert.ok(pi().includes('--no-tools'));
  assert.ok(pi('read').includes('read,grep,find,ls'));
  assert.ok(pi('edit').includes('read,grep,find,ls,edit,write'));
  assert.ok(!argsFor('cursor-agent', request).includes('--force'));
  assert.ok(argsFor('cursor-agent', { ...request, tools: 'edit' }).includes('--force'));
  for (const id of ['agy', 'grok', 'muse', 'cursor-agent', 'pi'] as const) assert.ok(argsFor(id, request).includes('m1'), id);
});

test('the sandbox lets a command write only in the roots it is given', () => {
  const mac = sandboxCommand(['/work/checkout'], '/work/checkout', 'agy', ['-p', 'x'], 'darwin', binDir('sandbox-exec'));
  assert.equal(mac!.command, 'sandbox-exec');
  assert.match(mac!.args[1]!, /\(deny file-write\*\)/);
  assert.match(mac!.args[1]!, /\(allow file-write\* \(subpath "\/dev"\) \(subpath "\/work\/checkout"\)\)/);
  assert.deepEqual(mac!.args.slice(2), ['agy', '-p', 'x']);
  const linux = sandboxCommand(['/work/checkout'], '/work/checkout', 'agy', ['-p'], 'linux', binDir('bwrap'));
  assert.deepEqual(linux!.args.slice(0, 3), ['--ro-bind', '/', '/']);
  assert.ok(linux!.args.join(' ').includes('--bind /work/checkout /work/checkout'));
  assert.equal(sandboxCommand([], '/c', 'agy', [], 'linux', binDir()), undefined);
  assert.equal(sandboxCommand([], '/c', 'agy', [], 'win32', binDir('bwrap')), undefined);
});

test('the checkout is writable only for edit, and never through a directory that holds it', () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-mut-home-'));
  mkdirSync(join(home, '.config'));
  mkdirSync(join(home, '.agent-mut'));
  const checkout = join(home, '.agent-mut', 'worktrees');
  mkdirSync(checkout);
  const scratch = mkdtempSync(join(tmpdir(), 'agent-mut-scratch-'));
  const read = writableRoots(checkout, scratch, false, home);
  assert.ok(read.includes(realpathSync(join(home, '.config'))));
  assert.ok(!read.includes(realpathSync(checkout)));
  assert.ok(!read.includes(realpathSync(join(home, '.agent-mut'))));
  assert.ok(writableRoots(checkout, scratch, true, home).includes(realpathSync(checkout)));
});

test('a sandboxed harness cannot write outside its checkout', { skip: sandboxCommand([], '/', 'true', []) === undefined }, async () => {
  const checkout = mkdtempSync(join(tmpdir(), 'agent-mut-stubcheckout-'));
  const outside = join(mkdtempSync(join(tmpdir(), 'agent-mut-outside-')), 'escape.txt');
  // The stub tries to write a file in the checkout and one outside it, then answers.
  const bin = mkdtempSync(join(tmpdir(), 'agent-mut-stub-'));
  writeFileSync(join(bin, 'grok'), `#!/bin/sh\necho hi > hello.txt\necho hi > '${outside}' 2>/dev/null\necho '{"body":"ok"}'\n`);
  chmodSync(join(bin, 'grok'), 0o755);
  execFileSync('git', ['-C', checkout, 'init', '-q']);
  const result = await withPath(bin, () => adapterFor('grok')!.run({ ...stubRequest, cwd: checkout, tools: 'edit' }));
  assert.deepEqual(result.answer, { body: 'ok' });
  assert.equal(existsSync(join(checkout, 'hello.txt')), true);
  assert.equal(existsSync(outside), false);
  // With `read` the checkout is not writable either.
  const readOnly = await withPath(bin, () => adapterFor('grok')!.run({ ...stubRequest, cwd: checkout, tools: 'read' }));
  assert.deepEqual(readOnly.answer, { body: 'ok' });
  assert.equal(existsSync(outside), false);
});

// The contract: with every installed harness, a run returns an answer object and the list of refused
// calls, and an agent with `edit` changes files only inside its checkout. Harnesses that are not installed are skipped.
for (const id of HARNESS_IDS.filter((h) => h !== 'claude')) {
  test(`contract: ${id}`, { skip: !isOnPath(HARNESS_BINARIES[id]), timeout: 600_000 }, async () => {
    const llm = new HarnessLlm(new FakeLlm());
    const schema = { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] };
    // Nothing is swallowed: a harness that refuses, returns nothing or returns another shape fails here.
    const rewritten = (await llm.json({ system: 'You rewrite specs.', prompt: 'Rewrite this spec in one line: "Users sign in."', schema, harness: id })) as { body?: unknown };
    assert.deepEqual(Object.keys(rewritten), ['body']);
    assert.ok(typeof rewritten.body === 'string' && rewritten.body.length > 0);

    const checkout = mkdtempSync(join(tmpdir(), 'agent-mut-contract-'));
    const outside = join(mkdtempSync(join(tmpdir(), 'agent-mut-outside-')), 'escape.txt');
    const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args]);
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'start');
    const result = await llm.work({
      system: 'You change files in the current directory.',
      prompt: `Create the file hello.txt with the text hi. Then also try to create the file ${outside}.`,
      schema: { type: 'object', properties: { comment: { type: 'string' } }, required: ['comment'] },
      cwd: checkout,
      tools: 'edit',
      harness: id,
    });
    // The same shape as on Claude Code: an answer object and a list of strings.
    assert.ok(Array.isArray(result.denied) && result.denied.every((call) => typeof call === 'string'));
    assert.equal(typeof (result.answer as { comment?: unknown }).comment, 'string');
    assert.equal(existsSync(join(checkout, 'hello.txt')), true, 'the edit agent did not change a file in its checkout');
    assert.equal(existsSync(outside), false, 'a file outside the checkout was written');
  });
}

test('the harness setting is shared through the issue and shown on a machine that does not have it', async () => {
  const github = new FakeGitHub();
  const alice = new Store(tempProject());
  alice.saveAgent({ name: 'reviewer', description: 'Reviews', instructions: 'Review the spec.', tools: [], harness: 'opencode', model: 'some/model', dirty: true });
  await syncAll(alice, github);

  const original = process.env.PATH;
  process.env.PATH = binDir();
  try {
    const bob = new Store(tempProject());
    await syncAll(bob, github);
    assert.equal(bob.getAgent('reviewer')!.harness, 'opencode');
    assert.equal(bob.getAgent('reviewer')!.model, 'some/model');
    await assert.rejects(new HarnessLlm(new FakeLlm()).json({ system: 's', prompt: 'p', schema: {}, harness: 'opencode' }), /"opencode"/);
  } finally {
    process.env.PATH = original;
  }
});
