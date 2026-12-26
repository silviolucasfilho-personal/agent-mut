import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { githubUnreachable, noPermission, refusedRequest } from '../src/core/failures.ts';
import { PermissionError, currentStanding, describeStanding, legacyText, readStanding, refreshStanding, requireAdmin, roleOfPermission } from '../src/github/roles.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, tempProject, workspace } from './helpers.ts';

const uiColumns = (store: Store) =>
  store.flow.columns.map((c) => ({ id: c.id, title: c.title, agentSel: [c.agent ?? 'none'], wip: c.wipLimit ? String(c.wipLimit) : '', closes: c.closes === true }));

const refused = (store: Store): boolean => store.activity().some((entry) => entry.message === noPermission({ outcome: 'nothing' }).text);

/** A fake where alice is an admin, bob maintains, carol writes and dave only reads. */
function team(user: string): FakeGitHub {
  const github = new FakeGitHub();
  github.permissions.clear();
  for (const [login, permission] of [['alice', 'admin'], ['bob', 'maintain'], ['carol', 'write'], ['dave', 'read']] as const) github.permissions.set(login, permission);
  github.user = user;
  return github;
}

test('admin and maintain make an admin; everything else is a member', () => {
  assert.equal(roleOfPermission('admin'), 'admin');
  assert.equal(roleOfPermission('maintain'), 'admin');
  for (const permission of ['write', 'triage', 'read', 'none', '']) assert.equal(roleOfPermission(permission), 'member');
});

test('the standing comes from GitHub: role and admins', async () => {
  const bob = await readStanding(team('bob'));
  assert.deepEqual({ login: bob.login, role: bob.role, admins: bob.admins }, { login: 'bob', role: 'admin', admins: ['alice', 'bob'] });
  const carol = await readStanding(team('carol'));
  assert.equal(carol.role, 'member');
  assert.match(describeStanding(carol), /carol, member\. Admins: alice, bob\./);
});

test('without a GitHub repository the local user is the admin', async () => {
  const standing = await readStanding(undefined);
  assert.equal(standing.role, 'admin');
  assert.equal(standing.admins.length, 1);
  assert.equal((await currentStanding(undefined)).role, 'admin');
});

test('when GitHub cannot be asked the user is a member and the reason is given, without the raw output', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const github = team('alice');
  github.rolesFail = true;
  const standing = await readStanding(github);
  assert.equal(standing.role, 'member');
  assert.deepEqual(standing.admins, []);
  const expected = `Could not read your role from GitHub, so you count as a member. ${refusedRequest({ outcome: 'nothing' }, { reason: 'GitHub did not accept the request.' }).text}`;
  assert.equal(standing.problem, expected);
  assert.ok(describeStanding(standing).endsWith(expected));
  assert.doesNotMatch(describeStanding(standing), /HTTP 403/);
  assert.ok(serverLog.some((line) => line.includes('gh api failed: HTTP 403')));
});

test('a failing admin list keeps the role and gives the reason', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  const github = team('alice');
  github.listAdmins = async () => {
    throw new Error('needs push access');
  };
  const standing = await readStanding(github);
  assert.equal(standing.role, 'admin');
  assert.deepEqual(standing.admins, ['alice']);
  assert.equal(standing.problem, `Could not list the admins. ${githubUnreachable({ outcome: 'unknown' }).text}`);
  assert.ok(serverLog.some((line) => line.includes('needs push access')));
});

test('the role is kept for the session and read again when refreshed', async () => {
  const github = team('dave');
  assert.equal((await currentStanding(github)).role, 'member');
  github.permissions.set('dave', 'admin');
  assert.equal((await currentStanding(github)).role, 'member');
  assert.equal((await refreshStanding(github)).role, 'admin');
  assert.equal((await currentStanding(github)).role, 'admin');
});

test("a member's refusal shows the no-permission message and keeps its own sentence for the command line", async () => {
  await assert.rejects(requireAdmin(team('carol'), 'change the budgets'), (error: unknown) => {
    assert.ok(error instanceof PermissionError);
    assert.equal(error.message, noPermission({ outcome: 'nothing' }).text);
    assert.equal(legacyText(error), 'Only an admin can change the budgets. You are a member. Ask an admin: alice, bob.');
    return true;
  });
});

test('a member refused from an action and from an agent step gets the no-permission message, logged once', async () => {
  const text = noPermission({ outcome: 'nothing' }).text;
  const llm = new FakeLlm([{ reply: 'Done.', operations: [{ op: 'setFlow', columns: [{ title: 'Only' }] }] }]);
  for (const [name, context] of [
    ['budget.save', { spec: { attempts: 9 } }],
    ['assistant.prompt', { prompt: 'one column' }],
  ] as const) {
    const { store, act } = workspace({ github: team('carol'), llm });
    await act(name, context);
    assert.equal(store.activity().filter((entry) => entry.message === text).length, 1, name);
  }
});

