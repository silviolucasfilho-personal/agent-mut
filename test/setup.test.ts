import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { parseArgs } from 'node:util';
import { applyChange } from '../src/cli/change.ts';
import { OPTIONS } from '../src/cli/help.ts';
import { answersFromJson, answersFromOptions, inScratch, mergeAnswers, runSetup } from '../src/cli/setup.ts';
import type { SetupIo } from '../src/cli/setup.ts';
import { skillInstall } from '../src/cli/skill.ts';
import { Store } from '../src/core/store.ts';
import type { GitHub } from '../src/github/gh.ts';
import { createApp } from '../src/server.ts';
import { FakeGitHub, FakeLlm, anyProgram, tempProject } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

/** Every file under `.agent-mut` but the activity log, with its content. */
function snapshot(project: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name !== 'activity.jsonl') files.set(path, readFileSync(path, 'utf8'));
    }
  };
  walk(join(project, '.agent-mut'));
  return files;
}

interface Run {
  code: number;
  out: string;
  err: string;
  questions: string[];
}

interface Given {
  args?: string[];
  /** The lines typed, by a part of the question; any other question gets an empty line. */
  type?: (question: string) => string | undefined;
  terminal?: boolean;
  stdin?: string;
  port?: number;
  github?: GitHub;
  send?: SetupIo['send'];
  /** The home directory; a new temporary one by default, never the real one. */
  home?: string;
}

async function setup(dir: string, given: Given = {}): Promise<Run> {
  const { values, positionals } = parseArgs({ args: ['setup', ...(given.args ?? [])], allowPositionals: true, options: OPTIONS });
  const run = { code: 0, out: '', err: '', questions: [] as string[] };
  run.code = await runSetup(
    { values, positionals, port: given.port ?? 1, store: new Store(dir, { readOnly: true }), github: given.github, newLlm: () => new FakeLlm() },
    {
      ask: async (question) => {
        run.questions.push(question);
        return given.type ? given.type(question) : '';
      },
      terminal: given.terminal ?? true,
      stdin: async () => {
        assert.notEqual(given.stdin, undefined, 'stdin must not be read');
        return given.stdin!;
      },
      out: (text) => void (run.out += text),
      err: (text) => void (run.err += text),
      home: given.home ?? tempProject(),
      ...(given.send ? { send: given.send } : {}),
    },
  );
  return run;
}

const typing = (answers: Record<string, string>) => (question: string): string => Object.entries(answers).find(([part]) => question.includes(part))?.[1] ?? '';

/** A project with a workspace. */
function project(): string {
  const dir = tempProject();
  new Store(dir);
  return dir;
}

const column = (dir: string, id: string) => new Store(dir).flow.columns.find((c) => c.id === id);

const refused = (reason: string): string => `The request was refused. ${reason} Nothing was changed. Check what you asked for and try again.`;

test('the questions show the current values, and empty answers change nothing', async () => {
  const dir = project();
  const before = snapshot(dir);
  const run = await setup(dir);
  assert.equal(run.code, 0, run.err);
  const asked = run.questions.join('\n');
  for (const part of ['Which flow (full, short, board)? [full]', 'column "Plan" (plan) active (y/n)? [y]', 'agent "planner" active (y/n)? [y]', 'column "Plan" (plan): agent or session? [agent]', 'Install the skills (y/n)? [n]']) {
    assert.ok(asked.includes(part), part);
  }
  assert.equal(run.out, 'Nothing changes.\n');
  assert.deepEqual(snapshot(dir), before);
});

test('another flow asks about its own columns, and declining changes nothing', async () => {
  const dir = project();
  const before = snapshot(dir);
  const run = await setup(dir, { type: typing({ 'Which flow': 'short' }) });
  assert.equal(run.code, 0, run.err);
  const asked = run.questions.join('\n');
  assert.ok(asked.includes('(build)'));
  assert.ok(!asked.includes('(plan)'));
  assert.equal(run.questions.filter((q) => q.startsWith('Apply these changes')).length, 1);
  assert.match(run.out, /flow: full → short/);
  assert.match(run.out, /Nothing was changed\./);
  assert.deepEqual(snapshot(dir), before);
});

test('an invalid answer is asked again', async () => {
  const dir = project();
  let first = true;
  const run = await setup(dir, {
    type: (question) => {
      if (!question.startsWith('Which flow')) return '';
      const answer = first ? 'nope' : '';
      first = false;
      return answer;
    },
  });
  assert.equal(run.questions.filter((q) => q.startsWith('Which flow')).length, 2);
  assert.ok(run.err.includes(refused('There is no flow named "nope".')));
});

