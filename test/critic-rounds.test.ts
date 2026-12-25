import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ServerMessage } from '../src/a2ui/protocol.ts';
import { flowData } from '../src/agents/views/data.ts';
import { Store } from '../src/core/store.ts';
import { tempProject, workspace } from './helpers.ts';

/** A workspace whose flow is saved as the Flow tab's Save button does it: the rows of its data model, and `fromTab`. */
function flowTab() {
  const dir = tempProject();
  const w = workspace({ dir });
  const messages: ServerMessage[] = [];
  w.surfaces.on('message', (m) => messages.push(m));
  const status = () => String(messages.flatMap((m) => ('updateDataModel' in m && m.updateDataModel.path === '/status' ? [m.updateDataModel.value] : [])).at(-1));
  const rows = () => (flowData(w.store) as unknown as { columns: Array<Record<string, unknown>> }).columns;
  /** Saves with `change` applied to the row of Plan. */
  const save = (change: Record<string, unknown> = {}) => w.act('flow.save', { columns: rows().map((row) => (row.id === 'plan' ? { ...row, ...change } : row)), fromTab: true });
  /** The stored column, read back from the flow file. */
  const plan = () => new Store(dir).flow.columns.find((c) => c.id === 'plan')!;
  return { ...w, rows, save, plan, status };
}

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

test('the Flow tab shows the field, off on a column without an agent, and `actions` describes it', async () => {
  const dir = tempProject();
  const tab = await cli(dir, ['render', '--tab', 'flow']);
  assert.match(tab, /\*\*Critic rounds:\*\* _2_ \(disabled\)/);
  assert.match(tab, /\*\*Critic rounds:\*\* _2_(?! \(disabled\))/);
  assert.match(await cli(dir, ['actions', 'flow.save']), /`criticRounds` is the most rounds of its critics: default 2; the Flow tab accepts 0 to 5/);
});

test('the field holds the stored rounds, 0 included, and is empty without any', async () => {
  const t = flowTab();
  const field = () => t.rows().find((row) => row.id === 'plan')!.criticRoundsText;
  assert.equal(field(), '');
  await t.save({ criticRoundsText: '0' });
  assert.equal(field(), '0');
});

test('the Flow tab stores the rounds as a number, and an unrelated save keeps them', async () => {
  const t = flowTab();
  for (const rounds of [0, 3, 5]) {
    await t.save({ criticRoundsText: ` ${rounds} ` });
    assert.equal(t.plan().criticRounds, rounds);
  }
  await t.save({ title: 'Planning' });
  assert.deepEqual([t.plan().title, t.plan().criticRounds], ['Planning', 5]);
});

test('an emptied field removes the stored rounds', async () => {
  const t = flowTab();
  await t.save({ criticRoundsText: '3' });
  await t.save({ criticRoundsText: '' });
  assert.ok(!('criticRounds' in t.plan()));
});

test('a column without an agent stores no rounds, whatever the field holds', async () => {
  const t = flowTab();
  await t.save({ criticRoundsText: '3' });
  await t.save({ agentSel: ['none'], criticRoundsText: 'two' });
  assert.equal(t.plan().agent, undefined);
  assert.ok(!('criticRounds' in t.plan()));
});

test('the Flow tab refuses other values and leaves the flow as it was', async () => {
  const t = flowTab();
  await t.save({ criticRoundsText: '1' });
  const before = t.store.flow;
  for (const text of ['-1', '6', '1.5', 'two']) {
    await t.save({ criticRoundsText: text });
    assert.match(t.status(), /critic rounds of "Plan" must be a whole number from 0 to 5/, text);
    assert.deepEqual(t.store.flow, before, text);
  }
});

test('the command line keeps a number above 5, which the tab refuses until it is corrected', async () => {
  const t = flowTab();
  await t.act('flow.save', { columns: t.rows().map((row) => (row.id === 'plan' ? { ...row, criticRounds: 9 } : row)) });
  assert.equal(t.plan().criticRounds, 9);
  await t.save({ title: 'Planning' });
  assert.match(t.status(), /from 0 to 5/);
  assert.deepEqual([t.plan().title, t.plan().criticRounds], ['Plan', 9]);
  await t.save({ criticRoundsText: '2' });
  assert.equal(t.plan().criticRounds, 2);
});
