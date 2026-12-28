import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { healthState } from '../src/agents/actions/doctor.ts';
import { settingsLine } from '../src/agents/actions/settings.ts';
import { NO_ASK_SCREENS, NO_PROPOSAL, PROPOSAL_DISMISSED } from '../src/agents/chat.ts';
import { ANSWER_SURFACE, ARCHIVE_SURFACE, CHAT_IDEA, GENERATED_PREFIX, PANEL_NOT_OPEN, SETTINGS_SURFACE } from '../src/agents/dashboard.ts';
import { AREAS } from '../src/api/areas.ts';
import type { ApiContext } from '../src/api/areas.ts';
import { createRedactor } from '../src/api/redact.ts';
import { panelReads } from '../src/langfuse-commands.ts';
import { createApp } from '../src/server.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { FakeLangfuseReader, FakeLlm, RecordingLangfuse, anyProgram, tempProject, until, workspace } from './helpers.ts';

// What the server does for the panel host of the browser (docs/panel-host.md): the host mark, the panels that an
// action opens or closes, and the areas the panels read.

type Made = ReturnType<typeof workspace>;

async function run(made: Made, name: string, context: Record<string, unknown> = {}, host = false) {
  let result: { applied: boolean; failure: string; view: unknown } = { applied: false, failure: '', view: undefined };
  await made.runtime.dispatch({ name, context: context as never, host }, (applied, failure, _line, view) => {
    result = { applied, failure: failure ?? '', view };
  });
  return result;
}

/** A workspace with Langfuse on and one trace, `t1`. */
function traced(llm?: FakeLlm) {
  const reader = new FakeLangfuseReader();
  reader.rows.push({ id: 'o1', traceId: 't1', name: 'builder', type: 'agent', startTime: '2026-01-01T10:00:00.000Z', sessionId: 'owner/project#7', metadata: { step: 'builder', issue: '7', outcome: 'done' } });
  const made = workspace({ langfuse: new RecordingLangfuse(), reader, llm });
  made.dashboard.setTraceReads(panelReads(reader, () => 'owner/project', 2000));
  return made;
}

/** An area as the JSON API answers it. */
function read(made: Made, name: string, query: Record<string, string> = {}): any {
  const { store, dashboard, runtime } = made;
  const context: ApiContext = {
    store,
    apiKeySet: false,
    info: () => 'local',
    roles: () => '',
    admin: () => true,
    autoSync: () => ({ available: true, on: store.autoSync, failing: false }),
    claimedHere: () => false,
    traceLink: () => undefined,
    traceUrl: () => undefined,
    dashboard,
    settingsLine: () => settingsLine(runtime.context),
    health: () => healthState(store),
    langfuseOn: () => runtime.context.langfuse?.enabled === true,
  };
  const answer = AREAS.find((area) => area.name === name)!.read(context, new URLSearchParams(query));
  return JSON.parse(JSON.stringify(createRedactor({ projectDir: store.projectDir })(answer)));
}

const asked = { askedBy: 'planner', askedAt: '2026-01-15T12:00:00.000Z', questions: [{ id: 'q1', text: 'Which format?', kind: 'text' as const }] };

/** A spec that waits for a person. */
function waiting(made: Made, title: string): string {
  const { id } = made.store.createSpec({ title });
  made.store.setHumanNeeded(id, 'Not decided.', asked);
  return id;
}

