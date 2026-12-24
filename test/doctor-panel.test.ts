import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Surfaces } from '../src/a2ui/surfaces.ts';
import type { Check, DoctorDeps } from '../src/cli/doctor.ts';
import { APP_SURFACE, HEALTH_SURFACE } from '../src/agents/dashboard.ts';
import { HEALTH_CHECKING, HEALTH_NOT_CHECKED, healthLabel, healthSummary, levelCounts, levelTone } from '../src/agents/views/data.ts';
import { healthComponents } from '../src/agents/views/panels.ts';
import { appComponents } from '../src/agents/views/app.ts';
import { runAndReport } from '../src/server.ts';
import { agent, fakeDeps, fakeStore } from './doctor-fakes.ts';
import { tempProject, until, workspace } from './helpers.ts';

const AT = Date.UTC(2026, 0, 1, 14, 3, 12);
const CLOCK = new Date(AT).toLocaleTimeString('en-GB');

/** A workspace whose checks inspect the fakes that `deps` returns, at a fixed time. */
function space(deps: () => DoctorDeps) {
  const ws = workspace();
  ws.dashboard.clock = () => AT;
  ws.runtime.context.doctorDeps = deps;
  return ws;
}

interface Row {
  level: string;
  tone: string;
  name: string;
  found: string;
  todo: string;
}
const healthOf = (surfaces: Surfaces) => (surfaces.data(HEALTH_SURFACE) as { health?: { state: string; summary: string; rows: Row[] } } | undefined)?.health;
const labelOf = (surfaces: Surfaces): unknown => (surfaces.data(APP_SURFACE) as { healthLabel?: unknown }).healthLabel;
const markdownOf = (surfaces: Surfaces, surfaceId: string): string => renderMarkdown(surfacesOf(surfaces.snapshot()).find((view) => view.surfaceId === surfaceId)!).markdown;

const check = (name: string, level: Check['level']): Check => ({ name, level, found: name, ...(level === 'ok' ? {} : { todo: 'fix it' }) });

test('the summary line has the three counts, "1 warning" for one, and the local time; the label counts failures only', () => {
  const checks = [check('a', 'ok'), check('b', 'warn'), check('c', 'fail'), check('d', 'fail')];
  assert.deepEqual(levelCounts(checks), { ok: 1, warn: 1, fail: 2, unknown: 0 });
  assert.equal(healthSummary(checks, AT), `1 ok · 1 warning · 2 failed · checked at ${CLOCK}`);
  assert.equal(healthSummary([check('a', 'ok')], AT), `1 ok · 0 warnings · 0 failed · checked at ${CLOCK}`);
  assert.match(CLOCK, /^\d\d:\d\d:\d\d$/);
  assert.deepEqual([levelTone('ok'), levelTone('warn'), levelTone('fail')], ['ok', 'warn', 'warn']);
  assert.equal(healthLabel(undefined), 'Health');
  assert.equal(healthLabel([check('a', 'ok'), check('b', 'warn')]), 'Health');
  assert.equal(healthLabel(checks), 'Health · 2 failed');
});

test('the Health button sits next to Settings and sends doctor.run; the panel passes validateComponents', () => {
  const { store } = workspace();
  const components = appComponents({ store, admin: false, apiKeySet: false });
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  const button = components.find((c) => c.id === 'health_button')!;
  assert.deepEqual(button.action, { event: { name: 'doctor.run', context: {} } });
  assert.deepEqual(validateComponents(healthComponents(), { requireRoot: true }), []);
});

test('pressing Health opens the panel: one row per check in order, the summary, what to do for a failure, "this workspace", the label', async () => {
  const { act, surfaces } = space(() => fakeDeps({ gitRepo: async () => false }));
  assert.equal(labelOf(surfaces), 'Health');
  await act('doctor.run');
  const health = healthOf(surfaces)!;
  assert.equal(health.state, '');
  assert.equal(health.summary, `13 ok · 0 warnings · 1 failed · checked at ${CLOCK}`);
  assert.deepEqual(
    health.rows.map((r) => r.name),
    ['node', 'git', 'github', 'token', 'harnesses', 'harness claude', 'ask box and chat', 'columns', 'flow', 'checks', 'langfuse', 'workspace', 'state', 'rebuild'],
  );
  const git = health.rows.find((r) => r.name === 'git')!;
  assert.deepEqual([git.level, git.tone], ['fail', 'warn']);
  assert.match(git.todo, /Run agent-mut in a clone/);
  assert.ok(health.rows.filter((r) => r.level === 'ok').every((r) => r.todo === ''));
  const row = health.rows.find((r) => r.name === 'workspace')!;
  assert.equal(row.level, 'ok');
  assert.match(row.found, /^this workspace;/);
  assert.equal(labelOf(surfaces), 'Health · 1 failed');
  const markdown = markdownOf(surfaces, HEALTH_SURFACE);
  assert.match(markdown, /`fail` · \*\*git\*\*/);
  assert.match(markdown, /Run agent-mut in a clone/);
  // The answer of the action is the summary line, which `agent-mut act doctor.run` prints.
  assert.equal((surfaces.data(APP_SURFACE) as { status: string }).status, health.summary);
});

