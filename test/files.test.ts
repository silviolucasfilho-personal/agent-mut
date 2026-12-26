import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync,writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FILE_MISSING, FILE_REFUSED, FILE_TOO_LARGE, FILE_UNREADABLE, MAX_FILE_BYTES, listMarkdownFiles, readMarkdownFile } from '../src/core/files.ts';
import { NO_FILES } from '../src/agents/dashboard.ts';
import { refusedRequest } from '../src/core/failures.ts';
import { ClaudeCli } from '../src/agents/llm.ts';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { anyProgram, tempProject, workspace } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function write(dir: string, path: string, text = `# ${path}\n`): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** A Git project with files that may be opened and files that may not; `outside.md` is beside it. */
function project(): string {
  const parent = tempProject();
  const dir = join(parent, 'project');
  mkdirSync(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(parent, 'outside.md'), 'SECRET');
  write(dir, '.gitignore', '.env\nignored.md\n.agent-mut/\n');
  write(dir, '.env', 'SECRET');
  for (const path of ['README.md', 'UPPER.MD', 'notes.markdown', 'docs/a.md', '.agent-mut/agents/planner.md']) write(dir, path);
  for (const path of ['ignored.md', '.agent-mut/other.md', 'node_modules/p/x.md', '.git/x.md']) write(dir, path, 'SECRET');
  write(dir, 'code.ts', 'SECRET');
  symlinkSync(join(parent, 'outside.md'), join(dir, 'out.md'));
  symlinkSync('.env', join(dir, 'env.md'));
  symlinkSync('ignored.md', join(dir, 'to-ignored.md'));
  symlinkSync('loop.md', join(dir, 'loop.md'));
  symlinkSync('..', join(dir, 'docs', 'back'));
  return dir;
}

const LISTED = ['.agent-mut/agents/planner.md', 'README.md', 'UPPER.MD', 'docs/a.md', 'notes.markdown'];
const REFUSED = ['../outside.md', '/etc/hosts.md', 'docs/../README.md', '.env', 'code.ts', 'ignored.md', '.agent-mut/other.md', 'node_modules/p/x.md', '.git/x.md', 'out.md', 'env.md', 'to-ignored.md'];

test('the list holds the Markdown files that may be opened, sorted, and each of them opens', () => {
  const dir = project();
  assert.deepEqual(listMarkdownFiles(dir), LISTED);
  for (const path of LISTED) assert.equal(readMarkdownFile(dir, path), `# ${path}\n`);
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), '# README.md\n');
});

test('a path that is not allowed is refused', () => {
  const dir = project();
  for (const path of REFUSED) assert.throws(() => readMarkdownFile(dir, path), { message: FILE_REFUSED }, path);
  for (const path of ['nothing.md', '%2e%2e/outside.md']) assert.throws(() => readMarkdownFile(dir, path), { message: FILE_MISSING }, path);
});

test('without Git no ignore rules apply', () => {
  const dir = tempProject();
  write(dir, '.gitignore', 'a.md\n');
  write(dir, 'a.md');
  assert.deepEqual(listMarkdownFiles(dir), ['a.md']);
});

test('an empty file opens; a large one and an unreadable one say why not', () => {
  const dir = tempProject();
  write(dir, 'empty.md', '');
  write(dir, 'full.md', 'a'.repeat(MAX_FILE_BYTES));
  write(dir, 'large.md', 'a'.repeat(MAX_FILE_BYTES + 1));
  assert.equal(readMarkdownFile(dir, 'empty.md'), '');
  assert.equal(readMarkdownFile(dir, 'full.md').length, MAX_FILE_BYTES);
  assert.throws(() => readMarkdownFile(dir, 'large.md'), { message: FILE_TOO_LARGE });
  // Root reads a file whatever its mode.
  if (process.getuid?.() === 0) return;
  write(dir, 'locked.md');
  chmodSync(join(dir, 'locked.md'), 0);
  assert.throws(() => readMarkdownFile(dir, 'locked.md'), { message: FILE_UNREADABLE });
});

type FilesData = { rows: Array<{ path: string }>; empty: string; document: Array<{ content: string }>; error: string };

test('opening the Files tab lists the files; opening one shows it as it is on disk now', async () => {
  const dir = tempProject();
  const w = workspace({ dir });
  const files = (): FilesData => (w.surfaces.data('app') as { files: FilesData }).files;
  // A new workspace writes its agents as Markdown files, which the tab lists: without them the project has none.
  rmSync(join(dir, '.agent-mut', 'agents'), { recursive: true });
  await w.act('chat.context', { tab: 'Files' });
  assert.equal(files().empty, NO_FILES);
  write(dir, 'a.md', 'one');
  await w.act('files.list');
  assert.deepEqual(files().rows, [{ path: 'a.md' }]);
  await w.act('files.open', { path: 'a.md' });
  assert.deepEqual(files().document, [{ content: 'one' }]);
  write(dir, 'a.md', 'two');
  await w.act('chat.context', { tab: 'Board' });
  await w.act('chat.context', { tab: 'Files' });
  assert.deepEqual(files().document, [{ content: 'two' }]);
  await w.act('files.open', { path: '../a.md' });
  assert.deepEqual([files().document, files().error], [[], FILE_REFUSED]);
});

test('requests for a path that is not allowed return no content of it', async (t) => {
  const dir = project();
  const app = createApp({ store: new Store(dir), llm: new ClaudeCli(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.server.close());
  const address = app.server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  for (const path of REFUSED) {
    const response = await fetch(`${base}/a2ui/message?wait=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.0', action: { name: 'files.open', surfaceId: 'app', context: { path } } }),
    });
    assert.equal(((await response.json()) as { status: string }).status, `⚠ ${FILE_REFUSED}`, path);
    assert.doesNotMatch(await (await fetch(`${base}/a2ui/snapshot`)).text(), /SECRET/, path);
  }
  assert.equal((await fetch(`${base}/..%2foutside.md`)).status, 404);
});

function cli(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

test('render prints the list and a file, and refuses the same paths', async () => {
  const dir = project();
  const list = await cli(dir, ['render', '--tab', 'files']);
  assert.equal(list.code, 0, list.stderr);
  assert.ok(list.stdout.includes('README.md') && list.stdout.includes('docs/a.md'), list.stdout);
  assert.ok(!list.stdout.includes('ignored.md'), list.stdout);
  const file = await cli(dir, ['render', '--file', 'docs/a.md']);
  assert.equal(file.code, 0, file.stderr);
  assert.ok(file.stdout.includes('# docs/a.md'), file.stdout);
  for (const path of ['../outside.md', '.env', 'out.md', 'ignored.md']) {
    const refused = await cli(dir, ['render', '--file', path]);
    assert.equal(refused.code, 1, path);
    assert.equal(refused.stderr.trim(), refusedRequest({ outcome: 'nothing' }, { reason: FILE_REFUSED }).text);
    assert.equal(refused.stdout, '');
  }
  for (const other of [['--tab', 'board'], ['--spec', 's1'], ['--screen', 'x']]) {
    const mixed = await cli(dir, ['render', '--file', 'docs/a.md', ...other]);
    assert.equal(mixed.code, 1, other.join(' '));
    assert.equal(mixed.stdout, '');
  }
});