test('spec actions answer with the panel they open or close', async () => {
  const made = workspace();
  const { store } = made;
  store.setFlow({ ...store.flow, rules: undefined }, { dirty: true });

  const created = await run(made, 'spec.create', { title: 'Login' });
  const id = store.specs()[0]!.id;
  assert.deepEqual(created.view, { open: 'spec', id });
  assert.equal((await run(made, 'spec.create', { title: 'Quiet', open: false })).view, undefined);
  assert.deepEqual((await run(made, 'spec.open', { id })).view, { open: 'spec', id });
  assert.deepEqual((await run(made, 'spec.edit', { id })).view, { open: 'spec', id, full: true });
  assert.deepEqual((await run(made, 'surface.close', { surfaceId: 'spec_editor' })).view, { close: 'spec', id });

  const answered = waiting(made, 'Export');
  assert.deepEqual((await run(made, 'spec.answer', { id: answered, answers: { q1: { text: 'CSV' } } })).view, { close: 'answers', id: answered });
  const cleared = waiting(made, 'Import');
  assert.deepEqual((await run(made, 'spec.clear', { id: cleared })).view, { close: 'answers', id: cleared });
  const moved = waiting(made, 'Report');
  assert.deepEqual((await run(made, 'spec.move', { card: moved, column: 'done' })).view, { close: 'answers', id: moved });
  const saved = waiting(made, 'Print');
  assert.deepEqual((await run(made, 'spec.save', { id: saved, title: 'Print', column: 'done' })).view, { close: 'answers', id: saved });

  assert.deepEqual((await run(made, 'spec.archive', { id })).view, { open: 'archive', id });
  assert.deepEqual((await run(made, 'surface.close', { surfaceId: ARCHIVE_SURFACE })).view, { close: 'archive' });
  assert.deepEqual((await run(made, 'spec.archiveConfirm', { id })).view, { close: 'spec', id });

  const refused = await run(made, 'spec.open', { id: 's99' });
  assert.deepEqual([refused.applied, refused.view], [false, undefined]);
});

test("the host's close of its spec panel leaves the server's panel of another spec", async () => {
  const made = workspace();
  const { store, surfaces, dashboard } = made;
  const one = store.createSpec({ title: 'One' });
  const two = store.createSpec({ title: 'Two' });
  await made.act('spec.open', { id: two.id });

  assert.equal((await run(made, 'surface.close', { surfaceId: 'spec_editor', spec: one.id }, true)).applied, true);
  assert.equal(dashboard.editingSpec, two.id);
  assert.deepEqual((await run(made, 'surface.close', { surfaceId: 'spec_editor', spec: two.id }, true)).view, { close: 'spec', id: two.id });
  assert.equal(dashboard.editingSpec, undefined);
  assert.equal(surfaces.has('spec_editor'), false);
});

test('a confirmed proposal and an answer of the assistant answer with their panels', async () => {
  const llm = new FakeLlm([{ reply: 'Here are the settings.', operations: [{ op: 'openSettings' }] }]);
  const made = workspace({ llm });
  const { store } = made;
  store.setFlow({ ...store.flow, rules: undefined }, { dirty: true });
  assert.deepEqual((await run(made, 'assistant.prompt', { prompt: 'Change the model.' })).view, { open: 'settings' });

  const id = waiting(made, 'Export');
  store.addChatMessage({ role: 'assistant', text: 'Move it?', time: new Date().toISOString(), proposals: [{ title: 'Move', body: '', state: 'open', operation: { op: 'updateSpec', id, column: 'done' } }] });
  assert.deepEqual((await run(made, 'chat.accept', { message: 0, proposal: 0 })).view, { close: 'answers', id });
});

test('a chat answer that opens the settings sends the view after the message was accepted', async () => {
  const llm = new FakeLlm([{ reply: 'Here are the settings.', operations: [{ op: 'openSettings' }] }]);
  const made = workspace({ llm });
  const results: unknown[] = [];
  const late: unknown[] = [];
  await made.runtime.dispatch(
    { name: 'chat.send', context: { text: 'Change the model.', from: 'header' } },
    (applied, _failure, _line, view) => results.push([applied, view]),
    (view) => late.push(view),
  );
  assert.deepEqual(results, [[true, undefined]]);
  assert.deepEqual(late, [{ open: 'settings' }]);
});

