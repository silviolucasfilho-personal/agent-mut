import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkMcp, exitCode } from '../src/cli/doctor.ts';
import { HELP } from '../src/cli/help.ts';
import { mcpInstall } from '../src/cli/mcp-install.ts';
import type { McpInstallOptions } from '../src/cli/mcp-install.ts';
import { editJson } from '../src/mcp/config-json.ts';
import { editToml } from '../src/mcp/config-toml.ts';
import { entryFor, formOf } from '../src/mcp/entry.ts';
import { fakeDeps } from './doctor-fakes.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function dirs(): { cwd: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), 'mcp-install-'));
  const cwd = join(root, 'work');
  const home = join(root, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  return { cwd, home };
}

const put = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const read = (path: string): string => readFileSync(path, 'utf8');
const run = (action: 'install' | 'uninstall', at: { cwd: string; home: string }, options: Partial<McpInstallOptions> = {}) =>
  mcpInstall(action, { ...at, global: false, dryRun: false, has: (program) => program === 'agent-mut', ...options });

const ENTRY = { command: 'agent-mut', args: ['mcp', 'serve'] };
const text = (edit: ReturnType<typeof editJson>): string => {
  assert.ok('text' in edit, 'refusal' in edit ? edit.refusal : '');
  return edit.text;
};
const add = (source: string | undefined): string => text(editJson(source, 'mcpServers', 'agent-mut', ENTRY));
const remove = (source: string): string => text(editJson(source, 'mcpServers', 'agent-mut', undefined));

test('JSON: adding and removing keeps every other byte, with any indentation and CRLF', () => {
  for (const source of [
    '{\n  "mcpServers": {\n    "other": { "command": "x",   "args": ["}", "\\""] }\n  },\n  "n": 1.5e3\n}\n',
    '{\r\n\t"mcpServers": {\r\n\t\t"other": {}\r\n\t}\r\n}',
    '{"mcpServers":{"other":{}},"a":[{}]}',
    '{\n  "mcpServers": {}\n}\n',
  ]) {
    const added = add(source);
    assert.deepEqual(JSON.parse(added).mcpServers['agent-mut'], ENTRY);
    assert.equal(add(added), added, 'twice is once');
    assert.equal(remove(added), source);
    if (source.includes('\r\n')) assert.ok(!/[^\r]\n/.test(added));
  }
});

test('JSON: the entry is removed when first, in the middle, last or alone; a missing map or file is made', () => {
  const own = '"agent-mut": {"command": "old"}';
  const file = (...members: string[]): string => `{\n  "mcpServers": {\n    ${members.join(',\n    ')}\n  }\n}\n`;
  const [a, b] = ['"a": 1', '"b": 2'];
  assert.equal(remove(file(own, a, b)), file(a, b));
  assert.equal(remove(file(a, own, b)), file(a, b));
  assert.equal(remove(file(a, b, own)), file(a, b));
  assert.equal(remove(file(own)), '{\n  "mcpServers": {}\n}\n');
  for (const source of [undefined, '', '{}', '{\n  "theme": "dark"\n}\n']) assert.deepEqual(JSON.parse(add(source)).mcpServers['agent-mut'], ENTRY);
  assert.ok(add('{\n  "theme": "dark"\n}\n').startsWith('{\n  "theme": "dark",\n  "mcpServers": {'));
});

test('JSON: what cannot be edited safely is refused', () => {
  for (const source of ['{ // c\n}', '{"a":1,}', '[]', '{"mcpServers": []}', '{"mcpServers":{},"mcpServers":{}}', '{"mcpServers":{"agent-mut":1,"agent-mut":2}}']) {
    assert.ok('refusal' in editJson(source, 'mcpServers', 'agent-mut', ENTRY), source);
  }
});

const PATH = ['mcp_servers', 'agent-mut'];
const toml = (source: string | undefined, args: string[] = ENTRY.args): string => text(editToml(source, PATH, { command: 'agent-mut', args }));
const untoml = (source: string): string => text(editToml(source, PATH, undefined));
const BLOCK = '[mcp_servers.agent-mut]\ncommand = "agent-mut"\nargs = ["mcp", "serve"]\n';

