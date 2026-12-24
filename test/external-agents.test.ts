import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saveAgent } from '../src/agents/actions/agents.ts';
import { runController } from '../src/agents/builtin.ts';
import { nextWork } from '../src/agents/session-work.ts';
import { boardData } from '../src/agents/views/data.ts';
import { Bus } from '../src/bus/bus.ts';
import { Store } from '../src/core/store.ts';
import { parseAgentIssue, renderAgentIssue } from '../src/github/agent-issue.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject, workspace } from './helpers.ts';

const REFUSED = ['codex', 'opencode', 'grok', 'muse', 'cursor-agent'];
const agent = { name: 'outside', description: 'Works outside.', instructions: 'Do it.' };
const nothingInstalled = () => false;

test('an external agent may name the refused harnesses, with tools; any other agent may not', () => {
  const { store, runtime } = workspace();
  const context = { ...runtime.context, lookup: nothingInstalled };
  for (const harness of REFUSED) {
    saveAgent(context, { ...agent, harness, external: true }, ['read', 'edit']);
    assert.deepEqual([store.getAgent('outside')!.external, store.getAgent('outside')!.harness], [true, harness]);
    // Kept by a save that does not name it, and by the file.
    saveAgent(context, agent, ['read', 'edit']);
    assert.equal(new Store(store.projectDir).getAgent('outside')!.harness, harness);
    assert.throws(() => saveAgent(context, { ...agent, external: false }), /tools cannot be switched off/);
    assert.throws(() => saveAgent(runtime.context, { ...agent, name: 'inside', harness }), /tools cannot be switched off/);
  }
  assert.throws(() => saveAgent(context, { ...agent, harness: 'nope', external: true }), /Unknown harness/);
});

test('a critic and an agent that only gives a verdict cannot be external', () => {
  const { store, runtime } = workspace();
  assert.throws(() => saveAgent(runtime.context, { ...agent, external: true, role: 'critic' }), /A critic cannot be external/);
  assert.throws(() => saveAgent(runtime.context, { ...agent, external: true }, ['read', 'review']), /only gives a verdict/);
  assert.equal(store.getAgent('outside'), undefined);
});

test("an agent's issue carries `external`, and refuses it on a critic and on a reviewer", () => {
  const external = { ...agent, tools: ['read' as const, 'edit' as const], external: true as const, harness: 'codex', dirty: false };
  const parsed = parseAgentIssue(renderAgentIssue(external));
  assert.ok(parsed.kind === 'valid');
  assert.deepEqual([parsed.agent.external, parsed.agent.harness], [true, 'codex']);
  const reason = (changes: object) => {
    const refused = parseAgentIssue(renderAgentIssue({ ...external, ...changes }));
    return refused.kind === 'invalid' ? refused.reason : refused.kind;
  };
  assert.match(reason({ external: undefined }), /Codex CLI is not available/);
  assert.match(reason({ role: 'critic', tools: [] }), /a critic cannot be external/);
  assert.match(reason({ tools: ['read', 'review'] }), /cannot be external/);
});

test('a sync brings an external agent to another workspace', async () => {
  const github = new FakeGitHub();
  const one = workspace({ github });
  one.store.saveAgent({ ...agent, tools: ['read', 'edit'], external: true, harness: 'codex', dirty: true });
  await syncAll(one.store, github);
  const two = workspace({ github });
  await syncAll(two.store, github);
  const pulled = two.store.getAgent('outside')!;
  assert.deepEqual([pulled.external, pulled.harness, pulled.tools], [true, 'codex', ['read', 'edit']]);
});

test('an issue that drops `external` does not leave the local agent on a harness that agent-mut does not start', async () => {
  const github = new FakeGitHub();
  const { store } = workspace({ github });
  store.saveAgent({ ...agent, tools: [], external: true, harness: 'codex', dirty: true });
  await syncAll(store, github);
  const issue = github.issues.find((one) => one.number === store.getAgent('outside')!.issue)!;
  // The new block says nothing about the harness, so the local one would stay if agent-mut could start it.
  await github.editIssue(issue.number, { body: issue.body.replace(/```json[\s\S]*```$/, '```json\n{ "id": "outside" }\n```') });
  await syncAll(store, github);
  const pulled = store.getAgent('outside')!;
  assert.deepEqual([pulled.external, pulled.harness], [undefined, undefined]);
});

test('the file of a critic or a reviewer that says `external` loads as not external', () => {
  const { store } = workspace();
  store.saveAgent({ ...agent, name: 'judge', tools: ['read'], role: 'critic', external: true, dirty: false });
  store.saveAgent({ ...agent, name: 'checker', tools: ['read', 'review'], external: true, dirty: false });
  const loaded = new Store(store.projectDir);
  assert.deepEqual([loaded.getAgent('judge')!.external, loaded.getAgent('checker')!.external], [undefined, undefined]);
});

test('a run starts no external agent, the card waits for a worker and next_work offers it', async () => {
  const github = new FakeGitHub();
  const { store, runtime } = workspace({ github });
  store.saveAgent({ ...agent, tools: [], external: true, harness: 'codex', dirty: true });
  store.setFlow({ ...store.flow, columns: store.flow.columns.map(({ agent: _agent, ...c }) => (c.id === 'plan' ? { ...c, agent: 'outside' } : c)) }, { dirty: true });
  const id = store.createSpec({ title: 'Wait', column: 'plan', body: 'Text.' }).id;
  await syncAll(store, github);
  const context = { ...runtime.context, bus: new Bus({ github, dir: tempProject(), id: 'p-one', harness: 'codex', host: 'host', clock: () => github.now() }) };

  const controller = runController(context);
  const { id: run } = controller.start();
  await controller.idle();

  const record = store.getRun(run)!;
  assert.equal(record.use.agentRuns, 0);
  assert.deepEqual(record.specs, []);
  assert.ok(record.steps.some((step) => step.message === 'is waiting for a worker; left alone'));
  assert.equal((context.llm as unknown as { requests: unknown[] }).requests.length, 0);
  const card = (boardData(store).plan as Array<{ state: string }>)[0]!;
  assert.equal(card.state, 'waiting for a worker');
  assert.equal(store.getSpec(id)!.humanNeeded, undefined);
  assert.deepEqual((await nextWork(context)).map((offer) => [offer.title, offer.agent]), [['Wait', 'outside']]);
});
