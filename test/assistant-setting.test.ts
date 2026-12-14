import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { SETTINGS_SURFACE, agentSurfaceId } from '../src/agents/dashboard.ts';
import { ClaudeCli } from '../src/agents/llm.ts';
import type { LlmRequest } from '../src/agents/llm.ts';
import { Store } from '../src/core/store.ts';
import type { AssistantSetting } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm, RecordingLangfuse, anyProgram, settle, tempProject, workspace } from './helpers.ts';

// No test here reaches a real service: the model is FakeLlm, or a ClaudeCli without an API that fails before it starts anything.

const screen = [
  { id: 'root', component: 'Column', children: ['go'] },
  { id: 'label', component: 'Text', text: 'Go' },
  { id: 'go', component: 'Button', child: 'label', action: { event: { name: 'helper.go', context: {} } } },
];

type Space = ReturnType<typeof workspace>;
const status = (space: Space): string => (space.surfaces.data('app') as { status: string }).status;

/** Builds a user agent with a screen and its own harness, which the screen's actions do not use. */
const withHelper = (space: Space) =>
  space.act('agent.save', { name: 'helper', description: 'Helps.', instructions: 'Help.', harness: ['pi'], model: 'own-model', interface: screen });

/** The requests of the three call sites, in order: the Ask box, an agent draft, an action on a user agent's screen. */
async function threeRequests(apiKeySet: boolean, setting?: AssistantSetting): Promise<LlmRequest[]> {
  const llm = new FakeLlm([{ reply: 'ok', operations: [] }, { name: 'tester', description: 'd', instructions: 'i' }, { reply: 'done' }]);
  const space = workspace({ llm, apiKeySet });
  if (setting) space.store.setAssistant(setting);
  await withHelper(space);
  await space.act('assistant.prompt', { prompt: 'hello' });
  await space.act('agent.draft', { description: 'tests' });
  await space.runtime.dispatch({ name: 'helper.go', context: {}, surfaceId: agentSurfaceId('helper') });
  assert.equal(llm.requests.length, 3);
  return llm.requests;
}

const choiceOf = (request: LlmRequest) => ({ keys: Object.keys(request).sort(), harness: request.harness, model: request.model });

test('the three call sites use the API with a key and no choice, the CLI without a key, and a saved choice as it is', async () => {
  const bare = ['harness', 'prompt', 'schema', 'system'];
  const withModel = ['harness', 'model', 'prompt', 'schema', 'system'];
  assert.deepEqual((await threeRequests(true)).map(choiceOf), Array(3).fill({ keys: bare, harness: 'anthropic-api', model: undefined }));
  assert.deepEqual((await threeRequests(false)).map(choiceOf), Array(3).fill({ keys: bare, harness: 'claude', model: undefined }));
  assert.deepEqual((await threeRequests(true, { harness: 'claude', model: 'opus' })).map(choiceOf), Array(3).fill({ keys: withModel, harness: 'claude', model: 'opus' }));
  assert.deepEqual((await threeRequests(false, { harness: 'anthropic-api', model: 'claude-x' })).map(choiceOf), Array(3).fill({ keys: withModel, harness: 'anthropic-api', model: 'claude-x' }));
  // A model alone keeps the default provider.
  assert.deepEqual((await threeRequests(true, { model: 'claude-y' })).map(choiceOf), Array(3).fill({ keys: withModel, harness: 'anthropic-api', model: 'claude-y' }));
});

test("a column agent's request is unchanged by the setting", async () => {
  const llm = new FakeLlm([{ body: '## Problem\nP.', comment: 'ok' }]);
  const space = workspace({ llm, apiKeySet: true });
  space.store.setAssistant({ harness: 'anthropic-api', model: 'claude-x' });
  const spec = space.store.createSpec({ title: 'Login', body: 'idea' });
  await space.act('spec.move', { card: spec.id, column: 'spec' });
  await settle();
  assert.equal(llm.requests.length, 1);
  assert.equal('harness' in llm.requests[0]!, false);
  assert.equal('model' in llm.requests[0]!, false);
});

