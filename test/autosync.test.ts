import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { AutoSync } from '../src/github/autosync.ts';
import type { AutoSyncOptions } from '../src/github/autosync.ts';
import { syncAll, syncOnce } from '../src/github/sync.ts';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { anyProgram, FakeGitHub, FakeLlm, tempProject, until } from './helpers.ts';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const specIssues = (github: FakeGitHub) => github.issues.filter((issue) => issue.labels.includes('spec'));

function setup(t: TestContext, options: Partial<AutoSyncOptions> = {}, github = new FakeGitHub()) {
  const store = new Store(tempProject());
  const state = { editing: undefined as string | undefined, problems: [] as string[] };
  const auto = new AutoSync(
    store,
    github,
    { editing: () => state.editing, changed: () => {}, problem: (text) => state.problems.push(text) },
    // A long interval, so that only the trigger under test fires.
    { intervalMs: 60_000, settleMs: 20, maxBackoffMs: 60_000, ...options },
  );
  t.after(() => auto.stop());
  return { store, github, auto, state };
}

test('automatic sync is on by default and the choice is kept for the machine', () => {
  const store = new Store(tempProject());
  assert.equal(store.autoSync, true);
  store.setAutoSync(false);
  assert.equal(new Store(store.projectDir).autoSync, false);
});

test('a sync runs at the start and then on every interval, saying nothing when nothing moved', async (t) => {
  const { store, auto, github } = setup(t, { intervalMs: 30 });
  await syncAll(store, github);
  const logged = store.activity().length;
  auto.start();
  // A fourth start means the first three syncs have finished, so whatever they logged is in the activity.
  await until(() => auto.runs >= 4);
  assert.ok(auto.runs >= 3, `ran ${auto.runs} times`);
  assert.equal(store.activity().length, logged);
});

test('a burst of local changes is shared by one sync after they settle', async (t) => {
  const { store, auto, github } = setup(t);
  auto.start();
  await wait(30);
  assert.equal(auto.runs, 1);

  for (const title of ['One', 'Two', 'Three']) {
    store.createSpec({ title });
    await wait(5);
  }
  assert.equal(specIssues(github).length, 0);
  await wait(80);
  assert.equal(auto.runs, 2);
  assert.deepEqual(specIssues(github).map((issue) => issue.title), ['One', 'Two', 'Three']);
  assert.equal(store.unshared(), '');
  assert.match(store.activity().at(-1)!.message, /^Automatic sync finished: 3 shared, 0 pulled\.$/);
});

test('with automatic sync off only a manual sync runs, and turning it on shares at once', async (t) => {
  const { store, auto, github } = setup(t, { enabled: false });
  auto.start();
  store.createSpec({ title: 'Login' });
  await wait(60);
  assert.equal(auto.runs, 0);
  // The flag for this run did not change the saved choice.
  assert.equal(store.autoSync, true);

  await syncOnce(store, github);
  assert.equal(specIssues(github).length, 1);

  store.createSpec({ title: 'Logout' });
  auto.setOn(true);
  await wait(40);
  assert.equal(specIssues(github).length, 2);
  auto.setOn(false);
  assert.equal(store.autoSync, false);
  store.createSpec({ title: 'Reset' });
  await wait(60);
  assert.equal(specIssues(github).length, 2);
});

test('only one sync runs at a time', async (t) => {
  const { store, github } = setup(t);
  let running = 0;
  let most = 0;
  const list = github.listIssues.bind(github);
  github.listIssues = async (label, state) => {
    most = Math.max(most, ++running);
    await wait(10);
    running--;
    return list(label, state);
  };
  store.createSpec({ title: 'Login' });
  const [first, second] = await Promise.all([syncOnce(store, github), syncOnce(store, github)]);
  assert.equal(first, second);
  assert.equal(most, 1);
  assert.equal(specIssues(github).length, 1);
});

test('while GitHub fails the wait grows, the failure is reported once, and a change does not retry sooner', async (t) => {
  const { store, auto, github, state } = setup(t, { intervalMs: 20, maxBackoffMs: 50 });
  let down = true;
  const labels = github.ensureLabels.bind(github);
  github.ensureLabels = async (input) => {
    if (down) throw new Error('offline');
    return labels(input);
  };
  auto.start();
  await until(() => auto.failing);
  assert.equal(auto.runs, 1);
  assert.equal(auto.failing, true);

  // The next attempt is 40 ms away; a local change now does not bring it forward.
  store.createSpec({ title: 'Login' });
  // Stays: it checks that no sync happens within the settle time of the change, which only a fixed wait can show.
  await wait(15);
  assert.equal(auto.runs, 1);
  // Stays: the upper bound checks that the attempts do not come too often while GitHub fails, over a fixed time.
  await wait(150);
  // The lower bound is a count that must be reached: on a busy machine the timers fire late.
  await until(() => auto.runs >= 3);
  assert.ok(auto.runs >= 3 && auto.runs <= 5, `ran ${auto.runs} times`);
  assert.deepEqual(state.problems, ['Automatic sync could not reach GitHub: offline']);

  down = false;
  await until(() => !auto.failing);
  assert.equal(auto.failing, false);
  assert.equal(specIssues(github).length, 1);
});