test('the other panels answer with what they open or close', async () => {
  const made = traced();
  const { store } = made;
  store.saveRun({ id: 'r1', status: 'finished', startedAt: '2026-01-15T12:00:00.000Z', limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 0, seconds: 0 } });

  assert.deepEqual((await run(made, 'settings.open')).view, { open: 'settings' });
  assert.deepEqual((await run(made, 'settings.save', { harness: 'claude', model: '' })).view, { close: 'settings' });
  // While the checks run, a request only shows the panel.
  healthState(store).running = true;
  assert.deepEqual((await run(made, 'doctor.run')).view, { open: 'health' });
  assert.deepEqual((await run(made, 'surface.close', { surfaceId: 'health' })).view, { close: 'health' });
  assert.deepEqual((await run(made, 'run.report', { id: 'r1' })).view, { open: 'run_report', id: 'r1' });
  assert.deepEqual((await run(made, 'spec.tree', { trace: 't1' })).view, { open: 'trace_tree', id: 't1' });
  // From inside the host's open panel nothing is to be opened; from elsewhere a closed panel is.
  assert.equal((await run(made, 'langfuse.traces', {}, true)).view, undefined);
  await run(made, 'surface.close', { surfaceId: 'langfuse' });
  assert.deepEqual((await run(made, 'langfuse.traces')).view, { open: 'langfuse' });
  assert.deepEqual((await run(made, 'langfuse.open')).view, { open: 'langfuse' });
});

test('a request of the host acts on the spec it names while the server has another open', async () => {
  const made = traced();
  const { store, surfaces, dashboard } = made;
  const one = store.createSpec({ title: 'One' });
  const two = store.createSpec({ title: 'Two' });
  store.saveSpec({ ...two, issue: 7 });
  await made.act('spec.open', { id: one.id });

  const unmarked = await run(made, 'spec.traces', { id: two.id });
  assert.equal(unmarked.applied, false);
  assert.ok(unmarked.failure.includes(PANEL_NOT_OPEN));
  assert.equal((await run(made, 'spec.traces', { id: two.id }, true)).applied, true);
  const traces = read(made, 'issueTraces', { id: two.id });
  assert.deepEqual([traces.read, traces.rows.length], [true, 1]);
  assert.equal(read(made, 'issueTraces', { id: one.id }).read, false);
  assert.equal(dashboard.editingSpec, one.id);

  assert.equal((await run(made, 'spec.archive', { id: two.id }, true)).applied, true);
  assert.equal(surfaces.has(ARCHIVE_SURFACE), false);
  assert.equal((await run(made, 'spec.archiveConfirm', { id: two.id }, true)).applied, true);
  assert.deepEqual([store.getSpec(two.id)!.archived === true, store.getSpec(one.id)!.archived === true], [true, false]);
});

test('clear and run of two windows act on the spec that each names', async () => {
  const made = workspace();
  const { store } = made;
  const one = waiting(made, 'One');
  const two = waiting(made, 'Two');
  const three = waiting(made, 'Three');
  await made.act('spec.open', { id: one });

  assert.equal((await run(made, 'spec.clear', { id: two }, true)).applied, true);
  assert.equal((await run(made, 'spec.clear', { id: three }, true)).applied, true);
  assert.deepEqual([one, two, three].map((id) => store.getSpec(id)!.humanNeeded !== undefined), [true, false, false]);
  assert.equal(made.surfaces.has(ANSWER_SURFACE), true);

  // Refused for the column of the named spec, not for that of the one the server has open.
  store.saveSpec({ ...store.getSpec(two)!, column: 'done' });
  const refused = await run(made, 'spec.run', { id: two }, true);
  assert.equal(refused.applied, false);
  assert.match(refused.failure, /"Done" has no agent/);
});

test('a refusal of a spec action of the host goes to its sender, not to the status line of every window', async () => {
  const made = workspace();
  const { id } = made.store.createSpec({ title: 'One' });
  made.store.saveSpec({ ...made.store.getSpec(id)!, column: 'done' });
  made.dashboard.status('Saved.');

  const refused = await run(made, 'spec.run', { id }, true);
  assert.match(refused.failure, /"Done" has no agent/);
  assert.equal(read(made, 'header').status, 'Saved.');

  await run(made, 'spec.run', { id });
  assert.match(read(made, 'header').status, /"Done" has no agent/);
});

