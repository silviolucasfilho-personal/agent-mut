// Requests that used to say "Done." or nothing: each failure is shown once, logged once with the same text, and
// answered with whether anything was applied.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createSpec } from '../src/agents/actions/spec.ts';
import { APP_SURFACE, agentSurfaceId } from '../src/agents/dashboard.ts';
import { Runtime } from '../src/agents/runtime.ts';
import type { Agent } from '../src/agents/runtime.ts';
import { act as actCommand } from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { panelReads } from '../src/langfuse-commands.ts';
import { createApp, runAndReport } from '../src/server.ts';
import { FakeGitHub, FakeLangfuseReader, FakeLlm, anyProgram, settle, tempProject, workspace } from './helpers.ts';

const unreadable = (changed = 'Nothing was changed.'): string => `The model gave no usable answer. Its answer was empty or could not be read. ${changed} Try again, or ask in other words.`;
const unexpected = (changed: string): string => `Something went wrong. An unexpected error occurred. ${changed} Try again, and check the server log if it happens again.`;
const refused = (why: string): string => `The request was refused. ${why} Nothing was changed. Check what you asked for and try again.`;
const missing = (what: string): string => `${what} was not found. It may have been removed or renamed, or it was never there. Nothing was changed. Look at what is there now and try again.`;

const RAW = /SIG[A-Z]+|ENOENT|\bms\b|\bs\d+\b/;

type Space = ReturnType<typeof workspace>;

async function send(runtime: Runtime, name: string, context: Record<string, unknown> = {}, surfaceId?: string): Promise<Array<[boolean, string | undefined]>> {
  const answers: Array<[boolean, string | undefined]> = [];
  await runtime.dispatch({ name, context: context as never, ...(surfaceId ? { surfaceId } : {}) }, (applied, failure) => answers.push([applied, failure]));
  return answers;
}

const statusOf = (space: Space): unknown => (space.surfaces.data(APP_SURFACE) as { status?: unknown }).status;

function assertFailure(space: Space, answers: Array<[boolean, string | undefined]>, text: string, applied = false): void {
  assert.deepEqual(answers, [[applied, text]]);
  assert.equal(statusOf(space), `⚠ ${text}`);
  assert.equal(space.store.activity().filter((entry) => entry.message === text).length, 1);
  assert.equal(space.store.activity().filter((entry) => entry.message.startsWith('failed')).length, 0);
  assert.doesNotMatch(text, RAW);
}

/** What goes to the server log, which is stderr. */
function serverLog(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
}

for (const [name, answer] of [
  ['a text', 'not an object'],
  ['no operations', { reply: 'Hello.' }],
  ['nothing', null],
  ['an empty reply', { reply: '  ', operations: [] }],
] as const) {
  test(`assistant.prompt with an answer that is ${name} is the unreadable-answer failure, not "Done."`, async (t) => {
    serverLog(t);
    const space = workspace({ llm: new FakeLlm([answer]) });
    assertFailure(space, await send(space.runtime, 'assistant.prompt', { prompt: 'Hello' }), unreadable());
  });
}

test('assistant.prompt with an answer that the harness cannot read keeps the raw error in the server log', async (t) => {
  const log = serverLog(t);
  class UnreadableLlm extends FakeLlm {
    override async json(): Promise<unknown> {
      throw new Error('The language model gave no readable answer: ENOENT');
    }
  }
  const space = workspace({ llm: new UnreadableLlm() });
  assertFailure(space, await send(space.runtime, 'assistant.prompt', { prompt: 'Hello' }), unreadable());
  assert.ok(log.join('').includes('ENOENT'));
});

test('assistant.prompt with a reply and no operations is not a failure', async () => {
  const space = workspace({ llm: new FakeLlm([{ reply: 'Nothing to change.', operations: [] }]) });
  assert.deepEqual(await send(space.runtime, 'assistant.prompt', { prompt: 'Hello' }), [[true, undefined]]);
  assert.equal(statusOf(space), 'Nothing to change.');
});

test('assistant.prompt without a reply after changes names them and is answered as applied', async (t) => {
  serverLog(t);
  const create = (title: string): object => ({ op: 'createSpec', title });
  const space = workspace({ llm: new FakeLlm([{ operations: [create('Export')] }, { reply: '', operations: [create('Import'), create('Print')] }]) });
  assertFailure(space, await send(space.runtime, 'assistant.prompt', { prompt: 'Add it' }), unreadable('This change was made: created the spec "Export".'), true);
  assertFailure(space, await send(space.runtime, 'assistant.prompt', { prompt: 'Add them' }), unreadable('These changes were made: created the spec "Import"; created the spec "Print".'), true);
  assert.equal(space.store.specs().length, 3);
});

