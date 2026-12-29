// What an owner still holds from features that are removed is neither shown nor restored, and the files under
// `.agent-mut/views/` (customizations and saved screens) are never opened, written or deleted.

import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import * as commands from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { doctor } from '../src/cli/doctor.ts';
import { Store } from '../src/core/store.ts';
import { AutoSync } from '../src/github/autosync.ts';
import { syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { createApp } from '../src/server.ts';
import { FakeGitHub, FakeLlm, settle, tempProject, until, workspace } from './helpers.ts';
import { CUSTOMIZATION_NAME, SCREEN_NAME, VIEWS_ISSUE_BODY, writeCustomization, writeSavedScreen, writeStoredCustomization } from './owner-files.ts';
import { written } from './written.ts';

/** The calls of `node:fs` that open, write, move or delete a file or a folder. */
const SYNC = ['readFileSync', 'readdirSync', 'opendirSync', 'openSync', 'writeFileSync', 'appendFileSync', 'truncateSync', 'copyFileSync', 'cpSync', 'renameSync', 'unlinkSync', 'rmSync', 'createReadStream', 'createWriteStream'] as const;
const PROMISED = ['readFile', 'readdir', 'opendir', 'open', 'writeFile', 'appendFile', 'truncate', 'copyFile', 'cp', 'rename', 'unlink', 'rm'] as const;

interface Spy {
  calls: ReadonlyArray<{ arguments: unknown[] }>;
  resetCalls(): void;
}

// By the end of the path: the temporary folder may also be named by its real path.
const VIEWS = join('.agent-mut', 'views');

/** Watches those calls; returns the ones so far that named something in the `views` folder, and forgets them. */
function watch(t: TestContext): () => string[] {
  // Without an implementation the mock calls the function it replaces.
  const watched = (object: object, name: string): Spy => t.mock.method(object as Record<string, () => void>, name).mock as unknown as Spy;
  const spies = [
    ...SYNC.map((name) => ({ name: name as string, spy: watched(fs, name) })),
    ...PROMISED.map((name) => ({ name: `promises.${name}`, spy: watched(fs.promises, name) })),
  ];
  // The named imports of every module follow the watched functions.
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return () => {
    const found = spies.flatMap(({ name, spy }) =>
      spy.calls.flatMap((call) => (call.arguments.slice(0, 2).some((value) => String(value).includes(VIEWS)) ?[`${name} ${String(call.arguments[0])}`] : [])),
    );
    for (const { spy } of spies) spy.resetCalls();
    return found;
  };
}

/** Runs `work` without letting what it writes to stdout through, and returns that text. */
async function output(work: () => Promise<unknown>): Promise<string> {
  let out = '';
  const write = process.stdout.write;
  // Only strings are the command's: the test runner reports through the same stream in bytes.
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string') return Reflect.apply(write, process.stdout, [chunk, ...rest]) as boolean;
    out += chunk;
    return true;
  }) as typeof process.stdout.write;
  try {
    await work();
    return out;
  } finally {
    process.stdout.write = write;
  }
}

/** What the fixtures hold that nothing may show. */
const HIDDEN = [CUSTOMIZATION_NAME, SCREEN_NAME, 'Amber otter heading'];
const assertHidden = (text: string, label: string): void => {
  for (const hidden of HIDDEN) assert.ok(!text.includes(hidden), `${label}: ${hidden}`);
};

