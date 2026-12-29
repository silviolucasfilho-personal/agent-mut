import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { boardData, countData } from '../src/agents/views/data.ts';
import { AREAS } from '../src/api/areas.ts';
import { StateStream } from '../src/api/stream.ts';
import { DONE_MODES } from '../src/core/doneFilter.ts';
import { encodeDoc, Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { fakeDeps } from './doctor-fakes.ts';
import { anyProgram, FakeLlm, settle, tempProject, until } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));
const NAMES = ['board', 'spec', 'flow', 'budgets', 'checks', 'guardrails', 'agents', 'steps', 'insights', 'activity', 'files', 'dependencies', 'chat', 'runs', 'settings', 'header', 'health', 'langfuse', 'issueTraces', 'traceTree', 'app'];
const POLL = 50;

async function start(t: TestContext) {
  const dir = tempProject();
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'docs', 'notes.md'), '# Notes\n');
  const store = new Store(dir);
  const done = store.createSpec({ title: 'Setup', column: 'done' });
  const spec = store.createSpec({ title: 'Login', body: 'Nobody can sign in.\n\n- [ ] A person signs in.' });
  store.saveSpec({ ...spec, dependencies: [done.id] });
  const waiting = store.createSpec({ title: 'Export', column: 'build' });
  store.setHumanNeeded(waiting.id, 'The format is not decided.', { askedBy: 'planner', askedAt: '2026-01-15T12:00:00.000Z', questions: [{ id: 'q1', text: 'Which format?', kind: 'text' }] });
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram, pollMs: POLL });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    app.server.closeAllConnections();
    app.server.close();
  });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const { startId, repo } = (await (await fetch(`${base}/api/state`)).json()) as { startId: string; repo: string };
  const read = async (area: string, query: Record<string, string> = {}): Promise<{ status: number; body: any; text: string }> => {
    const response = await fetch(`${base}/api/areas/${area}?${new URLSearchParams({ startId, ...query })}`);
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text), text };
  };
  const listen = async () => {
    const abort = new AbortController();
    const response = await fetch(`${base}/api/stream?startId=${startId}`, { signal: abort.signal });
    const events: Array<{ all?: boolean; areas: string[]; specs?: string[]; files?: string[] }> = [];
    const reader = response.body!.getReader();
    void (async () => {
      let buffer = '';
      const decoder = new TextDecoder();
      try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          buffer += decoder.decode(chunk.value, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop()!;
          for (const part of parts) if (part.startsWith('data: ')) events.push(JSON.parse(part.slice(6)));
        }
      } catch {
        // Closed by the test.
      }
    })();
    t.after(() => abort.abort());
    await until(() => events.length > 0);
    /** Runs `change` and waits until events that follow it name every one of `areas`. */
    const names = async (areas: string[], change: () => unknown): Promise<void> => {
      const before = events.length;
      await change();
      await until(() => areas.every((area) => events.slice(before).some((event) => event.areas.includes(area))), { timeoutMs: 10_000 });
    };
    return { events, names, close: () => abort.abort() };
  };
  return { dir, store, app, base, port: address.port, startId, repo, read, listen, spec: spec.id, waiting: waiting.id };
}

test('every area of the list has an endpoint', async (t) => {
  const { read, spec } = await start(t);
  assert.deepEqual(AREAS.map((area) => area.name), NAMES);
  for (const area of NAMES) assert.equal((await read(area, area === 'spec' ? { id: spec } : {})).status, 200, area);
});

