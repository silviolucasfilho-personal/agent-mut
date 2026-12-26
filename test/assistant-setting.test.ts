import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { APP_SURFACE, SETTINGS_SURFACE, agentSurfaceId } from '../src/agents/dashboard.ts';
import { ClaudeCli } from '../src/agents/llm.ts';
import type { LlmRequest } from '../src/agents/llm.ts';
import { refusedRequest } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import type { AssistantSetting } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm, RecordingLangfuse, anyProgram, settle, tempProject, workspace } from './helpers.ts';

// Nothing here reaches a real service: the model is a FakeLlm, or a ClaudeCli without an API that fails before it starts a program.

const statusOf = (surfaces: Surfaces): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
const panelOf = (surfaces: Surfaces) => surfaces.snapshot().flatMap((m) => ('createSurface' in m && m.createSurface.surfaceId === SETTINGS_SURFACE ? [m.createSurface] : []))[0];

const screen = [
  { id: 'root', component: 'Column', children: ['go'] },
  { id: 'label', component: 'Text', text: 'Go' },
  { id: 'go', component: 'Button', child: 'label', action: { event: { name: 'helper.go', context: {} } } },
];

/** One request through each call site, in order: the Ask box, an agent draft, an action on a user-built agent's screen. */
async function threeRequests(apiKeySet: boolean, saved?: { harness: 'claude' | 'anthropic-api'; model?: string }): Promise<LlmRequest[]> {
  const llm = new FakeLlm([{ reply: 'ok', operations: [] }, { name: 'tester', description: 'd', instructions: 'i' }, { reply: 'done' }]);
  const { store, runtime, act } = workspace({ llm, apiKeySet });
  if (saved) store.setAssistant(saved);
  // The agent's own harness and model are for its column steps, not for its screen.
  await act('agent.save', { name: 'helper', description: 'Helps.', instructions: 'Help.', harness: ['pi'], model: 'm1', tools: [], interface: screen });
  await act('assistant.prompt', { prompt: 'hello' });
  await act('agent.draft', { description: 'tests' });
  await runtime.dispatch({ name: 'helper.go', context: {}, surfaceId: agentSurfaceId('helper') });
  assert.equal(llm.requests.length, 3);
  return llm.requests;
}

