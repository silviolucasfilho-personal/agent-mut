import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LIMITS, Refused, createFileTools, globToRegExp, resolveInside } from '../src/agents/api-tools.ts';

/** A project directory with a sibling `outside` directory that must stay out of reach. */
function setup() {
  const base = mkdtempSync(join(tmpdir(), 'agent-mut-tools-'));
  const cwd = join(base, 'project');
  const outside = join(base, 'outside');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  mkdirSync(join(cwd, '.git'));
  mkdirSync(join(cwd, 'node_modules/pkg'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(cwd, 'src/a.ts'), 'one\ntwo needle\nthree\n');
  writeFileSync(join(cwd, 'src/b.md'), 'needle again\n');
  writeFileSync(join(cwd, '.git/config'), 'secret needle');
  writeFileSync(join(cwd, 'node_modules/pkg/index.js'), 'needle');
  writeFileSync(join(cwd, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
  writeFileSync(join(outside, 'secret.txt'), 'outside needle');
  symlinkSync(join(outside, 'secret.txt'), join(cwd, 'link.txt'));
  symlinkSync(outside, join(cwd, 'linkdir'));
  symlinkSync(join(cwd, 'src/a.ts'), join(cwd, 'inner.txt'));
  return { cwd, outside, edit: createFileTools(cwd, 'edit'), read: createFileTools(cwd, 'read') };
}

test('resolveInside refuses empty, absolute and escaping paths and anything under .git', () => {
  const { cwd } = setup();
  for (const bad of ['', '  ', '../x', '/etc/passwd', 'a/../../x', '.git/config', 'src/../.git/config', '.GIT/config', 'x\0y', 5]) {
    assert.throws(() => resolveInside(cwd, bad, { write: false }), Refused, String(bad));
  }
  assert.doesNotThrow(() => resolveInside(cwd, 'src/../src/a.ts', { write: false }));
  assert.doesNotThrow(() => resolveInside(cwd, 'new/dir/file.txt', { write: true }));
});

test('symlinks: a link that leaves the directory is refused for reading and writing; one inside may be read, never written', () => {
  const { cwd } = setup();
  for (const write of [false, true]) {
    assert.throws(() => resolveInside(cwd, 'link.txt', { write }), Refused);
    assert.throws(() => resolveInside(cwd, 'linkdir', { write }), Refused);
    assert.throws(() => resolveInside(cwd, 'linkdir/secret.txt', { write }), Refused);
  }
  assert.throws(() => resolveInside(cwd, 'linkdir/new.txt', { write: true }), Refused);
  assert.throws(() => resolveInside(cwd, 'inner.txt', { write: true }), Refused);
  assert.doesNotThrow(() => resolveInside(cwd, 'inner.txt', { write: false }));
});

test('a symlink inside the directory that points at .git is refused', () => {
  const { cwd, edit } = setup();
  symlinkSync(join(cwd, '.git'), join(cwd, 'g'));
  for (const write of [false, true]) assert.throws(() => resolveInside(cwd, 'g/config', { write }), Refused);
  const result = edit.execute('read_file', { path: 'g/config', offset: 1, limit: 10 });
  assert.equal(result.isError, true);
  assert.equal(result.denied, 'read_file g/config');
});

test('tools: normal read, write and edit succeed; refusals are marked as denied', () => {
  const { cwd, outside, edit } = setup();
  const read = edit.execute('read_file', { path: 'src/a.ts', offset: 2, limit: 1 });
  assert.equal(read.isError, false);
  assert.match(read.text, /^two needle/);
  assert.equal(edit.execute('write_file', { path: 'new/f.txt', content: 'hello' }).isError, false);
  assert.equal(readFileSync(join(cwd, 'new/f.txt'), 'utf8'), 'hello');
  assert.equal(edit.execute('edit_file', { path: 'new/f.txt', old_text: 'ell', new_text: '$&' }).isError, false);
  assert.equal(readFileSync(join(cwd, 'new/f.txt'), 'utf8'), 'h$&o');

  for (const [tool, input] of [
    ['read_file', { path: '../project/../outside/secret.txt', offset: 1, limit: 10 }],
    ['read_file', { path: '/etc/passwd', offset: 1, limit: 10 }],
    ['read_file', { path: 'link.txt', offset: 1, limit: 10 }],
    ['read_file', { path: '.git/config', offset: 1, limit: 10 }],
    ['write_file', { path: 'link.txt', content: 'x' }],
    ['write_file', { path: 'linkdir/new.txt', content: 'x' }],
    ['edit_file', { path: 'link.txt', old_text: 'outside', new_text: 'x' }],
  ] as const) {
    const result = edit.execute(tool, input);
    assert.equal(result.isError, true, `${tool} ${input.path}`);
    assert.equal(result.denied, `${tool} ${input.path}`);
  }
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'outside needle');
  assert.equal(existsSync(join(outside, 'new.txt')), false);
});

test('read_file: a binary file is not returned; limits apply; bad input is an error, not a denial', () => {
  const { cwd, edit } = setup();
  const binary = edit.execute('read_file', { path: 'bin.dat', offset: 1, limit: 10 });
  assert.match(binary.text, /binary/);
  assert.equal(binary.denied, undefined);
  writeFileSync(join(cwd, 'long.txt'), Array.from({ length: LIMITS.lines + 50 }, (_, i) => `line ${i + 1}`).join('\n'));
  const long = edit.execute('read_file', { path: 'long.txt', offset: 1, limit: 100000 });
  assert.equal(long.text.split('\n').filter((l) => l.startsWith('line ')).length, LIMITS.lines);
  assert.match(long.text, /more lines follow/);
  writeFileSync(join(cwd, 'wide.txt'), 'x'.repeat(LIMITS.readBytes * 2));
  assert.ok(Buffer.byteLength(edit.execute('read_file', { path: 'wide.txt', offset: 1, limit: 10 }).text) < LIMITS.readBytes + 200);
  assert.equal(edit.execute('read_file', { path: 'src', offset: 1, limit: 1 }).isError, true);
  for (const input of [{ path: 'src/a.ts' }, { path: 1, offset: 1, limit: 1 }, { path: 'a', offset: 1.5, limit: 1 }, { path: 'a', offset: 1, limit: 1, extra: 1 }, null]) {
    const result = edit.execute('read_file', input);
    assert.match(result.text, /invalid input/);
    assert.equal(result.denied, undefined);
  }
  assert.equal(edit.execute('write_file', { path: 'big.txt', content: 'x'.repeat(LIMITS.write + 1) }).isError, true);
  assert.equal(existsSync(join(cwd, 'big.txt')), false);
});

test('list_files and search_files skip .git and node_modules and never follow symlinks; search is literal', () => {
  const { edit } = setup();
  const all = edit.execute('list_files', { pattern: '**' }).text.split('\n');
  assert.deepEqual(all, ['bin.dat', 'src/a.ts', 'src/b.md']);
  assert.equal(edit.execute('list_files', { pattern: '*.md' }).text, 'src/b.md');
  assert.equal(edit.execute('list_files', { pattern: 'src/*.ts' }).text, 'src/a.ts');
  assert.equal(edit.execute('list_files', { pattern: '*.nothing' }).text, 'no files match');
  assert.equal(edit.execute('search_files', { text: 'needle', glob: '**' }).text, 'src/a.ts:2: two needle\nsrc/b.md:1: needle again');
  assert.equal(edit.execute('search_files', { text: 'needle', glob: '*.md' }).text, 'src/b.md:1: needle again');
  // A regular expression is only text.
  assert.equal(edit.execute('search_files', { text: 'n.*dle', glob: '**' }).text, 'no matches');
  assert.equal(edit.execute('search_files', { text: '', glob: '**' }).isError, true);
});

test('list_files and search_files stop at their limits', () => {
  const { cwd, edit } = setup();
  mkdirSync(join(cwd, 'many'));
  for (let i = 0; i < LIMITS.list + 5; i++) writeFileSync(join(cwd, 'many', `f${i}.txt`), 'hit\nhit\n');
  assert.equal(edit.execute('list_files', { pattern: 'many/*' }).text.split('\n').length, LIMITS.list);
  assert.equal(edit.execute('search_files', { text: 'hit', glob: 'many/*' }).text.split('\n').length, LIMITS.matches);
});

test('edit_file fails unless old_text occurs exactly once', () => {
  const { cwd, edit } = setup();
  writeFileSync(join(cwd, 'dup.txt'), 'a b a');
  const twice = edit.execute('edit_file', { path: 'dup.txt', old_text: 'a', new_text: 'z' });
  assert.match(twice.text, /occurs 2 times/);
  const none = edit.execute('edit_file', { path: 'dup.txt', old_text: 'q', new_text: 'z' });
  assert.match(none.text, /occurs 0 times/);
  assert.equal(twice.isError && none.isError, true);
  assert.equal(readFileSync(join(cwd, 'dup.txt'), 'utf8'), 'a b a');
});

test('the tool set depends on the permission, and a writing call under read is refused', () => {
  const { cwd, read, edit } = setup();
  assert.deepEqual(read.tools.map((t) => t.name), ['read_file', 'list_files', 'search_files']);
  assert.deepEqual(edit.tools.map((t) => t.name), ['read_file', 'list_files', 'search_files', 'write_file', 'edit_file']);
  for (const tool of edit.tools) {
    assert.equal(tool.strict, true);
    const schema = tool.input_schema as unknown as { properties: object; required: string[]; additionalProperties: boolean };
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, Object.keys(schema.properties));
  }
  const result = read.execute('write_file', { path: 'x.txt', content: 'x' });
  assert.equal(result.isError, true);
  assert.equal(result.denied, 'write_file x.txt');
  assert.equal(existsSync(join(cwd, 'x.txt')), false);
  assert.equal(read.execute('run_shell', { command: 'ls' }).denied, 'run_shell');
});

test('globToRegExp: * stays in one directory, ** crosses them, other characters are literal', () => {
  assert.ok(globToRegExp('src/*.ts').test('src/a.ts'));
  assert.ok(!globToRegExp('src/*.ts').test('src/x/a.ts'));
  assert.ok(globToRegExp('**/*.ts').test('a.ts'));
  assert.ok(globToRegExp('**/*.ts').test('x/y/a.ts'));
  assert.ok(!globToRegExp('a.ts').test('abts'));
});
