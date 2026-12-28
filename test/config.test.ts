import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { JsonObject } from '../src/a2ui/protocol.ts';
import { ACTIONS, actionNames } from '../src/agents/action-registry.ts';
import { activityLines, parseActivity } from '../src/core/activity.ts';
import { missingItem } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import { applyChange, dryRun } from '../src/cli/change.ts';
import { configOf, describeDifferences, diffConfig, diffLines, lookup, plan } from '../src/cli/config.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm, tempProject } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));

function cli(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

/** Every file under `.agent-mut` with its content, to compare before and after. */
function snapshot(project: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.set(path, readFileSync(path, 'utf8'));
    }
  };
  walk(join(project, '.agent-mut'));
  return files;
}

test('config get holds no secret value, only whether each is set', () => {
  const store = new Store(tempProject());
  store.saveAgent({ name: 'leaky', description: 'd', instructions: 'Use sk-ant-very-secret-value for it.', tools: [], dirty: false });
  const env = { ANTHROPIC_API_KEY: 'sk-ant-very-secret-value', LANGFUSE_SECRET_KEY: 'sk-lf-another-secret', MY_SERVICE_TOKEN: 'tok-123456789' };
  const printed = JSON.stringify(configOf(store, env));
  for (const secret of Object.values(env)) assert.ok(!printed.includes(secret), `${secret} was printed`);
  const secrets = (configOf(store, env).settings as { secrets: Record<string, { set: boolean }> }).secrets;
  assert.deepEqual(secrets.ANTHROPIC_API_KEY, { set: true });
  assert.deepEqual(secrets.LANGFUSE_PUBLIC_KEY, { set: false });
  // A field named like a secret is flagged, not printed.
  const hidden = JSON.stringify(configOf(store, {}));
  assert.ok(hidden.includes('"set":false'));
});

test('config get holds the flow, rules, budgets, checks, agents, settings and views', () => {
  const config = configOf(new Store(tempProject()), {});
  for (const part of ['flow', 'rules', 'budgets', 'checks', 'guardrails', 'agents', 'settings', 'views']) assert.ok(part in config, part);
  assert.deepEqual(Object.keys(config.agents as object).includes('planner'), true);
});

test('config get says which agent is external', () => {
  const store = new Store(tempProject());
  store.saveAgent({ name: 'outside', description: 'd', instructions: 'i', tools: [], external: true, dirty: false });
  const config = configOf(store, {});
  assert.deepEqual(lookup(config, 'agents.outside.external'), { found: true, value: true });
  assert.equal(lookup(config, 'agents.planner.external').found, false);
});

test('a path finds one part, and an unknown path says what there is', () => {
  const config = configOf(new Store(tempProject()), {});
  const found = lookup(config, 'budgets.spec.modelRuns');
  assert.deepEqual(found, { found: true, value: 20 });
  assert.deepEqual(lookup(config, 'flow.columns[0].id'), { found: true, value: 'backlog' });
  const unknown = lookup(config, 'budgets.sepc');
  assert.equal(unknown.found, false);
  assert.match((unknown as { error: string }).error, /There is no "sepc" in budgets\. It has: spec, run\./);
  assert.equal(lookup(config, undefined).found, true);
});

test('an invalid change is refused with the expected shape, and a part that cannot be set is named', () => {
  const refused = plan('budgets', { spec: { modelRuns: 0 } });
  assert.ok('refusal' in refused);
  assert.match(refused.refusal, /field spec\.modelRuns: got 0/);
  assert.match(refused.refusal, /Expected a value like: /);
  const unknownPart = plan('colours', {});
  assert.ok('refusal' in unknownPart);
  assert.match(unknownPart.refusal, /It changes: flow\.columns, rules, budgets/);
  const ok = plan('agents.a11y', { instructions: 'Check it.' });
  assert.ok('plan' in ok);
  assert.equal(ok.plan.name, 'agent.save');
  assert.equal(ok.plan.input.name, 'a11y');
});

