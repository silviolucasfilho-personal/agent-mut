import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AREAS } from '../src/api/areas.ts';
import type { ApiContext } from '../src/api/areas.ts';
import { createRedactor } from '../src/api/redact.ts';
import { Store } from '../src/core/store.ts';
import { agentForm, columnBase, rulesBase } from '../web/drafts.js';
import { workspace } from './helpers.ts';

// What the server does for the drafts of the web app's forms: the areas, and the checks of the actions that save.

/** An area as the JSON API answers it. */
function read(store: Store, name: string, query: Record<string, string> = {}): any {
  const context = {
    store,
    apiKeySet: false,
    admin: () => true,
    roles: () => '',
    info: () => '',
    autoSync: () => ({ available: false, on: false, failing: false }),
    claimedHere: () => false,
    traceLink: () => undefined,
    traceUrl: () => undefined,
    settingsLine: () => '',
  } as unknown as ApiContext;
  const answer = AREAS.find((area) => area.name === name)!.read(context, new URLSearchParams(query));
  return JSON.parse(JSON.stringify(createRedactor({ projectDir: store.projectDir })(answer)));
}

async function run(made: ReturnType<typeof workspace>, name: string, context: Record<string, unknown>): Promise<{ applied: boolean; failure: string }> {
  let result = { applied: false, failure: '' };
  await made.runtime.dispatch({ name, context: context as never }, (applied, failure) => {
    result = { applied, failure: failure ?? '' };
  });
  return result;
}

const CHANGED = /Changed outside this window\./;
const sentColumns = (store: Store) => store.flow.columns.map((c) => ({ id: c.id, title: c.title, agentSel: [c.agent ?? 'none'], wip: String(c.wipLimit ?? ''), closes: c.closes === true }));
const agent = { name: 'checker', description: 'Checks.', instructions: 'Check it.', tools: [] as never[], dirty: true };

test('the changes of agents made by another process are read', () => {
  const { store } = workspace();
  const other = new Store(store.projectDir);
  other.saveAgent(agent);
  store.readChanges();
  assert.equal(store.getAgent('checker')?.instructions, 'Check it.');
  other.saveAgent({ ...agent, instructions: 'Check it twice.' });
  store.readChanges();
  assert.equal(store.getAgent('checker')?.instructions, 'Check it twice.');
  other.deleteAgent('checker');
  store.readChanges();
  assert.equal(store.getAgent('checker'), undefined);
  assert.ok(store.getAgent('planner'), 'the others stay');
});

test('a save of columns, rules or checks typed against another value writes nothing', async () => {
  const made = workspace();
  const { store } = made;
  const flow = read(store, 'flow');
  const columns = sentColumns(store);
  const other = new Store(store.projectDir);
  other.setFlow({ ...other.flow, columns: other.flow.columns.map((c) => (c.id === 'build' ? { ...c, title: 'Make' } : c)) }, { dirty: true });
  // Each with the fields it takes: a field an action does not have is refused before the base is compared.
  for (const [name, own] of [['flow.save', {}], ['flow.add', { title: 'QA' }], ['flow.remove', { id: 'plan' }], ['flow.up', { id: 'plan' }], ['flow.down', { id: 'plan' }]] as const) {
    const result = await run(made, name, { ...own, columns, fromTab: true, base: flow.columns.map(columnBase) });
    assert.equal(result.applied, false, name);
    assert.match(result.failure, CHANGED, name);
  }
  assert.equal(store.flow.columns.find((c) => c.id === 'build')!.title, 'Make');
  assert.equal(store.flow.columns.length, 6);
  const fresh = read(store, 'flow');
  assert.equal((await run(made, 'flow.save', { columns: sentColumns(store), fromTab: true, base: fresh.columns.map(columnBase) })).applied, true);

  // An added column without rules changes no rule.
  const rows = [{ id: 'review', restrict: true, targets: ['build'], criteria: false }];
  const rules = rulesBase(fresh.rules);
  other.readChanges();
  other.setFlow({ ...other.flow, columns: [...other.flow.columns, { id: 'qa', title: 'QA' }] }, { dirty: true });
  assert.equal((await run(made, 'rules.save', { rows, base: rules })).applied, true);
  const stale = await run(made, 'rules.save', { rows: [], base: rules });
  assert.match(stale.failure, CHANGED);
  assert.deepEqual(store.flow.rules?.allowedMoves.review, ['build']);
  assert.equal((await run(made, 'rules.save', { rows, base: rulesBase(read(store, 'flow').rules) })).applied, true);

  const { install, commands, timeoutSeconds } = read(store, 'flow').checks;
  other.readChanges();
  other.setFlow({ ...other.flow, checks: { install: [], commands: [['npm', 'test']], timeoutSeconds: 30 } }, { dirty: true });
  const checked = await run(made, 'checks.save', { install: '', commands: 'npm run lint', timeoutSeconds: '60', base: { install, commands, timeoutSeconds } });
  assert.match(checked.failure, CHANGED);
  assert.deepEqual(store.flow.checks?.commands, [['npm', 'test']]);
  // Without a base, as the command line sends it, nothing is compared.
  assert.equal((await run(made, 'checks.save', { commands: 'npm run lint' })).applied, true);
});

