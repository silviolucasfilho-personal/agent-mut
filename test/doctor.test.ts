import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HELP } from '../src/cli/help.ts';
import {
  checkAssistant,
  checkColumns,
  checkFlow,
  checkGitHub,
  checkHarnesses,
  checkInstalled,
  checkLangfuse,
  checkNodeAndGit,
  checkRebuild,
  checkSandbox,
  checkState,
  checkToken,
  checkWorkspace,
  doctor,
  exitCode,
  formatJson,
  formatText,
  repoOfRemote,
  repoOfRemotes,
  runDoctor,
  stateReader,
} from '../src/cli/doctor.ts';
import type { Check } from '../src/cli/doctor.ts';
import { Store } from '../src/core/store.ts';
import type { AgentDef, RunRecord } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { AGENT_MARKER } from '../src/github/agent-issue.ts';
import { jsonBlock, syncAll } from '../src/github/sync.ts';
import { unsharedState } from '../src/github/unshared.ts';
import { agent, fakeDeps, fakeState, fakeStore, flowWith, team } from './doctor-fakes.ts';
import { FakeGitHub, tempProject } from './helpers.ts';
import { writeStoredCustomization } from './owner-files.ts';

const LANGFUSE = { LANGFUSE_PUBLIC_KEY: 'pk-lf-public-1234', LANGFUSE_SECRET_KEY: 'sk-lf-secret-5678', LANGFUSE_BASE_URL: 'https://cloud.langfuse.com' };

