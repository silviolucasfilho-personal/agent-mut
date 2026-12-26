import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { createApp } from '../src/server.ts';
import { Store } from '../src/core/store.ts';
import { anyProgram, FakeLlm, settle, tempProject, until, workspace } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, port: number, args: string[], input = ''): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile('node', [bin, ...args, '--port', String(port), '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
    child.stdin?.end(input);
  });
}

async function start(dir: string, llm = new FakeLlm()) {
  const store = new Store(dir);
  const app = createApp({ store, llm, github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  return { app, store, port: address.port };
}

test('spec new through a running workspace shows in its board and on disk, without opening the editor', async (t) => {
  const dir = tempProject();
  const { app, store, port } = await start(dir);
  t.after(() => app.server.close());

  const result = await cli(dir, port, ['spec', 'new', 'Login'], 'Nobody can sign in.');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(store.specs().length, 1);
  assert.equal(store.specs()[0]!.body, 'Nobody can sign in.');
  assert.equal(new Store(dir).specs()[0]!.title, 'Login');
  assert.equal(app.surfaces.has(EDITOR_SURFACE), false);

  const status = await cli(dir, port, ['status']);
  assert.match(status.stdout, /local {2}Login/);
});

test('status prints the same through the workspace as from the files', async (t) => {
  const dir = tempProject();
  const { app, store, port } = await start(dir);
  t.after(() => app.server.close());
  store.createSpec({ title: 'Login' });
  store.createSpec({ title: 'Logout', column: 'build' });
  await settle();

  const live = await cli(dir, port, ['status']);
  const files = await cli(dir, 1, ['status']);
  assert.equal(live.code, 0, live.stderr);
  assert.equal(live.stdout, files.stdout);

  // Only the running workspace knows that an agent is working on a spec.
  store.setRunning(store.specs()[0]!.id, true);
  await settle();
  assert.match((await cli(dir, port, ['status'])).stdout, /local {2}Login {2}\[agent working\]/);
});

test('run status and status print what a working agent is doing now', async (t) => {
  const dir = tempProject();
  const { app, store, port } = await start(dir);
  t.after(() => app.server.close());
  const spec = store.createSpec({ title: 'Login' });
  store.setRunning(spec.id, true);
  store.setProgress(spec.id, 'builder', 'call-model', 'request 7 · edit_file src/agents/chat.ts');
  t.after(() => store.clearProgress(spec.id));
  await settle();

  const run = await cli(dir, port, ['run', 'status']);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^ {2}local {2}builder · call-model · request 7 · edit_file src\/agents\/chat\.ts · 0 min$/m);
  const status = await cli(dir, port, ['status']);
  assert.match(status.stdout, /local {2}Login {2}\[agent working\]\n {6}builder · call-model · request 7 · edit_file src\/agents\/chat\.ts · 0 min\n/);
});

test('act through a running workspace changes its state and reports refusals', async (t) => {
  const dir = tempProject();
  const { app, store, port } = await start(dir);
  t.after(() => app.server.close());

  const created = await cli(dir, port, ['act', 'spec.create', '{"title":"Login"}']);
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.stdout, /^Created "Login"/);
  assert.equal(store.specs().length, 1);

  // The context can come from stdin, and a reference is filled in from the workspace's data.
  const added = await cli(dir, port, ['act', 'flow.add'], '{"title":"QA","columns":{"@path":"/flow/columns"}}');
  assert.equal(added.code, 0, added.stderr);
  assert.equal(store.flow.columns.at(-1)!.title, 'QA');

  const refused = await cli(dir, port, ['act', 'spec.move', '{"card":"s9","column":"build"}']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^The request was refused\. That spec no longer exists\./m);

  const unknown = await cli(dir, port, ['act', 'nope.run']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /^The request was refused\. The app does not know this action\. Nothing was changed\. /);
  assert.match(unknown.stderr, /You asked for "nope\.run"\./);
});

