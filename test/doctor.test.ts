import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HELP } from '../src/cli/help.ts';
import {
  checkAssistant,
  checkColumns,
  checkFlow,
  checkGitHub,
  checkHarnesses,
  checkLangfuse,
  checkNodeAndGit,
  checkSandbox,
  checkState,
  checkWorkspace,
  exitCode,
  formatJson,
  formatText,
  repoOfRemote,
  repoOfRemotes,
  runDoctor,
  stateReader,
} from '../src/cli/doctor.ts';
import type { Check, DoctorDeps, StateReader } from '../src/cli/doctor.ts';
import type { Checks, Flow } from '../src/core/flow.ts';
import { Store } from '../src/core/store.ts';
import type { AgentDef, AssistantSetting, Tool } from '../src/core/store.ts';
import { tempProject } from './helpers.ts';

const agent = (name: string, tools: Tool[] = [], harness?: string): AgentDef => ({ name, description: '', instructions: '', tools, harness, dirty: false });
const team = (): AgentDef[] => [agent('builder', ['read', 'edit', 'run', 'publish']), agent('reviewer', ['read', 'review', 'merge'])];
const CHECKS: Checks = { install: [], commands: [['npm', 'test']], timeoutSeconds: 600 };

/** Backlog, one column per agent, Done. */
const flowWith = (agents: AgentDef[], checks?: Checks): Flow => ({
  name: 'Test',
  columns: [{ id: 'backlog', title: 'Backlog' }, ...agents.map((a, i) => ({ id: `c${i}`, title: a.name, agent: a.name })), { id: 'done', title: 'Done', closes: true }],
  ...(checks ? { checks } : {}),
});

/** A store with the read methods doctor uses, and the methods of the real store that save, which record each call. */
function fakeStore(options: { agents?: AgentDef[]; flow?: Flow; assistant?: AssistantSetting; autoSync?: boolean; unshared?: string } = {}) {
  const agents = options.agents ?? team();
  const writes: string[] = [];
  const write = (name: string) => (): void => void writes.push(name);
  return {
    writes,
    flow: options.flow ?? flowWith(agents, CHECKS),
    autoSync: options.autoSync ?? true,
    getAgent: (name: string) => agents.find((a) => a.name === name),
    assistantSetting: (): AssistantSetting => options.assistant ?? {},
    unshared: () => options.unshared ?? '',
    setFlow: write('setFlow'),
    setRepo: write('setRepo'),
    createSpec: write('createSpec'),
    saveSpec: write('saveSpec'),
    saveAgent: write('saveAgent'),
    deleteAgent: write('deleteAgent'),
    saveRun: write('saveRun'),
    addUsage: write('addUsage'),
    setAutoSync: write('setAutoSync'),
    setAssistant: write('setAssistant'),
    log: write('log'),
  };
}

/** The state files as paths relative to `.agent-mut/`; an Error is a file that cannot be read. */
function fakeState(files: Record<string, string | Error>): StateReader {
  return {
    list: (dir) => Object.keys(files).filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)),
    read: (path) => {
      const content = files[path];
      if (content instanceof Error) throw content;
      return content;
    },
  };
}

/** A healthy machine: every check is ok. */
const fakeDeps = (overrides: Partial<DoctorDeps> = {}): DoctorDeps => ({
  store: fakeStore(),
  has: () => true,
  env: {},
  github: { repo: 'owner/project', role: async () => 'admin' },
  state: fakeState({ 'meta.json': '{}', 'activity.jsonl': '{"agent":"x"}\n', 'steps.jsonl': '{"kind":"call"}\n', 'runs/r1.json': '{"id":"r1"}' }),
  platform: 'linux',
  nodeVersion: '22.18.0',
  gitRepo: async () => true,
  fetch: async () => ({ ok: true, status: 200 }),
  workspace: { port: 4747, running: async () => false },
  timeoutMs: 50,
  ...overrides,
});

const LANGFUSE = { LANGFUSE_PUBLIC_KEY: 'pk-lf-public-1234', LANGFUSE_SECRET_KEY: 'sk-lf-secret-5678', LANGFUSE_BASE_URL: 'https://cloud.langfuse.com' };