test('the differences are told in words and as a diff', () => {
  const differences = diffConfig({ budgets: { spec: { modelRuns: 20 } }, a: [1] }, { budgets: { spec: { modelRuns: 30 } }, a: [1, 2] });
  assert.deepEqual(describeDifferences(differences), ['changes budgets.spec.modelRuns from 20 to 30', 'adds a[1]: 2']);
  assert.deepEqual(diffLines(differences), ['- budgets.spec.modelRuns: 20', '+ budgets.spec.modelRuns: 30', '+ a[1]: 2']);
});

test('config get prints the configuration, a part, and refuses an unknown path', async () => {
  const dir = tempProject();
  const all = await cli(dir, ['config', 'get']);
  assert.equal(all.code, 0, all.stderr);
  assert.ok('budgets' in (JSON.parse(all.stdout) as object));
  const part = await cli(dir, ['config', 'get', 'budgets.spec']);
  assert.deepEqual(JSON.parse(part.stdout), { modelRuns: 20, minutes: 60, attempts: 3 });
  const unknown = await cli(dir, ['config', 'get', 'nothing.here']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /There is no "nothing" in the configuration\. It has: flow, rules/);
});

test('config set changes a part with the workspace stopped and notes "from the command line"', async () => {
  const dir = tempProject();
  const done = await cli(dir, ['config', 'set', 'budgets', '{"spec":{"modelRuns":30}}']);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /through the files/);
  const read = await cli(dir, ['config', 'get', 'budgets.spec.modelRuns']);
  assert.equal(read.stdout.trim(), '30');
  const log = await cli(dir, ['activity', '--grep', 'changed the budgets']);
  assert.match(log.stdout, /changed the budgets.* · from the command line/);
  assert.match((await cli(dir, ['activity', '--grep', 'changed the budgets', '--json'])).stdout, /"origin":"cli"/);
});

test('an invalid config set is refused and changes no file', async () => {
  const dir = tempProject();
  await cli(dir, ['config', 'get']);
  const before = snapshot(dir);
  const refused = await cli(dir, ['config', 'set', 'budgets', '{"spec":{"modelRuns":0}}']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /field spec\.modelRuns: got 0; expected a whole number/);
  assert.match(refused.stderr, /Expected a value like/);
  const notJson = await cli(dir, ['config', 'set', 'budgets', '{nope']);
  assert.equal(notJson.code, 1);
  assert.deepEqual(snapshot(dir), before);
});

test('--dry-run says what would change, in words and as a diff, and leaves every file as it was', async () => {
  const dir = tempProject();
  await cli(dir, ['config', 'get']);
  const before = snapshot(dir);
  const tried = await cli(dir, ['config', 'set', 'budgets', '{"spec":{"modelRuns":30}}', '--dry-run']);
  assert.equal(tried.code, 0, tried.stderr);
  assert.match(tried.stdout, /changes budgets\.spec\.modelRuns from 20 to 30/);
  assert.match(tried.stdout, /^- budgets\.spec\.modelRuns: 20$/m);
  assert.match(tried.stdout, /^\+ budgets\.spec\.modelRuns: 30$/m);
  const viaAct = await cli(dir, ['act', 'flow.add', JSON.stringify(ACTIONS['flow.add']!.example), '--dry-run']);
  assert.equal(viaAct.code, 0, viaAct.stderr);
  assert.match(viaAct.stdout, /Nothing was changed/);
  // `{"@path": …}` is filled in for a dry run as for the real action, with the workspace stopped.
  const viaPath = await cli(dir, ['act', 'flow.add', '{"title":"QA","columns":{"@path":"/flow/columns"}}', '--dry-run']);
  assert.equal(viaPath.code, 0, viaPath.stdout + viaPath.stderr);
  assert.match(viaPath.stdout, /adds flow\.columns\[\d+\]/);
  assert.match(viaPath.stdout, /"title":"QA"/);
  const refused = await cli(dir, ['config', 'set', 'budgets', '{"spec":{"modelRuns":0}}', '--dry-run']);
  assert.equal(refused.code, 1);
  assert.deepEqual(snapshot(dir), before);
});

