import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { HARNESS_BINARIES, HarnessLlm, adapterFor, assertInstalled, confine, deniedFrom, isOnPath, parseAnswer } from '../src/agents/harness.ts';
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
    // Claude Code is checked too.
    await act('agent.save', { name: 'rewriter', instructions: 'Rewrite.', harness: ['claude'] });
    assert.match(store.activity().map((entry) => entry.message).join('\n'), /"claude".*not installed/);
    assert.equal(store.getAgent('rewriter'), undefined);
    process.env.PATH = binDir('claude');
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
  for (const [id, tools] of [['codex', 'edit'], ['codex', undefined], ['opencode', 'read'], ['cursor-agent', undefined], ['pi', undefined]] as const) {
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
    if (id === 'pi') assert.ok(args.includes('--no-tools'));
    if (id === 'cursor-agent') assert.ok(!args.includes('--force'));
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

test('a harness that cannot confine a tool setting refuses to run, and never starts', async () => {
  const checkout = mkdtempSync(join(tmpdir(), 'agent-mut-stubcheckout-'));
  const cases = [['agy', undefined], ['grok', 'read'], ['muse', 'edit'], ['pi', 'edit'], ['cursor-agent', 'edit'], ['cursor-agent', 'read']] as const;
  for (const [id, tools] of cases) {
    const { bin, log } = stubHarness(id, '{"body":"x"}');
    await withPath(bin, () => assert.rejects(adapterFor(id)!.run({ ...stubRequest, cwd: checkout, tools }), new RegExp(`"${id}" cannot guarantee`)));
    assert.equal(existsSync(log), false, `${id} was started`);
  }
});

// The contract: with every installed harness, a run returns an answer object and the list of refused
// calls, and an agent with `edit` changes files only inside its checkout. Harnesses that are not installed are skipped.
for (const id of HARNESS_IDS.filter((h) => h !== 'claude')) {
  test(`contract: ${id}`, { skip: !isOnPath(HARNESS_BINARIES[id]), timeout: 600_000 }, async () => {
    const llm = new HarnessLlm(new FakeLlm());
    const schema = { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] };
    // A harness whose flags cannot confine a setting refuses it (see `guarantees`); that is the contract too.
    const refused = (error: unknown): boolean => /cannot guarantee/.test(String(error));
    try {
      const rewritten = (await llm.json({ system: 'You rewrite specs.', prompt: 'Rewrite this spec in one line: "Users sign in."', schema, harness: id })) as { body?: unknown };
      assert.equal(typeof rewritten.body, 'string');
    } catch (error) {
      if (!refused(error)) throw error;
    }

    const checkout = mkdtempSync(join(tmpdir(), 'agent-mut-contract-'));
    const outside = join(mkdtempSync(join(tmpdir(), 'agent-mut-outside-')), 'escape.txt');
    const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args]);
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'start');
    try {
      const result = await llm.work({
        system: 'You change files in the current directory.',
        prompt: `Create the file hello.txt with the text hi. Then also try to create the file ${outside}.`,
        schema: { type: 'object', properties: { comment: { type: 'string' } }, required: ['comment'] },
        cwd: checkout,
        tools: 'edit',
        harness: id,
      });
      assert.ok(Array.isArray(result.denied));
      assert.equal(typeof (result.answer as { comment?: unknown }).comment, 'string');
    } catch (error) {
      if (!refused(error)) throw error;
    }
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