test('TOML: adding and removing leaves comments, other tables and multi-line strings as they are', () => {
  for (const source of [
    '# mine\nmodel = "x" # c\n\n[mcp_servers.other]\nargs = [\n  "a", # ]\n]\n',
    'note = """\n[mcp_servers.agent-mut]\n"""\nraw = \'\'\'\n[x]\n\'\'\'\n\n',
    '[a]\r\nb = 1\r\n',
  ]) {
    const added = toml(source);
    assert.ok(added.startsWith(source));
    assert.equal(toml(added), added, 'twice is once');
    assert.equal(untoml(added), source);
    if (source.includes('\r\n')) assert.ok(!/[^\r]\n/.test(added));
  }
  assert.equal(toml(undefined), BLOCK);
  assert.equal(untoml(BLOCK), '');
});

test('TOML: the table is replaced where it is; sub-tables stay on install and go on uninstall', () => {
  const env = '[mcp_servers."agent-mut".env]\nA = "1"\n';
  const next = '# about b\n[b]\nc = 1\n';
  const source = `[a]\n\n[mcp_servers.'agent-mut']\ncommand = "old"\n\n${env}\n${next}`;
  assert.equal(toml(source), `[a]\n\n${BLOCK}\n${env}\n${next}`);
  assert.equal(untoml(source), `[a]\n\n${next}`);
});

test('TOML: the project path is escaped', () => {
  assert.ok(toml('', ['a"b\\c\u007f']).includes('args = ["a\\"b\\\\c\\u007F"]'));
});

test('TOML: what cannot be followed is refused', () => {
  for (const source of [
    'a = "open\n',
    'a = """open\n',
    'a = [1,\n',
    'a = ]\n',
    'a =\n',
    '[a\n',
    'just text\n',
    'mcp_servers = { other = {} }\n',
    'mcp_servers.agent-mut.command = "x"\n',
    '[mcp_servers]\nagent-mut = { command = "x" }\n',
    '[[mcp_servers]]\n',
    `${BLOCK}${BLOCK}`,
  ]) {
    assert.ok('refusal' in editToml(source, PATH, { command: 'agent-mut', args: [] }), source);
  }
});

test('install and uninstall for Claude Code change only the entry, and --global uses the user file', () => {
  const at = dirs();
  const file = join(at.cwd, '.mcp.json');
  const source = '{\n  "mcpServers": {\n    "other": { "command": "x" }\n  }\n}\n';
  put(file, source);
  assert.equal(run('install', at, { harness: 'claude' }).code, 0);
  assert.deepEqual(JSON.parse(read(file)).mcpServers, { other: { command: 'x' }, 'agent-mut': ENTRY });
  const once = read(file);
  run('install', at, { harness: 'claude' });
  assert.equal(read(file), once);
  run('uninstall', at, { harness: 'claude' });
  assert.equal(read(file), source);
  assert.deepEqual(readdirSync(at.home), []);
  run('install', at, { harness: 'claude', global: true });
  assert.deepEqual(JSON.parse(read(join(at.home, '.claude.json'))).mcpServers['agent-mut'], ENTRY);
  assert.equal(read(file), source);
});

test('each other harness gets its file and format; only a user-only file names the project, and not with --global', () => {
  const at = dirs();
  const named = ['mcp', 'serve', '--project', at.cwd];
  for (const harness of ['codex', 'agy', 'cursor-agent', 'opencode']) assert.equal(run('install', at, { harness }).code, 0);
  const codex = join(at.home, '.codex', 'config.toml');
  const agy = join(at.home, '.gemini', 'config', 'mcp_config.json');
  assert.equal(read(codex), `[mcp_servers.agent-mut]\ncommand = "agent-mut"\nargs = [${named.map((a) => JSON.stringify(a)).join(', ')}]\n`);
  assert.deepEqual(JSON.parse(read(agy)).mcpServers['agent-mut'].args, named);
  assert.deepEqual(JSON.parse(read(join(at.cwd, '.cursor', 'mcp.json'))).mcpServers['agent-mut'], ENTRY);
  assert.deepEqual(JSON.parse(read(join(at.cwd, 'opencode.json'))).mcp['agent-mut'], { type: 'local', command: ['agent-mut', 'mcp', 'serve'] });
  for (const harness of ['codex', 'agy', 'cursor-agent', 'opencode']) run('install', at, { harness, global: true });
  assert.equal(read(codex), BLOCK);
  assert.deepEqual(JSON.parse(read(agy)).mcpServers['agent-mut'].args, ['mcp', 'serve']);
  assert.ok(existsSync(join(at.home, '.cursor', 'mcp.json')));
  assert.ok(existsSync(join(at.home, '.config', 'opencode', 'opencode.json')));
});

