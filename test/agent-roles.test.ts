import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { AGENT_ISSUE_LABEL, jsonBlock, syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject, workspace } from './helpers.ts';

/** A fake where alice is an admin and carol only writes. */
function team(user: string): FakeGitHub {
  const github = new FakeGitHub();
  github.permissions.clear();
  github.permissions.set('alice', 'admin');
  github.permissions.set('carol', 'write');
  github.user = user;
  return github;
}

const refused = (store: Store): boolean => store.activity().some((entry) => entry.message.includes('Only an admin can change agents'));
const fields = { name: 'designer', description: 'Designs.', instructions: 'Design tests.' };
const issueBody = (instructions: string): string => jsonBlock({ name: 'designer', description: 'Designs.', instructions });

test('a member cannot save or delete an agent; nothing is saved', async () => {
  const { store, act } = workspace({ github: team('carol') });
  await act('agent.save', fields);
  assert.equal(store.getAgent('designer'), undefined);
  assert.ok(refused(store));

  store.saveAgent({ ...fields, tools: [], interface: undefined, issue: undefined, dirty: false });
  await act('agent.save', { ...fields, instructions: 'Something else.' });
  assert.equal(store.getAgent('designer')?.instructions, 'Design tests.');
  await act('agent.delete', { name: 'designer' });
  assert.ok(store.getAgent('designer'));
});

test('an admin saves and deletes an agent', async () => {
  const { store, act } = workspace({ github: team('alice') });
  await act('agent.save', fields);
  assert.ok(store.getAgent('designer'));
  await act('agent.delete', { name: 'designer' });
  assert.equal(store.getAgent('designer'), undefined);
  assert.equal(refused(store), false);
});

test('a member changes only the tools of an existing agent', async () => {
  const { store, act } = workspace({ github: team('carol') });
  store.saveAgent({ ...fields, tools: [], interface: undefined, issue: undefined, dirty: false });
  await act('agent.save', { ...fields, tools: ['read'] });
  const agent = store.getAgent('designer')!;
  assert.deepEqual(agent.tools, ['read']);
  assert.equal(agent.description, 'Designs.');
  assert.equal(agent.instructions, 'Design tests.');
  assert.equal(refused(store), false);
});

test('a member cannot change only `external` of an agent', async () => {
  const { store, act } = workspace({ github: team('carol') });
  store.saveAgent({ ...fields, tools: [], interface: undefined, issue: undefined, dirty: false });
  await act('agent.save', { ...fields, external: true });
  assert.equal(store.getAgent('designer')!.external, undefined);
  assert.ok(refused(store));
});

test('without a GitHub repository the local user saves and deletes agents', async () => {
  const { store, act } = workspace();
  await act('agent.save', fields);
  assert.ok(store.getAgent('designer'));
  await act('agent.delete', { name: 'designer' });
  assert.equal(store.getAgent('designer'), undefined);
});

test('an agent issue edited by a member is ignored, by an admin applied', async () => {
  const github = team('alice');
  const issue = await github.createIssue({ title: 'agent: designer', body: issueBody('Design tests.'), labels: [AGENT_ISSUE_LABEL] });
  github.editors.set(issue.number, 'alice');
  const store = new Store(tempProject());
  await syncAll(store, github);
  assert.equal(store.getAgent('designer')?.instructions, 'Design tests.');

  await github.editIssue(issue.number, { body: issueBody('Do something else.') });
  github.editors.set(issue.number, 'carol');
  await syncAll(store, github);
  assert.equal(store.getAgent('designer')?.instructions, 'Design tests.');
  assert.ok(store.activity().some((entry) => /ignored an edit of the agent issue .*carol is not an admin/.test(entry.message)));

  await github.editIssue(issue.number, { body: issueBody('Admin wording.') });
  github.editors.set(issue.number, 'alice');
  await syncAll(store, github);
  assert.equal(store.getAgent('designer')?.instructions, 'Admin wording.');
});

test('a new agent issue from a member creates no agent', async () => {
  const github = team('alice');
  const issue = await github.createIssue({ title: 'agent: designer', body: issueBody('Design tests.'), labels: [AGENT_ISSUE_LABEL] });
  github.editors.set(issue.number, 'carol');
  const store = new Store(tempProject());
  await syncAll(store, github);
  assert.equal(store.getAgent('designer'), undefined);
});

test('an agent change is not applied when the editor is unknown', async () => {
  const github = team('alice');
  const issue = await github.createIssue({ title: 'agent: designer', body: issueBody('Design tests.'), labels: [AGENT_ISSUE_LABEL] });
  github.lastEditor = async () => undefined;
  const store = new Store(tempProject());
  await syncAll(store, github);
  assert.equal(store.getAgent('designer'), undefined);
  assert.ok(store.activity().some((entry) => entry.message.includes(`ignored an edit of the agent issue #${issue.number}`)));
});