test('a member refused in steps of the Ask box keeps the reply, with the no-permission message in the failed-step note', async () => {
  const text = noPermission({ outcome: 'nothing' }).text;
  const operations = [
    { op: 'setFlow', columns: [{ title: 'Only' }] },
    { op: 'saveAgent', name: 'helper', description: 'Helps.', instructions: 'Help.' },
  ];
  const { store, surfaces, runtime } = workspace({ github: team('carol'), llm: new FakeLlm([{ reply: 'Tried.', operations }]) });
  const answers: unknown[][] = [];
  await runtime.dispatch({ name: 'assistant.prompt', context: { prompt: 'one column and a helper' } }, (applied, failure) => answers.push([applied, failure]));
  assert.deepEqual(answers, [[false, text]]);
  assert.equal((surfaces.data('app') as { status: string }).status, `⚠ Tried. (2 step failed: ${text})`);
  assert.equal(store.activity().filter((entry) => entry.message === text).length, 2);
});

test('a member cannot change the columns, and is told why', async () => {
  const { store, act } = workspace({ github: team('carol') });
  const before = JSON.stringify(store.flow);
  await act('flow.add', { columns: uiColumns(store), title: 'QA' });
  await act('flow.save', { columns: uiColumns(store) });
  await act('flow.up', { columns: uiColumns(store), id: 'review' });
  await act('flow.down', { columns: uiColumns(store), id: 'review' });
  await act('flow.remove', { columns: uiColumns(store), id: 'review' });
  assert.equal(JSON.stringify(store.flow), before);
  assert.equal(store.flowDirty, false);
  assert.ok(refused(store));
});

test('an admin and a maintainer can change the columns', async () => {
  for (const user of ['alice', 'bob']) {
    const { store, act } = workspace({ github: team(user) });
    await act('flow.add', { columns: uiColumns(store), title: 'QA' });
    assert.equal(store.flow.columns.at(-1)?.id, 'qa');
    assert.equal(refused(store), false);
  }
});

test('only an admin starts a run with limits other than the defaults', async () => {
  const member = workspace({ github: team('carol') });
  await member.act('run.start', { maxSpecs: 4 });
  assert.ok(refused(member.store));
  assert.equal(member.store.activity().some((entry) => entry.message.includes('was started by a person')), false);

  const admin = workspace({ github: team('alice') });
  await admin.act('run.start', { maxSpecs: 4 });
  assert.equal(refused(admin.store), false);
  assert.ok(admin.store.activity().some((entry) => entry.message.includes('was started by a person')));
});

test('an admin change of the columns reaches another workspace', async () => {
  const github = team('alice');
  const admin = workspace({ github });
  await admin.act('flow.add', { columns: uiColumns(admin.store), title: 'QA' });
  await syncAll(admin.store, github);

  const other = new Store(tempProject());
  await syncAll(other, github);
  assert.ok(other.flow.columns.some((c) => c.id === 'qa'));
});

test('a flow issue edited by a member is ignored, with one note', async () => {
  const github = team('alice');
  const admin = new Store(tempProject());
  await syncAll(admin, github);
  const issue = github.issues.find((i) => i.labels.includes('agent-mut:flow'))!;

  // An admin edit is applied.
  const edited = JSON.parse(JSON.stringify(admin.flow)) as typeof admin.flow;
  edited.columns.push({ id: 'qa', title: 'QA' });
  await github.editIssue(issue.number, { body: '```json\n' + JSON.stringify(edited) + '\n```' });
  github.editors.set(issue.number, 'bob');
  const other = new Store(tempProject());
  await syncAll(other, github);
  assert.ok(other.flow.columns.some((c) => c.id === 'qa'));

  // A member edit is not.
  const sneaky = { ...edited, columns: edited.columns.filter((c) => c.id !== 'review') };
  await github.editIssue(issue.number, { body: '```json\n' + JSON.stringify(sneaky) + '\n```' });
  github.editors.set(issue.number, 'carol');
  await syncAll(other, github);
  assert.ok(other.flow.columns.some((c) => c.id === 'review'));
  const notes = () => other.activity().filter((entry) => entry.message.includes('ignored an edit of the flow issue'));
  assert.equal(notes().length, 1);
  assert.match(notes()[0]!.message, /carol is not an admin/);

  // The same edit is not noted again.
  await syncAll(other, github);
  assert.equal(notes().length, 1);
});

test('a flow edited by hand in the local files of a member is not applied by another workspace', async () => {
  const github = team('alice');
  const first = new Store(tempProject());
  await syncAll(first, github);

  // The member changes the flow locally, bypassing the guard, and syncs it.
  github.user = 'carol';
  const member = new Store(tempProject());
  await syncAll(member, github);
  member.setFlow({ ...member.flow, columns: member.flow.columns.filter((c) => c.id !== 'review') }, { dirty: true });
  await syncAll(member, github);
  const issue = github.issues.find((i) => i.labels.includes('agent-mut:flow'))!;
  github.editors.set(issue.number, 'carol');

  await syncAll(first, github);
  assert.ok(first.flow.columns.some((c) => c.id === 'review'));
});
