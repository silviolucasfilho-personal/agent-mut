import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Component } from '../src/a2ui/protocol.ts';
import { Store } from '../src/core/store.ts';
import type { AgentDef } from '../src/core/store.ts';
import { AGENT_MARKER, parseAgentIssue, renderAgentIssue } from '../src/github/agent-issue.ts';
import { AGENT_ISSUE_LABEL, jsonBlock, syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject } from './helpers.ts';

const screen: Component[] = [{ id: 'root', component: 'Text', text: 'Hello' }];
const plain: AgentDef = { name: 'writer', description: 'Writes.', instructions: 'Write the spec.', tools: [], dirty: true };
const full: AgentDef = {
  ...plain,
  instructions: 'Judge it.\n\n## Instructions\n\n```json\n{ "name": "x", "instructions": "y" }\n```',
  tools: ['read'],
  role: 'critic',
  harness: 'anthropic-api',
  model: 'm1',
  interface: screen,
};

/** A body as agent-mut writes it, with another settings block. */
const withSettings = (settings: unknown, instructions = 'Write the spec.'): string =>
  `This issue shares the agent-mut agent **writer**: Writes.\n\n## Instructions\n\n${instructions}\n\n${AGENT_MARKER}\n${jsonBlock(settings)}`;
const oldBody = (definition: Record<string, unknown> = {}): string =>
  `This issue shares the agent-mut agent **writer**: Writes.\n\n${jsonBlock({ name: 'writer', description: 'Writes.', instructions: 'Write the spec.', ...definition })}`;

const valid = (body: string) => {
  const parsed = parseAgentIssue(body);
  assert.equal(parsed.kind, 'valid', JSON.stringify(parsed));
  return (parsed as Extract<typeof parsed, { kind: 'valid' }>).agent;
};

test('the agent issue carries every field and reads back, also with CRLF line endings', () => {
  const body = renderAgentIssue(full);
  assert.ok(body.includes('**writer**: Writes.'));
  assert.ok(body.includes('## Instructions\n\nJudge it.'));
  for (const text of [body, body.replace(/\n/g, '\r\n') + '\r\n']) {
    assert.deepEqual(valid(text), {
      name: 'writer',
      id: 'writer',
      description: 'Writes.',
      instructions: full.instructions,
      harness: 'anthropic-api',
      model: 'm1',
      tools: ['read'],
      role: 'critic',
      interface: screen,
    });
  }
  const bare = valid(withSettings({ id: 'writer' }));
  assert.deepEqual([bare.harness, bare.model, bare.tools, bare.role, bare.interface], [undefined, undefined, [], undefined, undefined]);
  const empty = valid(withSettings({ harness: '', model: '', tools: [], role: '', interface: [], later: 1 }));
  assert.deepEqual([empty.id, empty.harness, empty.model, empty.tools, empty.role, empty.interface], [undefined, undefined, undefined, [], undefined, undefined]);
  for (const value of ['a screen', 5, { id: 'root' }]) assert.equal(valid(withSettings({ interface: value })).interface, undefined, JSON.stringify(value));
});

test('an issue without the marker has the old format', () => {
  assert.deepEqual(parseAgentIssue(oldBody()), { kind: 'old' });
});

test('a block that is not valid is refused with a reason', () => {
  const reason = (body: string): string => {
    const parsed = parseAgentIssue(body);
    assert.equal(parsed.kind, 'invalid', body);
    return (parsed as Extract<typeof parsed, { kind: 'invalid' }>).reason;
  };
  const cases: Array<[unknown, RegExp]> = [
    [{ tools: ['read', 'shell'] }, /unknown tool "shell"/],
    [{ tools: 'read' }, /tools is not a list/],
    [{ role: 'boss' }, /unknown role/],
    [{ role: 'critic', tools: ['edit'] }, /critic/],
    [{ harness: 'mystery' }, /unknown harness/],
    [{ harness: 'codex' }, /Codex CLI is not available/],
    [{ model: 5 }, /model/],
    [{ id: '../x' }, /not an agent name/],
    [[], /not a JSON object/],
  ];
  for (const [settings, expected] of cases) assert.match(reason(withSettings(settings)), expected);
  assert.match(reason(withSettings({}).replace('{}', '{broken')), /not valid JSON/);
  assert.match(reason(withSettings({}, `Quote ${AGENT_MARKER}`)), /appears 2 times/);
  assert.match(reason(`${withSettings({})}\nMore text.`), /not followed by the json block/);
});

/** A GitHub where alice is an admin and carol only writes. */
function team(): FakeGitHub {
  const github = new FakeGitHub();
  github.permissions.set('carol', 'write');
  return github;
}