test('a saved Anthropic API without a key fails each call with the provider sentence in the status line, never on the CLI', async () => {
  const space = workspace({ llm: new ClaudeCli('sonnet'), apiKeySet: false });
  space.store.setAssistant({ harness: 'anthropic-api' });
  await withHelper(space);
  const sentence = '⚠ Anthropic API is not available: ANTHROPIC_API_KEY is not set';
  await space.act('assistant.prompt', { prompt: 'hello' });
  assert.equal(status(space), sentence);
  space.dashboard.status('');
  await space.act('agent.draft', { description: 'tests' });
  assert.equal(status(space), sentence);
  space.dashboard.status('');
  await space.runtime.dispatch({ name: 'helper.go', context: {}, surfaceId: agentSurfaceId('helper') });
  assert.equal(status(space), sentence);
});

test('the traces of the three calls carry the harness and the model', async () => {
  const fake = new RecordingLangfuse();
  const llm = new FakeLlm([{ reply: 'ok', operations: [] }, { name: 'tester', description: 'd', instructions: 'i' }, { reply: 'done' }]);
  const space = workspace({ llm, langfuse: fake, apiKeySet: true });
  await withHelper(space);
  await space.act('assistant.prompt', { prompt: 'hello' });
  space.store.setAssistant({ harness: 'claude', model: 'opus' });
  await space.act('agent.draft', { description: 'tests' });
  await space.runtime.dispatch({ name: 'helper.go', context: {}, surfaceId: agentSurfaceId('helper') });
  assert.deepEqual(
    fake.traces.map((t) => [t.options.name, t.options.metadata]),
    [
      ['assistant', { harness: 'anthropic-api', model: 'default' }],
      ['agent-draft', { harness: 'claude', model: 'opus' }],
      ['agent-action', { harness: 'claude', model: 'opus' }],
    ],
  );
});

test('the header names the API and its model when it answers the Ask box, and the CLI model otherwise', async () => {
  const store = new Store(tempProject());
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram, apiKeySet: true, apiModel: 'claude-opus-5-5' });
  const info = (): string => (app.surfaces.data('app') as { info: string }).info;
  assert.equal(info(), 'local only (no GitHub repository) · Ask box: Anthropic API · claude-opus-5-5');
  store.setAssistant({ harness: 'anthropic-api', model: 'claude-x' });
  assert.equal(info(), 'local only (no GitHub repository) · Ask box: Anthropic API · claude-x');
  store.setAssistant({ harness: 'claude' });
  assert.equal(info(), 'local only (no GitHub repository) · model: fake');
  const keyless = createApp({ store: new Store(tempProject()), llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  assert.equal((keyless.surfaces.data('app') as { info: string }).info, 'local only (no GitHub repository) · model: fake');
});

test('the setting is read back after the store is made again', () => {
  const dir = tempProject();
  new Store(dir).setAssistant({ harness: 'anthropic-api', model: 'claude-x' });
  assert.deepEqual(new Store(dir).assistantSetting(), { harness: 'anthropic-api', model: 'claude-x' });
  assert.deepEqual(new Store(tempProject()).assistantSetting(), {});
});

/** The settings panel as it was created. */
const panel = (surfaces: Surfaces) => surfaces.snapshot().flatMap((m) => ('createSurface' in m && m.createSurface.surfaceId === SETTINGS_SURFACE ? [m.createSurface] : []))[0];

test('settings.open shows the API as not available, with the reason, without a key; the cost line and the state', async () => {
  const space = workspace({ apiKeySet: false });
  await space.act('settings.open');
  const shown = panel(space.surfaces)!;
  const picker = shown.components!.find((c) => c.component === 'ChoicePicker')!;
  assert.deepEqual(picker.options, [
    { label: 'Claude Code (CLI)', value: 'claude' },
    { label: 'Anthropic API (not available: ANTHROPIC_API_KEY is not set)', value: 'anthropic-api', disabled: true },
  ]);
  assert.match(JSON.stringify(shown.components), /billed per token on your key/);
  assert.deepEqual(shown.dataModel, {
    settings: { harness: ['claude'], model: '', apiAvailable: false, current: 'Now: Claude Code (CLI) · default model (the default, because ANTHROPIC_API_KEY is not set).' },
  });

  const keyed = workspace({ apiKeySet: true });
  await keyed.act('settings.open');
  const options = panel(keyed.surfaces)!.components!.find((c) => c.component === 'ChoicePicker')!.options;
  assert.deepEqual(options, [{ label: 'Claude Code (CLI)', value: 'claude' }, { label: 'Anthropic API', value: 'anthropic-api' }]);
  assert.deepEqual((panel(keyed.surfaces)!.dataModel as { settings: { harness: string[] } }).settings.harness, ['anthropic-api']);
});