test('a save of an agent compares with its base, makes a deleted one again, and Create refuses a taken name', async () => {
  const made = workspace();
  const { store } = made;
  const planner = () => read(store, 'agents').agents.find((one: { name: string }) => one.name === 'planner');
  const base = agentForm(planner());
  const other = new Store(store.projectDir);
  other.saveAgent({ ...other.getAgent('planner')!, instructions: 'Theirs.' });
  const stale = await run(made, 'agent.save', { name: 'planner', ...base, instructions: 'Mine.', base });
  assert.match(stale.failure, CHANGED);
  assert.equal(store.getAgent('planner')!.instructions, 'Theirs.');
  assert.equal((await run(made, 'agent.save', { name: 'planner', ...base, instructions: 'Mine.', base: agentForm(planner()) })).applied, true);

  const taken = await run(made, 'agent.save', { name: 'planner', instructions: 'Another.', createOnly: true });
  assert.equal(taken.failure, 'The request was refused. An agent with this name already exists. Nothing was changed. Pick another name, or open that agent to edit it.');
  assert.equal(store.getAgent('planner')!.instructions, 'Mine.');
  assert.match((await run(made, 'agent.save', { name: 'planner', instructions: 'Again.', base: null })).failure, CHANGED);

  other.readChanges();
  other.deleteAgent('planner');
  assert.match((await run(made, 'agent.save', { name: 'planner', ...base, base })).failure, CHANGED);
  assert.equal((await run(made, 'agent.save', { name: 'planner', ...base, base: null })).applied, true);
  assert.ok(store.getAgent('planner'));
  // Without a base or mark, a taken name updates the agent, as before.
  assert.equal((await run(made, 'agent.save', { name: 'planner', instructions: 'From the command line.' })).applied, true);
});

const HIDDEN_TEXT = /Part of this text is hidden/;

test('a drafted save of a spec compares with its base, and writes nothing over another value', async () => {
  const made = workspace();
  const { store } = made;
  const { id } = store.createSpec({ title: 'Login', body: 'First.' });
  const baseOf = () => {
    const { title, body } = read(store, 'spec', { id });
    return { title, body };
  };
  const base = baseOf();
  const other = new Store(store.projectDir);
  other.saveSpec({ ...other.getSpec(id)!, body: 'Theirs, changed outside.' });
  const stale = await run(made, 'spec.save', { id, title: 'Login', body: 'Mine.', base });
  assert.equal(stale.applied, false);
  assert.match(stale.failure, CHANGED);
  assert.equal(store.getSpec(id)!.body, 'Theirs, changed outside.');

  const fresh = baseOf();
  assert.equal((await run(made, 'spec.save', { id, title: 'Login', body: 'Mine.', base: fresh })).applied, true);
  assert.equal(store.getSpec(id)!.body, 'Mine.');
  // The same request again was typed against a value that is gone.
  assert.match((await run(made, 'spec.save', { id, title: 'Login', body: 'Twice.', base: fresh })).failure, CHANGED);
  assert.equal(store.getSpec(id)!.body, 'Mine.');
});

test('a drafted save over a redacted title or text is refused; what it leaves out stays', async () => {
  process.env.AGENT_MUT_DRAFT_TOKEN = 'draft-secret-value';
  try {
    const made = workspace();
    const { store } = made;
    const { id } = store.createSpec({ title: 'Login', body: 'Use draft-secret-value.' });
    const shown = read(store, 'spec', { id });
    assert.deepEqual(shown.hidden, { title: false, body: true });
    const base = { title: shown.title, body: shown.body };
    const refused = await run(made, 'spec.save', { id, title: 'Login', body: shown.body, base });
    assert.equal(refused.applied, false);
    assert.match(refused.failure, HIDDEN_TEXT);
    assert.equal(store.getSpec(id)!.body, 'Use draft-secret-value.');
    assert.equal((await run(made, 'spec.save', { id, title: 'Sign in', base })).applied, true);
    assert.deepEqual([store.getSpec(id)!.title, store.getSpec(id)!.body], ['Sign in', 'Use draft-secret-value.']);
  } finally {
    delete process.env.AGENT_MUT_DRAFT_TOKEN;
  }
});

