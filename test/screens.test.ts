import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { Store } from '../src/core/store.ts';
import { FakeLlm, tempProject, workspace } from './helpers.ts';
import { SCREEN_NAME, writeSavedScreen } from './owner-files.ts';

// A screen that an earlier version saved: no request opens one.

const statusOf = (surfaces: Surfaces): string => (surfaces.data(APP_SURFACE) as { status: string }).status;
const generatedOf = (surfaces: Surfaces): string[] => surfaces.ids().filter((id) => id.startsWith('gen_'));

test('the chat and the Ask box are not told of saved screens and open none', async () => {
  const dir = tempProject();
  writeSavedScreen(new Store(dir).dir);
  const llm = new FakeLlm([
    { reply: 'The board lists the specs.', lookups: [], proposals: [], screenOnly: false, openScreen: SCREEN_NAME, operations: [] },
    { reply: 'Done.', operations: [{ op: 'openScreen', name: SCREEN_NAME }] },
  ]);
  const { store, surfaces, act } = workspace({ dir, llm });
  await act('chat.send', { text: 'show the specs table' });
  assert.equal(store.chatMessages()[1]!.text, 'The board lists the specs.');
  assert.equal(store.chatMessages()[1]!.opened, undefined);
  await act('assistant.prompt', { prompt: 'show the specs table' });
  // The operation that an earlier version took is now one the app does not know.
  assert.match(statusOf(surfaces), /^⚠ .*The app does not know this operation\./);
  assert.deepEqual(generatedOf(surfaces), []);
  assert.equal(llm.requests.length, 2);
  for (const { system, prompt, schema } of llm.requests) {
    const sent = [system, prompt, JSON.stringify(schema)].join('\n');
    assert.doesNotMatch(sent, /openScreen|saved.?screens/i);
    assert.ok(!sent.includes(SCREEN_NAME), sent);
  }
});