test('the board and a spec hold the columns, cards, counts, marks and panel data', async (t) => {
  const { read, spec, waiting } = await start(t);
  const { body: board } = await read('board');
  const column = (id: string) => board.columns.find((one: { id: string }) => one.id === id);
  assert.deepEqual(board.columns.map((one: { id: string }) => one.id), ['backlog', 'spec', 'plan', 'build', 'review', 'done']);
  assert.deepEqual([column('backlog').count, column('build').count, column('done').count], ['1', '1/3', '1 of 1']);
  assert.equal(column('backlog').cards[0].title, 'Login');
  assert.equal(column('backlog').cards[0].state, 'not shared');
  assert.equal(column('build').cards[0].state, 'human needed · 1 question');

  const { body: panel } = await read('spec', { id: spec });
  assert.equal(panel.title, 'Login');
  assert.match(panel.body, /A person signs in/);
  assert.equal(panel.deps.selected.length, 1);
  assert.equal(panel.humanNeeded, null);
  assert.equal(panel.redacted, undefined);
  assert.equal((await read('spec', { id: waiting })).body.humanNeeded.questions[0].text, 'Which format?');
  assert.equal((await read('spec', { id: 's99' })).status, 404);
});

test('each done mode of the board gives the cards and counts of the interface', async (t) => {
  const { read, store } = await start(t);
  // 55 finished long ago and, from `start`, one finished now: more than the 50 of a mode, and few of the last 7 days.
  for (let i = 0; i < 55; i++) {
    const old = store.createSpec({ title: `Old ${i}`, column: 'done' });
    store.saveSpec({ ...old, completedAt: '2026-01-01T00:00:00.000Z' });
  }
  const { doneModes } = (await read('board')).body;
  assert.deepEqual(doneModes, DONE_MODES);
  for (const { value } of DONE_MODES) {
    const { body } = await read('board', { done: value });
    const done = body.columns.find((one: { id: string }) => one.id === 'done');
    assert.equal(body.done, value);
    assert.equal(done.count, countData(store, value).done, value);
    assert.deepEqual(
      done.cards.map((card: { id: string }) => card.id),
      (boardData(store, value).done as Array<{ id: string }>).map((card) => card.id),
      value,
    );
  }
});

test('the configuration areas hold the values of the workspace', async (t) => {
  const { read, store } = await start(t);
  store.setFlow({ ...store.flow, checks: { install: [], commands: [['npm', 'test']], timeoutSeconds: 30 } }, { dirty: true });
  const { body: flow } = await read('flow');
  assert.equal(flow.columns[3].wipLimit, 3);
  assert.equal(flow.rules.length, 6);
  assert.deepEqual((await read('budgets')).body, { spec: { modelRuns: 20, minutes: 60, attempts: 3 }, run: { modelRuns: 200, hours: 8 } });
  const { body: checks } = await read('checks');
  assert.deepEqual([checks.declared, checks.commands, checks.timeoutSeconds], [true, 'npm test', '30']);
  assert.ok((await read('guardrails')).body.protectedPaths.includes('package-lock.json'));
  assert.deepEqual((await read('agents')).body.agents.map((agent: { name: string }) => agent.name), ['planner', 'spec-writer']);
  assert.equal((await read('settings')).body.assistant.harness, 'claude');
});

test('the other areas hold what their screens show, and files keep their limits', async (t) => {
  const { dir, read, store, spec } = await start(t);
  store.appendStep({ kind: 'step', id: 'step-1', time: new Date().toISOString(), ended: new Date().toISOString(), seconds: 3, spec, title: 'Login', column: 'build', agent: 'builder', harness: 'claude', attempt: 1, outcome: 'done', modelCalls: 2 });
  store.log('builder', 'finished a step');
  store.addChatMessage({ role: 'user', text: 'What is blocked?', time: new Date().toISOString() });
  store.saveRun({ id: 'run-1', status: 'finished', startedAt: new Date().toISOString(), limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [spec], steps: [], use: { agentRuns: 1, seconds: 2 } });
  assert.equal((await read('steps')).body.rows.length, 1);
  assert.equal((await read('insights')).body.sections[0].title, 'Totals');
  assert.ok((await read('activity')).body.entries.some((entry: { message: string }) => entry.message === 'finished a step'));
  assert.equal((await read('dependencies')).body.edges.length, 1);
  assert.equal((await read('chat')).body.messages[0].text, 'What is blocked?');
  assert.equal((await read('runs')).body.runs[0].id, 'run-1');
  assert.ok((await read('files')).body.files.includes('docs/notes.md'));
  assert.equal((await read('files', { path: 'docs/notes.md' })).body.content, '# Notes\n');
  writeFileSync(join(dir, 'other.txt'), 'x');
  assert.equal((await read('files', { path: 'other.txt' })).status, 403);
  assert.equal((await read('files', { path: '../notes.md' })).status, 403);
  assert.equal((await read('files', { path: 'docs/none.md' })).status, 404);
});

