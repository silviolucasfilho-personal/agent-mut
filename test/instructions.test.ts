import assert from 'node:assert/strict';
import { test } from 'node:test';
import { instructionsCopy, instructionsHash } from '../src/agents/instructions.ts';
import { Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, RecordingLangfuse, settle, tempProject, workspace } from './helpers.ts';

const sync = (store: Store, github: FakeGitHub, langfuse: RecordingLangfuse) => syncAll(store, github, { instructions: instructionsCopy(store, langfuse) });
const issueOf = (github: FakeGitHub, name: string) => github.issues.find((issue) => issue.title === `agent: ${name}`)!;
const recorded = (github: FakeGitHub, name: string): string | undefined => /"langfuse": "([0-9a-f]+)"/.exec(issueOf(github, name).body)?.[1];
const edit = (store: Store, name: string, instructions: string): void => store.saveAgent({ ...store.getAgent(name)!, instructions, dirty: true });
const manual = (langfuse: RecordingLangfuse, name: string): void => void langfuse.prompts.set(`agent-mut/${name}`, { text: 'Edited in Langfuse.', version: 9, type: 'text' });
const differences = (store: Store): number => store.activity().filter((entry) => /differs from the instructions/.test(entry.message)).length;

test('a step runs on the instructions of the agent, reports a differing prompt once and offers to copy it', async () => {
  const fake = new RecordingLangfuse();
  const llm = new FakeLlm([
    { body: 'One.', comment: 'c' },
    { body: 'Two.', comment: 'c' },
  ]);
  const { store, surfaces, act } = workspace({ llm, langfuse: fake });
  const before = store.getAgent('spec-writer')!;
  manual(fake, 'spec-writer');
  const spec = store.createSpec({ title: 'Login' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();
  await act('spec.move', { card: spec.id, column: 'backlog' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();

  assert.doesNotMatch(llm.requests[0]!.system, /Edited in Langfuse/);
  assert.ok(llm.requests[0]!.system.includes(before.instructions));
  assert.equal(differences(store), 1);
  assert.equal(store.getAgent('spec-writer')!.dirty, before.dirty);

  const offered = (): Array<Record<string, unknown>> => (surfaces.data('app') as { log: { differs: Array<Record<string, unknown>> } }).log.differs;
  const [button] = offered();
  assert.equal(button!.label, 'Copy into spec-writer');
  const { label: _label, ...input } = button!;
  await act('agent.save', input);
  await settle();
  const after = store.getAgent('spec-writer')!;
  assert.deepEqual([after.instructions, after.dirty, after.tools], ['Edited in Langfuse.', true, before.tools]);
  assert.deepEqual(offered(), []);
  // Langfuse already says this: nothing is written.
  assert.deepEqual(fake.created, []);
});

test('a sync writes Langfuse when the instructions change, and keeps their hash in the issue', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await sync(store, github, fake);
  // A missing prompt is created.
  const first = fake.created.length;
  assert.equal(first, store.agents().length);
  assert.equal(recorded(github, 'planner'), instructionsHash(store.getAgent('planner')!.instructions));
  await sync(store, github, fake);
  assert.equal(fake.created.length, first);

  edit(store, 'planner', 'Plan better.');
  await sync(store, github, fake);
  assert.deepEqual(fake.created.slice(first), [{ name: 'agent-mut/planner', text: 'Plan better.' }]);
  assert.equal(recorded(github, 'planner'), instructionsHash('Plan better.'));

  manual(fake, 'planner');
  await sync(store, github, fake);
  await sync(store, github, fake);
  assert.equal(fake.created.length, first + 1);
  assert.equal(differences(store), 1);

  const create = fake.createPrompt.bind(fake);
  fake.createPrompt = async () => {
    throw new Error('down');
  };
  edit(store, 'planner', 'Plan again.');
  await sync(store, github, fake);
  assert.equal(recorded(github, 'planner'), instructionsHash('Plan better.'));
  fake.createPrompt = create;
  await sync(store, github, fake);
  assert.equal(fake.prompts.get('agent-mut/planner')!.text, 'Plan again.');
  assert.equal(recorded(github, 'planner'), instructionsHash('Plan again.'));

  fake.prompts.delete('agent-mut/planner');
  await sync(store, github, fake);
  assert.equal(fake.prompts.get('agent-mut/planner')!.text, 'Plan again.');
});

test('a first sync of an empty workspace never overwrites a differing prompt, with or without a stored hash', async () => {
  for (const stored of [true, false]) {
    const fake = new RecordingLangfuse();
    const github = new FakeGitHub();
    const first = new Store(tempProject());
    if (stored) await sync(first, github, fake);
    else await syncAll(first, github);
    for (const agent of first.agents()) manual(fake, agent.name);
    const written = fake.created.length;

    const second = new Store(tempProject());
    await sync(second, github, fake);
    await sync(second, github, fake);
    assert.equal(fake.created.length, written, `stored: ${stored}`);
    assert.equal(differences(second), second.agents().length);
    assert.equal(second.getAgent('planner')!.langfusePrompt?.text, 'Edited in Langfuse.');
    assert.equal(recorded(github, 'planner'), instructionsHash(second.getAgent('planner')!.instructions));
  }
});

test('the older hash of the issue does not replace that of a saved agent', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  const { store, act } = workspace({ github, langfuse: fake });
  await sync(store, github, fake);
  await act('agent.save', { name: 'planner', instructions: 'Plan better.' });
  await settle();
  const written = fake.created.length;
  manual(fake, 'planner');
  await sync(store, github, fake);
  await sync(store, github, fake);
  assert.equal(fake.created.length, written);
  assert.equal(recorded(github, 'planner'), instructionsHash('Plan better.'));
});

test('a copy whose hash could not be written to the issue is not made again', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await sync(store, github, fake);
  const write = github.editIssue.bind(github);
  github.editIssue = async (number, input) => {
    if (input.body?.includes(instructionsHash('Plan better.'))) throw new Error('down');
    return write(number, input);
  };
  edit(store, 'planner', 'Plan better.');
  await sync(store, github, fake);
  const written = fake.created.length;
  assert.notEqual(recorded(github, 'planner'), instructionsHash('Plan better.'));

  manual(fake, 'planner');
  await sync(store, github, fake);
  github.editIssue = write;
  await sync(store, github, fake);
  assert.equal(fake.created.length, written);
  assert.equal(recorded(github, 'planner'), instructionsHash('Plan better.'));
});

test('copying a prompt into the agent writes no new version, also when it changed since or is too long', async () => {
  for (const [read, now] of [
    ['Edited once.', 'Edited twice.'],
    ['x'.repeat(25_000), 'x'.repeat(25_000)],
  ] as const) {
    const fake = new RecordingLangfuse();
    const github = new FakeGitHub();
    const { store, surfaces, act } = workspace({ github, langfuse: fake });
    await sync(store, github, fake);
    const written = fake.created.length;
    fake.prompts.set('agent-mut/planner', { text: read, version: 9, type: 'text' });
    await sync(store, github, fake);
    await settle();
    const [button] =(surfaces.data('app') as { log: { differs: Array<Record<string, unknown>> } }).log.differs;
    fake.prompts.set('agent-mut/planner', { text: now, version: 10, type: 'text' });
    const { label: _label, ...input } = button!;
    await act('agent.save', input);
    await settle();
    await sync(store, github, fake);
    assert.equal(store.getAgent('planner')!.instructions, read.slice(0, 20_000));
    assert.equal(fake.created.length, written);
    assert.equal(fake.prompts.get('agent-mut/planner')!.text, now);
  }
});

test('a hash that somebody else than an admin wrote into the issue is not taken', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await sync(store, github, fake);
  const issue = issueOf(github, 'planner');
  issue.body = issue.body.replace(recorded(github, 'planner')!, '0'.repeat(16));
  github.permissions.set('carol', 'write');
  github.editors.set(issue.number, 'carol');
  await sync(store, github, fake);
  assert.equal(store.getAgent('planner')!.langfuseHash, instructionsHash(store.getAgent('planner')!.instructions));
  assert.equal(recorded(github, 'planner'), '0'.repeat(16));
});