test('an agent answer without a reply is the empty-answer failure', async (t) => {
  serverLog(t);
  const space = workspace({ llm: new FakeLlm([{ reply: ' ' }]) });
  await space.act('agent.save', { name: 'alpha', description: 'A.', instructions: 'Act.', interface: [{ id: 'root', component: 'Text', text: 'Hi' }] });
  assertFailure(space, await send(space.runtime, 'alpha.go', {}, agentSurfaceId('alpha')), unreadable());
});

test('an action of the surface of an agent that is gone, or one that fails on the way, is shown', async (t) => {
  serverLog(t);
  const space = workspace();
  space.surfaces.create(agentSurfaceId('ghost'), [{ id: 'root', component: 'Text', text: 'Hi' }] as never, {}, 'ghost');
  assertFailure(space, await send(space.runtime, 'ghost.go', {}, agentSurfaceId('ghost')), missing('The agent "ghost"'));
  space.runtime.onAgentAction(() => {
    throw new Error('SIGTERM');
  });
  assertFailure(space, await send(space.runtime, 'ghost.go', {}, agentSurfaceId('ghost')), unexpected('Nothing was changed.'));
});

test('an unknown action is a refused request', async (t) => {
  const log = serverLog(t);
  const space = workspace();
  assertFailure(space, await send(space.runtime, 'nope.run'), refused('The app does not know this action.'));
  assert.ok(log.join('').includes('nope.run'));
});

const breaking: Agent = {
  name: 'test',
  description: 'Fails for this test.',
  actions: {
    one: (_input, context) => {
      createSpec(context, 'Export', undefined);
      throw new Error('ENOENT, SIGKILL');
    },
    two: (_input, context) => {
      createSpec(context, 'Export', undefined);
      createSpec(context, 'Import', undefined);
      throw new Error('ENOENT, SIGKILL');
    },
    silent: () => {
      throw new Error('');
    },
  },
};

for (const [verb, changed, applied] of [
  ['one', 'This change was made: created the spec "Export".', true],
  ['two', 'These changes were made: created the spec "Export"; created the spec "Import".', true],
  ['silent', 'Nothing was changed.', false],
] as const) {
  test(`an uncaught exception is the unexpected failure: ${verb}`, async (t) => {
    const log = serverLog(t);
    const space = workspace();
    const runtime = new Runtime(space.runtime.context, [breaking]);
    assertFailure(space, await send(runtime, `test.${verb}`), unexpected(changed), applied);
    if (applied) assert.ok(log.join('').includes('SIGKILL'));
  });
}

test('the report of a partial failure carries the message and says it was applied', async (t) => {
  serverLog(t);
  const space = workspace();
  const text = unexpected('This change was made: created the spec "Export".');
  const report = await runAndReport(new Runtime(space.runtime.context, [breaking]), { name: 'test.one', context: {} });
  assert.deepEqual(report, { status: `⚠ ${text}`, running: 0, failure: text, applied: true });
});

test('act prints a failure to stderr: exit 0 when something was applied, 1 when nothing was', async (t) => {
  serverLog(t);
  const dir = tempProject();
  const llm = new FakeLlm([{ operations: [{ op: 'createSpec', title: 'Export' }] }, null]);
  const app = createApp({ store: new Store(dir), llm, github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.server.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));
  const act = (): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const args = [bin, 'act', 'assistant.prompt', '{"prompt":"go"}', '--port', String(address.port), '--no-github'];
      const child = execFile('node', args, { cwd: dir, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
        resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
      });
      child.stdin?.end('');
    });

  const partial = await act();
  assert.equal(partial.code, 0, partial.stderr);
  assert.ok(partial.stderr.includes(unreadable('This change was made: created the spec "Export".')), partial.stderr);
  assert.equal(partial.stdout, '');
  const full = await act();
  assert.equal(full.code, 1);
  assert.ok(full.stderr.includes(unreadable()), full.stderr);
});

test('act without a running workspace shares the changes of a partial failure, and nothing when nothing was applied', async (t) => {
  serverLog(t);
  const store = new Store(tempProject());
  const llm = new FakeLlm([{ operations: [{ op: 'createSpec', title: 'Export' }] }, null]);
  const shared: string[][] = [];
  const shareNow = async (): Promise<undefined> => {
    shared.push(store.specs().map((spec) => spec.title));
  };
  // No web app listens on port 1.
  const ctx = { values: {}, positionals: ['act', 'assistant.prompt', '{"prompt":"go"}'], port: 1, store, github: undefined, langfuse: noopLangfuse, newLlm: () => llm, shareNow } as unknown as CommandContext;

  assert.equal(await actCommand(ctx), 0);
  assert.deepEqual(shared, [['Export']]);
  assert.equal(await actCommand(ctx), 1);
  assert.equal(shared.length, 1);
});