test('sync through the workspace prints its summary and exits 1 on a problem', async (t) => {
  const dir = tempProject();
  const { app, port } = await start(dir);
  t.after(() => app.server.close());
  const result = await cli(dir, port, ['sync']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^The request was refused\. /);
});

test('rebuild refuses a running workspace, extra arguments and a missing repository', async (t) => {
  const dir = tempProject();
  const { app, port } = await start(dir);
  t.after(() => app.server.close());

  const running = await cli(dir, port, ['rebuild']);
  assert.equal(running.code, 1);
  assert.match(running.stderr, /The workspace is running: stop it/);

  for (const args of [['rebuild', '--dry-run'], ['rebuild', 'now']]) {
    const usage = await cli(dir, 1, args);
    assert.equal(usage.code, 1);
    assert.match(usage.stderr, /^The request was refused\. /);
    assert.match(usage.stderr, /^Usage: agent-mut rebuild/m);
  }

  const local = await cli(dir, 1, ['rebuild']);
  assert.equal(local.code, 1);
  assert.match(local.stderr, /No GitHub repository was found/);
});

test('without a workspace spec new writes the file, and a workspace started later shows it', async (t) => {
  const dir = tempProject();
  const result = await cli(dir, 1, ['spec', 'new', 'Offline']);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(readdirSync(dir).includes('.agent-mut'));

  const { app, store } = await start(dir);
  t.after(() => app.server.close());
  assert.deepEqual(store.specs().map((spec) => spec.title), ['Offline']);
});

test('a workspace of another project on the port is not used', async (t) => {
  const { app, store, port } = await start(tempProject());
  t.after(() => app.server.close());
  const dir = tempProject();
  const result = await cli(dir, port, ['spec', 'new', 'Mine']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(store.specs().length, 0);
  assert.equal(new Store(dir).specs()[0]!.title, 'Mine');
});

test('an iteration started in one process is ended in another', async () => {
  const dir = tempProject();
  const started = await cli(dir, 1, ['iteration', 'start', 'Quick', 'fix']);
  assert.equal(started.code, 0, started.stderr);
  assert.match(started.stdout, /activity log only/);

  const status = await cli(dir, 1, ['iteration', 'status']);
  assert.match(status.stdout, /Open iteration: "Quick fix"/);

  const second = await cli(dir, 1, ['iteration', 'start', 'Again']);
  assert.equal(second.code, 1);
  assert.equal(second.stdout, '');
  assert.match(second.stderr, /^The request was refused\. .*already open: "Quick fix"/);

  const ended = await cli(dir, 1, ['iteration', 'end', '--outcome', 'It "works"\nnow.']);
  assert.equal(ended.code, 0, ended.stderr);
  assert.equal(new Store(dir).iteration, undefined);
  assert.equal((await cli(dir, 1, ['iteration', 'end'])).code, 1);
});

test('iteration start, status and end go through a running workspace and show in its row at once', async (t) => {
  const dir = tempProject();
  const { app, store, port } = await start(dir);
  t.after(() => app.server.close());
  const row = (): string => (app.surfaces.data(APP_SURFACE) as { iteration: { status: string } }).iteration.status;

  const started = await cli(dir, port, ['iteration', 'start', 'Quick', 'fix']);
  assert.equal(started.code, 0, started.stderr);
  assert.match(started.stdout, /^Started iteration "Quick fix"\. There is no GitHub repository/);
  assert.equal(store.iteration?.title, 'Quick fix');
  await until(() => row().startsWith('Open iteration: "Quick fix"'));

  const status = await cli(dir, port, ['iteration', 'status']);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout, `${row()}\n`);

  const second = await cli(dir, port, ['iteration', 'start', 'Again']);
  assert.equal(second.code, 1);
  assert.equal(second.stdout, '');
  assert.match(second.stderr, /^The request was refused\. An iteration is already open: "Quick fix"/);

  const ended = await cli(dir, port, ['iteration', 'end', '--outcome', 'Fixed.']);
  assert.equal(ended.code, 0, ended.stderr);
  assert.match(ended.stdout, /^Ended iteration "Quick fix"/);
  await until(() => row() === 'No iteration is open.');
  assert.equal(store.iteration, undefined);
  assert.equal(new Store(dir).iteration, undefined);
});

