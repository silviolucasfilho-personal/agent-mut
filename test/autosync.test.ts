import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { AutoSync } from '../src/github/autosync.ts';
import type { AutoSyncOptions } from '../src/github/autosync.ts';
import { syncAll, syncOnce } from '../src/github/sync.ts';
import { Store } from '../src/core/store.ts';
import { githubUnreachable, refusedRequest } from '../src/core/failures.ts';
import { ghError } from '../src/github/gh.ts';
import { createApp } from '../src/server.ts';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { anyProgram, FakeGitHub, FakeLlm, tempProject, until } from './helpers.ts';

const specIssues = (github: FakeGitHub) => github.issues.filter((issue) => issue.labels.includes('spec'));

// Automatic sync runs on the test's clock, so that no result depends on how busy the machine is. Enabled before
// automatic sync is made; the clock starts at the real time, so that timestamps stay current.
const mockClock = (t: TestContext): void => t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });

// `until` waits on the real timers. The deadline is only reached when a test is failing.
const idle = (auto: AutoSync): Promise<void> => until(() => !auto['running'], { timeoutMs: 30_000 });

/** Moves the clock, then waits for the sync a timer may have started: it has then also set the next timer. */
async function tick(t: TestContext, auto: AutoSync, ms: number): Promise<void> {
  t.mock.timers.tick(ms);
  await idle(auto);
}

function setup(t: TestContext, options: Partial<AutoSyncOptions> = {}, github = new FakeGitHub()) {
  mockClock(t);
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
  await tick(t, auto, 1);
  assert.equal(auto.runs, 1);
  for (const runs of [2, 3, 4]) {
    await tick(t, auto, 29);
    assert.equal(auto.runs, runs - 1);
    await tick(t, auto, 1);
    assert.equal(auto.runs, runs);
  }
  assert.equal(store.activity().length, logged);
});

test('a burst of local changes is shared by one sync after they settle', async (t) => {
  const { store, auto, github } = setup(t);
  auto.start();
  await tick(t, auto, 1);
  assert.equal(auto.runs, 1);

  // Each change comes within the settle time of the one before; the burst as a whole lasts longer than it.
  for (const title of ['One', 'Two', 'Three']) {
    store.createSpec({ title });
    await tick(t, auto, 15);
    assert.equal(auto.runs, 1);
  }
  // 1 ms short of the settle time after the last change.
  await tick(t, auto, 4);
  assert.equal(auto.runs, 1);
  assert.equal(specIssues(github).length, 0);
  await tick(t, auto, 1);
  assert.equal(auto.runs, 2);
  assert.deepEqual(specIssues(github).map((issue) => issue.title), ['One', 'Two', 'Three']);
  assert.equal(store.unshared(), '');
  assert.match(store.activity().at(-1)!.message, /^Automatic sync finished: 3 shared, 0 pulled\.$/);
  await tick(t, auto, 1_000);
  assert.equal(auto.runs, 2);
});

test('with automatic sync off only a manual sync runs, and turning it on shares at once', async (t) => {
  const { store, auto, github } = setup(t, { enabled: false });
  auto.start();
  store.createSpec({ title: 'Login' });
  await tick(t, auto, 120_000);
  assert.equal(auto.runs, 0);
  // The flag for this run did not change the saved choice.
  assert.equal(store.autoSync, true);

  await syncOnce(store, github);
  assert.equal(specIssues(github).length, 1);

  store.createSpec({ title: 'Logout' });
  auto.setOn(true);
  await tick(t, auto, 1);
  assert.equal(specIssues(github).length, 2);
  auto.setOn(false);
  assert.equal(store.autoSync, false);
  store.createSpec({ title: 'Reset' });
  await tick(t, auto, 120_000);
  assert.equal(specIssues(github).length, 2);
});

test('only one sync runs at a time', async (t) => {
  const { store, github } = setup(t);
  let running = 0;
  let most = 0;
  const list = github.listIssues.bind(github);
  github.listIssues = async (label, state) => {
    most = Math.max(most, ++running);
    // Gives another sync the chance to overlap.
    await new Promise((resolve) => setImmediate(resolve));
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
  await tick(t, auto, 1);
  assert.equal(auto.runs, 1);
  assert.equal(auto.failing, true);

  // The next attempt is 40 ms away; a local change now does not bring it forward.
  store.createSpec({ title: 'Login' });
  await tick(t, auto, 39);
  assert.equal(auto.runs, 1);
  await tick(t, auto, 1);
  assert.equal(auto.runs, 2);
  // From then on the wait is the longest one, 50 ms.
  for (const runs of [3, 4]) {
    await tick(t, auto, 49);
    assert.equal(auto.runs, runs - 1);
    await tick(t, auto, 1);
    assert.equal(auto.runs, runs);
  }
  assert.deepEqual(state.problems, ['Automatic sync could not reach GitHub: offline']);

  down = false;
  await tick(t, auto, 50);
  assert.equal(auto.failing, false);
  assert.equal(specIssues(github).length, 1);
});

test('a failure of GitHub in an automatic sync is one standard entry, with the raw output in the server log only', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const unknown = { outcome: 'unknown' } as const;
  for (const [printed, expected] of [
    ['HTTP 422: Validation Failed', refusedRequest(unknown, { reason: 'GitHub did not accept the request.' }).text],
    ['error connecting to api.github.com', githubUnreachable(unknown).text],
  ] as const) {
    const { store, auto, github, state } = setup(t);
    github.ensureLabels = async () => {
      throw ghError('gh label create', printed, 1);
    };
    auto.start();
    await tick(t, auto, 1);
    const problem = `Automatic sync did not finish. ${expected}`;
    assert.deepEqual(state.problems, [problem]);
    assert.equal(store.activity().filter((entry) => entry.message === problem).length, 1);
    assert.ok(store.activity().every((entry) => !entry.message.includes(printed)));
    assert.ok(serverLog.some((line) => line.includes(printed)));
    auto.stop();
    t.mock.timers.reset();
  }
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
  await tick(t, auto, 1);
  assert.equal(auto.failing, true);
  down = false;
  await syncOnce(store, github);
  auto.succeeded();
  assert.equal(auto.failing, false);
  store.createSpec({ title: 'Login' });
  await tick(t, auto, 20);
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
  await tick(t, auto, 1);
  store.createSpec({ title: 'Login' });
  // Several settle times, one at a time, so that a retry that a sync set up would be reached.
  for (let i = 0; i < 6; i++) await tick(t, auto, 20);
  // One attempt after the change; the next one waits for the interval.
  assert.equal(auto.runs, 2);
  assert.deepEqual(state.problems, ['Spec "Login" was not shared: refused']);
});