test('with --yes a wrong value, key or JSON is refused and no file changes', async () => {
  const dir = project();
  const before = snapshot(dir);
  const cases: Array<[Given, string]> = [
    [{ args: ['--yes', '--flow', 'nope'] }, refused('There is no flow named "nope".')],
    [{ args: ['--yes', '--worker', 'plan=robot'] }, refused('"robot" is not a worker: use "agent" or "session".')],
    [{ args: ['--yes', '--columns-off', 'qa'] }, 'The flow column "qa" was not found.'],
    [{ args: ['--yes', '--agents-off', 'qa'] }, 'The agent "qa" was not found.'],
    [{ args: ['--yes'], terminal: false, stdin: '{"colour": 1}' }, refused('The JSON has an unknown key "colour".')],
    [{ args: ['--yes'], terminal: false, stdin: '{nope' }, refused('The JSON on stdin could not be read.')],
    [{ terminal: false }, refused('Setup asks its questions on a terminal. Without one, pass --yes with the answers.')],
  ];
  for (const [given, message] of cases) {
    const run = await setup(dir, given);
    assert.equal(run.code, 1, message);
    assert.ok(run.err.includes(message), run.err);
    assert.deepEqual(snapshot(dir), before, message);
  }
});

test('options override the JSON, and empty input is no JSON', () => {
  const parsed = parseArgs({ args: ['--worker', 'all=agent', '--columns-on', 'plan'], options: OPTIONS }).values;
  const merged = mergeAnswers(answersFromJson('{"columns": {"plan": false, "spec": false}, "workers": {"plan": "session"}}'), answersFromOptions(parsed));
  assert.deepEqual(merged.columns, { plan: true, spec: false });
  assert.deepEqual(merged.workers, {});
  assert.equal(merged.allWorkers, 'agent');
  for (const text of ['', ' \n ']) assert.deepEqual(answersFromJson(text), { columns: {}, agents: {}, workers: {} });
});

test('--yes applies options in order, JSON gives the same, and a second run changes nothing', async () => {
  const args = ['--yes', '--columns-off', 'spec', '--agents-off', 'spec-writer', '--worker', 'plan=session'];
  const json = '{"columns": {"spec": false}, "agents": {"spec-writer": false}, "workers": {"plan": "session"}}';
  for (const given of [{ args }, { args, terminal: false, stdin: '' }, { args: ['--yes'], terminal: false, stdin: json }] as Given[]) {
    const dir = project();
    const run = await setup(dir, given);
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(run.questions, []);
    assert.equal(column(dir, 'spec')?.active, false);
    assert.equal(column(dir, 'plan')?.worker, 'session');
    assert.equal(new Store(dir).getAgent('spec-writer')?.active, false);

    const after = snapshot(dir);
    const again = await setup(dir, { ...given, send: async () => assert.fail('no action is called') });
    assert.equal(again.out, 'Nothing changes.\n');
    assert.deepEqual(snapshot(dir), after);
  }
});

test('the actions are sent in order, and a refusal while applying says what was applied', async () => {
  const dir = project();
  const sent: string[] = [];
  const run = await setup(dir, {
    args: ['--yes', '--flow', 'short', '--columns-off', 'review', '--agents-off', 'planner'],
    send: async (name) => {
      sent.push(name);
      return name === 'agent.switch' ? { code: 1, text: 'No.' } : { code: 0, text: 'Done.' };
    },
  });
  assert.equal(run.code, 1);
  assert.deepEqual(sent, ['flow.use', 'flow.switchColumn', 'agent.switch']);
  assert.match(run.err, /No\.\nApplied:\n {2}flow: full → short\n {2}column "Review" \(review\): switch off\nNot applied:\n {2}agent "planner": switch off\n/);
});

test('a worker on a column that the same run switches on succeeds', async () => {
  const dir = project();
  assert.equal((await setup(dir, { args: ['--yes', '--columns-off', 'plan'] })).code, 0);
  const run = await setup(dir, { args: ['--yes', '--columns-on', 'plan', '--worker', 'plan=session'] });
  assert.equal(run.code, 0, run.err);
  assert.equal(column(dir, 'plan')?.worker, 'session');
});

test('every refusal is collected, and nothing is changed', async () => {
  const dir = project();
  const before = snapshot(dir);
  const run = await setup(dir, { args: ['--yes', '--columns-off', 'backlog,done', '--agents-off', 'planner'] });
  assert.equal(run.code, 1);
  assert.match(run.err, /"Backlog" is the first column/);
  assert.match(run.err, /"Done" is the closing column/);
  assert.deepEqual(snapshot(dir), before);
});