const issueOf = (github: FakeGitHub, name = 'writer') => github.issues.find((i) => i.title === `agent: ${name}`)!;
const log = (store: Store): string => store.activity().map((entry) => entry.message).join('\n');

// An `interface` that an earlier version wrote may use what the catalog no longer has.
for (const [what, stored] of [
  ['an HtmlFrame', [{ id: 'root', component: 'HtmlFrame', source: '<p>Hello</p>' }]],
  ['a view', [{ id: 'root', component: 'List', view: { source: 'specs' }, children: [] }]],
] as const) {
  test(`an agent issue whose interface has ${what} is valid, and sync restores it unchanged`, async () => {
    const body = withSettings({ id: 'writer', interface: stored }, 'New words.');
    assert.deepEqual(valid(body).interface, stored);

    const github = team();
    await github.createIssue({ title: 'agent: writer', body, labels: [AGENT_ISSUE_LABEL] });
    const store = new Store(tempProject());
    await syncAll(store, github);
    const agent = new Store(store.projectDir).getAgent('writer')!;
    assert.deepEqual([agent.instructions, agent.interface], ['New words.', stored]);
    assert.equal(issueOf(github).body, body);
  });
}

/** A store whose agent `writer` has tools, the critic role and an interface, already shared. */
async function shared() {
  const github = team();
  const store = new Store(tempProject());
  store.saveAgent(full);
  await syncAll(store, github);
  return { github, store, issue: issueOf(github), agent: () => store.getAgent('writer')! };
}

const settingsOf = (agent: AgentDef) => [agent.description, agent.instructions, agent.tools, agent.role, agent.harness, agent.model, agent.interface];

test('deleting the agent files and syncing restores every agent, and writes no issue', async () => {
  const { github, store } = await shared();
  const before = github.issues.map((i) => i.updatedAt);
  rmSync(join(store.dir, 'agents'), { recursive: true });

  const restored = new Store(store.projectDir);
  await syncAll(restored, github);
  assert.deepEqual(settingsOf(restored.getAgent('writer')!), settingsOf(full));
  assert.ok(restored.getAgent('planner'));
  assert.deepEqual(github.issues.map((i) => [i.updatedAt, i.state]), before.map((at) => [at, 'open']));
});

test('a critic connected to a column is still a critic on it after a restore', async () => {
  const { github, store } = await shared();
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, critics: ['writer'] } : c)) }, { dirty: true });
  await syncAll(store, github);

  const other = new Store(tempProject());
  await syncAll(other, github);
  assert.deepEqual(other.flow.columns.find((c) => c.id === 'plan')!.critics, ['writer']);
  assert.equal(other.getAgent('writer')!.role, 'critic');
});

test('a local change of only a tool is pushed, and a repeated sync writes nothing', async () => {
  const { github, store, issue, agent } = await shared();
  const again = await syncAll(store, github);
  assert.equal(again.pushed, 0);
  store.saveAgent({ ...agent(), tools: [], role: undefined, dirty: true });
  await syncAll(store, github);
  assert.doesNotMatch(issue.body, /"tools"|"role"/);
});

test('an admin edit applies removals; a block without harness or model keeps the local ones', async () => {
  const { github, store, issue, agent } = await shared();
  await github.editIssue(issue.number, { body: withSettings({ id: 'writer' }, 'New words.') });
  const at = issue.updatedAt;
  await syncAll(store, github);
  assert.deepEqual(settingsOf(agent()), ['Writes.', 'New words.', [], undefined, 'anthropic-api', 'm1', undefined]);
  assert.equal((await syncAll(store, github)).pushed, 0);
  assert.equal(issue.updatedAt, at);
});

test('an edit by a member changes nothing, restores nothing, and is not overwritten', async () => {
  const { github, store, issue, agent } = await shared();
  await github.editIssue(issue.number, { body: withSettings({ id: 'writer' }, 'New words.') });
  github.editors.set(issue.number, 'carol');
  const body = issue.body;
  await syncAll(store, github);
  assert.deepEqual(settingsOf(agent()), settingsOf(full));
  assert.match(log(store), /carol is not an admin/);

  const other = new Store(tempProject());
  await syncAll(other, github);
  assert.equal(other.getAgent('writer'), undefined);
  assert.equal(issue.body, body);
});