test('the spec area says what the spec panel offers', () => {
  const made = traced();
  const { id } = made.store.createSpec({ title: 'One' });
  const spec = read(made, 'spec', { id });
  assert.deepEqual(spec.columns.map((column: { id: string }) => column.id), made.store.flow.columns.map((column) => column.id));
  assert.deepEqual([spec.canRun, spec.readsTraces, spec.issueTraces], [true, false, null]);
  made.store.saveSpec({ ...made.store.getSpec(id)!, issue: 7 });
  assert.equal(read(made, 'spec', { id }).readsTraces, true);
});

test('an answer of the host leaves the server answer form of another spec', async () => {
  const made = workspace();
  const one = waiting(made, 'One');
  const two = waiting(made, 'Two');
  await made.act('spec.open', { id: one });
  assert.equal((await run(made, 'spec.answer', { id: two, answers: { q1: { text: 'CSV' } } }, true)).applied, true);
  assert.equal(made.surfaces.has(ANSWER_SURFACE), true);
  assert.match(made.store.getSpec(two)!.body, /A: CSV/);
});

test('the Ask box of a window names the spec that is open there', async () => {
  const made = workspace({ llm: new FakeLlm([{ reply: 'One.' }, { reply: 'Two.' }, { reply: 'Three.' }]) });
  const one = made.store.createSpec({ title: 'One' });
  const two = made.store.createSpec({ title: 'Two' });
  await made.act('spec.open', { id: one.id });
  const about = () => made.store.chatMessages().filter((message) => message.role === 'user').at(-1)!.about?.spec?.id;

  await run(made, 'chat.send', { text: 'What is this?', from: 'header', spec: two.id }, true);
  assert.equal(about(), two.id);
  await run(made, 'chat.send', { text: 'And now?', from: 'header' }, true);
  assert.equal(about(), undefined);
  await run(made, 'chat.send', { text: 'And here?', from: 'header' });
  assert.equal(about(), one.id);
});

/** A model whose answers wait until the test releases them. */
class HeldLlm extends FakeLlm {
  release: (answer: unknown) => void = () => {};

  override async json(request: Parameters<FakeLlm['json']>[0]): Promise<unknown> {
    this.requests.push(request);
    return new Promise((resolve) => (this.release = resolve));
  }
}

test('a chat request of a window is about the spec it names, or about none', async () => {
  const llm = new FakeLlm([{ reply: 'One.' }, { reply: 'Two.' }, { reply: 'Three.' }, { reply: 'Four.' }]);
  const made = workspace({ llm });
  const one = made.store.createSpec({ title: 'One' });
  const two = made.store.createSpec({ title: 'Two' });
  const three = made.store.createSpec({ title: 'Three' });
  // The server has a third spec open: no window that names its own gets it.
  await made.act('spec.open', { id: three.id });
  const about = () => made.store.chatMessages().filter((message) => message.role === 'user').at(-1)!.about?.spec?.id;

  for (const [spec, expected] of [[one.id, one.id], [two.id, two.id], ['s99', undefined], [undefined, undefined]]) {
    await run(made, 'chat.send', { text: 'What is this?', ...(spec ? { spec } : {}) }, true);
    assert.equal(about(), expected, String(spec));
  }
  assert.ok(llm.requests[0]!.prompt.includes(`<context>\n{"spec":{"id":"${one.id}"`));
  assert.ok(!llm.requests[2]!.prompt.includes('<context>'));
});

test('a chat message that waited keeps the spec that its window named, also on Try again', async () => {
  const llm = new HeldLlm();
  const made = workspace({ llm });
  const one = made.store.createSpec({ title: 'One' });
  const two = made.store.createSpec({ title: 'Two' });
  const asked = () => made.store.chatMessages().filter((message) => message.role === 'user').map((message) => message.about?.spec?.id);

  const first = run(made, 'chat.send', { text: 'First', spec: one.id }, true);
  await until(() => llm.requests.length === 1);
  await run(made, 'chat.send', { text: 'Second', spec: two.id }, true);
  llm.release({ reply: 'One.' });
  await until(() => llm.requests.length === 2);
  await first;
  // An answer without a reply fails.
  llm.release({});
  await until(() => !made.store.chatBusy);
  assert.deepEqual(asked(), [one.id, two.id]);

  await made.act('spec.open', { id: one.id });
  const again = run(made, 'chat.retry');
  await until(() => llm.requests.length === 3);
  assert.ok(llm.requests[2]!.prompt.includes(`<context>\n{"spec":{"id":"${two.id}"`));
  llm.release({ reply: 'Two.' });
  await again;
  assert.deepEqual(asked(), [one.id, two.id]);
});