test('every example of `agent-mut actions` is accepted with --dry-run and changes nothing', async () => {
  const dir = tempProject();
  // The agent that the examples of `agent.save` and `agent.delete` name: deleting one that is not there is a failure.
  mkdirSync(join(dir, '.agent-mut', 'agents'), { recursive: true });
  writeFileSync(join(dir, '.agent-mut', 'agents', 'a11y-checker.md'), '---\ndescription: "Checks the accessibility of a spec."\nrole: "critic"\ntools: ["read"]\n---\nRead the spec and list the accessibility risks.\n');
  const store = new Store(dir);
  const before = snapshot(dir);
  for (const name of actionNames()) {
    const outcome = await dryRun({ store, github: undefined, llm: new FakeLlm() }, name, ACTIONS[name]!.example);
    assert.equal(outcome.code, 0, `${name}: ${outcome.text}`);
    assert.match(outcome.text, /Nothing was changed\./, name);
  }
  assert.deepEqual(snapshot(dir), before);
  assert.equal(store.activity().length, 0);
});

test('a dry run that the checks refuse says why and changes nothing', async () => {
  const store = new Store(tempProject());
  const before = snapshot(store.projectDir);
  const refused = await dryRun({ store, github: undefined, llm: new FakeLlm() }, 'flow.save', { columns: [{ title: 'A', agentSel: ['no-such-agent'] }] });
  assert.equal(refused.code, 1);
  assert.match(refused.text, /The agent "no-such-agent" was not found\./);
  assert.deepEqual(snapshot(store.projectDir), before);
});

test('a dry run of screens.apply with no preview to save reports the failure', async () => {
  const store = new Store(tempProject());
  const before = snapshot(store.projectDir);
  const outcome = await dryRun({ store, github: undefined, llm: new FakeLlm() }, 'screens.apply', { screen: 'board' });
  assert.deepEqual(outcome, { code: 1, text: `${missingItem({ outcome: 'nothing' }, 'preview').text}\nNothing was changed.` });
  assert.deepEqual(snapshot(store.projectDir), before);
});

test('through a running workspace the change is saved by it, browsers are told, and the origin is noted', async () => {
  const store = new Store(tempProject());
  const app = createApp({ store, llm: new FakeLlm(), github: undefined });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = (app.server.address() as AddressInfo).port;
  const changes: string[] = [];
  store.on('change', (kind: string) => changes.push(kind));
  try {
    const planned = plan('budgets', { spec: { modelRuns: 30 } });
    if (!('plan' in planned)) throw new Error(planned.refusal);
    const outcome = await applyChange({ store, github: undefined, llm: new FakeLlm(), port }, planned.plan.name, planned.plan.input as JsonObject);
    assert.equal(outcome.code, 0, outcome.text);
    assert.equal(outcome.route, 'the running workspace');
    assert.equal(store.flow.budgets?.spec.modelRuns, 30);
    assert.ok(changes.includes('flow'), 'the open browsers are told');
    assert.equal(store.activity().find((entry) => /changed the budgets/.test(entry.message))?.origin, 'cli');
  } finally {
    app.server.closeAllConnections();
    app.server.close();
  }
});

test('a line of the Activity log from the command line says so, and one from the web app does not', () => {
  const stored = [
    JSON.stringify({ time: '2026-01-01T00:00:00.000Z', agent: 'flow', message: 'changed the flow rules', origin: 'cli' }),
    JSON.stringify({ time: '2026-01-01T00:00:01.000Z', agent: 'flow', message: 'saved the flow' }),
  ].join('\n');
  const lines = activityLines(parseActivity(stored), { limit: 10, json: false });
  assert.match(lines[1]!, /changed the flow rules · from the command line$/);
  assert.doesNotMatch(lines[0]!, /command line/);
});

/** The acceptance list of the harness spec: each step as the command a harness would send, and where `config get` shows it. */
const HIDE_AND_FILTER = {
  screen: 'board',
  changes: [
    { op: 'hide', target: 'iteration_row' },
    { op: 'data', target: 'board_column_backlog', prop: 'children', view: { filter: { field: 'title', op: 'contains', value: 'flag' } } },
  ],
};