test('a healthy workspace gives only ok, in the order of the checks, and exit code 0', async () => {
  const checks = await runDoctor(fakeDeps());
  assert.deepEqual(
    checks.map((c) => c.name),
    ['node', 'git', 'github', 'token', 'harnesses', 'harness claude', 'ask box and chat', 'columns', 'flow', 'checks', 'langfuse', 'workspace', 'state', 'rebuild'],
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

test('harness: a missing one only warns while every agent that lists it has another that can be used', () => {
  const writer: AgentDef = { ...agent('writer'), fallbacks: ['agy'] };
  const levels = (agents: AgentDef[]) => checkHarnesses(fakeDeps({ store: fakeStore({ agents }), has: (program) => program === 'agy' })).map((c) => [c.name, c.level]);
  assert.deepEqual(levels([writer]), [['harness claude', 'warn'], ['harness agy', 'ok']]);
  assert.deepEqual(levels([writer, agent('solo')]), [['harness claude', 'fail'], ['harness agy', 'ok']]);
});

test('harness: the missing harness of an external agent is not reported', () => {
  const store = fakeStore({ agents: [agent('writer'), { ...agent('outside', [], 'codex'), external: true }] });
  const checks = checkHarnesses(fakeDeps({ store, has: (program) => program === 'claude' }));
  assert.deepEqual(checks.map((c) => [c.name, c.level]), [['harness claude', 'ok']]);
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

test('workspace: inside the workspace it says "this workspace" and never asks the port', async () => {
  let asked = false;
  const workspace = { port: 4800, running: async () => ((asked = true), false) };
  const result = await checkWorkspace(fakeDeps({ workspace, insideWorkspace: true }));
  assert.deepEqual(result, { name: 'workspace', level: 'ok', found: 'this workspace; automatic sync on; 0 changes not shared' });
  assert.equal(asked, false);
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

test('token: the scopes; unknown when GitHub does not name them or there is no repository, never an empty list', async () => {
  const of = async (tokenScopes: () => Promise<string[] | undefined>): Promise<Check> =>
    (await checkToken(fakeDeps({ github: { repo: 'owner/project', role: async () => 'admin', tokenScopes } })))[0]!;
  assert.deepEqual([(await of(async () => ['repo', 'project'])).found, (await of(async () => [])).level], ['token scopes: repo, project', 'warn']);
  assert.equal((await of(async () => undefined)).level, 'unknown');
  assert.equal((await checkToken(fakeDeps({ github: null })))[0]!.level, 'unknown');
});

test('harnesses: every supported one is named as installed or not found', () => {
  const found = checkInstalled(fakeDeps({ has: (program) => program === 'codex' })).found;
  assert.match(found, /^installed: Codex CLI; not found: Claude Code, Pi, Anthropic API, /);
});

test('one item that fails is unknown with its reason, the others are reported, and no GitHub token is printed', async () => {
  const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const checks = await runDoctor(
    fakeDeps({
      github: { repo: 'owner/project', role: async () => 'admin', tokenScopes: async () => Promise.reject(new Error(`bad credentials ${token}`)) },
      unshared: () => {
        throw new Error('disk broke');
      },
    }),
  );
  const of = (name: string): Check => checks.find((c) => c.name === name)!;
  assert.deepEqual([of('token').level, of('token').found], ['unknown', 'bad credentials [hidden]']);
  assert.deepEqual([of('rebuild').level, of('rebuild').found], ['unknown', 'disk broke']);
  assert.equal(of('columns').level, 'ok');
  assert.ok(!formatText(checks).includes(token) && !formatJson(checks).includes(token));
  assert.equal(exitCode(checks), 0);
});

/** A workspace that has synced once with a fake GitHub, and the rebuild check of it as it is on disk. */
async function synced() {
  const github = new FakeGitHub();
  const dir = tempProject();
  const store = new Store(dir);
  await syncAll(store, github);
  const rebuild = (): Check => {
    const read = new Store(dir, { readOnly: true });
    return checkRebuild(fakeDeps({ unshared: (repo) => unsharedState(read, repo), state: stateReader(read.dir) }))[0]!;
  };
  return { github, store, dir, rebuild };
}

test('rebuild: a new and a synced workspace are clean; an edit and a step of no issue are listed, views are not', async () => {
  const fresh = new Store(tempProject(), { readOnly: true });
  assert.deepEqual(unsharedState(fresh, 'owner/project').filter((kind) => kind.items.length > 0 || kind.problem), []);

  const { store, rebuild } = await synced();
  assert.equal(rebuild().level, 'ok');

  // Saved screens and customizations are not synced, so they are no warning.
  new ViewStore(viewsDir(store.dir)).save({ name: 'Table', source: 'chat', components: [{ id: 'root', component: 'Text', text: '1' }] });
  writeStoredCustomization(store.dir);
  assert.equal(rebuild().level, 'ok');

  store.createSpec({ title: 'Login' });
  // `rebuild --push-history` posts neither of these two.
  store.addUsage('s99', { modelRuns: 1 });
  const result = rebuild();
  assert.equal(result.level, 'warn');
  assert.match(result.found, /cannot be fully rebuilt/);
  assert.match(result.found, /specs: s1 "Login"/);
  assert.doesNotMatch(result.found, /view|screen/);
  assert.match(result.found, /steps: 1 record with no issue to go on/);
});

test('rebuild: what cannot be read makes the answer unknown, never fully rebuildable', async () => {
  const { dir, rebuild } = await synced();
  mkdirSync(join(dir, '.agent-mut', 'bus'), { recursive: true });
  writeFileSync(join(dir, '.agent-mut', 'bus', 'end-1.json'), '{broken');
  const result = rebuild();
  assert.equal(result.level, 'unknown');
  assert.match(result.found, /claims cannot be checked/);
});

test('rebuild: the check writes nothing, here or on GitHub', async () => {
  const { github, store, dir, rebuild } = await synced();
  store.createSpec({ title: 'Login' });
  const snapshot = (): string =>
    JSON.stringify([
      github.issues,
      github.comments,
      [...github.labels],
      readdirSync(dir, { encoding: 'utf8', recursive: true })
        .sort()
        .map((path) => [path, statSync(join(dir, path)).isFile() ? readFileSync(join(dir, path), 'utf8') : '']),
    ]);
  const before = snapshot();
  rebuild();
  assert.equal(snapshot(), before);
});

/** What the rebuild check finds of one kind of state. */
const only = (store: Store, kind: string): string[] => unsharedState(store, 'owner/project').find((one) => one.kind === kind)!.items;
const writer: AgentDef = { name: 'writer', description: 'Writes.', instructions: 'Write.', tools: [], dirty: true };
const LATER = 'posted only by `agent-mut rebuild --push-history`';

test('rebuild: the flow is listed when edited, or changed and never shared', async () => {
  const fresh = new Store(tempProject());
  assert.deepEqual(only(fresh, 'flow'), []);
  fresh.setFlow({ ...fresh.flow, name: 'Mine' }, { dirty: false });
  assert.deepEqual(only(fresh, 'flow'), ['the flow']);

  const { store } = await synced();
  assert.deepEqual(only(store, 'flow'), []);
  store.setFlow({ ...store.flow, name: 'Mine' }, { dirty: true });
  assert.deepEqual(only(store, 'flow'), ['the flow']);
});

test('rebuild: agents never shared, edited, refused or pending deletion are listed; untouched seed agents are not', async () => {
  const fresh = new Store(tempProject());
  assert.deepEqual(only(fresh, 'agents'), []);
  fresh.saveAgent({ ...writer, dirty: false });
  assert.deepEqual(only(fresh, 'agents'), ['writer']);

  const { github, store } = await synced();
  store.saveAgent(writer);
  store.saveAgent({ ...writer, name: 'refused' });
  store.saveAgent({ ...writer, name: 'gone' });
  await syncAll(store, github);
  assert.deepEqual(only(store, 'agents'), []);
  const gone = store.getAgent('gone')!.issue;
  store.saveAgent({ ...store.getAgent('writer')!, dirty: true });
  store.setRefusedAgent('refused', 'stamp');
  store.deleteAgent('gone');
  assert.deepEqual(only(store, 'agents').sort(), ['refused', `the deletion of the agent in #${gone}`, 'writer']);
});

test('rebuild: an agent issue that was refused and then corrected on GitHub is no longer listed after a sync', async () => {
  const { github, store } = await synced();
  store.saveAgent(writer);
  await syncAll(store, github);
  const { number, body } = github.issues.find((issue) => issue.title === 'agent: writer')!;
  await github.editIssue(number, { body: `## Instructions\n\nWrite.\n\n${AGENT_MARKER}\n${jsonBlock({ id: 'writer', tools: ['shell'] })}` });
  await syncAll(store, github);
  assert.deepEqual(only(store, 'agents'), ['writer']);
  // Back to what the agent says here: nothing is pulled or saved, and the refusal is over.
  await github.editIssue(number, { body });
  await syncAll(store, github);
  assert.deepEqual(only(store, 'agents'), []);
});

test('rebuild: a spec whose block is damaged on GitHub is listed', async () => {
  const { github, store } = await synced();
  const { id } = store.createSpec({ title: 'Login' });
  await syncAll(store, github);
  const issue = store.getSpec(id)!.issue!;
  await github.editIssue(issue, { body: 'text\n\n<!-- agent-mut:spec\n{"version":9}\n-->' });
  await syncAll(store, github);
  assert.deepEqual(only(store, 'specs'), [`#${issue} "Login" (damaged block: Keep mine replaces it)`]);
});

test('rebuild: pending and old runs are listed, a run restored from GitHub is not', async () => {
  const { github, store } = await synced();
  const at = new Date(Date.now() - 60_000).toISOString();
  const run: RunRecord = { id: 'r1', status: 'finished', startedAt: at, endedAt: at, limits: { maxSpecs: 1, maxRounds: 1, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 1, seconds: 5 } };
  store.saveRun({ ...run, outbox: true, host: 'host', pid: 1 });
  assert.deepEqual(only(store, 'runs'), ['r1']);
  await syncAll(store, github);

  const restored = new Store(tempProject());
  await syncAll(restored, github);
  assert.deepEqual([restored.runs().map((r) => r.id), only(restored, 'runs')], [['r1'], []]);

  store.saveRun({ ...run, id: 'r2' });
  assert.deepEqual(only(store, 'runs'), [`r2 (${LATER})`]);
});

test('rebuild: saved ends of claims, leases and task claims of this repository are listed', () => {
  const store = new Store(tempProject());
  mkdirSync(join(store.dir, 'bus'), { recursive: true });
  const save = (n: number, type: string, repo = 'owner/project'): void => writeFileSync(join(store.dir, 'bus', `end-${n}.json`), JSON.stringify({ repo, issue: n, marker: { type } }));
  save(1, 'claim');
  save(2, 'lease');
  save(3, 'task');
  save(4, 'claim', 'other/project');
  assert.deepEqual(
    ['claims', 'leases', 'tasks'].map((kind) => only(store, kind)),
    [['the end of a claim on #1'], ['the end of a lease on #2'], ['the end of a task claim on #3']],
  );
});

test('rebuild: step records are listed, the old ones as posted only by --push-history', () => {
  const store = new Store(tempProject());
  const at = '2025-01-01T00:00:00.000Z';
  const step = { kind: 'step', time: at, ended: at, seconds: 1, spec: 's1', issue: 1, title: 'Old', column: 'plan', agent: 'planner', harness: 'claude', attempt: 1, outcome: 'done', modelCalls: 1 } as const;
  store.appendStep(step);
  store.appendStep({ ...step, id: 'waiting', outbox: true });
  assert.deepEqual(only(store, 'steps'), ['1 record posted at the next sync', `1 old record ${LATER}`]);
});

test('a store that cannot be loaded: what needs no store is still reported, the rest is unknown with the reason', async () => {
  const dir = tempProject();
  // A directory where an agent's file should be cannot be read.
  mkdirSync(join(dir, '.agent-mut', 'agents', 'broken.md'), { recursive: true });
  const { has, env, github, gitRepo, fetch, workspace } = fakeDeps({ github: { repo: 'owner/project', role: async () => 'admin', tokenScopes: async () => ['repo'], project: async () => ({}) } });
  let output = '';
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((...args: unknown[]) => {
    const [chunk] = args;
    if (typeof chunk === 'string' && chunk.startsWith('[\n')) return (output = chunk).length > 0;
    return Reflect.apply(write, process.stdout, args) as boolean;
  }) as typeof process.stdout.write;
  let code: number;
  try {
    code = await doctor({ cwd: dir, port: 4747, noGithub: true, json: true }, { has, env, github, gitRepo, fetch, workspace, mcp: { cwd: dir, home: tempProject() } });
  } finally {
    process.stdout.write = write;
  }
  const checks = JSON.parse(output) as Check[];
  const levels = (level: string): string[] => checks.filter((c) => c.level === level).map((c) => c.name);
  assert.equal(code, 1);
  assert.deepEqual(levels('fail'), ['state']);
  assert.deepEqual(levels('unknown'), ['project', 'harness', 'ask box and chat', 'columns', 'flow', 'checks', 'workspace', 'rebuild']);
  for (const name of ['github', 'token', 'harnesses']) assert.ok(levels('ok').includes(name), name);
  assert.ok(checks.some((c) => c.name.startsWith('mcp ') && c.level === 'ok'));
  assert.ok(checks.filter((c) => c.level === 'unknown').every((c) => /\.agent-mut\/ cannot be read: EISDIR/.test(c.found)));
});

test('the help lists doctor and its --json option', () => {
  assert.match(HELP, /agent-mut doctor \[--json\]/);
  assert.match(HELP, /--json\s+doctor:/);
});