test('a manual sync that works ends the backoff', async (t) => {
  const { store, auto, github } = setup(t, { intervalMs: 30_000 });
  let down = true;
  const labels = github.ensureLabels.bind(github);
  github.ensureLabels = async (input) => {
    if (down) throw new Error('offline');
    return labels(input);
  };
  auto.start();
  await wait(15);
  assert.equal(auto.failing, true);
  down = false;
  await syncOnce(store, github);
  auto.succeeded();
  assert.equal(auto.failing, false);
  store.createSpec({ title: 'Login' });
  await wait(60);
  assert.equal(specIssues(github).length, 1);
});

test('a spec that could not be shared is not retried in a loop', async (t) => {
  const { store, auto, github, state } = setup(t);
  const create = github.createIssue.bind(github);
  github.createIssue = async (input) => {
    if (input.labels.includes('spec')) throw new Error('refused');
    return create(input);
  };
  auto.start();
  await wait(30);
  store.createSpec({ title: 'Login' });
  await wait(120);
  // One attempt after the change; the next one waits for the interval.
  assert.equal(auto.runs, 2);
  assert.deepEqual(state.problems, ['Spec "Login" was not shared: refused']);
});

test('the spec open in the editor keeps its text; the remote change arrives after it is closed', async (t) => {
  const { store, auto, github, state } = setup(t, { intervalMs: 30 });
  const spec = store.createSpec({ title: 'Login', body: 'local text' });
  await syncAll(store, github);
  const issue = store.getSpec(spec.id)!.issue!;
  state.editing = spec.id;
  auto.start();
  await github.editIssue(issue, { body: 'text from GitHub' });
  await wait(100);
  assert.equal(store.getSpec(spec.id)!.body, 'local text');

  // What is typed and saved meanwhile is still pushed.
  store.saveSpec({ ...store.getSpec(spec.id)!, body: 'typed here', dirty: true, updatedAt: new Date().toISOString() });
  await wait(100);
  assert.equal(github.issues.find((i) => i.number === issue)!.body, 'typed here');

  await github.editIssue(issue, { body: 'second remote text' });
  state.editing = undefined;
  await wait(100);
  assert.equal(store.getSpec(spec.id)!.body, 'second remote text');
});

test('a spec opened in the editor while a sync is already running keeps its text', async (t) => {
  const { store, auto, github, state } = setup(t);
  const spec = store.createSpec({ title: 'Login', body: 'local text' });
  await syncAll(store, github);
  const issue = store.getSpec(spec.id)!.issue!;
  await github.editIssue(issue, { body: 'text from GitHub' });

  // The sync stops while it reads the spec issues, as it does while GitHub answers.
  let release = (): void => {};
  let reached = (): void => {};
  const waiting = new Promise<void>((resolve) => (reached = resolve));
  const list = github.listIssues.bind(github);
  github.listIssues = async (label, issueState) => {
    const issues = await list(label, issueState);
    if (label === 'spec') {
      reached();
      await new Promise<void>((resolve) => (release = resolve));
    }
    return issues;
  };

  auto.start();
  await waiting;
  assert.equal(auto.runs, 1);
  // Only now does the user open the spec and start typing.
  state.editing = spec.id;
  release();
  await wait(30);
  assert.equal(store.getSpec(spec.id)!.body, 'local text');

  // After the panel is closed, a later sync brings the remote text.
  state.editing = undefined;
  github.listIssues = list;
  await syncAll(store, github);
  assert.equal(store.getSpec(spec.id)!.body, 'text from GitHub');
});

test('the workspace shows the state and the button switches it', async (t) => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const app = createApp({ store, llm: new FakeLlm(), github, lookup: anyProgram, autoSync: { intervalMs: 60_000, settleMs: 10 } });
  t.after(() => app.autoSync?.stop());
  const label = (): unknown => (app.surfaces.data(APP_SURFACE) as { autoSync: string }).autoSync;
  assert.equal(label(), 'Automatic sync: on');

  app.autoSync!.start();
  await app.runtime.dispatch({ name: 'spec.create', context: { title: 'Login' } });
  await wait(80);
  assert.equal(specIssues(github).length, 1);

  await app.runtime.dispatch({ name: 'sync.auto', context: {} });
  assert.equal(label(), 'Automatic sync: off');
  assert.equal(store.autoSync, false);
  await app.runtime.dispatch({ name: 'spec.create', context: { title: 'Logout' } });
  await wait(60);
  assert.equal(specIssues(github).length, 1);

  // The manual sync still works.
  await app.runtime.dispatch({ name: 'sync.run', context: {} });
  assert.equal(specIssues(github).length, 2);

  const local = createApp({ store: new Store(tempProject()), llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  assert.equal(local.autoSync, undefined);
  await local.runtime.dispatch({ name: 'sync.auto', context: {} });
  assert.match(String((local.surfaces.data(APP_SURFACE) as { status: string }).status), /No GitHub repository/);
});