test('a healthy workspace gives only ok, in the order of the checks, and exit code 0', async () => {
  const checks = await runDoctor(fakeDeps());
  assert.deepEqual(
    checks.map((c) => c.name),
    ['node', 'git', 'github', 'harness claude', 'ask box and chat', 'columns', 'flow', 'checks', 'langfuse', 'workspace', 'state'],
  );
  assert.deepEqual(checks.filter((c) => c.level !== 'ok'), []);
  assert.equal(exitCode(checks), 0);
});

test('text puts the todo on an indented line only when the level is not ok; json is the list; a fail exits 1', () => {
  const checks: Check[] = [
    { name: 'node', level: 'ok', found: 'Node 22.18.0' },
    { name: 'flow', level: 'warn', found: 'reviewer reviews but has no merge: a person must merge', todo: 'Grant merge.' },
  ];
  assert.equal(formatText(checks), 'ok    node: Node 22.18.0\nwarn  flow: reviewer reviews but has no merge: a person must merge\n      Grant merge.\n');
  assert.deepEqual(JSON.parse(formatJson(checks)), checks);
  assert.equal(exitCode(checks), 0);
  assert.equal(exitCode([...checks, { name: 'git', level: 'fail', found: 'no repository', todo: 'Clone it.' }]), 1);
});

test('node and git: an old Node or a project that is no git repository fails', async () => {
  assert.deepEqual((await checkNodeAndGit(fakeDeps({ nodeVersion: '24.1.0' }))).map((c) => c.level), ['ok', 'ok']);
  const bad = await checkNodeAndGit(fakeDeps({ nodeVersion: '22.17.1', gitRepo: async () => false }));
  assert.deepEqual(bad.map((c) => c.level), ['fail', 'fail']);
  assert.ok(bad.every((c) => c.todo));
});

test('github: the role when reachable; fail when gh is missing, signed out or silent; warn when working locally', async () => {
  const ok = await checkGitHub(fakeDeps({ github: { repo: 'owner/project', role: async () => 'member' } }));
  assert.deepEqual([ok.level, ok.found], ['ok', 'owner/project can be reached; your role: member']);

  const noGh = await checkGitHub(fakeDeps({ has: (program) => program !== 'gh' }));
  assert.equal(noGh.level, 'fail');
  assert.match(noGh.found, /`gh` is not installed/);

  const signedOut = await checkGitHub(fakeDeps({ github: { repo: 'owner/project', role: async () => Promise.reject(new Error('run gh auth login')) } }));
  assert.equal(signedOut.level, 'fail');

  let aborted = false;
  const silent = await checkGitHub(
    fakeDeps({ github: { repo: 'owner/project', role: (signal) => new Promise<never>(() => signal.addEventListener('abort', () => (aborted = true))) } }),
  );
  assert.equal(silent.level, 'fail');
  assert.match(silent.found, /no answer within/);
  assert.equal(aborted, true);

  // --no-github or no repository: the client is null, and a missing gh does not matter.
  const local = await checkGitHub(fakeDeps({ github: null, has: (program) => program !== 'gh' }));
  assert.equal(local.level, 'warn');
  assert.match(local.found, /^working locally/);
});

test('harness: the program of each harness on the PATH, the key of the Anthropic API', () => {
  const store = fakeStore({ agents: [agent('writer'), agent('api-agent', [], 'anthropic-api')] });
  const ok = checkHarnesses(fakeDeps({ store, env: { ANTHROPIC_API_KEY: 'sk-ant-secret-value' } }));
  assert.deepEqual(ok.map((c) => [c.name, c.level]), [['harness claude', 'ok'], ['harness anthropic-api', 'ok']]);

  const missing = checkHarnesses(fakeDeps({ store, has: () => false }));
  assert.deepEqual(missing.map((c) => c.level), ['fail', 'fail']);
  assert.match(missing[0]!.found, /`claude` program was not found on the PATH/);
  assert.match(missing[1]!.found, /ANTHROPIC_API_KEY is not set/);
});

test('ask box and chat: a missing provider only warns', () => {
  assert.equal(checkAssistant(fakeDeps()).level, 'ok');
  assert.equal(checkAssistant(fakeDeps({ has: () => false })).level, 'warn');
  const api = checkAssistant(fakeDeps({ store: fakeStore({ assistant: { harness: 'anthropic-api' } }) }));
  assert.equal(api.level, 'warn');
  assert.match(api.found, /ANTHROPIC_API_KEY is not set/);
});