test('answers typed against other questions are not recorded', async () => {
  const made = workspace();
  const { store } = made;
  const { id } = store.createSpec({ title: 'Export', body: 'A file.' });
  const asked = (text: string) => ({ askedBy: 'planner', askedAt: '2026-01-15T12:00:00.000Z', questions: [{ id: 'q1', text, kind: 'text' as const }] });
  store.setHumanNeeded(id, 'Not decided.', asked('Which format?'));
  const baseOf = () => ({ questions: read(store, 'spec', { id }).humanNeeded.questions });
  const base = baseOf();
  const other = new Store(store.projectDir);
  other.setHumanNeeded(id, 'Not decided.', asked('Which encoding should it have?'));
  const stale = await run(made, 'spec.answer', { id, answers: { q1: { text: 'CSV' } }, base });
  assert.match(stale.failure, CHANGED);
  assert.equal(store.getSpec(id)!.body, 'A file.');
  const fresh = baseOf();
  assert.equal((await run(made, 'spec.answer', { id, answers: { q1: { text: 'UTF-8' } }, base: fresh })).applied, true);
  assert.match(store.getSpec(id)!.body, /A: UTF-8/);
  assert.match((await run(made, 'spec.answer', { id, answers: { q1: { text: 'UTF-16' } }, base: fresh })).failure, CHANGED);
  assert.doesNotMatch(store.getSpec(id)!.body, /UTF-16/);
});

test('a drafted save of the settings compares with its base and refuses a redacted model', async () => {
  process.env.AGENT_MUT_DRAFT_TOKEN = 'draft-secret-value';
  try {
    const made = workspace();
    const { store } = made;
    store.setAssistant({ harness: 'claude', model: 'one' });
    const base = read(store, 'settings').assistant;
    assert.deepEqual(base, { harness: 'claude', model: 'one' });
    new Store(store.projectDir).setAssistant({ harness: 'claude', model: 'two' });
    const stale = await run(made, 'settings.save', { harness: 'claude', model: 'mine', base });
    assert.match(stale.failure, CHANGED);
    assert.equal(store.assistantSetting().model, 'two');
    assert.equal((await run(made, 'settings.save', { harness: 'claude', model: 'three', base: read(store, 'settings').assistant })).applied, true);
    assert.equal(store.assistantSetting().model, 'three');

    store.setAssistant({ harness: 'claude', model: 'draft-secret-value' });
    const { redacted, ...shown } = read(store, 'settings').assistant;
    assert.equal(redacted, true);
    const refused = await run(made, 'settings.save', { ...shown, base: shown });
    assert.match(refused.failure, HIDDEN_TEXT);
    assert.equal(store.assistantSetting().model, 'draft-secret-value');
  } finally {
    delete process.env.AGENT_MUT_DRAFT_TOKEN;
  }
});

test('comments written by another process are read', () => {
  const { store } = workspace();
  const { id } = store.createSpec({ title: 'Login' });
  const comment = { id: 1, author: 'bea', agent: false, body: 'First.', createdAt: '2026-01-15T12:00:00.000Z', updatedAt: '2026-01-15T12:00:00.000Z' };
  const other = new Store(store.projectDir);
  other.saveComments(id, [comment]);
  store.readChanges();
  assert.deepEqual(store.comments(id).map((one) => one.body), ['First.']);
  other.saveComments(id, [{ ...comment, body: 'Edited since.' }]);
  store.readChanges();
  assert.deepEqual(store.comments(id).map((one) => one.body), ['Edited since.']);
});

test('the areas say which text redaction changed', () => {
  process.env.AGENT_MUT_DRAFT_TOKEN = 'draft-secret-value';
  try {
    const { store } = workspace();
    store.saveAgent({ ...agent, instructions: 'Use draft-secret-value.' });
    store.setFlow({ ...store.flow, checks: { install: [], commands: [['echo', 'draft-secret-value']], timeoutSeconds: 30 } }, { dirty: true });
    const checker = read(store, 'agents').agents.find((one: { name: string }) => one.name === 'checker');
    assert.deepEqual([checker.hidden.instructions, checker.hidden.description, checker.redacted], [true, false, true]);
    const flow = read(store, 'flow');
    assert.deepEqual(flow.checks.hidden, { install: false, commands: true });
    assert.deepEqual(flow.columns.map((column: { titleHidden: boolean }) => column.titleHidden), flow.columns.map(() => false));
    assert.deepEqual(flow.agents.map((one: { name: string }) => one.name), ['checker', 'planner', 'spec-writer']);
  } finally {
    delete process.env.AGENT_MUT_DRAFT_TOKEN;
  }
});