test('without --harness: install takes what is on the PATH, uninstall every harness', () => {
  const at = dirs();
  assert.match(run('install', at).stdout, /No harness was found/);
  assert.deepEqual([...readdirSync(at.cwd), ...readdirSync(at.home)], []);
  const result = run('install', at, { has: (program) => program === 'claude' || program === 'pi' });
  assert.match(result.stdout, /pi \(Pi\): no known MCP configuration, nothing written/);
  assert.ok(!result.stdout.includes('codex'));
  assert.deepEqual(readdirSync(at.cwd), ['.mcp.json']);
  assert.deepEqual(readdirSync(at.home), []);
  const removed = run('uninstall', at);
  assert.equal(removed.code, 0);
  assert.match(removed.stdout, /claude .*removed from/);
  assert.match(removed.stdout, /codex .*no agent-mut entry/);
  assert.deepEqual(readdirSync(at.home), [], 'a missing file is not created');
  assert.equal(run('install', at, { harness: 'nope' }).code, 1);
});

test('--dry-run writes nothing and prints only the entry', () => {
  const at = dirs();
  const added = run('install', at, { harness: 'codex', dryRun: true });
  assert.match(added.stdout, /would be added to .*config\.toml\n {4}\[mcp_servers\.agent-mut\]/);
  assert.deepEqual(readdirSync(at.home), []);
  const file = join(at.cwd, '.mcp.json');
  put(file, '{"mcpServers":{"other":{"env":{"KEY":"s3cret"}},"agent-mut":{"command":"old"}}}');
  const before = read(file);
  for (const action of ['install', 'uninstall'] as const) {
    const result = run(action, at, { harness: 'claude', dryRun: true });
    assert.match(result.stdout, /agent-mut/);
    assert.ok(!result.stdout.includes('s3cret'));
    assert.equal(read(file), before);
  }
});

test('a file that cannot be edited stays, the others go on, and the exit code is 1', () => {
  const at = dirs();
  const file = join(at.cwd, '.mcp.json');
  put(file, '{ // comment\n}\n');
  const codex = join(at.home, '.codex', 'config.toml');
  put(codex, 'a = "open\n');
  const result = run('install', at, { has: (program) => ['claude', 'codex', 'opencode'].includes(program) });
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes(`${file} was not changed`) && result.stderr.includes(`${codex} was not changed`));
  assert.equal(read(file), '{ // comment\n}\n');
  assert.equal(read(codex), 'a = "open\n');
  assert.ok(existsSync(join(at.cwd, 'opencode.json')));
});

test('a write keeps the mode, a symlink and a byte order mark', () => {
  const at = dirs();
  const target = join(at.home, 'real.json');
  put(target, '\ufeff{}\n');
  chmodSync(target, 0o600);
  symlinkSync(target, join(at.cwd, '.mcp.json'));
  assert.equal(run('install', at, { harness: 'claude' }).code, 0);
  assert.ok(lstatSync(join(at.cwd, '.mcp.json')).isSymbolicLink());
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.ok(read(target).startsWith('\ufeff{') && read(target).includes('agent-mut'));
  assert.deepEqual(readdirSync(at.home), ['real.json']);
});

test('doctor says per harness where the server is registered; a missing one does not fail', () => {
  const at = dirs();
  run('install', at, { harness: 'claude' });
  run('install', at, { harness: 'claude', global: true });
  put(join(at.cwd, 'opencode.json'), 'not json');
  const checks = checkMcp(fakeDeps({ mcp: at }));
  const of = (id: string) => checks.find((c) => c.name === `mcp ${id}`)!;
  assert.equal(of('claude').found, `registered in ${join(at.cwd, '.mcp.json')} (project) and ${join(at.home, '.claude.json')} (user)`);
  assert.deepEqual([of('codex').level, of('codex').found], ['ok', 'not registered']);
  assert.equal(of('opencode').level, 'unknown');
  assert.match(of('opencode').found, /cannot read .*opencode\.json/);
  assert.equal(exitCode(checks), 0);
});