test('the acceptance list runs from a shell with the workspace stopped and no model key; with --dry-run it changes nothing', async () => {
  const dir = tempProject();
  const get = async (path: string): Promise<unknown> => {
    const out = await cli(dir, ['config', 'get', path]);
    assert.equal(out.code, 0, `${path}: ${out.stderr}`);
    return JSON.parse(out.stdout);
  };
  /** Runs the command with --dry-run (no file may change), then for real (it must succeed). */
  const step = async (args: string[]): Promise<string> => {
    const before = snapshot(dir);
    const tried = await cli(dir, [...args, '--dry-run']);
    assert.equal(tried.code, 0, `${args.join(' ')} --dry-run: ${tried.stdout}${tried.stderr}`);
    assert.match(tried.stdout, /Nothing was changed/);
    assert.deepEqual(snapshot(dir), before, `${args.join(' ')} --dry-run changed a file`);
    const done = await cli(dir, args);
    assert.equal(done.code, 0, `${args.join(' ')}: ${done.stdout}${done.stderr}`);
    return tried.stdout;
  };
  await cli(dir, ['config', 'get']);

  // An agent with tools, harness and model.
  await step(['act', 'agent.save', JSON.stringify({ name: 'qa-checker', description: 'Checks quality.', instructions: 'Read and report.', tools: ['read'], harness: 'claude', model: 'sonnet' })]);
  // A column, then the agent and a WIP limit on it.
  await step(['act', 'flow.add', '{"title":"QA","columns":{"@path":"/flow/columns"}}']);
  const rows = JSON.parse((await cli(dir, ['render', '--data', '/flow/columns'])).stdout) as Array<Record<string, unknown>>;
  const columns = rows.map((row) => (row.id === 'qa' ? { ...row, agentSel: ['qa-checker'], wip: '2' } : row));
  await step(['act', 'flow.save', JSON.stringify({ columns })]);
  // A budget, a check command, an allowed-moves rule, the Done-column filter.
  const budget = await step(['config', 'set', 'budgets', '{"spec":{"modelRuns":31}}']);
  assert.match(budget, /changes budgets\.spec\.modelRuns from 20 to 31/);
  await step(['act', 'checks.save', '{"commands":"npx tsc --noEmit","timeoutSeconds":300}']);
  await step(['act', 'rules.save', '{"rules":{"allowedMoves":{"backlog":["spec"]},"requiredConditions":{}}}']);
  await step(['act', 'spec.doneFilter', '{"mode":"7days"}']);
  // A customization written directly: it hides a component and filters a list. The dry run says what it would add.
  const planned = await step(['act', 'screens.apply', JSON.stringify(HIDE_AND_FILTER)]);
  assert.match(planned, /adds views\.customizations\.board/);
  assert.match(planned, /"op":"hide","target":"iteration_row"/);

  // Everything is in `config get`, and no model was called (there is no key, and nothing is in the ledger).
  const qa = ((await get('flow.columns')) as Array<Record<string, unknown>>).find((column) => column.id === 'qa')!;
  assert.deepEqual([qa.title, qa.agent, qa.wip], ['QA', 'qa-checker', 2]);
  const agent = (await get('agents.qa-checker')) as Record<string, unknown>;
  // The default harness (claude) is not written to the agent's file, so `config get` leaves it out.
  assert.deepEqual([agent.tools, agent.harness ?? 'claude', agent.model], [['read'], 'claude', 'sonnet']);
  assert.equal(((await get('budgets')) as { spec: { modelRuns: number } }).spec.modelRuns, 31);
  assert.deepEqual(await get('checks'), { install: [], commands: [['npx', 'tsc', '--noEmit']], timeoutSeconds: 300 });
  assert.deepEqual(((await get('rules')) as { allowedMoves: unknown }).allowedMoves, { backlog: ['spec'] });
  // What the dry run planned is what was saved.
  assert.deepEqual(await get('views.customizations'), { board: HIDE_AND_FILTER.changes });
  assert.deepEqual(new Store(dir).steps(), []);
  // `render` shows the default Board, with its iteration row, and leaves the customization's file as it is.
  const saved = join(dir, '.agent-mut', 'views', 'custom', 'board.json');
  const kept = readFileSync(saved, 'utf8');
  const board = (await cli(dir, ['render', '--tab', 'board'])).stdout;
  assert.doesNotMatch(board, /_Customized_/);
  assert.match(board, /Start iteration/);
  assert.equal(readFileSync(saved, 'utf8'), kept);

  // Reset: the dry run says what it removes, and the reset removes it.
  const reset = await step(['act', 'screens.reset', '{"screen":"board","confirm":true}']);
  assert.match(reset, /removes views\.customizations\.board/);
  assert.deepEqual(await get('views.customizations'), {});
  assert.match((await cli(dir, ['render', '--tab', 'board'])).stdout, /Start iteration/);

  // Every change is in the Activity log with its origin.
  const log = (await cli(dir, ['activity', '-n', '30'])).stdout;
  for (const line of [/saved the agent|agent "qa-checker"/, /added the column "QA"/, /changed the budgets/, /changed the checks/, /changed the flow rules/, /customiz/i, /reset the customization/]) {
    assert.match(log, new RegExp(`${line.source}.*from the command line`, line.flags), log);
  }
});