test('the areas hold what the browser tabs need besides the lists, redacted like the rest', async (t) => {
  const { read, store, spec } = await start(t);
  const time = new Date().toISOString();
  store.appendStep({ kind: 'step', id: 'step-1', time, ended: time, seconds: 3, spec, title: 'Login', column: 'build', agent: 'builder', harness: 'claude', attempt: 1, outcome: 'failed', reason: 'checks failed', modelCalls: 2 });
  const agent = store.agents()[0]!;
  store.saveAgent({ ...agent, description: 'Reads /etc/hosts', tools: ['read'], langfusePrompt: { version: 2, hash: 'h', text: 'Do it.' } });
  store.log('builder', 'finished a step');

  const { body: insights } = await read('insights');
  assert.deepEqual(insights.periods.map((period: { value: string }) => period.value), ['24h', '7d', '30d', 'all']);
  const section = (title: string) => insights.sections.find((one: { title: string }) => one.title === title);
  assert.deepEqual(section('Per agent').focus, [{ agent: 'builder', outcome: '' }]);
  assert.deepEqual(section('What went wrong').focus, [{ agent: '', outcome: 'failed' }]);
  assert.deepEqual(section('Totals').focus, section('Totals').lines.map(() => null));

  const { body: activity } = await read('activity');
  assert.match(activity.count, /^\d+ of \d+ lines?$/);
  const [differs] = activity.differs;
  assert.deepEqual([differs.name, differs.tools, differs.instructions], [agent.name, ['read'], 'Do it.']);
  assert.equal(differs.description, 'Reads [path]');
  assert.equal(differs.redacted, true);

  assert.equal((await read('dependencies')).body.empty, 'There are no specs yet.');
  assert.equal((await read('files')).body.empty, '');
});

test('a missing or old start id and the page of another project get 409', async (t) => {
  const { base, startId, repo } = await start(t);
  for (const path of ['/api/areas/board', '/api/stream']) {
    for (const query of ['', '?startId=old', `?startId=${startId}&repo=other%2Fproject`]) assert.equal((await fetch(`${base}${path}${query}`)).status, 409, `${path}${query}`);
    assert.equal((await fetch(`${base}${path}?startId=${startId}`, { headers: { origin: 'http://example.test' } })).status, 403);
  }
  assert.equal((await fetch(`${base}/api/areas/board?${new URLSearchParams({ startId, repo })}`)).status, 200);
});