test('settings.save refuses a bad harness, a model with a space or over 100 characters, and saves nothing', async () => {
  const dir = tempProject();
  const space = workspace({ dir });
  await space.act('settings.open');
  const refused: Array<[Record<string, unknown>, RegExp]> = [
    [{ harness: ['pi'], model: '' }, /provider must be "claude".*or "anthropic-api"/],
    [{ harness: 'anthropic-api', model: 'claude opus' }, /cannot contain spaces/],
    [{ harness: ['claude'], model: 'x'.repeat(101) }, /at most 100 characters/],
  ];
  for (const [input, reason] of refused) {
    await space.act('settings.save', input);
    assert.match(status(space), /^⚠/);
    assert.match(status(space), reason);
  }
  assert.deepEqual(space.store.assistantSetting(), {});
  assert.deepEqual(new Store(dir).assistantSetting(), {});
  assert.ok(space.surfaces.has(SETTINGS_SURFACE), 'the panel stays open');
});

test('a valid settings.save saves, closes the panel, says so, and is read back after a restart', async () => {
  const dir = tempProject();
  const space = workspace({ dir, apiKeySet: true });
  await space.act('settings.open');
  await space.act('settings.save', { harness: ['anthropic-api'], model: ' claude-x ' });
  assert.equal(status(space), 'Saved: Anthropic API · claude-x');
  assert.equal(space.surfaces.has(SETTINGS_SURFACE), false);
  assert.deepEqual(new Store(dir).assistantSetting(), { harness: 'anthropic-api', model: 'claude-x' });

  await space.act('settings.save', { harness: 'claude', model: '' });
  assert.equal(status(space), 'Saved: Claude Code (CLI) · default model');
  assert.deepEqual(new Store(dir).assistantSetting(), { harness: 'claude' });
});

test("the assistant's openSettings opens the panel and setAssistant saves, with a refusal in the status line and no crash", async () => {
  const llm = new FakeLlm([
    { reply: 'Here are the settings.', operations: [{ op: 'openSettings' }] },
    { reply: 'The box now uses the Anthropic API.', operations: [{ op: 'setAssistant', harness: 'anthropic-api', model: '' }] },
    { reply: 'Switched.', operations: [{ op: 'setAssistant', harness: 'codex', model: 'm' }] },
  ]);
  const space = workspace({ llm, apiKeySet: true });
  await space.act('assistant.prompt', { prompt: 'open the settings' });
  assert.ok(space.surfaces.has(SETTINGS_SURFACE));
  assert.equal(status(space), 'Here are the settings.');

  await space.act('assistant.prompt', { prompt: 'use the Anthropic API for the box' });
  assert.deepEqual(space.store.assistantSetting(), { harness: 'anthropic-api' });
  assert.equal(status(space), 'The box now uses the Anthropic API.');

  await space.act('assistant.prompt', { prompt: 'use codex' });
  assert.match(status(space), /^⚠ Switched\. \(1 step failed: The provider must be/);
  assert.deepEqual(space.store.assistantSetting(), { harness: 'anthropic-api' });
});

test('generated screens can bind to the setting and save it with settings.save', async () => {
  const space = workspace({ apiKeySet: false });
  space.dashboard.showGenerated([
    { id: 'root', component: 'Column', children: ['title'] },
    { id: 'title', component: 'Text', text: 'Settings' },
  ]);
  const generated = space.surfaces.ids().find((id) => id.startsWith('gen_'))!;
  assert.deepEqual((space.surfaces.data(generated) as { settings: unknown }).settings, { harness: ['claude'], model: '', apiAvailable: false });
  await space.runtime.dispatch({ name: 'settings.save', context: { harness: ['claude'], model: 'opus' }, surfaceId: generated });
  await settle();
  assert.deepEqual(space.store.assistantSetting(), { harness: 'claude', model: 'opus' });
  assert.deepEqual((space.surfaces.data(generated) as { settings: unknown }).settings, { harness: ['claude'], model: 'opus', apiAvailable: false });
});