test('a refused Apply or Dismiss of a window goes to it, not to the status line of every window', async () => {
  const made = workspace();
  made.store.addChatMessage({ role: 'assistant', text: 'Two ideas.', time: new Date().toISOString(), proposals: [{ title: 'Kept', body: '', state: 'open' }, { title: 'Gone', body: '', state: 'dismissed' }] });
  made.dashboard.status('Saved.');

  for (const name of ['chat.accept', 'chat.dismiss']) {
    const refused = await run(made, name, { message: 0, proposal: 1 }, true);
    assert.ok(refused.failure.includes(PROPOSAL_DISMISSED), refused.failure);
    assert.equal(read(made, 'header').status, 'Saved.', name);
  }
  await run(made, 'chat.dismiss', { message: 0, proposal: 1 });
  assert.ok(read(made, 'header').status.includes(PROPOSAL_DISMISSED));
});

test('the chat area holds what the chat shows, redacted', () => {
  const made = workspace();
  const { store, dashboard } = made;
  const changed: string[] = [];
  dashboard.panelListener = (areas) => changed.push(...areas);
  const spec = store.createSpec({ title: 'Login /etc/hosts' });
  const saved = new ViewStore(viewsDir(store.dir)).save({ name: 'Specs table', source: 'chat', components: screen.components });
  const time = new Date().toISOString();
  const earlier = store.newChat(new Date(Date.UTC(2026, 0, 1)));
  store.addChatMessage({ role: 'assistant', text: '', time, screen });
  store.newChat(new Date(Date.UTC(2026, 0, 2)));
  store.addChatMessage({ role: 'assistant', text: 'Here.', time, opened: { id: saved.id, name: `In ${store.projectDir}/specs.md` } });

  const area = read(made, 'chat', { spec: spec.id });
  assert.deepEqual([area.messages[0].hadScreen, area.messages[0].opened], [false, { id: saved.id, name: 'In specs.md', redacted: true }]);
  assert.deepEqual(area.savedScreens, [{ id: saved.id, label: 'Specs table' }]);
  assert.deepEqual(area.idea, CHAT_IDEA);
  assert.equal(area.about, `About: ${spec.id} Login [path]`);
  assert.ok(!JSON.stringify(area).includes(store.projectDir));
  assert.equal(read(made, 'chat').about, '');

  // An earlier conversation says so too.
  store.openChat(earlier);
  assert.equal(read(made, 'chat').messages[0].hadScreen, true);

  changed.length = 0;
  dashboard.removeChatContext();
  assert.equal(read(made, 'chat', { spec: spec.id }).about, '');
  assert.deepEqual(changed, ['chat']);
});

const textAnswer = (more: Record<string, unknown>) => ({ reply: '', lookups: [], proposals: [], screenOnly: false, openScreen: '', operations: [], ...more });
const screen = { title: 'Specs', components: [{ id: 'root', component: 'Text', text: 'A screen' }] };
const generated = (made: Made): boolean => made.surfaces.ids().some((id) => id.startsWith(GENERATED_PREFIX));