test('each kind of change sends an event that names its areas', async (t) => {
  const { dir, port, store, app, listen, read, spec } = await start(t);
  const stream = await listen();
  assert.equal(stream.events[0]!.all, true);
  assert.deepEqual(stream.events[0]!.areas, NAMES);
  const act = (name: string, context: Record<string, unknown>) => () => app.runtime.dispatch({ name, context: context as never });

  await stream.names(['board', 'dependencies'], act('spec.create', { title: 'New', open: false }));
  await stream.names(['board', 'spec'], act('spec.move', { card: spec, column: 'review' }));
  await stream.names(['budgets'], act('budget.save', { spec: { modelRuns: 30 } }));
  await stream.names(['guardrails'], act('guardrails.save', { sizeLimits: { maxFiles: 7 } }));
  await stream.names(['checks'], act('checks.save', { commands: 'npm test' }));
  await stream.names(['agents', 'flow'], act('agent.save', { name: 'tester', description: 'Tests.', instructions: 'Test it.' }));
  await stream.names(['settings'], act('settings.save', { harness: 'claude', model: '' }));
  await stream.names(['chat'], () => store.addChatMessage({ role: 'user', text: 'Hello', time: new Date().toISOString() }));
  // What only this process knows: the status line and the panels.
  await stream.names(['header', 'langfuse'], act('langfuse.open', {}));
  // Fake checks, so that no program or network of this machine is asked.
  app.runtime.context.doctorDeps = () => fakeDeps();
  await stream.names(['health', 'header'], act('doctor.run', {}));
  // Without Langfuse the tree only says why it cannot be read; the area is named like for a tree that was read.
  await stream.names(['traceTree'], act('spec.tree', { trace: 'abc123' }));
  // The automatic sync setting as another process writes it.
  await stream.names(['header', 'settings'], () => new Store(dir).setAutoSync(true));

  // A command of another process, through the running workspace.
  await stream.names(['board'], () =>
    new Promise<void>((resolve, reject) => {
      const child = execFile('node', [bin, 'spec', 'new', 'From outside', '--port', String(port), '--no-github'], { cwd: dir, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error) => (error ? reject(error) : resolve()));
      child.stdin?.end('');
    }),
  );
  assert.match((await read('board')).text, /From outside/);

  // Written by another process, so only the polling sees it.
  const run = { id: 'run-2', status: 'finished', startedAt: new Date().toISOString(), limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 0, seconds: 0 } };
  await stream.names(['runs'], () => writeFileSync(join(dir, '.agent-mut', 'runs', 'run-2.json'), JSON.stringify(run)));
  assert.equal((await read('runs')).body.runs[0].id, 'run-2');

  for (const content of ['one', 'one and two']) {
    const before = stream.events.length;
    writeFileSync(join(dir, '.agent-mut', 'something-new'), content);
    await until(() => stream.events.slice(before).some((event) => event.all === true));
  }

  // Idle, nothing more is sent.
  const idle = async (): Promise<void> => {
    await settle();
    await new Promise((resolve) => setTimeout(resolve, POLL * 4));
  };
  await idle();
  const count = stream.events.length;
  await idle();
  assert.equal(stream.events.length, count);

  stream.close();
  const again = await listen();
  assert.equal(again.events[0]!.all, true);
});

test('a spec, the flow and a chat that another process wrote are answered as they are on disk', async (t) => {
  const { dir, store, read, spec } = await start(t);
  const state = join(dir, '.agent-mut');
  store.addChatMessage({ role: 'user', text: 'Hello', time: new Date().toISOString() });
  assert.equal((await read('chat')).body.messages.length, 1);

  writeFileSync(join(state, 'specs', `${spec}.md`), encodeDoc({ title: 'Sign in', column: 'backlog' }, 'New text.'));
  writeFileSync(join(state, 'specs', 's99.md'), encodeDoc({ title: 'From elsewhere', column: 'backlog' }, ''));
  assert.equal((await read('spec', { id: spec })).body.body, 'New text.');
  assert.equal((await read('spec', { id: 's99' })).body.title, 'From elsewhere');

  const flow = JSON.parse(readFileSync(join(state, 'flow.json'), 'utf8'));
  flow.columns[0].title = 'Ideas';
  writeFileSync(join(state, 'flow.json'), JSON.stringify(flow));
  assert.equal((await read('flow')).body.columns[0].title, 'Ideas');

  const chat = join(state, 'chats', `${store.currentChat}.json`);
  writeFileSync(chat, JSON.stringify([...JSON.parse(readFileSync(chat, 'utf8')), { role: 'assistant', text: 'Written elsewhere', time: new Date().toISOString() }]));
  assert.equal((await read('chat')).body.messages[1].text, 'Written elsewhere');
});