test('the spec open in the editor keeps its text; the remote change arrives after it is closed', async (t) => {
  const { store, auto, github, state } = setup(t, { intervalMs: 30 });
  const spec = store.createSpec({ title: 'Login', body: 'local text' });
  await syncAll(store, github);
  const issue = store.getSpec(spec.id)!.issue!;
  const intervals = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) await tick(t, auto, 30);
  };
  state.editing = spec.id;
  auto.start();
  await github.editIssue(issue, { body: 'text from GitHub' });
  await intervals();
  assert.equal(store.getSpec(spec.id)!.body, 'local text');

  state.editing = undefined;
  await intervals();
  assert.equal(store.getSpec(spec.id)!.body, 'text from GitHub');

  // What is typed and saved while the panel is open is pushed when the issue did not change.
  state.editing = spec.id;
  store.saveSpec({ ...store.getSpec(spec.id)!, body: 'typed here', dirty: true, updatedAt: new Date().toISOString() });
  await intervals();
  assert.equal(github.issues.find((i) => i.number === issue)!.body, 'typed here');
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
  t.mock.timers.tick(1);
  assert.equal(auto.runs, 1);
  await waiting;
  // Only now does the user open the spec and start typing.
  state.editing = spec.id;
  release();
  await idle(auto);
  assert.equal(store.getSpec(spec.id)!.body, 'local text');

  // After the panel is closed, a later sync brings the remote text.
  state.editing = undefined;
  github.listIssues = list;
  await syncAll(store, github);
  assert.equal(store.getSpec(spec.id)!.body, 'text from GitHub');
});

test('in the workspace, the open spec keeps its text while a page is connected to the state stream', async (t) => {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const spec = store.createSpec({ title: 'Login', body: 'local text' });
  await syncAll(store, github);
  const issue = store.getSpec(spec.id)!.issue!;
  const app = createApp({ store, llm: new FakeLlm(), github, lookup: anyProgram, autoSync: { intervalMs: 20, settleMs: 10 } });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    app.autoSync?.stop();
    app.server.closeAllConnections();
    app.server.close();
  });
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const { startId } = (await (await fetch(`${base}/api/state`)).json()) as { startId: string };
  assert.equal((await fetch(`${base}/api/stream?startId=${startId}`)).status, 200);

  app.runtime.context.dashboard.openSpec(spec.id);
  await github.editIssue(issue, { body: 'text from GitHub' });
  app.autoSync!.start();
  // The deadlines are only reached when the test is failing.
  await until(() => app.autoSync!.runs >= 3, { timeoutMs: 30_000 });
  assert.equal(store.getSpec(spec.id)!.body, 'local text');

  app.runtime.context.dashboard.closeSurface(EDITOR_SURFACE);
  await until(() => store.getSpec(spec.id)!.body === 'text from GitHub', { timeoutMs: 30_000 });
});

test('the workspace shows the state and the button switches it', async (t) => {
  mockClock(t);
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const app = createApp({ store, llm: new FakeLlm(), github, lookup: anyProgram, autoSync: { intervalMs: 60_000, settleMs: 10 } });
  t.after(() => app.autoSync?.stop());
  const label = (): unknown => (app.surfaces.data(APP_SURFACE) as { autoSync: string }).autoSync;
  assert.equal(label(), 'Automatic sync: on');

  app.autoSync!.start();
  await app.runtime.dispatch({ name: 'spec.create', context: { title: 'Login' } });
  await tick(t, app.autoSync!, 10);
  assert.equal(specIssues(github).length, 1);

  await app.runtime.dispatch({ name: 'sync.auto', context: {} });
  assert.equal(label(), 'Automatic sync: off');
  assert.equal(store.autoSync, false);
  await app.runtime.dispatch({ name: 'spec.create', context: { title: 'Logout' } });
  await tick(t, app.autoSync!, 120_000);
  assert.equal(specIssues(github).length, 1);

  // The manual sync still works.
  await app.runtime.dispatch({ name: 'sync.run', context: {} });
  assert.equal(specIssues(github).length, 2);

  const local = createApp({ store: new Store(tempProject()), llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  assert.equal(local.autoSync, undefined);
  await local.runtime.dispatch({ name: 'sync.auto', context: {} });
  const refused = refusedRequest({ outcome: 'nothing' }, { reason: 'No GitHub repository was found, so there is nothing to sync with.' });
  assert.equal((local.surfaces.data(APP_SURFACE) as { status: string }).status, `⚠ ${refused.text}`);
});