test('columns: a column that names an agent that does not exist fails', () => {
  assert.equal(checkColumns(fakeDeps()).found, '4 columns, 2 with an agent');
  const result = checkColumns(fakeDeps({ store: fakeStore({ flow: flowWith([...team(), agent('ghost')]) }) }));
  assert.equal(result.level, 'fail');
  assert.match(result.found, /ghost names the agent ghost, which does not exist/);
});

test('flow: each gap warns, and a reviewer without merge means a person must merge', () => {
  assert.deepEqual(checkFlow(fakeDeps()).map((c) => c.level), ['ok']);
  const gapsOf = (agents: AgentDef[]): string[] => checkFlow(fakeDeps({ store: fakeStore({ agents }) })).map((c) => `${c.level} ${c.found}`);

  const none = gapsOf([agent('writer')]);
  assert.equal(none.length, 2);
  assert.match(none[0]!, /^warn no agent in a column has change files/);
  assert.match(none[1]!, /^warn no agent in a column has review/);

  const partial = gapsOf([agent('builder', ['read', 'edit']), agent('reviewer', ['read', 'review'])]);
  assert.deepEqual(partial, ['warn builder builds but has no publish: no pull request is opened', 'warn reviewer reviews but has no merge: a person must merge']);
});

test('checks: run without checks warns; checks without the sandbox program of the platform fail', () => {
  assert.equal(checkSandbox(fakeDeps()).level, 'ok');
  assert.equal(checkSandbox(fakeDeps({ store: fakeStore({ flow: flowWith(team()) }) })).level, 'warn');
  assert.equal(checkSandbox(fakeDeps({ has: (program) => program !== 'bwrap' })).level, 'fail');
  assert.equal(checkSandbox(fakeDeps({ platform: 'darwin', has: (program) => program !== 'sandbox-exec' })).level, 'fail');
  assert.equal(checkSandbox(fakeDeps({ platform: 'darwin', has: (program) => program !== 'bwrap' })).level, 'ok');
});

test('langfuse: off without keys, connected when it answers, a warning when it does not', async () => {
  assert.deepEqual(await checkLangfuse(fakeDeps()), { name: 'langfuse', level: 'ok', found: 'off' });
  let asked = '';
  const on = await checkLangfuse(fakeDeps({ env: LANGFUSE, fetch: async (url) => ((asked = url), { ok: true, status: 200 }) }));
  assert.deepEqual([on.level, on.found, asked], ['ok', 'connected to cloud.langfuse.com', 'https://cloud.langfuse.com/api/public/projects']);
  const silent = await checkLangfuse(fakeDeps({ env: LANGFUSE, fetch: () => new Promise<never>(() => {}) }));
  assert.equal(silent.level, 'warn');
  assert.match(silent.found, /no answer within/);
  assert.equal((await checkLangfuse(fakeDeps({ env: LANGFUSE, fetch: async () => ({ ok: false, status: 401 }) }))).level, 'warn');
});

test('workspace: always ok, with the port, automatic sync and the changes not shared', async () => {
  const store = fakeStore({ autoSync: false, unshared: 'spec:s1\nspec:s2' });
  const result = await checkWorkspace(fakeDeps({ store, workspace: { port: 4800, running: async () => true } }));
  assert.deepEqual(result, { name: 'workspace', level: 'ok', found: 'running on port 4800; automatic sync off; 2 changes not shared' });
});

test('state: readable files are ok; an unreadable or broken file fails', () => {
  assert.equal(checkState(fakeDeps()).found, '4 files in .agent-mut/ can be read; the step ledger steps.jsonl included');
  const state = fakeState({ 'meta.json': '{}', 'flow.json': '{not json', 'runs/r1.json': new Error('EACCES: permission denied') });
  const result = checkState(fakeDeps({ state }));
  assert.equal(result.level, 'fail');
  assert.match(result.found, /flow\.json is not valid JSON/);
  assert.match(result.found, /runs\/r1\.json cannot be read: EACCES/);
});