test('the Ask box of a window is offered no screen, and keeps nothing of an answer that needs one', async () => {
  const llm = new FakeLlm([
    textAnswer({ screenOnly: true }),
    textAnswer({ reply: 'Here.', screen, operations: [{ op: 'createSpec', title: 'Also' }, { op: 'openSettings' }] }),
  ]);
  const made = workspace({ llm });
  for (const text of ['Show me a dashboard.', 'Draw it.']) {
    assert.equal((await run(made, 'chat.send', { text, from: 'header' }, true)).applied, true);
    const last = made.store.chatMessages().at(-1)!;
    assert.deepEqual([last.text, last.screen, last.proposals, last.failed], [NO_ASK_SCREENS, undefined, undefined, undefined], text);
  }
  assert.equal(generated(made), false);
  assert.equal(made.surfaces.has(SETTINGS_SURFACE), false);
  const request = llm.requests[0]!;
  const properties = Object.keys((request.schema as { properties: object }).properties);
  assert.deepEqual([properties.includes('screen'), properties.includes('screenOnly')], [false, true]);
  assert.equal(request.system.includes('Rules for the screen:'), false);
});

test('Try again of the Ask box still makes no screen; the same message from elsewhere still can', async () => {
  const llm = new FakeLlm();
  const made = workspace({ llm });
  // No answer is queued, so the first call fails.
  await run(made, 'chat.send', { text: 'Show me a dashboard.', from: 'header' }, true);
  llm.answers.push(textAnswer({ reply: 'Here.', screen }));
  await run(made, 'chat.retry');
  assert.equal(made.store.chatMessages().at(-1)!.text, NO_ASK_SCREENS);
  assert.equal(generated(made), false);

  // As the command line sends it: without the host mark.
  llm.answers.push(textAnswer({ reply: 'Here.', screen }));
  await run(made, 'chat.send', { text: 'Show me a dashboard.', from: 'header' });
  assert.equal(generated(made), true);
});

test('Apply and Dismiss that name a conversation which is no longer the current one change nothing', async () => {
  const made = workspace();
  const { store } = made;
  const conversation = (day: number, title: string): string => {
    const id = store.newChat(new Date(Date.UTC(2026, 0, day)));
    store.addChatMessage({ role: 'assistant', text: 'An idea.', time: new Date().toISOString(), proposals: [{ title, body: '', state: 'open' }] });
    return id;
  };
  const one = conversation(1, 'Of the first');
  const two = conversation(2, 'Of the second');
  store.openChat(one);

  for (const name of ['chat.accept', 'chat.dismiss']) {
    const refused = await run(made, name, { message: 0, proposal: 0, conversation: two }, true);
    assert.equal(refused.applied, false, name);
    assert.ok(refused.failure.includes(NO_PROPOSAL), refused.failure);
  }
  assert.deepEqual([store.chatMessages()[0]!.proposals![0]!.state, store.specs().length], ['open', 0]);
  assert.equal((await run(made, 'chat.accept', { message: 0, proposal: 0, conversation: one }, true)).applied, true);
  assert.deepEqual(store.specs().map((spec) => spec.title), ['Of the first']);
});

test('a removed "About" chip is that of its window only, also for a message that waits', async () => {
  const llm = new HeldLlm();
  const made = workspace({ llm });
  const { store, runtime, dashboard } = made;
  const spec = store.createSpec({ title: 'One' });
  dashboard.setViewingTab('Board');
  const send = (windowId: string, name: string, context: Record<string, unknown> = {}) => runtime.dispatch({ name, context: context as never, host: true, windowId });
  const asked = () => store.chatMessages().filter((message) => message.role === 'user').map((message) => [message.text, message.about?.spec?.id]);

  await send('a', 'chat.removeContext');
  assert.deepEqual([read(made, 'chat', { spec: spec.id, window: 'a' }).about, read(made, 'chat', { spec: spec.id, window: 'b' }).about], ['', `About: ${spec.id} One`]);
  const first = send('b', 'chat.send', { text: 'From b', spec: spec.id });
  await until(() => llm.requests.length === 1);
  // It waits for the answer of the other window, and is still the message of the window that removed its chip.
  await send('a', 'chat.send', { text: 'From a', spec: spec.id });
  llm.release({ reply: 'One.' });
  await until(() => llm.requests.length === 2);
  llm.release({ reply: 'Two.' });
  await first;
  await until(() => !store.chatBusy);
  assert.deepEqual(asked(), [['From b', spec.id], ['From a', undefined]]);
  assert.equal(read(made, 'chat', { spec: spec.id, window: 'a' }).about, `About: ${spec.id} One`);
});

