// The views issue that earlier versions wrote: no sync fetches, creates, edits or closes it, the stored views stay on
// this machine, and the issue is never a spec.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { rebuild, sync } from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { Store } from '../src/core/store.ts';
import { AutoSync } from '../src/github/autosync.ts';
import { connectProject, syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { FakeGitHub, tempProject, until, workspace } from './helpers.ts';
import { VIEWS_ISSUE_BODY, writeSavedScreen, writeStoredCustomization } from './owner-files.ts';

const LABEL = 'agent-mut:views';

interface Call {
  name: string;
  args: unknown[];
}

/** The same GitHub, with every call made through it recorded. */
const recording = (github: FakeGitHub, calls: Call[]): FakeGitHub =>
  new Proxy(github, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        calls.push({ name: String(name), args });
        return value.apply(target, args) as unknown;
      };
    },
  });

/** The calls that name the views issue: by its label, or by its number. */
const touching = (calls: Call[], number: number): Call[] => calls.filter((call) => call.args[0] === number || JSON.stringify(call.args).includes(LABEL));

/** Each command that syncs, on the workspace of one project. */
const COMMANDS: Array<[string, (space: ReturnType<typeof workspace>, github: FakeGitHub) => Promise<unknown>]> = [
  ['the sync action', async ({ act }) => act('sync.run')],
  ['agent-mut sync', async ({ store }, github) => assert.equal(await sync(command(store, github, 'sync')), 0)],
  ['agent-mut rebuild', async ({ store }, github) => assert.equal(await rebuild(command(store, github, 'rebuild')), 0)],
  [
    'automatic sync',
    async ({ store }, github) => {
      const auto = new AutoSync(store, github, { editing: () => undefined, changed: () => {}, problem: (text) => assert.fail(text) }, { intervalMs: 60_000, settleMs: 5, maxBackoffMs: 60_000 });
      const done = (runs: number): Promise<void> => until(() => auto.runs >= runs && !auto['running'], { timeoutMs: 30_000 });
      try {
        auto.start();
        await done(1);
        // A local change is shared after it settles.
        store.createSpec({ title: 'Logout' });
        await done(2);
      } finally {
        auto.stop();
      }
    },
  ],
];

const command = (store: Store, github: FakeGitHub, name: string): CommandContext =>
  ({ values: {}, positionals: [name], port: 1, store, github, langfuse: noopLangfuse, safeLangfuse: () => noopLangfuse }) as unknown as CommandContext;

test('no sync fetches, creates, edits or closes the views issue, with stored views present or not', async () => {
  for (const [name, run] of COMMANDS) {
    for (const stored of [true, false]) {
      const github = new FakeGitHub();
      const { number } = await github.createIssue({ title: 'agent-mut views', body: VIEWS_ISSUE_BODY, labels: [LABEL] });
      const issue = structuredClone(github.issues[0]);
      const dir = tempProject();
      const views = join(new Store(dir).dir, 'views');
      const files: string[] = stored ? [writeStoredCustomization(new Store(dir).dir), writeSavedScreen(new Store(dir).dir)] : [];
      const before = files.map((file) => readFileSync(file, 'utf8'));
      // Files that cannot be read: whatever opens one fails. They are made readable again to compare them.
      for (const file of files) chmodSync(file, 0o000);
      const calls: Call[] = [];
      const view = recording(github, calls);
      const space = workspace({ dir, github: view });
      space.store.createSpec({ title: 'Login' });

      await run(space, view);

      const label = `${name}, ${stored ? 'with' : 'without'} stored views`;
      assert.ok(calls.some((call) => call.name === 'createIssue'), `${label}: nothing was synced`);
      assert.deepEqual(touching(calls, number), [], label);
      assert.deepEqual(github.issues[0], issue, label);
      for (const file of files) chmodSync(file, 0o644);
      assert.deepEqual(files.map((file) => readFileSync(file, 'utf8')), before, label);
      assert.deepEqual(space.store.activity().filter((entry) => entry.agent === 'views' || entry.agent === 'screens'), [], label);
      // Nothing of the issue arrives here, and nothing is noted of what was synced.
      assert.equal(existsSync(views), stored, label);
      assert.equal(existsSync(join(views, 'synced.json')), false, label);
    }
  }
});

test('neither the views issue nor a run issue is a spec or a card of the Project', async () => {
  const github = new FakeGitHub();
  const { store } = workspace({ github });
  const views = await github.createIssue({ title: 'agent-mut views', body: VIEWS_ISSUE_BODY, labels: [LABEL, 'spec'] });
  const run = await github.createIssue({ title: 'a run', body: '', labels: ['agent-mut:run', 'spec'] });
  store.createSpec({ title: 'Login', column: 'spec' });
  await connectProject(store, github);
  await syncAll(store, github);
  assert.deepEqual(store.allSpecs().map((spec) => spec.title), ['Login']);
  const cards = [...github.projects.values()][0]!.items.map((item) => item.issue);
  assert.ok(!cards.includes(views.number) && !cards.includes(run.number));
  assert.equal((await github.getIssue(views.number)).body, VIEWS_ISSUE_BODY);
});
