import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  bwrapArgs,
  buildEnv,
  describeCheckResults,
  detectSandbox,
  failureFeedback,
  macProfile,
  runChecks,
  tail,
  validatePath,
  withCheckResults,
} from '../src/agents/checks.ts';
import type { ArchiveSource, CheckRun, Execute } from '../src/agents/checks.ts';
import { DEFAULT_CHECK_TIMEOUT_SECONDS, defaultFlow, normalizeFlow, readChecks } from '../src/core/flow.ts';
import { normalizeTools } from '../src/core/store.ts';
import { run } from '../src/github/gh.ts';
import { FakeGitHub, workspace } from './helpers.ts';

const paths = { checkout: '/private/var/x/copy', home: '/private/var/x/home', tmp: '/private/var/x/tmp' };
const has = (names: string[]) => (program: string): boolean => names.includes(program);

function team(user: string): FakeGitHub {
  const github = new FakeGitHub();
  github.permissions.clear();
  for (const [login, permission] of [['alice', 'admin'], ['carol', 'write']] as const) github.permissions.set(login, permission);
  github.user = user;
  return github;
}

/** A source that writes one file into the copy and remembers where the copy was. */
function source(): ArchiveSource & { dir?: string } {
  const result: ArchiveSource & { dir?: string } = {
    async archiveTo(dir) {
      result.dir = dir;
      writeFileSync(join(dir, 'app.txt'), 'hello\n');
      return 'abcdef1234567890';
    },
  };
  return result;
}

// ---------------------------------------------------------------------------
// The flow's checks and the tool.

test('checks are validated, and they travel with the flow', () => {
  const checks = readChecks({ install: 'npm ci --ignore-scripts', commands: [['npx', 'tsc', '--noEmit'], ['node', '--test']], timeoutSeconds: '30' });
  assert.deepEqual(checks, { install: [['npm', 'ci', '--ignore-scripts']], commands: [['npx', 'tsc', '--noEmit'], ['node', '--test']], timeoutSeconds: 30 });
  assert.deepEqual(readChecks({ commands: '["node","-e","1 + 1"]' }).commands, [['node', '-e', '1 + 1']]);
  assert.equal(readChecks({}).timeoutSeconds, DEFAULT_CHECK_TIMEOUT_SECONDS);
  // A part that is left out keeps its value.
  assert.deepEqual(readChecks({ timeoutSeconds: 5 }, checks).install, checks.install);
  for (const bad of [{ commands: [[]] }, { commands: [['a', '']] }, { commands: [[1]] }, { install: 5 }, { timeoutSeconds: 0 }, { timeoutSeconds: 'x' }, { commands: '[1' }]) {
    assert.throws(() => readChecks(bad), Error);
  }
  assert.equal(defaultFlow().checks, undefined);
  assert.deepEqual(normalizeFlow(JSON.parse(JSON.stringify(normalizeFlow({ columns: [{ title: 'Only' }], checks })))).checks, checks);
  assert.equal(normalizeFlow({ columns: [{ title: 'Only' }], checks: { commands: [[]] } }).checks, undefined);
});

test('only an admin declares the checks', async () => {
  const member = workspace({ github: team('carol') });
  await member.act('checks.save', { commands: 'npm test' });
  assert.equal(member.store.flow.checks, undefined);
  assert.ok(member.store.activity().some((entry) => /Only an admin can change the checks/.test(entry.message)));

  const admin = workspace({ github: team('alice') });
  await admin.act('checks.save', { install: 'npm ci --ignore-scripts', commands: 'npx tsc --noEmit\nnpm test' });
  assert.deepEqual(admin.store.flow.checks, {
    install: [['npm', 'ci', '--ignore-scripts']],
    commands: [['npx', 'tsc', '--noEmit'], ['npm', 'test']],
    timeoutSeconds: DEFAULT_CHECK_TIMEOUT_SECONDS,
  });
  // A value that is not valid changes nothing.
  await admin.act('checks.save', { timeoutSeconds: 0 });
  assert.equal(admin.store.flow.checks!.timeoutSeconds, DEFAULT_CHECK_TIMEOUT_SECONDS);
  // Saving the columns keeps the checks.
  await admin.act('flow.save', { columns: admin.store.flow.columns.map((c) => ({ ...c, title: c.title })) });
  assert.equal(admin.store.flow.checks!.commands.length, 2);
});

test('the run tool needs edit; an agent without it is as before', () => {
  assert.deepEqual(normalizeTools(['run']), ['read', 'edit', 'run']);
  assert.deepEqual(normalizeTools(['edit', 'publish']), ['read', 'edit', 'publish']);
  assert.deepEqual(normalizeTools(['read']), ['read']);
});

