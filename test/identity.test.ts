import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { Store } from '../src/core/store.ts';
import { tempProject, workspace } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
    child.stdin?.end('');
  });
}

/** A workspace where `s7` is issue #12 and `s1` is issue #13. */
function numbered() {
  const space = workspace();
  const other = space.store.createSpec({ title: 'Other', issue: 13 });
  for (let n = 2; n <= 6; n++) space.store.createSpec({ title: `Spec ${n}` });
  const { id } = space.store.createSpec({ title: 'Login', body: 'v1', issue: 12 });
  assert.equal(id, 's7');
  const spec = () => space.store.getSpec(id)!;
  const status = () => (space.surfaces.data(APP_SURFACE) as { status: string }).status;
  const editor = () => (space.surfaces.data(EDITOR_SURFACE) as any).spec;
  return { ...space, id, other: other.id, spec, status, editor };
}

test('spec.open with #12, 12 and s7 opens the same spec', async () => {
  for (const id of ['#12', '12', 's7']) {
    const t = numbered();
    await t.act('spec.open', { id });
    assert.equal(t.dashboard.editingSpec, 's7', id);
  }
});

test('the other actions that take a spec id take #N', async () => {
  const t = numbered();
  await t.act('spec.edit', { id: '#12' });
  assert.equal(t.dashboard.editingSpec, t.id);

  await t.act('spec.depToggle', { id: '#12' });
  await t.act('spec.depAdd', { id: '#12', dep: '13' });
  assert.deepEqual(t.editor().depSel, ['#13']);
  await t.act('spec.depFilter', { id: '#12', filter: 'spec' });
  assert.equal(t.editor().depPicker.filter, 'spec');
  await t.act('spec.depRemove', { id: '#12', dep: '#13' });
  assert.deepEqual(t.editor().depSel, []);

  await t.act('spec.save', { id: '#12', title: 'Sign in', dependencies: ['13', 's2'] });
  assert.deepEqual([t.spec().title, t.spec().dependencies], ['Sign in', ['#13', 's2']]);
  await t.act('spec.move', { card: '#12', column: 'build' });
  assert.equal(t.spec().column, 'build');

  t.store.setHumanNeeded(t.id, 'a person is asked');
  await t.act('spec.clear', { id: '#12' });
  assert.equal(t.spec().humanNeeded, undefined);
  t.store.setHumanNeeded(t.id, 'a person is asked');
  await t.act('spec.answer', { id: '#12', answers: { q1: { text: 'go on' } } });
  assert.match(t.spec().body, /## Answers/);

  await t.act('spec.run', { id: '#12' });
  assert.match(t.status(), /has no agent/);
  await t.act('spec.keepMine', { id: '#12' });
  assert.match(t.status(), /"Sign in" has no conflict to resolve/);

  await t.act('spec.archive', { id: '#12' });
  await t.act('spec.archiveConfirm', { id: '#12' });
  assert.equal(t.spec().archived, true);
  await t.act('spec.restore', { id: '#12' });
  assert.equal(t.spec().archived, undefined);
});

test('a number that no spec has is refused with a message that says so', async () => {
  const t = numbered();
  for (const [name, context] of [['spec.open', { id: '#99' }], ['spec.move', { card: '99', column: 'build' }], ['spec.depAdd', { id: '#99', dep: 's1' }]] as const) {
    t.dashboard.status('');
    await t.act(name, context);
    assert.match(t.status(), /There is no spec for issue #99/, name);
  }
  assert.equal(t.dashboard.editingSpec, undefined);
});

test('the command line takes 12, a quoted #12 and sN, and refuses an unknown number', async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login', issue: 12 });
  for (const ref of ['12', '#12', id]) {
    const result = await cli(dir, ['render', '--spec', ref]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`_spec ${id}, read from \\.agent-mut_`));
  }
  const unknown = await cli(dir, ['render', '--spec', '99']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /There is no spec "99"/);
});