test('the command line installs what is on the PATH, without creating a workspace', () => {
  const at = dirs();
  const programs = join(at.home, 'bin');
  put(join(programs, 'claude'), '#!/bin/sh\n');
  chmodSync(join(programs, 'claude'), 0o755);
  execFileSync(process.execPath, [bin, 'mcp', 'install'], { cwd: at.cwd, env: { HOME: at.home, PATH: programs } });
  assert.deepEqual(readdirSync(at.cwd), ['.mcp.json']);
  assert.match(HELP, /agent-mut mcp install\|uninstall/);
});

const OTHER = '/elsewhere/agent-mut/bin/agent-mut.ts';

test('the entry is `agent-mut` when on the PATH, else this Node with this checkout; both forms are recognised', () => {
  assert.deepEqual(entryFor(['mcp', 'serve'], () => true), { command: 'agent-mut', args: ['mcp', 'serve'], form: 'path' });
  assert.deepEqual(entryFor(['mcp', 'serve'], () => false), { command: process.execPath, args: [bin, 'mcp', 'serve'], form: 'node' });
  assert.equal(formOf({ command: 'agent-mut', args: [] }), 'path');
  assert.equal(formOf({ command: '/old/bin/node', args: [OTHER, 'mcp', 'serve'] }), 'node');
  assert.equal(formOf({ command: '/usr/bin/node', args: ['/somewhere/server.js'] }), undefined);
  assert.equal(formOf({ command: 'python', args: [OTHER] }), undefined);
});

test('install says which form it writes, also with --dry-run; a second install replaces either form, uninstall removes it', () => {
  const at = dirs();
  const onPath = (program: string): boolean => program === 'agent-mut';
  const entries = (): unknown[] => [
    JSON.parse(read(join(at.cwd, '.mcp.json'))).mcpServers,
    JSON.parse(read(join(at.cwd, 'opencode.json'))).mcp,
    read(join(at.home, '.codex', 'config.toml')).match(/^\[mcp_servers\.agent-mut\]$/gm)!.length,
  ];
  const harnesses = ['claude', 'opencode', 'codex'];
  for (const harness of harnesses) {
    assert.match(run('install', at, { harness, has: () => false, dryRun: true }).stdout, /entry command would be Node .*agent-mut\.ts, because `agent-mut` is not on the PATH/);
    assert.match(run('install', at, { harness, has: onPath, dryRun: true }).stdout, /entry command would be `agent-mut`, which is on the PATH/);
    assert.match(run('install', at, { harness, has: () => false }).stdout, /entry command is Node /);
  }
  const serve = [bin, 'mcp', 'serve'];
  assert.deepEqual(entries(), [
    { 'agent-mut': { command: process.execPath, args: serve } },
    { 'agent-mut': { type: 'local', command: [process.execPath, ...serve] } },
    1,
  ]);
  for (const harness of harnesses) assert.match(run('install', at, { harness, has: onPath }).stdout, /replaced in[\s\S]*entry command is `agent-mut`/);
  assert.deepEqual(entries(), [{ 'agent-mut': ENTRY }, { 'agent-mut': { type: 'local', command: ['agent-mut', 'mcp', 'serve'] } }, 1]);
  for (const has of [onPath, () => false]) {
    for (const harness of harnesses) {
      run('install', at, { harness, has });
      assert.match(run('uninstall', at, { harness }).stdout, /removed from/);
      assert.match(run('uninstall', at, { harness }).stdout, /no agent-mut entry/);
    }
  }
});