test('the three call sites use the API with a key and no choice, the CLI without a key, and a saved choice as it is', async () => {
  for (const [apiKeySet, harness] of [[true, 'anthropic-api'], [false, 'claude']] as const) {
    const requests = await threeRequests(apiKeySet);
    assert.deepEqual(requests.map((r) => r.harness), [harness, harness, harness]);
    assert.ok(requests.every((r) => !('model' in r)), "no model: the provider's default applies");
  }
  const saved = await threeRequests(true, { harness: 'claude', model: 'opus' });
  assert.deepEqual(saved.map((r) => [r.harness, r.model]), [['claude', 'opus'], ['claude', 'opus'], ['claude', 'opus']]);
  const api = await threeRequests(false, { harness: 'anthropic-api', model: 'claude-x' });
  assert.deepEqual(api.map((r) => [r.harness, r.model]), [['anthropic-api', 'claude-x'], ['anthropic-api', 'claude-x'], ['anthropic-api', 'claude-x']]);
  // The rest of the agent's action request is as before; `onMeta` collects the usage for the step ledger.
  assert.deepEqual(Object.keys(saved[2]!).sort(), ['harness', 'model', 'onMeta', 'prompt', 'schema', 'system']);
  assert.equal(saved[2]!.system, 'Help.');
  assert.deepEqual(saved[2]!.schema, { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'] });
});

test("a column agent's request is unchanged by the setting", async () => {
  const llm = new FakeLlm([{ body: 'Done.', comment: 'ok' }]);
  const { store, act } = workspace({ llm, apiKeySet: true });
  store.setAssistant({ harness: 'anthropic-api', model: 'claude-x' });
  const spec = store.createSpec({ title: 'Login' });
  await act('spec.move', { card: spec.id, column: 'spec' });
  await settle();
  assert.equal(llm.requests.length, 1);
  assert.equal('harness' in llm.requests[0]!, false);
  assert.equal('model' in llm.requests[0]!, false);
});

test("a saved Anthropic API without a key fails with the provider's sentence in the status line, with no fallback to the CLI", async () => {
  const { store, surfaces, act } = workspace({ llm: new ClaudeCli('sonnet'), apiKeySet: false });
  store.setAssistant({ harness: 'anthropic-api' });
  await act('assistant.prompt', { prompt: 'hello' });
  assert.equal(statusOf(surfaces), '⚠ Anthropic API is not available: ANTHROPIC_API_KEY is not set');
});

test('the traces of these calls carry the harness and the model', async () => {
  const fake = new RecordingLangfuse();
  const { store, act } = workspace({ llm: new FakeLlm([{ reply: 'ok', operations: [] }, { reply: 'ok', operations: [] }]), langfuse: fake, apiKeySet: true });
  await act('assistant.prompt', { prompt: 'hello' });
  store.setAssistant({ harness: 'claude', model: 'opus' });
  await act('assistant.prompt', { prompt: 'again' });
  // Every trace also carries other keys (`step`, `actor`, …); only these two are asserted here.
  assert.deepEqual(
    fake.traces.map((t) => ({ harness: t.options.metadata?.harness, model: t.options.metadata?.model })),
    [{ harness: 'anthropic-api', model: 'default' }, { harness: 'claude', model: 'opus' }],
  );
});

test('the setting is kept in meta.json and read back by a new store', () => {
  const dir = tempProject();
  const store = new Store(dir);
  assert.deepEqual(store.assistantSetting(), {});
  store.setAssistant({ harness: 'anthropic-api', model: 'claude-x' });
  assert.deepEqual(new Store(dir).assistantSetting(), { harness: 'anthropic-api', model: 'claude-x' } satisfies AssistantSetting);
  store.setAssistant({ harness: 'claude', model: '' });
  assert.deepEqual(new Store(dir).assistantSetting(), { harness: 'claude' });
});

test('settings.save refuses a bad provider or model and saves nothing; a valid save closes the panel and says so', async () => {
  const { store, surfaces, act } = workspace({ apiKeySet: true });
  await act('settings.open');
  assert.ok(surfaces.has(SETTINGS_SURFACE));
  const refused: Array<[Record<string, unknown>, RegExp]> = [
    [{ harness: ['codex'], model: '' }, /provider must be/],
    [{ harness: 'pi', model: '' }, /provider must be/],
    [{ harness: ['claude'], model: 'claude opus' }, /cannot contain spaces/],
    [{ harness: ['claude'], model: 'x'.repeat(101) }, /at most 100 characters/],
  ];
  for (const [input, reason] of refused) {
    await act('settings.save', input);
    assert.match(statusOf(surfaces), reason);
    assert.deepEqual(store.assistantSetting(), {});
    assert.ok(surfaces.has(SETTINGS_SURFACE));
  }
  await act('settings.save', { harness: ['anthropic-api'], model: ' claude-x ' });
  assert.deepEqual(store.assistantSetting(), { harness: 'anthropic-api', model: 'claude-x' });
  assert.equal(surfaces.has(SETTINGS_SURFACE), false);
  assert.equal(statusOf(surfaces), 'Saved: Anthropic API · claude-x');
  // An empty model is the provider's default.
  await act('settings.save', { harness: 'claude', model: '' });
  assert.deepEqual(store.assistantSetting(), { harness: 'claude' });
  assert.equal(statusOf(surfaces), 'Saved: Claude Code (CLI) · its default model');
});

test('settings.open shows the Anthropic API as not available, with the reason, when there is no key', async () => {
  const { surfaces, act } = workspace({ apiKeySet: false });
  await act('settings.open');
  const panel = panelOf(surfaces)!;
  const picker = panel.components!.find((c) => c.component === 'ChoicePicker')!;
  assert.deepEqual(picker.options, [
    { label: 'Claude Code (CLI)', value: 'claude' },
    { label: 'Anthropic API (not available: ANTHROPIC_API_KEY is not set)', value: 'anthropic-api', disabled: true },
  ]);
  assert.match(JSON.stringify(panel.components), /billed per token on your key/);
  const data = (panel.dataModel as { settings: { harness: string[]; model: string; current: string } }).settings;
  assert.deepEqual([data.harness, data.model], [['claude'], '']);
  assert.match(data.current, /^Now: Claude Code \(CLI\) · .*ANTHROPIC_API_KEY is not set/);

  const keyed = workspace({ apiKeySet: true });
  await keyed.act('settings.open');
  assert.doesNotMatch(JSON.stringify(panelOf(keyed.surfaces)), /not available/);
});

test('the assistant opens the settings and saves a choice; a bad choice goes to the status line', async () => {
  const llm = new FakeLlm([
    { reply: 'Opened.', operations: [{ op: 'openSettings' }] },
    { reply: 'Switched.', operations: [{ op: 'setAssistant', harness: 'anthropic-api', model: '' }] },
    { reply: 'Tried.', operations: [{ op: 'setAssistant', harness: 'anthropic-api', model: 'two words' }] },
  ]);
  const { store, surfaces, act } = workspace({ llm, apiKeySet: true });
  await act('assistant.prompt', { prompt: 'open the settings' });
  assert.ok(surfaces.has(SETTINGS_SURFACE));
  assert.equal(statusOf(surfaces), 'Opened.');
  await act('assistant.prompt', { prompt: 'use the Anthropic API for the box' });
  assert.deepEqual(store.assistantSetting(), { harness: 'anthropic-api' });
  assert.equal(statusOf(surfaces), 'Switched.');
  await act('assistant.prompt', { prompt: 'use the model two words' });
  assert.deepEqual(store.assistantSetting(), { harness: 'anthropic-api' });
  assert.equal(statusOf(surfaces), `⚠ ${refusedRequest({ outcome: 'nothing' }, { reason: 'The model name cannot contain spaces.' }).text}`);
});

test("an assistant saveAgent with an empty harness and model, as the API sends it, keeps the agent's own", async () => {
  const operation = { op: 'saveAgent', name: 'writer', description: 'Writes better.', instructions: 'Write well.', harness: '', model: '', components: [] };
  const { store, act } = workspace({ llm: new FakeLlm([{ reply: 'ok', operations: [operation] }]) });
  await act('agent.save', { name: 'writer', description: 'Writes.', instructions: 'Write.', harness: ['pi'], model: 'm1', tools: [] });
  assert.equal(store.getAgent('writer')!.harness, 'pi');
  await act('assistant.prompt', { prompt: 'improve writer' });
  const agent = store.getAgent('writer')!;
  assert.deepEqual([agent.instructions, agent.harness, agent.model], ['Write well.', 'pi', 'm1']);
});

test('a generated screen sees the setting and saves it with settings.save', async () => {
  const components = [
    { id: 'root', component: 'Column', children: ['model'] },
    { id: 'model', component: 'Text', text: { '@path': '/settings/model' } },
  ];
  const { surfaces, runtime, act } = workspace({ llm: new FakeLlm([{ reply: 'ok', operations: [{ op: 'showSurface', components }] }]), apiKeySet: true });
  await act('assistant.prompt', { prompt: 'a settings screen with big buttons' });
  const id = surfaces.ids().find((s) => s.startsWith('gen_'))!;
  assert.deepEqual((surfaces.data(id) as { settings: unknown }).settings, { harness: ['anthropic-api'], model: '', apiAvailable: true });
  await runtime.dispatch({ name: 'settings.save', context: { harness: ['claude'], model: 'opus' }, surfaceId: id });
  await settle();
  assert.deepEqual((surfaces.data(id) as { settings: unknown }).settings, { harness: ['claude'], model: 'opus', apiAvailable: true });
});

test('the header says when the Anthropic API answers the Ask box', async () => {
  const app = createApp({ store: new Store(tempProject()), llm: new ClaudeCli('sonnet'), github: undefined, lookup: anyProgram, apiKeySet: true });
  const info = (): string => (app.surfaces.data(APP_SURFACE) as { info: string }).info;
  assert.match(info(), / · Ask box: Anthropic API · claude-opus-5-5$/);
  await app.runtime.dispatch({ name: 'settings.save', context: { harness: ['claude'], model: '' } });
  assert.match(info(), / · model: claude \(sonnet\)$/);
  await app.runtime.dispatch({ name: 'settings.save', context: { harness: ['anthropic-api'], model: 'claude-x' } });
  assert.match(info(), / · Ask box: Anthropic API · claude-x$/);
});