test('activity and steps that another process wrote are answered once each, with what this one wrote', async (t) => {
  const { dir, store, read, spec } = await start(t);
  const step = (id: string) => {
    const time = new Date().toISOString();
    return { kind: 'step' as const, id, time, ended: time, seconds: 1, spec, title: 'Login', column: 'build', agent: 'tester', harness: 'claude', attempt: 1, outcome: 'done' as const, modelCalls: 1 };
  };
  store.log('tester', 'from the app');
  store.appendStep(step('own'));
  assert.equal((await read('steps')).body.rows.length, 1);

  const other = new Store(dir);
  other.log('tester', 'from outside');
  other.appendStep(step('outside'));
  const file = join(dir, '.agent-mut', 'activity.jsonl');
  const written = readFileSync(file, 'utf8');
  for (let i = 0; i < 2; i++) {
    const activity = (await read('activity')).text;
    assert.equal(activity.split('from the app').length, 2);
    assert.equal(activity.split('from outside').length, 2);
    assert.equal((await read('steps')).body.rows.length, 2);
    assert.match((await read('insights')).text, /Steps: 2/);
  }
  // Reading saves nothing.
  assert.equal(readFileSync(file, 'utf8'), written);
});

test('a closed state stream writes nothing and keeps no late client', async (t) => {
  const stream = new StateStream(tempProject(), (value) => value, POLL);
  const written: string[] = [];
  const late: string[] = [];
  const responses: ServerResponse[] = [];
  const server = createServer((request, response) => {
    const log = request.url === '/late' ? late : written;
    const write = response.write.bind(response);
    response.write = ((chunk: string) => {
      log.push(chunk);
      return write(chunk);
    }) as typeof response.write;
    responses.push(response);
    if (request.url !== '/late') stream.add(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;

  const first = await fetch(`${base}/`);
  const before = written.length;
  stream.notify({ areas: ['board'] });
  stream.close();
  await settle();
  assert.equal(written.length, before);
  await first.text();

  const pending = fetch(`${base}/late`);
  await until(() => responses.length === 2);
  const response = responses[1]!;
  stream.add(response);
  assert.equal(response.writableEnded, true);
  stream.notify({ areas: ['board'] });
  await settle();
  assert.deepEqual(late, []);
  await (await pending).text();
});

test('a closed server writes no change and no action answer to a client it had', async (t) => {
  const { base, startId, store, app } = await start(t);
  const client = await fetch(`${base}/api/stream?startId=${startId}`);
  const received = client.text();
  // The handler of `close` alone, while the server still answers: a real close waits for the connections first.
  app.server.emit('close');
  store.createSpec({ title: 'Later' });
  const posted = await fetch(`${base}/api/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: { id: 'a1', name: 'spec.create', context: { title: 'After closing', open: false }, startId } }),
  });
  assert.equal(posted.status, 202);
  await until(() => store.specs().some((one) => one.title === 'After closing'));
  // A write after the end would be thrown here, as an error nothing listens for.
  await settle();
  const text = await received;
  // The connection got its first event, and then neither a change nor the answer.
  assert.match(text, /^data: \{"all":true/m);
  assert.doesNotMatch(text, /"specs":|actionResult/);
});

test('a change of a spec, a Markdown file or the flow names the files and chat areas',async (t) => {
  const { dir, store, listen, spec } = await start(t);
  const stream = await listen();
  const state = join(dir, '.agent-mut');
  await stream.names(['files'], () => writeFileSync(join(state, 'specs', `${spec}.md`), encodeDoc({ title: 'Login', column: 'backlog' }, 'Changed.')));
  await stream.names(['files'], () => writeFileSync(join(dir, 'docs', 'new.md'), '# New\n'));
  await stream.names(['files'], () => writeFileSync(join(dir, 'docs', 'new.md'), '# New, and longer\n'));
  await stream.names(['files'], () => rmSync(join(dir, 'docs', 'new.md')));
  // Written by another process first, so that only the polling can name the area; then changed in this one.
  const flow = readFileSync(join(state, 'flow.json'), 'utf8');
  await stream.names(['chat'], () => writeFileSync(join(state, 'flow.json'), flow.replace('"Backlog"', '"Later ideas"')));
  await stream.names(['chat'], () => store.setFlow({ ...store.flow, columns: store.flow.columns.map((column, i) => (i === 0 ? { ...column, title: 'Ideas' } : column)) }, { dirty: true }));
});

test('no secret and no local path is in any answer or event', async (t) => {
  process.env.SWEEP_API_TOKEN = 'sweep-token-value';
  process.env.SWEEP_SETTING = 'sweep-ordinary-value';
  t.after(() => {
    delete process.env.SWEEP_API_TOKEN;
    delete process.env.SWEEP_SETTING;
  });
  const { dir, store, read, listen, spec } = await start(t);
  const stream = await listen();
  const outside = ['/opt/sweep-place/a', 'file:///opt/sweep-place/b', join(homedir(), 'sweep-place', 'c')];
  // Free text holds only paths the rule knows as paths; server-built fields may hold any.
  const text = `sweep-token-value sweep-ordinary-value sweep-config-key sweep-env-value ${outside.join(' ')} ${join(dir, 'inside.txt')}`;
  const now = new Date().toISOString();
  store.saveSpec({ ...store.getSpec(spec)!, title: `Login ${text}`, body: text });
  store.saveComments(spec, [{ id: 1, author: 'ada', agent: false, body: text, createdAt: now, updatedAt: now }]);
  store.addChatMessage({ role: 'user', text, time: now });
  store.saveAgent({ name: 'tester', description: text, instructions: text, tools: [], dirty: true });
  store.log('tester', text);
  store.setFlow({ ...store.flow, checks: { install: [], commands: [['/nowhere-sweep/bin/tool', ...outside]], timeoutSeconds: 30 } }, { dirty: true });
  store.appendStep({ kind: 'step', id: 'sweep', time: now, ended: now, seconds: 1, spec, title: 'Login', column: 'build', agent: 'tester', harness: 'claude', attempt: 1, outcome: 'failed', reason: `${text} /nowhere-sweep/x`, modelCalls: 1 });
  store.saveRun({ id: 'run-s', status: 'stopped', startedAt: now, limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [spec], steps: [{ time: now, message: `${text} /nowhere-sweep/y`, commands: ['/nowhere-sweep/git push'] }], use: { agentRuns: 0, seconds: 0 }, stopReason: text });
  writeFileSync(join(dir, 'docs', 'sweep.md'), text);
  // Settings that the program does not read, written after its own last write of the file.
  const flowFile = join(dir, '.agent-mut', 'flow.json');
  writeFileSync(flowFile, JSON.stringify({ ...JSON.parse(readFileSync(flowFile, 'utf8')), apiKey: 'sweep-config-key', env: { REGION: 'sweep-env-value' } }));
  await settle();

  const answers: string[] = [];
  for (const area of AREAS) answers.push((await read(area.name, area.name === 'spec' ? { id: spec } : {})).text);
  answers.push((await read('files', { path: 'docs/sweep.md' })).text);
  answers.push((await read('files', { path: '/opt/sweep-place/a.md' })).text);
  answers.push((await read('spec', { id: 'sweep-token-value' })).text);
  answers.push(JSON.stringify(stream.events));
  const all = answers.join('\n');
  for (const found of ['sweep-token', 'sweep-ordinary', 'sweep-config', 'sweep-env', 'sweep-place', 'nowhere-sweep', dir, realpathSync(dir)]) assert.ok(!all.includes(found), found);
  assert.equal((await read('spec', { id: spec })).body.redacted, true);
  assert.equal((await read('files', { path: 'docs/sweep.md' })).body.redacted, true);
  assert.equal((await read('checks')).body.redacted, true);
  assert.match((await read('files', { path: 'docs/sweep.md' })).body.content, / inside\.txt$/);
});