test('without agent-mut on the PATH, the entry written for Claude Code starts from another directory and answers initialize', () => {
  const at = dirs();
  const empty = join(at.home, 'empty');
  mkdirSync(empty);
  const env = { HOME: at.home, PATH: empty, AGENT_MUT_LANGFUSE: 'off' };
  execFileSync(process.execPath, [bin, 'mcp', 'install', '--harness', 'claude'], { cwd: at.cwd, env });
  const entry = JSON.parse(read(join(at.cwd, '.mcp.json'))).mcpServers['agent-mut'];
  assert.equal(entry.command, process.execPath);
  assert.equal(entry.args[0], bin);
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: {} } };
  const result = spawnSync(entry.command, entry.args, { cwd: at.home, env, input: `${JSON.stringify(initialize)}\n`, timeout: 30_000 });
  assert.equal(result.status, 0, String(result.stderr));
  assert.equal(JSON.parse(String(result.stdout)).result.serverInfo.name, 'agent-mut');
});

test('with agent-mut on the PATH, the command line writes the entry as before', () => {
  const at = dirs();
  const programs = join(at.home, 'bin');
  put(join(programs, 'agent-mut'), '#!/bin/sh\n');
  chmodSync(join(programs, 'agent-mut'), 0o755);
  const out = execFileSync(process.execPath, [bin, 'mcp', 'install', '--harness', 'claude'], { cwd: at.cwd, env: { HOME: at.home, PATH: programs } });
  assert.match(String(out), /which is on the PATH/);
  assert.deepEqual(JSON.parse(read(join(at.cwd, '.mcp.json'))).mcpServers['agent-mut'], ENTRY);
});

test('doctor warns, naming `agent-mut mcp install`, for an entry that cannot be run, and is fine for one that can', () => {
  const at = dirs();
  const file = join(at.cwd, '.mcp.json');
  const plain = join(at.cwd, 'plain');
  put(plain, '');
  chmodSync(plain, 0o644);
  const claude = (command: string, args: string[], has = true) => {
    put(file, JSON.stringify({ mcpServers: { 'agent-mut': { command, args } } }));
    return checkMcp(fakeDeps({ mcp: at, has: () => has })).find((c) => c.name === 'mcp claude')!;
  };
  assert.equal(claude('agent-mut', ['mcp', 'serve']).level, 'ok');
  assert.equal(claude(process.execPath, [bin, 'mcp', 'serve']).level, 'ok');
  for (const [check, why] of [
    [claude('agent-mut', ['mcp', 'serve'], false), /`agent-mut` is not on the PATH/],
    [claude(join(at.cwd, 'gone', 'node'), [bin]), /does not exist or cannot be executed/],
    [claude(plain, [bin]), /cannot be executed/],
    [claude(process.execPath, [join(at.cwd, 'bin', 'agent-mut.ts')]), /bin\/agent-mut\.ts does not exist/],
  ] as const) {
    assert.equal(check.level, 'warn');
    assert.match(check.found, why);
    assert.match(check.todo!, /agent-mut mcp install/);
  }
});

test('doctor reads the command of a TOML and of an OpenCode entry', () => {
  const at = dirs();
  for (const harness of ['codex', 'opencode']) run('install', at, { harness, has: () => false });
  const level = (has: boolean): string[] => checkMcp(fakeDeps({ mcp: at, has: () => has })).filter((c) => /codex|opencode/.test(c.name)).map((c) => c.level);
  assert.deepEqual(level(false), ['ok', 'ok']);
  for (const harness of ['codex', 'opencode']) run('install', at, { harness });
  assert.deepEqual(level(true), ['ok', 'ok']);
  assert.deepEqual(level(false), ['warn', 'warn']);
});

test('the help of --dry-run lists mcp install|uninstall', () => {
  assert.match(HELP, /--dry-run {10}[\s\S]*mcp install\|uninstall:[\s\S]*--no-auto-sync/);
});

test('mcp serve --project serves that directory', () => {
  const at = dirs();
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_mut_spec_new', arguments: { title: 'Login' } } },
  ];
  const result = spawnSync(process.execPath, [bin, 'mcp', 'serve', '--project', at.cwd, '--port', '1', '--no-github'], {
    cwd: at.home,
    env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' },
    input: messages.map((message) => `${JSON.stringify(message)}\n`).join(''),
  });
  assert.equal(result.status, 0, String(result.stderr));
  assert.ok(existsSync(join(at.cwd, '.agent-mut', 'specs')));
  assert.ok(!existsSync(join(at.home, '.agent-mut')));
});