test('the stored customization and the saved screen are not shown', async () => {
  const dir = tempProject();
  writeStoredCustomization(new Store(dir).dir);
  writeSavedScreen(new Store(dir).dir);
  const space = workspace({ dir });
  await settle();
  const shown = written(space, APP_SURFACE);
  assert.match(shown, /## Board/);
  assertHidden(shown, 'app');
  assertHidden(JSON.stringify(space.state.all()), 'app state');
});

test('the files of the views are never opened, stay as they were and cause no error: app start, render, sync, automatic sync, rebuild and doctor', async (t) => {
  const dir = tempProject();
  const state = new Store(dir).dir;
  const spec = new Store(dir).createSpec({ title: 'Login' });
  // What an agent of an earlier version holds: a screen of its own, and a component that nothing knows any more.
  const screen = [{ id: 'root', component: 'Column', children: ['gone'] }, { id: 'gone', component: 'HtmlFrame', html: '<p>old</p>' }];
  new Store(dir).saveAgent({ name: 'helper', description: 'Helps.', instructions: 'Help.', tools: [], interface: screen, dirty: true });
  const interfaceNow = (): unknown => new Store(dir, { readOnly: true }).getAgent('helper')!.interface;
  const folder = join(state, 'views', 'custom');
  writeStoredCustomization(state);
  writeCustomization(state, 'spec-editor', [{ op: 'hide', target: 'spec_body' }]);
  // An empty one and a broken one, which earlier versions deleted and reported.
  writeCustomization(state, 'archived', []);
  fs.writeFileSync(join(folder, 'activity.json'), 'not JSON');
  const saved = writeSavedScreen(state);
  const names = readdirSync(folder).sort();
  const files = [...names.map((name) => join(folder, name)), saved];
  const contents = (): Buffer[] => files.map((file) => readFileSync(file));
  const before = contents();
  // A file that cannot be read: whatever opens it fails. It is made readable again to compare it.
  chmodSync(saved, 0o000);
  t.after(() => chmodSync(saved, 0o644));

  const touched = watch(t);
  // The watch sees a read, so that an empty list below says something. One read may be seen as more than one call:
  // `readFileSync` can open the file with `openSync`, which is watched too.
  const board = join(folder, 'board.json');
  readFileSync(board);
  const seen = touched();
  assert.ok(seen.includes(`readFileSync ${board}`), seen.join('\n'));
  assert.ok(seen.every((call) => call.endsWith(` ${board}`)), seen.join('\n'));

  const github = new FakeGitHub();
  // The views issue of an earlier version is on GitHub as well.
  const { number } = await github.createIssue({ title: 'agent-mut views', body: VIEWS_ISSUE_BODY, labels: ['agent-mut:views'] });
  const issue = structuredClone(github.issues[0]);
  const app = createApp({ store: new Store(dir), llm: new FakeLlm(), github: undefined, langfuse: noopLangfuse });
  await settle();
  app.runtime.context.dashboard.openSpec(spec.id);
  await settle();
  const editor = written({ store: app.runtime.context.store, dashboard: app.runtime.context.dashboard }, EDITOR_SURFACE);
  assert.match(editor, /\*\*Spec \(Markdown\):\*\*/);
  assertHidden(editor, 'editor');
  assertHidden(JSON.stringify(app.state.all()), 'app start');
  assert.deepEqual(touched(), [], 'app start');

  const context = (positionals: string[]): CommandContext =>
    ({ values: {}, positionals, port: 1, store: new Store(dir), github, langfuse: noopLangfuse, safeLangfuse: () => noopLangfuse, langfuseReader: undefined, newLlm: () => new FakeLlm() }) as unknown as CommandContext;
  for (const name of ['render', 'sync', 'rebuild'] as const) {
    let code: number | undefined;
    const out = await output(async () => (code = await commands[name](context([name]))));
    assert.equal(code, 0, `${name}: ${out}`);
    assertHidden(out, name);
    assert.deepEqual(touched(), [], name);
  }

  const auto = new AutoSync(new Store(dir), github, { editing: () => undefined, changed: () => {}, problem: (text) => assert.fail(text) }, { intervalMs: 60_000, settleMs: 5, maxBackoffMs: 60_000 });
  try {
    auto.start();
    await until(() => auto.runs >= 1 && !auto['running'], { timeoutMs: 30_000 });
  } finally {
    auto.stop();
  }
  assert.deepEqual(touched(), [], 'automatic sync');

  // With the repository, so that the rebuild check compares the workspace with what is shared; nothing of this machine
  // decides whether it passes.
  let code: number | undefined;
  const report = await output(
    async () =>
      (code = await doctor(
        { cwd: dir, port: 1, noGithub: true, json: true },
        { has: () => true, env: {}, github: { repo: github.repo, role: async () => 'admin' }, gitRepo: async () => true, mcp: { cwd: dir, home: tempProject() } },
      )),
  );
  assert.equal(code, 0, report);
  assert.match(report, /"name": ?"state"/);
  assert.match(report, /"name": ?"rebuild"/);
  assert.doesNotMatch(report, /custom|screen|agent-mut:views/i);
  assert.deepEqual(touched(), [], 'doctor');

  assert.deepEqual(github.issues.find((one) => one.number === number), issue);
  assert.deepEqual(interfaceNow(), screen);
  // The sync did share the agent, with its screen as it was.
  assert.ok(github.issues.some((one) => one.body.includes('HtmlFrame')), 'the agent was not shared');

  chmodSync(saved, 0o644);
  assert.deepEqual(readdirSync(folder).sort(), names);
  assert.deepEqual(readdirSync(join(state, 'views', 'screens')), ['amber-otter-1.json']);
  assert.deepEqual(contents(), before);
  assert.deepEqual(new Store(dir).activity().filter((entry) => entry.agent === 'views' || entry.agent === 'screens'), []);
});

// No sync reads the views issue any more, so what it holds is not restored.
test('the fixture of a views issue is neither restored nor shown in a new workspace', async () => {
  const github = new FakeGitHub();
  await github.createIssue({ title: 'agent-mut views', body: VIEWS_ISSUE_BODY, labels: ['agent-mut:views'] });
  const space = workspace({ github });
  const { store } = space;
  await syncAll(store, github, { restore: true });
  await settle();
  assert.ok(!written(space, APP_SURFACE).includes(CUSTOMIZATION_NAME));
  assert.ok(!JSON.stringify(space.state.all()).includes(CUSTOMIZATION_NAME));
  assert.equal(existsSync(join(store.dir, 'views')), false);
});