test('state: the step ledger is read; an unreadable one fails, a bad line does not', () => {
  const withLedger = (ledger: string | Error): Check => checkState(fakeDeps({ state: fakeState({ 'meta.json': '{}', 'steps.jsonl': ledger }) }));
  assert.deepEqual(withLedger('{"kind":"call"}\n'), { name: 'state', level: 'ok', found: '2 files in .agent-mut/ can be read; the step ledger steps.jsonl included' });
  // The ledger skips a line it cannot parse and goes on, as the store does with activity.jsonl.
  assert.equal(withLedger('{"kind":"call"}\n{broken\n').level, 'ok');
  const unreadable = withLedger(new Error('EACCES: permission denied'));
  assert.equal(unreadable.level, 'fail');
  assert.match(unreadable.found, /steps\.jsonl cannot be read: EACCES/);
  assert.equal(checkState(fakeDeps({ state: fakeState({ 'meta.json': '{}' }) })).found, '1 file in .agent-mut/ can be read; no step ledger yet');
});

test('the repository of the clone comes from its GitHub remotes, upstream first', () => {
  assert.equal(repoOfRemote('git@github.com:owner/project.git'), 'owner/project');
  assert.equal(repoOfRemote('https://github.com/owner/my.project'), 'owner/my.project');
  assert.equal(repoOfRemote('ssh://git@github.com/owner/project.git'), 'owner/project');
  assert.equal(repoOfRemote('https://gitlab.com/owner/project.git'), undefined);
  const remotes = [
    'origin\tgit@github.com:me/fork.git (fetch)',
    'origin\tgit@github.com:me/fork.git (push)',
    'upstream\thttps://github.com/owner/project.git (fetch)',
    'mirror\thttps://gitlab.com/owner/project.git (fetch)',
  ].join('\n');
  assert.equal(repoOfRemotes(remotes), 'owner/project');
  assert.equal(repoOfRemotes('origin\tgit@github.com:me/fork.git (fetch)\n'), 'me/fork');
  assert.equal(repoOfRemotes('mirror\thttps://gitlab.com/owner/project.git (fetch)\n'), undefined);
  assert.equal(repoOfRemotes(''), undefined);
});

test('no key value appears in the text or the json output', async () => {
  const env = { ...LANGFUSE, ANTHROPIC_API_KEY: 'sk-ant-api-very-secret' };
  // The reads fail with a message that quotes the keys, as a careless error could.
  const leak = new Error(`denied: ${Object.values(env).join(' ')}`);
  const deps = fakeDeps({
    env,
    store: fakeStore({ agents: [agent('api-agent', [], 'anthropic-api')], assistant: { harness: 'anthropic-api' } }),
    github: { repo: 'owner/project', role: async () => Promise.reject(leak) },
    fetch: async () => Promise.reject(leak),
  });
  const checks = await runDoctor(deps);
  for (const output of [formatText(checks), formatJson(checks)]) {
    assert.match(output, /ANTHROPIC_API_KEY is set/);
    for (const value of [env.LANGFUSE_PUBLIC_KEY, env.LANGFUSE_SECRET_KEY, env.ANTHROPIC_API_KEY]) assert.ok(!output.includes(value), value);
  }
});

test('doctor changes nothing: no store method that saves is called, and the files stay as they were', async () => {
  const store = fakeStore();
  await runDoctor(fakeDeps({ store }));
  assert.deepEqual(store.writes, []);

  // A project without a workspace stays without one; the read-only store has the seeded agents in memory.
  const dir = tempProject();
  const fresh = new Store(dir, { readOnly: true });
  const checks = await runDoctor(fakeDeps({ store: fresh, state: stateReader(fresh.dir) }));
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(checks.find((c) => c.name === 'columns')!.level, 'ok');
  assert.equal(checks.find((c) => c.name === 'state')!.found, 'no state yet in .agent-mut/');

  // An existing workspace keeps every file and its content.
  new Store(dir).createSpec({ title: 'Login' });
  const snapshot = (): string[][] =>
    readdirSync(dir, { encoding: 'utf8', recursive: true })
      .sort()
      .map((path) => [path, statSync(join(dir, path)).isFile() ? readFileSync(join(dir, path), 'utf8') : '']);
  const before = snapshot();
  const existing = new Store(dir, { readOnly: true });
  const again = await runDoctor(fakeDeps({ store: existing, state: stateReader(existing.dir) }));
  assert.equal(again.find((c) => c.name === 'state')!.level, 'ok');
  assert.deepEqual(snapshot(), before);
});

test('the help lists doctor and its --json option', () => {
  assert.match(HELP, /agent-mut doctor \[--json\]/);
  assert.match(HELP, /--json\s+doctor:/);
});