test('a refused version is kept on GitHub until the local agent is edited', async () => {
  const { github, store, issue, agent } = await shared();
  const body = withSettings({ id: 'writer', tools: ['shell'] }, 'New words.');
  await github.editIssue(issue.number, { body });
  await syncAll(store, github);
  await syncAll(store, github);
  assert.deepEqual(settingsOf(agent()), settingsOf(full));
  assert.match(log(store), /refused the agent issue #\d+: unknown tool "shell"/);
  assert.equal(issue.body, body);

  const other = new Store(tempProject());
  await syncAll(other, github);
  assert.equal(other.getAgent('writer'), undefined);
  assert.equal(issue.body, body);

  store.saveAgent({ ...agent(), description: 'Writes well.', dirty: true });
  await syncAll(store, github);
  assert.match(issue.body, /Writes well\./);
});

test('an id that belongs to another agent is refused', async () => {
  const { github, store, issue, agent } = await shared();
  await github.editIssue(issue.number, { body: withSettings({ id: 'planner' }) });
  await syncAll(store, github);
  assert.deepEqual(settingsOf(agent()), settingsOf(full));
  assert.match(log(store), /the id "planner" belongs to another agent/);
});

test('instructions that contain the marker are not pushed', async () => {
  const { github, store, issue, agent } = await shared();
  const body = issue.body;
  store.saveAgent({ ...agent(), instructions: `Quote ${AGENT_MARKER}`, dirty: true });
  await syncAll(store, github);
  assert.equal(issue.body, body);
  assert.match(log(store), /contains the marker/);
});

/** An issue of the old format on GitHub, and a store that has the agent linked to it, as before this format. */
async function old(local: Partial<AgentDef>, definition: Record<string, unknown> = {}) {
  const github = team();
  const { number } = await github.createIssue({ title: 'agent: writer', body: oldBody(definition), labels: [AGENT_ISSUE_LABEL] });
  const store = new Store(tempProject());
  store.saveAgent({ ...plain, ...local, issue: number, dirty: false });
  return { github, store, issue: issueOf(github), agent: () => store.getAgent('writer')! };
}

test('an old-format issue of an agent with settings is rewritten once', async () => {
  const { github, store, issue, agent } = await old({ tools: ['read'], role: 'critic', interface: screen });
  await syncAll(store, github);
  const rewritten = valid(issue.body);
  assert.deepEqual([rewritten.id, rewritten.tools, rewritten.role, rewritten.interface], ['writer', ['read'], 'critic', screen]);
  const at = issue.updatedAt;
  assert.equal((await syncAll(store, github)).pushed, 0);
  assert.equal(issue.updatedAt, at);
  assert.deepEqual(agent().tools, ['read']);
});

test('an old-format issue of an agent without settings is not rewritten', async () => {
  const { github, store, issue } = await old({});
  const before = issue.body;
  await syncAll(store, github);
  assert.equal(issue.body, before);
});

test('a pending admin edit of an old-format issue is pulled with the local settings kept, then rewritten', async () => {
  const { github, store, issue, agent } = await old({ tools: ['read'] }, { instructions: 'Edited on GitHub.' });
  await syncAll(store, github);
  assert.deepEqual([agent().instructions, agent().tools], ['Edited on GitHub.', ['read']]);
  assert.equal(valid(issue.body).instructions, 'Edited on GitHub.');
});

test('a pull of an old-format issue keeps the local `external`', async () => {
  const { github, store, issue, agent } = await old({ external: true }, { instructions: 'Edited on GitHub.' });
  await syncAll(store, github);
  assert.deepEqual([agent().instructions, agent().external], ['Edited on GitHub.', true]);
  assert.equal(valid(issue.body).external, true);
});

test('a member version of an old-format issue is not overwritten by the migration', async () => {
  const { github, store, issue } = await old({ tools: ['read'] }, { instructions: 'By a member.' });
  github.editors.set(issue.number, 'carol');
  const before = issue.body;
  await syncAll(store, github);
  assert.equal(issue.body, before);
});

test('a refused issue with the same title never hides the valid one, whatever the order', async () => {
  const { github, store, issue, agent } = await shared();
  await github.createIssue({ title: 'agent: writer', body: `${AGENT_MARKER}\nnot a block`, labels: [AGENT_ISSUE_LABEL] });
  github.issues.reverse();
  assert.equal(parseAgentIssue(github.issues[0]!.body).kind, 'invalid');

  await github.editIssue(issue.number, { body: renderAgentIssue({ ...full, instructions: 'New words.' }) });
  await syncAll(store, github);
  assert.equal(agent().instructions, 'New words.');

  const other = new Store(tempProject());
  await syncAll(other, github);
  assert.deepEqual(settingsOf(other.getAgent('writer')!), settingsOf({ ...full, instructions: 'New words.' }));
  assert.equal(other.getAgent('writer')!.issue, issue.number);
});

test('an admin edit of only the instructions keeps the tools, the role and the interface', async () => {
  const { github, store, issue, agent } = await shared();
  await github.editIssue(issue.number, { body: renderAgentIssue({ ...full, instructions: 'New words.' }) });
  await syncAll(store, github);
  assert.deepEqual(settingsOf(agent()), settingsOf({ ...full, instructions: 'New words.' }));
});

test('a pull of an old-format issue keeps the local tools, role and interface', async () => {
  const { github, store, agent } = await old({ tools: ['read'], role: 'critic', interface: screen }, { instructions: 'Edited on GitHub.' });
  await syncAll(store, github);
  assert.deepEqual([agent().instructions, agent().tools, agent().role, agent().interface], ['Edited on GitHub.', ['read'], 'critic', screen]);
});

for (const [what, settings, reason] of [
  ['tools on a harness without tools', { id: 'writer', harness: 'pi', tools: ['read'] }, /the tool "read" is not possible on/],
  ['traces on a harness that does not offer it', { id: 'writer', harness: 'agy', tools: ['read', 'traces'] }, /the tool "traces" is not possible on/],
  ['tools a later harness of the list cannot have', { id: 'writer', harness: ['claude', 'pi'], tools: ['read'] }, /the tool "read" is not possible on Pi/],
  ['traces a later harness of the list cannot have', { id: 'writer', harness: ['anthropic-api', 'agy'], tools: ['read', 'traces'] }, /the tool "traces" is not possible on Google Antigravity/],
] as const) {
  test(`a block that grants ${what} is refused: nothing changes here, nothing is created elsewhere`, async () => {
    const { github, store, issue, agent } = await shared();
    await github.editIssue(issue.number, { body: withSettings(settings, 'New words.') });
    const body = issue.body;
    await syncAll(store, github);
    assert.deepEqual(settingsOf(agent()), settingsOf(full));
    assert.match(log(store), reason);

    const other = new Store(tempProject());
    await syncAll(other, github);
    assert.equal(other.getAgent('writer'), undefined);
    assert.match(log(other), reason);
    assert.equal(issue.body, body);
  });
}

test('an old-format issue that moves an agent to Google Antigravity drops traces, and the migrated issue is accepted', async () => {
  const { github, store, issue, agent } = await old({ harness: 'anthropic-api', tools: ['read', 'traces'] }, { harness: 'agy', instructions: 'Edited on GitHub.' });
  const report = await syncAll(store, github);
  assert.deepEqual([agent().harness, agent().tools], ['agy', ['read']]);
  assert.match(report.notes.join('\n'), /cannot have "traces", so it was dropped/);
  assert.deepEqual(valid(issue.body).tools, ['read']);

  const other = new Store(tempProject());
  await syncAll(other, github);
  assert.deepEqual(other.getAgent('writer')!.tools, ['read']);
});

test('a refused version that arrives while a local edit is pending is not overwritten until the agent is edited again', async () => {
  const { github, store, issue, agent } = await shared();
  store.saveAgent({ ...agent(), description: 'Mine.', dirty: true });
  await github.editIssue(issue.number, { body: withSettings({ id: 'writer', tools: ['nope'] }) });
  const broken = issue.body;

  await syncAll(store, github);
  assert.equal(issue.body, broken);
  assert.match(log(store), /refused the agent issue #\d+: unknown tool "nope"/);
  await syncAll(new Store(store.projectDir), github);
  assert.equal(issue.body, broken);

  const later = new Store(store.projectDir);
  later.saveAgent({ ...later.getAgent('writer')!, description: 'Mine, again.', dirty: true });
  await syncAll(later, github);
  assert.equal(valid(issue.body).description, 'Mine, again.');
  assert.equal(later.getAgent('writer')!.dirty, false);
});

test('a duplicate issue refused for a tool its harness cannot have never hides the valid one', async () => {
  const { github, store, issue, agent } = await shared();
  await github.createIssue({ title: 'agent: writer', body: withSettings({ id: 'writer', harness: 'pi', tools: ['read'] }), labels: [AGENT_ISSUE_LABEL] });
  github.issues.reverse();
  assert.notEqual(github.issues[0]!.number, issue.number);

  await github.editIssue(issue.number, { body: renderAgentIssue({ ...full, instructions: 'New words.' }) });
  await syncAll(store, github);
  assert.equal(agent().instructions, 'New words.');

  const other = new Store(tempProject());
  await syncAll(other, github);
  assert.equal(other.getAgent('writer')!.issue, issue.number);
  assert.equal(other.getAgent('writer')!.instructions, 'New words.');
});

test('an old-format issue that names a list of harnesses is pulled, and migrated with the list', async () => {
  const { github, store, issue, agent } = await old({ tools: ['read'] }, { harness: ['claude', 'agy'] });
  await syncAll(store, github);
  assert.deepEqual([agent().harness, agent().fallbacks, agent().tools], [undefined, ['agy'], ['read']]);
  assert.deepEqual([valid(issue.body).harness, valid(issue.body).fallbacks], ['claude', ['agy']]);
});

test('a list with an unknown or refused entry keeps the local list', async () => {
  for (const [entry, reason] of [['nope', /unknown harness/], ['codex', /Codex CLI, which is not available/]] as const) {
    const { github, store, agent } = await old({ harness: 'agy', fallbacks: ['pi'] }, { harness: ['claude', entry], instructions: 'Edited on GitHub.' });
    const report = await syncAll(store, github);
    assert.deepEqual([agent().instructions, agent().harness, agent().fallbacks], ['Edited on GitHub.', 'agy', ['pi']]);
    assert.match(`${report.notes.join('\n')}\n${log(store)}`, reason);
  }
});

test('a later entry of an old-format list drops the tools it cannot have', async () => {
  const cases = [
    [{ tools: ['read'] }, ['claude', 'pi'], [], /runs on Pi, which has no tools, so its tools were dropped/],
    [{ harness: 'anthropic-api', tools: ['read', 'traces'] }, ['anthropic-api', 'agy'], ['read'], /runs on Google Antigravity, which cannot have "traces", so it was dropped/],
  ] as const;
  for (const [local, harness, kept, note] of cases) {
    const { github, store, agent } = await old({ ...local, tools: [...local.tools] }, { harness });
    const report = await syncAll(store, github);
    assert.deepEqual(agent().tools, kept);
    assert.match(report.notes.join('\n'), note);
  }
});

test('an old-format issue that names a harness agent-mut refuses is not rewritten', async () => {
  for (const harness of ['nope', 'codex']) {
    const { github, store, issue, agent } = await old({ tools: ['read'] }, { harness });
    const before = issue.body;
    await syncAll(store, github);
    assert.equal(issue.body, before);
    assert.deepEqual(agent().tools, ['read']);
  }
});

for (const dirty of [false, true]) {
  test(`an unlinked issue whose id names a local agent that was never shared is refused (${dirty ? 'edited' : 'untouched'} agent)`, async () => {
    const github = team();
    const store = new Store(tempProject());
    const planner = store.getAgent('planner')!;
    assert.equal(planner.issue, undefined);
    store.saveAgent({ ...planner, dirty });
    const { number } = await github.createIssue({ title: 'agent: writer', body: withSettings({ id: 'planner', tools: ['read', 'edit'] }), labels: [AGENT_ISSUE_LABEL] });
    const issue = github.issues.find((i) => i.number === number)!;
    const before = issue.body;

    await syncAll(store, github);
    assert.match(log(store), /the id "planner" belongs to another agent/);
    assert.deepEqual([store.getAgent('planner')!.instructions, store.getAgent('planner')!.tools], [planner.instructions, planner.tools]);
    assert.notEqual(store.getAgent('planner')!.issue, number);
    assert.equal(store.getAgent('writer'), undefined);
    assert.equal(issue.body, before);
  });
}

test('a connected critic whose first line was renamed is restored under its id and stays connected', async () => {
  const { github, store, issue } = await shared();
  store.setFlow({ ...store.flow, columns: store.flow.columns.map((c) => (c.id === 'plan' ? { ...c, critics: ['writer'] } : c)) }, { dirty: true });
  await syncAll(store, github);
  await github.editIssue(issue.number, { body: renderAgentIssue(full).replace('**writer**', '**scribe**') });

  const other = new Store(tempProject());
  await syncAll(other, github);
  assert.equal(other.getAgent('scribe'), undefined);
  assert.deepEqual([other.getAgent('writer')!.role, other.getAgent('writer')!.issue], ['critic', issue.number]);
  assert.deepEqual(other.flow.columns.find((c) => c.id === 'plan')!.critics, ['writer']);
});

test('a comment on a refused issue does not hold back a later local edit', async () => {
  const { github, store, issue, agent } = await shared();
  await github.editIssue(issue.number, { body: withSettings({ id: 'writer', tools: ['nope'] }) });
  await syncAll(store, github);
  store.saveAgent({ ...agent(), description: 'Mine.', dirty: true });
  await github.comment(issue.number, 'A remark.');
  await syncAll(store, github);
  assert.equal(valid(issue.body).description, 'Mine.');
});