// ---------------------------------------------------------------------------
// Paths, environment, profiles.

test('a path with a quote, a backslash, a line break or a relative path is refused before a profile is written', () => {
  assert.equal(validatePath('/tmp/ok dir'), '/tmp/ok dir');
  for (const bad of ['/tmp/a"b', '/tmp/a\\b', '/tmp/a\nb', '/tmp/a\rb', 'relative/dir', '']) assert.throws(() => validatePath(bad), /cannot go into a sandbox profile/);
  assert.throws(() => macProfile({ ...paths, home: '/tmp/a") (allow default) ("' }, 'check'), /sandbox profile/);
  assert.throws(() => macProfile(paths, 'check', '/opt/no"de/bin/node'), /sandbox profile/);
  assert.throws(() => bwrapArgs({ ...paths, tmp: 'tmp' }, 'check', ['true']), /sandbox profile/);
});

test('the environment holds only PATH, HOME, TMPDIR, the cache setting and AGENT_MUT_SANDBOX', () => {
  process.env.GH_TOKEN = 'secret-token';
  try {
    const env = buildEnv({ home: '/h', tmp: '/t' }, '/opt/homebrew/bin/node');
    assert.deepEqual(env, { AGENT_MUT_SANDBOX: '1', PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/h', TMPDIR: '/t', npm_config_cache: '/h/.npm' });
    assert.ok(!JSON.stringify(env).includes('secret-token'));
  } finally {
    delete process.env.GH_TOKEN;
  }
});

test('the macOS profile: install adds the registry network, the check step has loopback only', () => {
  const check = macProfile(paths, 'check', '/opt/homebrew/bin/node');
  assert.match(check, /^\(version 1\)\n\(deny default\)\n/);
  assert.match(check, /\(allow file-read\* file-write\* \(subpath "\/private\/var\/x\/copy"\) \(subpath "\/private\/var\/x\/home"\) \(subpath "\/private\/var\/x\/tmp"\) \(literal "\/dev\/null"\)/);
  assert.match(check, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/);
  assert.ok(!check.includes('*:443'));
  assert.ok(!check.includes('mDNSResponder'));
  // Node under /opt is readable already: no extra rule.
  assert.equal(check.split('\n').filter((line) => line.startsWith('(allow file-read* (subpath')).length, 1);
  const install = macProfile(paths, 'install', '/opt/homebrew/bin/node');
  assert.ok(install.includes('(allow network-outbound (remote tcp "*:443"))'));
  assert.ok(install.includes('(allow network-outbound (literal "/private/var/run/mDNSResponder"))'));
  assert.equal(install.replace(/\(allow network-outbound \(remote tcp[^\n]*\n\(allow network-outbound \(literal[^\n]*\n/, ''), check);
});

test('a Node program outside the readable roots is added as a readable path', () => {
  const nvm = macProfile(paths, 'check', '/Users/dev/.nvm/versions/node/v22/bin/node');
  assert.ok(nvm.includes('(allow file-read* (subpath "/Users/dev/.nvm/versions/node/v22"))'));
});

test('the macOS profile makes the developer directory readable: the .app bundle under /Applications, else the directory', () => {
  const xcode = macProfile(paths, 'check', '/opt/homebrew/bin/node', '/Applications/Xcode.app/Contents/Developer');
  assert.ok(xcode.includes('(allow file-read* (subpath "/Applications/Xcode.app"))'));
  assert.ok(!xcode.includes('(subpath "/Applications")'));
  const other = macProfile(paths, 'check', '/opt/homebrew/bin/node', '/Users/dev/dev-tools/Developer');
  assert.ok(other.includes('(allow file-read* (subpath "/Users/dev/dev-tools/Developer"))'));
  // The command line tools lie under a readable root: no extra rule.
  assert.equal(macProfile(paths, 'check', '/opt/homebrew/bin/node', '/Library/Developer/CommandLineTools'), macProfile(paths, 'check', '/opt/homebrew/bin/node'));
  assert.throws(() => macProfile(paths, 'check', '/opt/homebrew/bin/node', '/Applications/X"y.app/Contents/Developer'), /sandbox profile/);
});

test('the bwrap arguments: read-only root, three writable directories, no real home, no network in the check step', () => {
  const args = bwrapArgs(paths, 'check', ['npm', 'test'], ['/home/dev', '/work/project']);
  assert.deepEqual(args.slice(0, 5), ['--die-with-parent', '--unshare-net', '--ro-bind', '/', '/']);
  assert.ok(args.join(' ').includes('--tmpfs /home/dev --tmpfs /work/project'));
  assert.ok(args.join(' ').includes('--bind /private/var/x/copy /private/var/x/copy --bind /private/var/x/home /private/var/x/home --bind /private/var/x/tmp /private/var/x/tmp'));
  assert.deepEqual(args.slice(-3), ['--', 'npm', 'test']);
  assert.ok(!bwrapArgs(paths, 'install', ['npm', 'ci']).includes('--unshare-net'));
  assert.ok(bwrapArgs(paths, 'install', ['npm', 'ci']).includes('--die-with-parent'));
});

test('sandbox detection prefers sandbox-exec, then bwrap, and says why when there is none', () => {
  assert.deepEqual(detectSandbox(has(['sandbox-exec', 'bwrap'])), { kind: 'sandbox-exec' });
  assert.deepEqual(detectSandbox(has(['bwrap'])), { kind: 'bwrap' });
  assert.match((detectSandbox(has([])) as { reason: string }).reason, /Neither `sandbox-exec`.*nor `bwrap`.*nothing was published/);
});

// ---------------------------------------------------------------------------
// runChecks with a fake executor.

test('nothing runs without declared checks, or without a sandbox', async () => {
  const calls: string[] = [];
  const execute: Execute = async (program) => (calls.push(program), { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(await runChecks(source(), { install: [], commands: [], timeoutSeconds: 5 }, { execute, lookup: has(['bwrap']) }), { status: 'none' });
  const none = await runChecks(source(), { install: [], commands: [['npm', 'test']], timeoutSeconds: 5 }, { execute, lookup: has([]) });
  assert.equal(none.status, 'cannot');
  assert.deepEqual(calls, []);
});

test('install runs before the checks, in the copy, with the clean environment; the copy is removed', async () => {
  const seen: Array<{ program: string; args: string[]; cwd: string; env: Record<string, string>; timeoutMs: number; files: string[] }> = [];
  const execute: Execute = async (program, args, options) => {
    seen.push({ program, args, ...options, files: readdirSync(options.cwd) });
    return { code: 0, stdout: 'ok\n', stderr: '' };
  };
  const from = source();
  const result = await runChecks(from, { install: [['npm', 'ci', '--ignore-scripts']], commands: [['npm', 'test']], timeoutSeconds: 7 }, { execute, lookup: has(['bwrap']), baseDir: tmpdir() });
  assert.equal(result.status, 'done');
  assert.ok(result.status === 'done' && result.passed && result.commit === 'abcdef1234567890');
  assert.equal(seen.length, 2);
  assert.ok(seen[0]!.args.join(' ').includes('npm ci --ignore-scripts') && !seen[0]!.args.includes('--unshare-net'));
  assert.ok(seen[1]!.args.join(' ').includes('npm test') && seen[1]!.args.includes('--unshare-net'));
  for (const call of seen) {
    assert.equal(call.timeoutMs, 7000);
    assert.deepEqual(call.files, ['app.txt']);
    assert.deepEqual(Object.keys(call.env).sort(), ['AGENT_MUT_SANDBOX', 'HOME', 'PATH', 'TMPDIR', 'npm_config_cache']);
    assert.ok(call.cwd.startsWith(realpathSync(tmpdir())));
    assert.ok(!call.cwd.startsWith(process.cwd()));
  }
  // The copy has no .git, and is gone with its home and temporary directory.
  assert.ok(!existsSync(from.dir!));
});

test('the first command that fails stops the run; its output is cut to the last 200 lines', async () => {
  const calls: string[][] = [];
  const execute: Execute = async (_program, args) => {
    calls.push(args);
    const failing = args.includes('tsc');
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n');
    return { code: failing ? 2 : 0, stdout: lines, stderr: '' };
  };
  const result = (await runChecks(source(), { install: [], commands: [['npm', 'run', 'lint'], ['npx', 'tsc'], ['npm', 'test']], timeoutSeconds: 5 }, { execute, lookup: has(['bwrap']) })) as Extract<CheckRun, { status: 'done' }>;
  assert.equal(result.passed, false);
  assert.equal(calls.length, 2);
  assert.equal(result.failed!.exitCode, 2);
  assert.equal(result.failed!.output.split('\n').length, 200);
  assert.ok(result.failed!.output.startsWith('line 101') && result.failed!.output.endsWith('line 300'));
  const feedback = failureFeedback(result.failed!);
  assert.match(feedback, /`npx tsc` failed .*exit code 2/);
  assert.match(feedback, /line 300/);
});

test('the copy is removed also after a failure, and a refused path runs nothing', async () => {
  const from = source();
  const execute: Execute = async () => {
    throw new Error('spawn x ENOENT');
  };
  const result = (await runChecks(from, { install: [], commands: [['x']], timeoutSeconds: 5 }, { execute, lookup: has(['bwrap']) })) as Extract<CheckRun, { status: 'done' }>;
  assert.equal(result.failed!.status, 'error');
  assert.ok(!existsSync(from.dir!));

  let ran = false;
  const refused = await runChecks(source(), { install: [], commands: [['x']], timeoutSeconds: 5 }, {
    execute: async () => ((ran = true), { code: 0, stdout: '', stderr: '' }),
    lookup: has(['sandbox-exec']),
    nodePath: '/opt/no"de/bin/node',
  });
  assert.equal(refused.status, 'cannot');
  assert.equal(ran, false);
});

test('the check results section replaces an older one and keeps the other text', () => {
  const done = { status: 'done' as const, commit: 'abcdef1234', passed: false, steps: [
    { step: 'check' as const, command: ['npm', 'test'], status: 'failed' as const, exitCode: 1, output: 'boom' },
  ] };
  const section = describeCheckResults({ ...done, failed: done.steps[0] });
  assert.match(section, /^## Check results\n\nCommit `abcdef1`: a check failed\./);
  assert.match(section, /- fail \(check\): `npm test`, exit code 1/);
  assert.match(section, /```\nboom\n```/);
  const once = withCheckResults('Say hello.\n\n## Notes\n\nkeep', section);
  assert.match(once, /Say hello\.[\s\S]*## Notes[\s\S]*## Check results/);
  const second = withCheckResults(once, describeCheckResults({ ...done, passed: true, steps: [{ ...done.steps[0]!, status: 'passed' }] }));
  assert.equal(second.match(/## Check results/g)!.length, 1);
  assert.match(second, /all checks passed/);
  assert.ok(!second.includes('boom'));
  assert.ok(second.includes('## Notes\n\nkeep'));
  assert.equal(tail('a\nb\nc\n', 2), 'b\nc');
});

// ---------------------------------------------------------------------------
// Real processes.

test('a command that runs past its limit is stopped with everything it started', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-mut-timeout-'));
  const pidFile = join(dir, 'pid');
  const started = Date.now();
  await assert.rejects(run('sh', ['-c', `sleep 30 & echo $! > "${pidFile}"; wait`], { timeoutMs: 300, killGroup: true }), /was stopped/);
  assert.ok(Date.now() - started < 10_000);
  const child = Number(readFileSync(pidFile, 'utf8').trim());
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.throws(() => process.kill(child, 0), /ESRCH/);
});

test('the environment of a real command holds no variable of agent-mut', { skip: !existsSync('/usr/bin/env') }, async () => {
  process.env.GH_TOKEN = 'secret-token';
  try {
    const env = buildEnv({ home: tmpdir(), tmp: tmpdir() });
    const result = await run('/usr/bin/env', [], { env, cleanEnv: true });
    assert.ok(!result.stdout.includes('GH_TOKEN') && !result.stdout.includes('secret-token'));
    assert.deepEqual(result.stdout.trim().split('\n').map((line) => line.split('=')[0]).sort(), ['AGENT_MUT_SANDBOX', 'HOME', 'PATH', 'TMPDIR', 'npm_config_cache']);
  } finally {
    delete process.env.GH_TOKEN;
  }
});

test('inside the macOS sandbox the real home is unreadable, writes stay in three directories, and the check step has no network', { skip: process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec') || process.env.AGENT_MUT_SANDBOX === '1' }, async () => {
  const outside = join('/private/tmp', `agent-mut-sandbox-${process.pid}`);
  const result = (await runChecks(
    source(),
    {
      install: [],
      commands: [
        // A control: the copy and the home directory are writable.
        ['sh', '-c', 'touch app.copy && touch "$HOME/ok" && touch "$TMPDIR/ok"'],
        // git works inside the profile (it loads the real git from the developer directory).
        ['sh', '-c', 'git init -q && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m x'],
      ],
      timeoutSeconds: 30,
    },
    {},
  )) as Extract<CheckRun, { status: 'done' }>;
  assert.equal(result.passed, true, result.failed?.output);

  const denied = async (command: string[]): Promise<boolean> => {
    const outcome = (await runChecks(source(), { install: [], commands: [command], timeoutSeconds: 30 }, {})) as Extract<CheckRun, { status: 'done' }>;
    return !outcome.passed;
  };
  assert.equal(await denied(['ls', homedir()]), true);
  assert.equal(await denied(['sh', '-c', `touch "${outside}"`]), true);
  assert.ok(!existsSync(outside));
  assert.equal(await denied(['curl', '-sS', '-m', '8', '--fail', 'https://example.com']), true);
});
