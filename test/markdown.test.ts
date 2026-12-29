import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveRefs } from '../src/core/json.ts';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import type { OpenEntry } from '../src/agents/open-state.ts';
import { writtenSurfaces } from '../src/cli/written.ts';
import type { InterfaceState } from '../src/markdown/interface.ts';
import { createApp, runAndReport } from '../src/server.ts';
import { Store } from '../src/core/store.ts';
import { anyProgram, FakeLlm, tempProject, workspace } from './helpers.ts';
import { interfaceMarkdown, interfaceState } from '../src/markdown/interface.ts';
import { written } from './written.ts';

test('the board is rendered as Markdown with a heading per column and a line per card', async () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Login' });
  await space.act('spec.move', { card: spec.id, column: 'build' });

  // `written` fails for a tab that does not exist.
  const markdown = written(space, APP_SURFACE, { tab: 'Board' });
  assert.match(markdown, /^\*\*agent-mut\*\* · _test_ · \[Automatic sync: off\] · \[Sync with GitHub\]/);
  assert.match(markdown, /### Spec · spec-writer \(0\)\n\n_empty_/);
  assert.match(markdown, /### Build \(1\/3\)\n\n- Login · `local` · `not shared` \(`s1`\)/);
  assert.doesNotMatch(markdown, /## Flow/);
  assert.doesNotMatch(markdown, /spec\.move/);
});

test('every tab is rendered when none is asked for, and an unknown tab is reported', () => {
  const space = workspace();
  const all = { markdown: written(space, APP_SURFACE) };
  for (const title of ['Board', 'Flow', 'Agents', 'Activity']) assert.match(all.markdown, new RegExp(`^## ${title}$`, 'm'));
  assert.match(all.markdown,/- \*\*Column:\*\* Spec · \*\*Agent:\*\* ○ No agent ○ planner ◉ spec-writer · \*\*Critics \(need an agent\):\*\*  · \*\*Critic rounds:\*\* _2_ · \*\*Limit:\*\* _none_ · \[ \] Closes the issue/);
  assert.match(all.markdown, /\*\*Limit:\*\* 3/);
  assert.match(all.markdown, /\[x\] Closes the issue/);
  assert.match(all.markdown, /☐ Read the repository ☐ Change files on a branch/);
  assert.equal(interfaceMarkdown(interfaceState(space.store, space.dashboard.held(), space.dashboard.clock()), { tab: 'nope' }).tabFound, false);
});

test('with actions, each control shows what `agent-mut act` can send', () => {
  const { store } = workspace();
  store.createSpec({ title: 'Login' });
  // A second workspace on the same files, as `agent-mut render` is when nothing is running.
  const markdown = written(workspace({ dir: store.projectDir }), APP_SURFACE, { actions: true });
  assert.match(markdown, /\(`s1`\) → `spec\.open \{"id":"s1"\}`/);
  assert.match(markdown, /### Build \(0\/3\) — move a card here → `spec\.move \{"column":"build","card":"<card id>"\}`/);
  assert.match(markdown, /\[Add spec → `spec\.create \{"title":""\}`\]/);
  // A list is named by its pointer instead of being repeated on every button.
  assert.match(markdown, /\[Save flow → `flow\.save \{"columns":\{"@path":"\/flow\/columns"\},"fromTab":true\}`\]/);
  assert.match(markdown, /\[↑ → `flow\.up \{"id":"spec","shown":\{"@path":"\/flow\/shown"\},"columns":\{"@path":"\/flow\/columns"\},"fromTab":true\}`\]/);
});

test('a spec is rendered with its text quoted', async () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Login', body: '## Problem\n\nNobody can sign in.' });
  await space.act('spec.open', { id: spec.id });
  const markdown = written(space, EDITOR_SURFACE);
  assert.match(markdown, /\*\*Title:\*\* Login/);
  assert.match(markdown, /\*\*Column:\*\* ◉ Backlog ○ Spec/);
  assert.match(markdown, /\*\*Spec \(Markdown\):\*\*\n\n> ## Problem\n>\n> Nobody can sign in\./);
});

test('references in an action context are filled in from the data model', () => {
  const data = { flow: { columns: [{ id: 'a' }] }, draft: { title: 'x' } };
  assert.deepEqual(resolveRefs({ id: 'a', columns: { '@path': '/flow/columns' }, title: { '@path': '/draft/title' }, gone: { '@path': '/nope' } }, data), {
    id: 'a',
    columns: [{ id: 'a' }],
    title: 'x',
    gone: null,
  });
});

test('the server gives a snapshot and answers a waiting action with the status', async (t) => {
  const store = new Store(tempProject());
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.server.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const post = (name: string, context: object) =>
    fetch(`${base}/api/message?wait=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.0', action: { name, context } }),
    });

  const created = await post('spec.create', { title: 'Login' });
  assert.equal(created.status, 200);
  assert.match(((await created.json()) as { status: string }).status, /^Created "Login"/);

  // An action that says nothing leaves the previous status on screen.
  const moved = await post('spec.move', { card: 's1', column: 'build' });
  assert.deepEqual(await moved.json(), { status: null, running: 0 });
  assert.match(String((app.state.data(APP_SURFACE) as { status: string }).status), /^Created "Login"/);

  const refused = await post('spec.move', { card: 's9', column: 'build' });
  assert.match(((await refused.json()) as { status: string }).status, /^⚠ The request was refused\. That spec no longer exists\./);
  assert.equal((await post('nope.run', {})).status, 404);

  const snapshot = (await (await fetch(`${base}/api/snapshot?view=1`)).json()) as { project: string; open: OpenEntry[]; view: InterfaceState };
  assert.equal(snapshot.project, store.projectDir);
  const [main] = writtenSurfaces(snapshot.open, snapshot.view, { tab: 'board', only: [APP_SURFACE] });
  assert.match(main!.markdown, /### Build \(1\/3\)\n\n- Login/);

  assert.deepEqual(await runAndReport(app.runtime, { name: 'surface.close', context: { surfaceId: EDITOR_SURFACE } }), { status: null, running: 0 });
});