test('the preview copies without the repository and is removed, also after an error', async () => {
  const dir = project();
  new Store(dir).setRepo('owner/project');
  const before = snapshot(dir);
  let copied = '';
  await assert.rejects(
    inScratch(new Store(dir, { readOnly: true }), async (copy) => {
      copied = copy.projectDir;
      assert.equal(copy.repo, undefined);
      copy.saveAgent({ name: 'extra', description: '', instructions: 'i', tools: [], dirty: false });
      throw new Error('stop');
    }),
    /^Error: stop$/,
  );
  assert.equal(existsSync(copied), false);
  assert.deepEqual(snapshot(dir), before);
});

test('before the confirmation nothing asks GitHub', async () => {
  const dir = project();
  let calls = 0;
  const github = new Proxy(new FakeGitHub(), {
    get: (target, key) => {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls++;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const type = typing({ 'Which flow': 'short', '(review) active': 'n', 'agent "planner"': 'n', '(build) active': 'y' });
  const run = await setup(dir, { github, type });
  assert.equal(run.code, 0, run.err);
  assert.equal(calls, 0);
});

async function start(t: TestContext, dir: string) {
  const store = new Store(dir);
  const app = createApp({ store, llm: new FakeLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.server.close());
  return { store, port: (app.server.address() as AddressInfo).port };
}

test('a running workspace gets the actions, and what only it knows stops the run first', async (t) => {
  const dir = project();
  const { store, port } = await start(t, dir);
  const run = await setup(dir, { args: ['--yes', '--agents-off', 'planner'], port });
  assert.equal(run.code, 0, run.err);
  assert.equal(store.getAgent('planner')?.active, false);

  const spec = store.createSpec({ title: 'Login' });
  store.setRunning(spec.id, true);
  const busy = await setup(dir, { args: ['--yes', '--flow', 'short', '--agents-on', 'planner'], port });
  assert.equal(busy.code, 1);
  assert.match(busy.err, /An agent is working/);
  assert.equal(store.getAgent('planner')?.active, false);
});

test('a workspace of an earlier version is refused', async (t) => {
  const dir = project();
  const old = createServer((request, response) => {
    response.writeHead(request.url?.startsWith('/api/snapshot') ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ project: dir, messages: [] }));
  });
  await new Promise<void>((resolve) => old.listen(0, '127.0.0.1', resolve));
  t.after(() => old.close());
  const before = snapshot(dir);
  const run = await setup(dir, { args: ['--yes', '--agents-off', 'planner'], port: (old.address() as AddressInfo).port });
  assert.equal(run.code, 1);
  assert.match(run.err, /earlier version of agent-mut/);
  assert.deepEqual(snapshot(dir), before);
});

test('--skills installs once', async () => {
  const dir = project();
  const run = await setup(dir, { args: ['--yes', '--skills'] });
  assert.equal(run.code, 0, run.err);
  assert.ok(existsSync(join(dir, '.claude', 'skills', 'agent-mut', 'SKILL.md')));
  assert.equal((await setup(dir, { args: ['--yes', '--skills'] })).out, 'Nothing changes.\n');
  writeFileSync(join(dir, '.claude', 'skills', 'agent-mut', 'SKILL.md'), 'old');
  assert.match((await setup(dir, { args: ['--yes'] })).out, /skills: install in this project/);
});

const globalRefusal = refused('The home directory is written only with a yes to the skills: pass --global together with --skills.');

test('--global without a yes to the skills creates no file in the home directory', async () => {
  const dir = project();
  const home = tempProject();
  skillInstall({ cwd: dir, home, global: false });
  for (const given of [{ args: ['--yes', '--global'] }, { args: ['--yes'], terminal: false, stdin: '{"global": true}' }] as Given[]) {
    const run = await setup(dir, { ...given, home });
    assert.equal(run.code, 1);
    assert.ok(run.err.includes(globalRefusal), run.err);
    assert.equal(existsSync(join(home, '.claude')), false);
  }
});

test('--global without a yes to the skills creates no file in the project', async () => {
  const dir = project();
  const home = tempProject();
  skillInstall({ cwd: tempProject(), home, global: true });
  writeFileSync(join(home, '.claude', 'skills', 'agent-mut', 'SKILL.md'), 'old');
  const run = await setup(dir, { args: ['--yes', '--global'], home });
  assert.equal(run.code, 1);
  assert.ok(run.err.includes(globalRefusal), run.err);
  // The default is decided from the project's files only.
  assert.equal((await setup(dir, { args: ['--yes'], home })).out, 'Nothing changes.\n');
  assert.equal(existsSync(join(dir, '.claude')), false);
  assert.equal(readFileSync(join(home, '.claude', 'skills', 'agent-mut', 'SKILL.md'), 'utf8'), 'old');
});

test('a successful run with every kind of step applies them in order', async () => {
  const dir = project();
  const skill = join(dir, '.claude', 'skills', 'agent-mut', 'SKILL.md');
  const sent: string[] = [];
  const run = await setup(dir, {
    args: ['--yes', '--flow', 'short', '--columns-off', 'review', '--agents-off', 'planner', '--worker', 'build=session', '--skills'],
    send: async (name, input) => {
      assert.equal(existsSync(skill), false, 'the skills come last');
      sent.push(name);
      return await applyChange({ store: new Store(dir), github: undefined, llm: new FakeLlm(), port: 1 }, name, input);
    },
  });
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(sent, ['flow.use', 'flow.switchColumn', 'agent.switch', 'flow.setWorker']);
  assert.ok(existsSync(skill));
  assert.equal(new Store(dir).activeFlowId(), 'short');
  assert.equal(column(dir, 'review')?.active, false);
  assert.equal(column(dir, 'build')?.worker, 'session');
  assert.equal(new Store(dir).getAgent('planner')?.active, false);
});

test('dependent steps succeed against a started app', async (t) => {
  const dir = project();
  const { store, port } = await start(t, dir);
  assert.equal((await setup(dir, { args: ['--yes', '--columns-off', 'plan'], port })).code, 0);
  assert.equal(store.flow.columns.find((c) => c.id === 'plan')?.active, false);
  const run = await setup(dir, { args: ['--yes', '--columns-on', 'plan', '--worker', 'plan=session'], port });
  assert.equal(run.code, 0, run.err);
  const plan = store.flow.columns.find((c) => c.id === 'plan');
  assert.notEqual(plan?.active, false);
  assert.equal(plan?.worker, 'session');
});

test('a refused run says once that nothing was changed', async () => {
  const dir = project();
  for (const columns of ['backlog', 'backlog,done']) {
    const run = await setup(dir, { args: ['--yes', '--columns-off', columns] });
    assert.equal(run.code, 1);
    assert.equal(run.err.match(/Nothing was changed\./g)?.length, 1, run.err);
  }
});

test('the dry run does not copy the checkouts', async (t) => {
  const dir = project();
  // A file that cannot be read fails a copy that takes it.
  const locked = ['worktrees', 'sessions'].map((folder) => {
    mkdirSync(join(dir, '.agent-mut', folder, 'x'), { recursive: true });
    const path = join(dir, '.agent-mut', folder, 'x', 'locked');
    writeFileSync(path, 'kept', { mode: 0o000 });
    return path;
  });
  t.after(() => locked.forEach((path) => chmodSync(path, 0o600)));
  const run = await setup(dir, { args: ['--yes', '--agents-off', 'planner'] });
  assert.equal(run.code, 0, run.err);
});

const env = { ...process.env, AGENT_MUT_LANGFUSE: 'off' };

const status = (dir: string): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile('node', [bin, 'status', '--port', '1', '--no-github'], { cwd: dir, env }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });

test('status of a new project names setup in its last line, after the board', async () => {
  const printed = await status(tempProject());
  assert.match(printed, /^Backlog/);
  assert.match(printed.trimEnd().split('\n').at(-1)!, /^This project is new to agent-mut: run `agent-mut setup`/);
});

test('status of an existing workspace does not name setup', async () => {
  const dir = tempProject();
  new Store(dir).createSpec({ title: 'Kept' });
  assert.doesNotMatch(await status(dir), /agent-mut setup/);
});

test('the first serve names setup', async (t) => {
  const dir = tempProject();
  const free = createServer();
  await new Promise<void>((resolve) => free.listen(0, '127.0.0.1', resolve));
  const { port } = free.address() as AddressInfo;
  await new Promise<void>((resolve) => free.close(() => resolve()));
  const child = spawn('node', [bin, 'serve', '--port', String(port), '--no-github'], { cwd: dir, env });
  t.after(() => child.kill());
  let printed = '';
  await new Promise<void>((resolve, reject) => {
    child.on('exit', () => reject(new Error(printed)));
    child.stdout.on('data', (chunk) => {
      printed += chunk;
      if (printed.includes('is running at')) resolve();
    });
  });
  assert.match(printed, /^This project is new to agent-mut: run `agent-mut setup`/);
});
