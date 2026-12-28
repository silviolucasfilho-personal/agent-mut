import assert from 'node:assert/strict';
import { test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { githubUnreachable, refusedRequest, unexpectedFailure } from '../src/core/failures.ts';
import type { Git } from '../src/core/iteration.ts';
import { FakeGitHub, until, workspace } from './helpers.ts';
import { written } from './written.ts';

/** A git that runs nothing: one branch, one commit at the start, and one commit since. */
const fakeGit = (): Git => ({
  branch: async () => 'main',
  head: async () => '0123456789abcdef0123456789abcdef01234567',
  since: async () => ({ commits: ['abc1234 Tidy the docs'], files: 1 }),
});

type Space = ReturnType<typeof workspace>;

function setup(): Space & { github: FakeGitHub } {
  const github = new FakeGitHub();
  const space = workspace({ github });
  space.runtime.context.git = fakeGit();
  return { ...space, github };
}

interface AppData {
  status: string;
  iteration: { status: string; title: string; outcome: string };
}

const openIteration = (space: Space) => space.store.iteration;
const data = (space: Space): AppData => space.surfaces.data(APP_SURFACE) as unknown as AppData;
const app = (space: Space) => surfacesOf(space.surfaces.snapshot()).find((view) => view.surfaceId === APP_SURFACE)!;
/** The Board tab as `agent-mut render --tab board --actions` prints it. */
const board = (space: Space): string => written(space, APP_SURFACE, { tab: 'board', actions: true });
/**
 * Waits until the app's data says that an iteration is open, or that none is: the Board is written from the store, which
 * changes before that data does.
 */
const rowSays = (space: Space, open: boolean): Promise<void> => until(() => data(space).iteration.status.startsWith(open ? 'Open iteration: ' : 'No iteration is open.'));

const START_ROW = /No iteration is open\. · \*\*Iteration:\*\* _What are you working on outside the board\?_ · \[Start iteration → `iteration\.start \{"title":""\}`\]/;
const END_CONTROLS = /\*\*Outcome:\*\* _What did it achieve\? One paragraph\._ · \[End iteration → `iteration\.end \{"outcome":""\}`\]/;

test('Start iteration with a title opens the iteration, shows the end controls and empties the field', async () => {
  const space = setup();
  assert.match(board(space), START_ROW);

  space.dashboard.setAppData('/iteration/title', '  Tidy the docs  ');
  await space.act('iteration.start', { title: '  Tidy the docs  ' });
  assert.equal(space.store.iteration?.title, 'Tidy the docs');
  assert.equal(space.github.issues[0]!.title, 'Tidy the docs');
  assert.match(data(space).status, /^Started iteration "Tidy the docs": issue #1 /);
  assert.equal(data(space).iteration.title, '');

  await rowSays(space, true);
  assert.match(board(space), END_CONTROLS);
  assert.match(data(space).iteration.status, /^Open iteration: "Tidy the docs" \(issue #1 https:\/\/github\.com\/owner\/project\/issues\/1\), started .+ on main\.$/);
  assert.doesNotMatch(board(space), /Start iteration/);
});

test('End iteration closes it with the outcome, shows the start controls again and empties the field', async () => {
  const space = setup();
  await space.act('iteration.start', { title: 'Tidy' });
  await rowSays(space, true);
  assert.match(board(space), END_CONTROLS);

  space.dashboard.setAppData('/iteration/outcome', '  The docs are tidy.  ');
  await space.act('iteration.end', { outcome: '  The docs are tidy.  ' });
  assert.equal(space.store.iteration, undefined);
  const issue = space.github.issues[0]!;
  assert.equal(issue.state, 'closed');
  assert.match(issue.body, /## Outcome\nThe docs are tidy\.\n/);
  assert.match(issue.body, /abc1234 Tidy the docs/);
  assert.equal(data(space).status, 'Ended iteration "Tidy" (1 commit, 1 file changed; issue #1 closed).');
  assert.equal(data(space).iteration.outcome, '');

  await rowSays(space, false);
  assert.match(board(space), START_ROW);
  assert.equal(data(space).iteration.status, 'No iteration is open.');
});

test('End iteration with an empty outcome closes the iteration', async () => {
  const space = setup();
  await space.act('iteration.start', { title: 'Quick' });
  await space.act('iteration.end', { outcome: '   ' });
  assert.equal(space.store.iteration, undefined);
  assert.equal(space.github.issues[0]!.state, 'closed');
  assert.match(space.github.issues[0]!.body, /## Outcome\nNo outcome given\./);
  assert.match(data(space).status, /^Ended iteration "Quick"/);
});

test('Start iteration with an empty or whitespace-only title is refused and calls nothing', async () => {
  const space = setup();
  let gitCalls = 0;
  space.runtime.context.git = {
    branch: async () => `${++gitCalls}`,
    head: async () => `${++gitCalls}`,
    since: async () => {
      gitCalls++;
      return undefined;
    },
  };
  space.dashboard.setAppData('/iteration/title', '  \n ');
  for (const context of [{ title: '' }, { title: '  \n ' }]) {
    await space.act('iteration.start', context);
    assert.equal(data(space).status, `⚠ ${refusedRequest({ outcome: 'nothing' }, { reason: 'Type what the iteration is about.' }).text}`);
  }
  // Without the field at all the input has the wrong shape: the registry refuses it and names the field.
  await space.act('iteration.start', {});
  assert.equal(data(space).status, '⚠ iteration.start was refused:\nfield title: missing; expected a non-empty string');
  assert.equal(gitCalls, 0);
  assert.equal(space.github.issues.length, 0);
  assert.equal(space.github.labels.size, 0);
  assert.equal(space.store.iteration, undefined);
  assert.equal(data(space).iteration.title, '  \n ');
  assert.match(board(space), /\[Start iteration → /);
});

test('a GitHub or git failure shows the message with ⚠, and the row keeps its state and the field its text', async () => {
  const space = setup();
  const createIssue = space.github.createIssue.bind(space.github);
  space.github.createIssue = async () => {
    throw new Error('gh issue create failed: HTTP 502');
  };
  space.dashboard.setAppData('/iteration/title', 'Tidy');
  await space.act('iteration.start', { title: 'Tidy' });
  // The public message, once in the Activity log; what gh printed is not in it.
  const unreachable = githubUnreachable({ outcome: 'unknown' }).text;
  assert.equal(data(space).status, `⚠ ${unreachable}`);
  assert.deepEqual(space.store.activity().filter((line) => line.agent === 'iteration').map((line) => line.message), [unreachable]);
  assert.ok(space.store.activity().every((line) => !line.message.includes('HTTP 502')));
  assert.equal(space.store.iteration, undefined);
  assert.equal(data(space).iteration.title, 'Tidy');
  // `render` writes the row from the store: what a field of the server's copy holds is not printed.
  assert.match(board(space), START_ROW);

  space.github.createIssue = createIssue;
  space.runtime.context.git = { ...fakeGit(), head: async () => Promise.reject(new Error('git rev-parse failed')) };
  await space.act('iteration.start', { title: 'Tidy' });
  assert.equal(data(space).status, `⚠ ${unexpectedFailure({ outcome: 'unknown' }).text}`);
  assert.equal(space.store.iteration, undefined);
  assert.equal(data(space).iteration.title, 'Tidy');

  space.runtime.context.git = fakeGit();
  await space.act('iteration.start', { title: 'Tidy' });
  await rowSays(space, true);
  assert.match(board(space), END_CONTROLS);
  // A second start is refused by startIteration itself: its message, with ⚠.
  space.dashboard.setAppData('/iteration/title', 'Other');
  await space.act('iteration.start', { title: 'Other' });
  assert.match(data(space).status, /^⚠ The request was refused\. An iteration is already open: "Tidy"/);
  assert.equal(data(space).iteration.title, 'Other');

  // GitHub answered and refused.
  space.github.setState = async () => {
    throw new Error('gh issue close failed: HTTP 422: Validation Failed');
  };
  space.dashboard.setAppData('/iteration/outcome', 'Done.');
  await space.act('iteration.end', { outcome: 'Done.' });
  assert.equal(data(space).status, `⚠ ${refusedRequest({ outcome: 'unknown' }, { reason: 'GitHub did not accept the request.' }).text}`);
  // Read through a function: the earlier `assert.equal(..., undefined)` narrowed the property to `undefined`.
  assert.equal(openIteration(space)?.title, 'Tidy');
  assert.equal(data(space).iteration.outcome, 'Done.');
  assert.match(board(space), END_CONTROLS);
});

test('a title with markup is shown literally in the row', async () => {
  const space = setup();
  await space.act('iteration.start', { title: '<b>x</b>' });
  await until(() => data(space).iteration.status.startsWith('Open iteration: "<b>x</b>"'));
  const status = app(space).components.find((component) => component.id === 'iteration_status');
  assert.equal(status?.plain, true);
  assert.match(board(space), /Open iteration: "\\<b\\>x\\<\/b\\>"/);
});

test('an iteration set or cleared outside the row updates it', async () => {
  const space = setup();
  space.dashboard.setAppData('/iteration/title', 'typed');
  space.store.setIteration({ title: 'From elsewhere', startedAt: '2026-12-18T10:00:00.000Z', commit: '', branch: 'main' });
  await rowSays(space, true);
  assert.match(board(space), END_CONTROLS);
  assert.equal(data(space).iteration.status, 'Open iteration: "From elsewhere" (logged only, no GitHub issue), started 2026-12-18T10:00:00.000Z on main.');

  space.store.setIteration(undefined);
  await rowSays(space, false);
  assert.match(board(space), START_ROW);
  assert.equal(data(space).iteration.status, 'No iteration is open.');
  // What was typed survives the rebuilds.
  assert.equal(data(space).iteration.title, 'typed');
});
