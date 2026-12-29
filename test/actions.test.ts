import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { ACTIONS, actionNames, inputRefusal, jsonSchemaOf, shapeRefusal, validate } from '../src/agents/action-registry.ts';
import { SCREEN_ACTIONS } from '../src/agents/actions/screen.ts';
import { builtinAgents } from '../src/agents/builtin.ts';
import { refusedRequest } from '../src/core/failures.ts';
import { TABS } from '../src/markdown/interface.ts';
import { createShell } from '../web/shell.js';
import { tempProject, workspace } from './helpers.ts';

const bin = fileURLToPath(new URL('../bin/agent-mut.ts', import.meta.url));
const src = fileURLToPath(new URL('../src', import.meta.url));

function cli(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [bin, ...args, '--port', '1', '--no-github'], { cwd, env: { ...process.env, AGENT_MUT_LANGFUSE: 'off' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []));
}

/** The actions that the controls of the web app send: `event('name', …)` in the screens, plus the constants of the generated screens. */
function sentByControls(): string[] {
  const sent = new Set<string>(SCREEN_ACTIONS);
  // `event('a.b')`, or `event(cond ? 'a.b' : 'c.d')`; not `recorder.event(name)` of the traces.
  const call = /(?<![.\w])event\(\s*(?:[^'"`()]*\?\s*)?'([a-z]+\.[A-Za-z]+)'(?:\s*:\s*'([a-z]+\.[A-Za-z]+)')?/g;
  for (const file of sourceFiles(src)) {
    for (const match of readFileSync(file, 'utf8').matchAll(call)) {
      sent.add(match[1]!);
      if (match[2]) sent.add(match[2]);
    }
  }
  return [...sent].sort();
}

/** The actions that are sent but not listed. */
const unlisted = (sent: string[], listed: string[]): string[] => sent.filter((name) => !listed.includes(name));

test('every action that a control of the web app sends is listed', () => {
  const sent = sentByControls();
  assert.ok(sent.length > 50, `the scan found only ${sent.length} actions`);
  assert.deepEqual(unlisted(sent, actionNames()), []);
});

test('every action a handler answers to is listed, and every listed action has a handler', () => {
  const handled = builtinAgents.flatMap((agent) => Object.keys(agent.actions).map((verb) => `${agent.name}.${verb}`)).sort();
  assert.deepEqual(handled, actionNames());
});

test('the completeness check fails when an action is missing from the list', () => {
  const without = actionNames().filter((name) => name !== 'spec.move');
  assert.deepEqual(unlisted(sentByControls(), without), ['spec.move']);
});

test('every action has a one-line description, an object schema and an example', () => {
  for (const name of actionNames()) {
    const def = ACTIONS[name]!;
    assert.ok(def.description.length > 0 && !def.description.includes('\n'), `${name} needs a one-line description`);
    assert.equal(def.input.type, 'object', `${name} needs an input schema`);
    assert.ok(def.example !== undefined && typeof def.example === 'object', `${name} needs an example`);
    assert.equal(jsonSchemaOf(name, def).title, name);
  }
});

test('every example is valid against the schema of its action', () => {
  for (const name of actionNames()) {
    assert.deepEqual(validate(ACTIONS[name]!.input, ACTIONS[name]!.example), [], `the example of ${name}`);
    assert.equal(inputRefusal(name, ACTIONS[name]!.example), undefined);
  }
});

test('the old accepted inputs of the web app are still valid', () => {
  const row = { id: 'build', title: 'Build', agentSel: ['none'], wip: '3', closes: false, criticSel: [], criticRounds: 2 };
  assert.equal(inputRefusal('flow.add', { title: 'QA', columns: [row] }), undefined);
  assert.equal(inputRefusal('spec.create', { title: 'Login' }), undefined);
  assert.equal(inputRefusal('spec.doneFilter', { mode: ['all'] }), undefined);
  assert.equal(inputRefusal('budget.save', { spec: { modelRuns: '30' } }), undefined);
  assert.equal(inputRefusal('langfuse.traces', { issue: 121, outcome: ['All'] }), undefined);
  assert.equal(inputRefusal('run.start', { maxSpecs: '5' }), undefined);
  // An action that is not listed (an agent's own) is not checked.
  assert.equal(inputRefusal('my-agent.go', { anything: 1 }), undefined);
});

test('a refusal names the field, what was wrong and what was expected', () => {
  assert.equal(inputRefusal('spec.move', { card: 3, column: 'build' }), 'spec.move was refused:\nfield card: got 3; expected a non-empty string');
  assert.equal(inputRefusal('spec.move', { card: 's1' }), 'spec.move was refused:\nfield column: missing; expected a non-empty string');
  assert.match(inputRefusal('settings.save', { harness: 'gpt' })!, /field harness: got "gpt"; expected one of "claude", "anthropic-api"/);
  assert.match(inputRefusal('flow.save', { columns: [{ title: 'A', wip: true }] })!, /field columns\[0\]\.wip: got true; expected a whole number, 1 or more or a string/);
  assert.match(inputRefusal('spec.move', { card: 's1', column: 'build', colum: 'x' })!, /field colum: not a field of this action; expected one of the fields card, column/);
  assert.match(inputRefusal('run.stop', { id: 1 })!, /expected one of the fields \(none: this action takes no input\)/);
  assert.match(inputRefusal('budget.save', { spec: { modelRuns: 0 } })!, /field spec\.modelRuns: got 0/);
});

test('act refuses a wrong input with exit 1 and names the field', async () => {
  const dir = tempProject();
  const wrong = await cli(dir, ['act', 'spec.move', '{"card":3,"column":"build"}']);
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /^The request was refused\. The input of spec\.move is not accepted: field card: got 3; expected a non-empty string\. Nothing was changed\./);
  const missing = await cli(dir, ['act', 'spec.create', '{}']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /field title: missing; expected a non-empty string/);
});

test('run start refuses a figure that is not a number', async () => {
  const dir = tempProject();
  const refused = await cli(dir, ['run', 'start', '--max-specs', 'many']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /field maxSpecs/);
});

test('actions lists every action, and one with its schema and example', async () => {
  const dir = tempProject();
  const all = await cli(dir, ['actions']);
  assert.equal(all.code, 0, all.stderr);
  for (const name of actionNames()) assert.ok(all.stdout.includes(`${name} `), name);
  assert.match(all.stdout, /spec\.move +Moves a spec to a column/);

  const one = await cli(dir, ['actions', 'spec.move', '--json']);
  assert.equal(one.code, 0, one.stderr);
  const parsed = JSON.parse(one.stdout) as { name: string; input: { type: string; required: string[] }; example: unknown };
  assert.equal(parsed.name, 'spec.move');
  assert.equal(parsed.input.type, 'object');
  assert.deepEqual(parsed.input.required, ['card', 'column']);
  assert.deepEqual(parsed.example, ACTIONS['spec.move']!.example);

  const text = await cli(dir, ['actions', 'spec.move']);
  assert.match(text.stdout, /Example: agent-mut act spec\.move '\{"card":"s1","column":"build"\}'/);
});

test('actions refuses an unknown name with exit 1 and the close names', async () => {
  const dir = tempProject();
  const unknown = await cli(dir, ['actions', 'spec.mvoe']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /^The request was refused\. The app does not know this action\. /);
  assert.match(unknown.stderr, /You asked for "spec\.mvoe"\./);
  assert.match(unknown.stderr, /Close names: .*spec\.move/);
});

test('every removed Customize action is refused as unknown, is not listed, and the config key is refused', async () => {
  const removed = ['screens.customize', 'screens.preview', 'screens.apply', 'screens.retry', 'screens.discard', 'screens.reset', 'screens.showAll', 'screens.showView'];
  const dir = tempProject();
  const listed = await cli(dir, ['actions']);
  assert.equal(listed.code, 0, listed.stderr);
  const w = workspace();
  const unknown = refusedRequest({ outcome: 'nothing' }, { unknownAction: true }).text;
  for (const name of removed) {
    assert.ok(!actionNames().includes(name), name);
    assert.ok(!listed.stdout.includes(`${name} `), name);
    await w.act(name, { screen: 'board' });
    assert.equal((w.surfaces.data('app') as { status: string }).status, `⚠ ${unknown}`, name);
    const sent = await cli(dir, ['act', name, '{}']);
    assert.equal(sent.code, 1, name);
    assert.ok(sent.stderr.startsWith(unknown), `${name}: ${sent.stderr}`);
  }
  const get = await cli(dir, ['config', 'get', 'views.customizations']);
  assert.equal(get.code, 1);
  assert.match(get.stderr, /There is no "views" in the configuration\. It has: flow, rules, budgets, checks, guardrails, agents, settings\./);
  const set = await cli(dir, ['config', 'set', 'views.customizations', '{}']);
  assert.equal(set.code, 1);
  assert.match(set.stderr, /config set cannot change "views\.customizations"/);
});

test('a removed screen action is refused as unknown and is not listed', async () => {
  const dir = tempProject();
  const listed = await cli(dir, ['actions']);
  assert.equal(listed.code, 0, listed.stderr);
  const w = workspace();
  const unknown = refusedRequest({ outcome: 'nothing' }, { unknownAction: true }).text;
  for (const name of ['screens.save', 'screens.open', 'screens.rename', 'screens.delete', 'screens.keep']) {
    assert.ok(!actionNames().includes(name), name);
    assert.ok(!listed.stdout.includes(`${name} `), name);
    await w.act(name, { surfaceId: 'gen_1', name: 'Mine' });
    assert.equal((w.surfaces.data('app') as { status: string }).status, `⚠ ${unknown}`, name);
    const sent = await cli(dir, ['act', name, '{}']);
    assert.equal(sent.code, 1, name);
    assert.ok(sent.stderr.startsWith(unknown), `${name}: ${sent.stderr}`);
  }
  // The built-in agent that answered them is gone with them.
  assert.ok(!builtinAgents.some((agent) => agent.name === 'screens'));
});

test('the removed screen commands, options and chat actions are refused as unknown and are not listed', async () => {
  const dir = tempProject();
  const listed = await cli(dir, ['actions']);
  assert.equal(listed.code, 0, listed.stderr);
  const w = workspace();
  const unknown = refusedRequest({ outcome: 'nothing' }, { unknownAction: true }).text;
  for (const name of ['chat.screen', 'chat.saveScreen']) {
    assert.ok(!actionNames().includes(name), name);
    assert.ok(!listed.stdout.includes(`${name} `), name);
    await w.act(name, { message: 0 });
    assert.equal((w.surfaces.data('app') as { status: string }).status, `⚠ ${unknown}`, name);
    const sent = await cli(dir, ['act', name, '{}']);
    assert.equal(sent.code, 1, name);
    assert.ok(sent.stderr.startsWith(unknown), `${name}: ${sent.stderr}`);
  }
  const command = await cli(dir, ['screens']);
  assert.equal(command.code, 1);
  assert.match(command.stderr, /Unknown command: screens\./);
  const option = await cli(dir, ['render', '--screen', 'Specs table']);
  assert.equal(option.code, 1);
  assert.match(option.stderr, /Unknown option --screen\./);
  assert.equal(option.stdout, '');
  // The Screens tab: not rendered, not a tab the chat takes, and a window that still holds it shows the first tab.
  const tab = await cli(dir, ['render', '--tab', 'screens']);
  assert.notEqual(tab.code, 0);
  assert.equal(tab.stdout, '');
  await w.act('chat.context', { tab: 'Screens' });
  assert.match((w.surfaces.data('app') as { status: string }).status, /That is not a tab\./);
  const shell = createShell({ el: () => ({}), view: { tab: () => 'Screens' }, hosts: [] });
  assert.equal(shell.active([...TABS]), 0);
});

test('the server refuses an input of the wrong shape with the same message, before the handler runs', async () => {
  const w = workspace();
  const status = (): string => (w.surfaces.data('app') as { status: string }).status;
  // A wrong type: nothing is created, and the status names the field and what was expected.
  await w.act('spec.create', { title: 7 });
  assert.equal(status(), `⚠ ${inputRefusal('spec.create', { title: 7 })}`);
  assert.match(status(), /^⚠ spec\.create was refused:\nfield title: got 7; expected a non-empty string$/);
  assert.deepEqual(w.store.specs(), []);
  // A field the action does not have.
  await w.act('spec.create', { title: 'Export', colour: 'red' });
  assert.match(status(), /^⚠ spec\.create was refused:\nfield colour: not a field of this action; expected one of the fields /);
  assert.deepEqual(w.store.specs(), []);
  // The refusal is in the Activity log, like any failed action.
  assert.ok(w.store.activity().some((entry) => /failed: spec\.create was refused/.test(entry.message)));
  // A right shape reaches the handler.
  await w.act('spec.create', { title: 'Export' });
  assert.deepEqual(w.store.specs().map((spec) => spec.title), ['Export']);
});

test('the server checks the shape and leaves the values to the handler, which keeps its own messages', async () => {
  // Shape only: a value of the right type passes here whatever it is; `act` (inputRefusal) checks the values too.
  assert.equal(shapeRefusal('spec.create', { title: '' }), undefined);
  assert.match(inputRefusal('spec.create', { title: '' }) ?? '', /field title: it is empty; expected a non-empty string/);
  assert.equal(shapeRefusal('chat.accept', { message: -1, proposal: 1.5 }), undefined);
  assert.match(shapeRefusal('chat.accept', { message: '1', proposal: 0 }) ?? '', /field message: got "1"; expected a whole number, 0 or more/);
  assert.equal(shapeRefusal('agent.save', { name: 'a', description: 'd', instructions: 'i', tools: ['read', 'shell'] }), undefined);
  // An action that is not in the registry (an agent's own) is not checked.
  assert.equal(shapeRefusal('helper.refresh', { anything: 1 }), undefined);

  // The handler's own message for a value, not the registry's.
  const w = workspace();
  const status = (): string => (w.surfaces.data('app') as { status: string }).status;
  await w.act('chat.send', { text: '   ' });
  assert.doesNotMatch(status(), /chat\.send was refused|field text/);
  assert.equal(status(), '⚠ The request was refused. Type a message. Nothing was changed. Check what you asked for and try again.');
});

test('every example reaches its handler: the server does not refuse the shape of any', () => {
  for (const [name, def] of Object.entries(ACTIONS)) assert.equal(shapeRefusal(name, def.example), undefined, name);
});