test('a customization written directly is checked like a model-written one, and a wrong shape names the field', async () => {
  const dir = tempProject();
  await cli(dir, ['config', 'get']);
  const before = snapshot(dir);
  const apply = (input: unknown, ...flags: string[]) => cli(dir, ['act', 'screens.apply', JSON.stringify(input), ...flags]);
  // The shape: the registry names the field and what was expected.
  const asText = await apply({ screen: 'board', changes: 'hide the iteration row' });
  assert.equal(asText.code, 1);
  assert.match(asText.stderr, /^The request was refused\. The input of screens\.apply is not accepted: field changes: got "hide the iteration row"; expected a list/);
  const noOp = await apply({ screen: 'board', changes: [{ target: 'iteration_row' }] });
  assert.equal(noOp.code, 1);
  assert.match(noOp.stderr, /field changes\[0\]\.op: missing/);
  // The checks of a model-written customization, with and without --dry-run.
  for (const flags of [[], ['--dry-run']]) {
    const empty = await apply({ screen: 'board', changes: [] }, ...flags);
    assert.equal(empty.code, 1);
    assert.match(empty.stdout + empty.stderr, /no change could be worked out/);
    const nowhere = await apply({ screen: 'board', changes: [{ op: 'hide', target: 'no_such_thing' }] }, ...flags);
    assert.equal(nowhere.code, 1);
    assert.match(nowhere.stdout + nowhere.stderr, /A part that the request names is not on this screen/);
    const badFilter = await apply({ screen: 'board', changes: [{ op: 'data', target: 'board_column_backlog', prop: 'children', view: { filter: [{ field: 'title' }] } }] }, ...flags);
    assert.equal(badFilter.code, 1);
    assert.match(badFilter.stdout + badFilter.stderr, /a filter must be an object/);
  }
  // No refused attempt wrote a customization.
  assert.deepEqual((configOf(new Store(dir)).views as { customizations: unknown }).customizations, {});
  assert.deepEqual([...snapshot(dir).keys()].filter((path) => path.includes('custom')), [...before.keys()].filter((path) => path.includes('custom')));

  // A partly applied list: the message goes to stderr, and the exit code is 0.
  const partly = await apply({ screen: 'board', changes: [{ op: 'hide', target: 'iteration_row' }, { op: 'hide', target: 'no_such_thing' }] });
  assert.equal(partly.code, 0, partly.stderr);
  assert.match(partly.stderr, /Part of the request was not made\. A part that the request names is not on this screen\./);
  assert.match(partly.stdout, /The Board screen is customized\./);
});