test('a sync creates the missing prompt of an agent whose issue has the old format', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  await syncAll(store, github);
  const { name, description, instructions } = store.getAgent('planner')!;
  const body = `\`\`\`json\n${JSON.stringify({ name, description, instructions })}\n\`\`\``;
  issueOf(github, 'planner').body = body;
  await sync(store, github, fake);
  assert.equal(fake.prompts.get('agent-mut/planner')?.text, instructions);
  assert.equal(issueOf(github, 'planner').body, body);
});

test('a member writes neither Langfuse nor the agent issue', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  github.permissions.set('carol', 'write');
  github.user = 'carol';
  const store = new Store(tempProject());
  await sync(store, github, fake);
  assert.deepEqual(fake.created, []);
  assert.equal(recorded(github, 'planner'), undefined);
});

test('an agent deleted while its instructions are copied is not written back', async () => {
  const fake = new RecordingLangfuse();
  const github = new FakeGitHub();
  const store = new Store(tempProject());
  store.saveAgent({ name: 'helper', description: 'Helps.', instructions: 'Help.', tools: [], dirty: true });
  const create = fake.createPrompt.bind(fake);
  fake.createPrompt = async (name, text) => {
    await create(name, text);
    if (name === 'agent-mut/helper') store.deleteAgent('helper');
  };
  await sync(store, github, fake);
  assert.equal(store.getAgent('helper'), undefined);
  assert.ok(store.agents().every((agent) => typeof agent.name === 'string' && agent.name !== 'undefined'));
});