test('act without a running workspace does not share after a failure of an action that answers with its message', async (t) => {
  const printed = serverLog(t);
  const store = new Store(tempProject());
  let shared = 0;
  const shareNow = async (): Promise<undefined> => {
    shared++;
  };
  // No web app listens on port 1. The screen of the answer cannot be built.
  store.addChatMessage({ role: 'assistant', text: 'x', time: new Date().toISOString(), screen: { title: 'Bad', components: [{ id: 'root', component: 'Nope' }] } });
  const ctx = { values: {}, positionals: ['act', 'chat.screen', '{"message":0}'], port: 1, store, github: undefined, langfuse: noopLangfuse, newLlm: () => new FakeLlm(), shareNow } as unknown as CommandContext;

  assert.equal(await actCommand(ctx), 1);
  assert.equal(shared, 0);
  assert.ok(printed.some((line) => line.includes(store.chatMessages().at(-1)!.text)), printed.join(''));
});

const columnsOf = (space: Space): object[] =>
  space.store.flow.columns.map((column) => ({ id: column.id, title: column.title, agentSel: [column.agent ?? 'none'], wip: '', closes: column.closes === true }));

for (const verb of ['remove', 'up', 'down']) {
  test(`flow.${verb} of a column that is not found changes nothing and says so`, async (t) => {
    serverLog(t);
    const space = workspace();
    const before = structuredClone(space.store.flow);
    // A column that the request does not hold is named when the flow still has it.
    const columns = columnsOf(space).filter((column) => (column as { id: string }).id !== 'plan');
    const title = space.store.flow.columns.find((column) => column.id === 'plan')!.title;
    assertFailure(space, await send(space.runtime, `flow.${verb}`, { id: 'plan', columns }), missing(`The flow column "${title}"`));
    assertFailure(space, await send(space.runtime, `flow.${verb}`, { id: 'gone', columns: columnsOf(space) }), missing('That column'));
    assert.deepEqual(space.store.flow, before);
  });
}

test('agent.delete of an agent that is not there is a missing item', async (t) => {
  serverLog(t);
  const space = workspace();
  assertFailure(space, await send(space.runtime, 'agent.delete', { name: 'nobody' }), missing('The agent "nobody"'));
});

for (const [name, input] of [
  ['spec.depToggle', {}],
  ['spec.depFilter', { filter: 'x' }],
  ['spec.depAdd', { dep: 's1' }],
  ['spec.depRemove', { dep: 's1' }],
  ['spec.traces', {}],
  ['spec.traceCosts', {}],
] as const) {
  test(`${name} of a spec whose panel is not open is refused`, async (t) => {
    serverLog(t);
    const space = workspace();
    space.dashboard.setTraceReads(panelReads(new FakeLangfuseReader(), () => 'project'));
    const spec = space.store.createSpec({ title: 'Login' });
    assertFailure(space, await send(space.runtime, name, { id: spec.id, ...input }), refused('The panel of that spec is not open.'));
  });
}

test('spec.traces of a spec without an issue is refused', async (t) => {
  serverLog(t);
  const space = workspace();
  space.dashboard.setTraceReads(panelReads(new FakeLangfuseReader(), () => 'project'));
  const spec = space.store.createSpec({ title: 'Login' });
  await space.act('spec.open', { id: spec.id });
  assertFailure(space, await send(space.runtime, 'spec.traces', { id: spec.id }), refused('The spec has no GitHub issue, so it has no traces.'));
});

test('spec.run while an agent works on the spec is refused', async (t) => {
  serverLog(t);
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Login', column: 'spec' });
  space.store.setRunning(spec.id, true);
  assertFailure(space, await send(space.runtime, 'spec.run', { id: spec.id }), refused('An agent is already working on "Login".'));
});