test('agent-mut act doctor.run answers with the summary line; a check without failures and warnings only keep the label "Health"', async () => {
  const { runtime, surfaces } = space(() => fakeDeps({ github: null }));
  const report = await runAndReport(runtime, { name: 'doctor.run', context: {} });
  assert.equal(report.status, `11 ok · 2 warnings · 0 failed · 2 unknown · checked at ${CLOCK}`);
  assert.equal(labelOf(surfaces), 'Health');
});

test('no key value reaches the surface data or the Markdown render', async () => {
  const env = { ANTHROPIC_API_KEY: 'sk-ant-api-very-secret', LANGFUSE_PUBLIC_KEY: 'pk-lf-public-1234', LANGFUSE_SECRET_KEY: 'sk-lf-secret-5678', LANGFUSE_BASE_URL: 'https://cloud.langfuse.com' };
  // The reads fail with a message that quotes the keys, as a careless error could.
  const leak = new Error(`denied: ${Object.values(env).join(' ')}`);
  const { act, surfaces } = space(() =>
    fakeDeps({
      env,
      store: fakeStore({ agents: [agent('api-agent', [], 'anthropic-api')], assistant: { harness: 'anthropic-api' } }),
      github: { repo: 'owner/project', role: async () => Promise.reject(leak) },
      fetch: async () => Promise.reject(leak),
    }),
  );
  await act('doctor.run');
  assert.match(JSON.stringify(surfaces.data(HEALTH_SURFACE)), /ANTHROPIC_API_KEY is set/);
  for (const output of [JSON.stringify(surfaces.data(HEALTH_SURFACE)), JSON.stringify(surfaces.data(APP_SURFACE)), markdownOf(surfaces, HEALTH_SURFACE), markdownOf(surfaces, APP_SURFACE)]) {
    for (const value of [env.ANTHROPIC_API_KEY, env.LANGFUSE_PUBLIC_KEY, env.LANGFUSE_SECRET_KEY]) assert.ok(!output.includes(value), value);
  }
});

test('the text of a check is rendered literally, never as Markdown', async () => {
  const { act, surfaces } = space(() => fakeDeps({ github: { repo: 'owner/*bold*_x_', role: async () => 'admin' } }));
  await act('doctor.run');
  const markdown = markdownOf(surfaces, HEALTH_SURFACE);
  assert.ok(markdown.includes('owner/\\*bold\\*\\_x\\_ can be reached'), markdown);
  assert.ok(!markdown.includes('owner/*bold*'));
  for (const component of healthComponents().filter((c) => c.component === 'Text' && JSON.stringify(c.text).includes('@path'))) assert.equal(component.plain, true, component.id);
});

test('"Checking…" while the checks run; a second request starts no second run; Check again runs them again', async () => {
  let calls = 0;
  let release: (value: boolean) => void = () => {};
  const gate = new Promise<boolean>((resolve) => (release = resolve));
  const { act, surfaces } = space(() =>
    fakeDeps({
      gitRepo: () => {
        calls++;
        return gate;
      },
    }),
  );
  const first = act('doctor.run');
  await until(() => healthOf(surfaces)?.state === HEALTH_CHECKING);
  assert.deepEqual(healthOf(surfaces)!.rows, []);
  assert.match(markdownOf(surfaces, HEALTH_SURFACE), /Checking…/);
  await act('doctor.run');
  assert.equal(calls, 1);
  assert.equal(healthOf(surfaces)!.state, HEALTH_CHECKING);
  release(true);
  await first;
  await until(() => healthOf(surfaces)?.summary !== '');
  assert.equal(calls, 1);
  assert.equal(healthOf(surfaces)!.rows.length, 14);
  await act('doctor.run');
  assert.equal(calls, 2);
});

test('checks that throw leave the panel usable: no "Checking…", and the next request runs', async () => {
  let broken = true;
  const { act, surfaces } = space(() => fakeDeps({ gitRepo: async () => (broken ? Promise.reject(new Error('git broke')) : true) }));
  await act('doctor.run');
  assert.equal(healthOf(surfaces)!.state, HEALTH_NOT_CHECKED);
  assert.match((surfaces.data(APP_SURFACE) as { status: string }).status, /git broke/);
  broken = false;
  await act('doctor.run');
  await until(() => healthOf(surfaces)?.rows.length === 14);
});

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

test('agent-mut render --surface health before any check shows "Not checked yet." and Check again', async () => {
  const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile('node', [bin, 'render', '--surface', 'health', '--port', '1', '--no-github'], { cwd: tempProject(), env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Not checked yet\./);
  assert.match(result.stdout, /\[Check again\]/);
});