test('render --tab board --actions lists the iteration row with iteration.start, or iteration.end when one is open', async () => {
  const dir = tempProject();
  const before = await cli(dir, 1, ['render', '--tab', 'board', '--actions']);
  assert.equal(before.code, 0, before.stderr);
  assert.match(before.stdout, /No iteration is open\. · \*\*Iteration:\*\* _What are you working on outside the board\?_ · \[Start iteration → `iteration\.start \{"title":""\}`\]/);

  assert.equal((await cli(dir, 1, ['iteration', 'start', 'Quick'])).code, 0);
  const after = await cli(dir, 1, ['render', '--tab', 'board', '--actions']);
  assert.equal(after.code, 0, after.stderr);
  assert.match(after.stdout, /Open iteration: "Quick" \(logged only, no GitHub issue\), started .+ · \*\*Outcome:\*\* _What did it achieve\? One paragraph\._ · \[End iteration → `iteration\.end \{"outcome":""\}`\]/);
  assert.doesNotMatch(after.stdout, /iteration\.start/);
});

test('chat through a running workspace prints the answer, shows in its /chat data, and the printed accept command adds the proposal', async (t) => {
  const dir = tempProject();
  const llm = new FakeLlm([
    { reply: 'Nothing is blocked.', lookups: [], proposals: [] },
    { reply: 'Here is a plan.', lookups: [], proposals: [{ title: 'Export', body: 'Build **Export**.' }] },
  ]);
  const { app, store, port } = await start(dir, llm);
  t.after(() => app.server.close());

  // Several arguments are one message; stdin is not read when there is one.
  const asked = await cli(dir, port, ['chat', 'What', 'is', 'blocked?'], 'not this');
  assert.equal(asked.code, 0, asked.stderr);
  assert.equal(asked.stdout, 'Nothing is blocked.\n');
  await settle();
  const chat = (app.surfaces.data(APP_SURFACE) as { chat: { messages: Array<{ who: string; text: string }> } }).chat;
  assert.deepEqual(chat.messages.map((m) => [m.who, m.text]), [['user', 'What is blocked?'], ['assistant', 'Nothing is blocked.']]);

  // A piped message, trimmed.
  const piped = await cli(dir, port, ['chat'], '  Any ideas?\n');
  assert.equal(piped.code, 0, piped.stderr);
  assert.ok(piped.stdout.startsWith('Here is a plan.\n\n### Proposal 1: Export\n\nBuild **Export**.'), piped.stdout);
  assert.equal(store.chatMessages()[2]!.text, 'Any ideas?');
  const command = /`agent-mut act chat\.accept '([^']+)'`/.exec(piped.stdout);
  assert.ok(command, piped.stdout);
  assert.equal(command[1], '{"message":3,"proposal":0}');
  const accepted = await cli(dir, port, ['act', 'chat.accept', command[1]!]);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.deepEqual(store.specs().map((spec) => spec.title), ['Export']);
});