// One refusal of each area whose actions and validators throw a `Refusal`.
for (const [name, input, reason] of [
  ['flow.add', { title: '', columns: [] }, 'Type a name for the new column.'],
  ['spec.create', { title: '' }, 'Type a title for the new spec.'],
  ['chat.send', { text: ' ' }, 'Type a message.'],
  ['assistant.prompt', { prompt: '' }, 'Type what you want the agents to do.'],
  ['agent.draft', { description: '' }, 'Describe what the agent should do first.'],
  ['settings.save', { harness: 'claude', model: 'two words' }, 'The model name cannot contain spaces.'],
] as const) {
  test(`${name} with a value it does not accept is a refused request with the reason`, async (t) => {
    serverLog(t);
    const space = workspace();
    assertFailure(space, await send(space.runtime, name, input), refused(reason));
  });
}

test('a missing column is a missing item, and its id goes to the server log only', async (t) => {
  const log = serverLog(t);
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Login' });
  assertFailure(space, await send(space.runtime, 'spec.move', { card: spec.id, column: 'nowhere' }), missing('That column'));
  assert.ok(log.join('').includes('nowhere'));
});

test('spec.keepMine against an issue that changed again is a refused request, also in the panel', async (t) => {
  serverLog(t);
  const github = new FakeGitHub();
  const space = workspace({ github, llm: new FakeLlm() });
  const { id } = space.store.createSpec({ title: 'Login', body: 'v1' });
  await syncAll(space.store, github);
  const number = space.store.getSpec(id)!.issue!;
  space.store.saveSpec({ ...space.store.getSpec(id)!, title: 'Mine', dirty: true, updatedAt: 'later' });
  await github.editIssue(number, { title: 'Theirs' });
  await syncAll(space.store, github);
  await settle();
  await space.act('spec.open', { id });
  await github.editIssue(number, { title: 'Newer' });

  const text = refused('The issue of "Mine" changed again. Nothing was written: look at its new text and choose again.');
  assertFailure(space, await send(space.runtime, 'spec.keepMine', { id }), text);
  assert.equal((space.surfaces.data('spec_editor') as { conflictNote?: string }).conflictNote, text);
});

test('act prints a refusal to stderr once, with the text of its one Activity line, and exits 1', async (t) => {
  const printed = serverLog(t);
  const store = new Store(tempProject());
  store.createSpec({ title: 'Login' });
  // No web app listens on port 1.
  const ctx = { values: {}, positionals: ['act', 'spec.run', '{"id":"s1"}'], port: 1, store, github: undefined, langfuse: noopLangfuse, newLlm: () => new FakeLlm(), shareNow: async () => undefined } as unknown as CommandContext;

  assert.equal(await actCommand(ctx), 1);
  const text = refused('The column "Backlog" has no agent. Assign one in the Flow tab.');
  assert.equal(printed.filter((line) => line === `${text}\n`).length, 1);
  assert.equal(store.activity().filter((entry) => entry.message === text).length, 1);
});

test('an assistant request with one refused operation is applied in part and says which changes were made', async (t) => {
  serverLog(t);
  const operations = [{ op: 'createSpec', title: 'Export' }, { op: 'createSpec', title: '' }];
  const space = workspace({ llm: new FakeLlm([{ reply: 'Done.', operations }]) });
  const text = 'The request was refused. A new spec needs a title. This change was made: created the spec "Export". Check what you asked for and try again.';
  assertFailure(space, await send(space.runtime, 'assistant.prompt', { prompt: 'Add them' }), text, true);
});

test('act prints a partial refusal to stderr and exits 0', async (t) => {
  const printed = serverLog(t);
  const store = new Store(tempProject());
  const llm = new FakeLlm([{ reply: 'Done.', operations: [{ op: 'createSpec', title: 'Export' }, { op: 'createSpec', title: '' }] }]);
  // No web app listens on port 1.
  const ctx = { values: {}, positionals: ['act', 'assistant.prompt', '{"prompt":"go"}'], port: 1, store, github: undefined, langfuse: noopLangfuse, newLlm: () => llm, shareNow: async () => undefined } as unknown as CommandContext;

  assert.equal(await actCommand(ctx), 0);
  const text = 'The request was refused. A new spec needs a title. This change was made: created the spec "Export". Check what you asked for and try again.';
  assert.equal(printed.filter((line) => line === `${text}\n`).length, 1);
});

test('surface.close of a part that cannot be closed is refused; of a panel that is not open, nothing is wrong', async (t) => {
  serverLog(t);
  const space = workspace();
  assert.deepEqual(await send(space.runtime, 'surface.close', { surfaceId: 'spec_editor' }), [[true, undefined]]);
  assertFailure(space, await send(space.runtime, 'surface.close', { surfaceId: APP_SURFACE }), refused('This part of the app cannot be closed.'));
  assert.ok(space.surfaces.has(APP_SURFACE));
});