test('the hand-off of Customize opens the chat in the window that asked', async () => {
  class Parts extends FakeLlm {
    override async json(request: Parameters<FakeLlm['json']>[0]): Promise<unknown> {
      this.requests.push(request);
      if (request.system.startsWith('You change one screen')) return { kind: 'workspace', changes: [], workspace: { areas: ['flow'], request: 'add a new column' } };
      return textAnswer({ reply: 'Here it is.' });
    }
  }
  const made = workspace({ llm: new Parts() });
  await made.act('screens.customize', { screen: 'flow' });
  assert.deepEqual((await run(made, 'screens.preview', { screen: 'flow', request: 'add a new column' })).view, { open: 'chat' });
});

test('the areas of the panels hold what the panels show', async () => {
  const made = traced();
  const { store, dashboard } = made;
  const changed = new Set<string>();
  dashboard.panelListener = (areas) => areas.forEach((area) => changed.add(area));

  dashboard.status('Saved.');
  store.setAutoSync(true);
  const header = read(made, 'header');
  assert.deepEqual([header.status, header.autoSync.label, header.health, header.info], ['Saved.', 'Automatic sync: on', 'Health', 'local']);
  assert.match(read(made, 'settings').current, /^Now: /);
  assert.equal(read(made, 'health').state, 'Not checked yet.');

  assert.equal(read(made, 'langfuse').open, false);
  await made.act('langfuse.open');
  const langfuse = read(made, 'langfuse');
  assert.deepEqual([langfuse.open, langfuse.on], [true, true]);

  await made.act('spec.tree', { trace: 't1' });
  await made.act('spec.tree', { trace: 'gone' });
  const tree = read(made, 'traceTree', { trace: 't1' });
  assert.deepEqual([tree.read, tree.missing, tree.nodes.length], [true, false, 1]);
  assert.equal(read(made, 'traceTree', { trace: 'gone' }).missing, true);
  assert.equal(read(made, 'traceTree', { trace: 'other' }).read, false);

  store.saveRun({ id: 'r1', status: 'finished', startedAt: '2026-01-15T12:00:00.000Z', limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 0, seconds: 0 } });
  const runs = read(made, 'runs', { report: 'r1' });
  assert.deepEqual(runs.choices.map((choice: { value: string }) => choice.value), ['r1']);
  assert.ok(runs.lines.length > 0);

  const one = store.createSpec({ title: 'One' });
  const two = store.createSpec({ title: 'Two' });
  assert.deepEqual(read(made, 'spec', { id: one.id, depSel: two.id }).deps.selected.map((row: { id: string }) => row.id), [two.id]);
  assert.deepEqual(read(made, 'spec', { id: one.id }).deps.selected, []);
  // What another process wrote is read before an area is answered.
  new Store(store.projectDir).setAutoSync(false);
  store.readChanges();
  assert.equal(read(made, 'header').autoSync.label, 'Automatic sync: off');
  for (const area of ['header', 'langfuse', 'traceTree']) assert.ok(changed.has(area), area);
});

test('the answer to an action of the host carries its view over HTTP', async (t: TestContext) => {
  const store = new Store(tempProject());
  const { id } = store.createSpec({ title: 'Login' });
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    app.server.closeAllConnections();
    app.server.close();
  });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const { startId } = (await (await fetch(`${base}/api/state`)).json()) as { startId: string };
  const reader = (await fetch(`${base}/a2ui/stream`)).body!.getReader();
  const response = await fetch(`${base}/a2ui/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: { id: 'a1', name: 'spec.open', context: { id }, startId, host: true } }),
  });
  assert.equal(response.status, 202);
  let received = '';
  const decoder = new TextDecoder();
  void (async () => {
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) received += decoder.decode(chunk.value, { stream: true });
    } catch {
      // Closed by the test.
    }
  })();
  await until(() => received.includes(`"actionResult":{"id":"a1","applied":true,"view":{"open":"spec","id":"${id}"}}`));
});