test('chat exits 1 with the reason when the model fails or with the usage without a message, and --new sends into a new conversation', async (t) => {
  const dir = tempProject();
  const llm = new FakeLlm();
  const { app, store, port } = await start(dir, llm);
  t.after(() => app.server.close());

  const failed = await cli(dir, port, ['chat', 'Hello?']);
  assert.equal(failed.code, 1);
  assert.equal(failed.stdout, '');
  // The standard message, without the raw error of the model stub; Try again is offered.
  assert.match(failed.stderr, /^Something went wrong\. An unexpected error occurred\. Nothing was changed\. /);
  assert.doesNotMatch(failed.stderr, /no answer queued/);
  assert.match(failed.stderr, /agent-mut act chat\.retry/);

  const empty = await cli(dir, port, ['chat'], '  \n');
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /^The request was refused\. /);
  assert.match(empty.stderr, /Usage: agent-mut chat/);

  llm.answers.push({ reply: 'First.' }, { reply: 'Fresh.' });
  assert.equal((await cli(dir, port, ['chat', 'One'])).code, 0);
  const old = store.currentChat;
  const fresh = await cli(dir, port, ['chat', '--new', 'Two']);
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.equal(fresh.stdout, 'Fresh.\n');
  assert.notEqual(store.currentChat, old);
  assert.deepEqual(store.chatMessages().map((m) => m.text), ['Two', 'Fresh.']);
});

test('render --spec prints the history as the totals line and a Markdown table, or the empty state', async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const spec = store.createSpec({ title: 'Login' });
  const empty = store.createSpec({ title: 'Logout' });
  const base = { kind: 'step', ended: '2026-01-01T10:00:00.000Z', spec: spec.id, title: 'Login', column: 'build', agent: 'builder', harness: 'claude', attempt: 1, modelCalls: 2 } as const;
  store.appendStep({ ...base, time: '2026-01-01T10:00:00.000Z', seconds: 45, outcome: 'done', tokens: { input: 1500, output: 950 } });
  store.appendStep({ ...base, time: '2026-01-01T10:05:00.000Z', seconds: 15, outcome: 'failed', reason: 'checks failed' });

  const result = await cli(dir, 1, ['render', '--spec', spec.id]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /#### History\n\n2 steps · 1 not successful · 1 min · 1\.5k tokens in \/ 950 out\n\nRecorded since 2026-01-01 10:00:00 UTC\n\n\| Time \| Agent \| Column \| Outcome \|/);
  assert.match(result.stdout, /\| 2026-01-01 10:05:00 \| builder \| build \| failed \| 15 s \| 2 \| – \| – \| – \| checks failed \| – \|/);
  // Printed once: the panel's own rendering of the section is left out.
  assert.equal(result.stdout.split('#### History').length, 2);

  const none = await cli(dir, 1, ['render', '--spec', empty.id]);
  assert.equal(none.code, 0, none.stderr);
  assert.match(none.stdout, /#### History\n\nRecorded since 2026-01-01 10:00:00 UTC\n\nNo step of this spec was recorded\.\n/);
  assert.doesNotMatch(result.stdout + none.stdout, /No agent has worked/);

  // With an empty ledger: the sentence that says when steps start to be recorded, and no "Recorded since" line.
  const fresh = tempProject();
  const first = new Store(fresh).createSpec({ title: 'First' });
  const unrecorded = await cli(fresh, 1, ['render', '--spec', first.id]);
  assert.equal(unrecorded.code, 0, unrecorded.stderr);
  assert.match(unrecorded.stdout, /#### History\n\nNo step of this spec was recorded yet\. Steps are recorded from the first start of a workspace that has the step ledger\.\n/);
  assert.doesNotMatch(unrecorded.stdout, /Recorded since|No agent has worked/);
});

test('--help lists chat', async () => {
  const result = await cli(tempProject(), 1, ['--help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /agent-mut chat \[--new\] \[<message>\]/);
});

test('spec.create keeps the editor by default and takes a body and open: false', async () => {
  const { store, surfaces, act } = workspace();
  await act('spec.create', { title: 'Plain' });
  assert.equal(surfaces.has(EDITOR_SURFACE), true);
  assert.equal(store.getSpec('s1')!.body, '');

  const other = workspace();
  await other.act('spec.create', { title: 'Quiet', body: 'Text', open: false });
  assert.equal(other.surfaces.has(EDITOR_SURFACE), false);
  assert.equal(other.store.getSpec('s1')!.body, 'Text');
});
