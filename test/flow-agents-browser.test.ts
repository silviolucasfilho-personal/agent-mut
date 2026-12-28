import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { SELECTED, drawnAgain, markApp, open, select, serve, skip, withBrowser } from './browser.ts';
import type { Tab } from './browser.ts';
import { tempProject, until } from './helpers.ts';

// The Flow and Agents tabs, each drawn by its own module of web/ from the JSON API.

const HOST = (name: string): string => `document.querySelector('.${name}-host')`;
/** The control of a tab with the data-key `key`: `id|item`. */
const at = (name: string, key: string): string => `${HOST(name)}.querySelector('[data-key="${key}"]')`;
const has = (name: string, text: string): string => `${HOST(name)}.textContent.includes(${JSON.stringify(text)})`;
const button = (name: string, label: string): string => `[...${HOST(name)}.querySelectorAll('button')].find((node) => node.textContent === ${JSON.stringify(label)})`;
const click = (tab: Tab, node: string): Promise<unknown> => tab.run(`${node}.click()`);
const type = (tab: Tab, name: string, key: string, value: string): Promise<unknown> =>
  tab.run(`(() => { const field = ${at(name, key)}; field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input')); })()`);
const valueIs = (name: string, key: string, value: string): string => `${at(name, key)}?.value === ${JSON.stringify(value)}`;
/** The message next to the control. */
const besides = (name: string, key: string, text: string): string => `${at(name, key)}?.nextElementSibling?.textContent.includes(${JSON.stringify(text)})`;
const disabled = (name: string, key: string): string => `${at(name, key)}.disabled`;
const CHANGED = 'Changed outside this window.';
const DELETED = 'Deleted outside this window.';
const HIDDEN = 'Part of this text is hidden, so it cannot be edited here.';

async function show(tab: Tab, title: 'Flow' | 'Agents', ready: string): Promise<void> {
  await select(tab, title);
  await tab.wait(at(title.toLowerCase(), ready), 10_000);
  assert.equal(await tab.run(`${HOST(title.toLowerCase())}.getAttribute('role')`), 'tabpanel');
  assert.equal(await tab.run(has(title.toLowerCase(), 'Customize')), false);
}

async function inTab(dir: string, body: (tab: Tab, store: Store) => Promise<void>): Promise<void> {
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await body(tab, server.app.runtime.context.store);
    assert.deepEqual(tab.errors, []);
  });
}

/** A change of the flow by another process. */
function changeColumns(dir: string, change: (columns: Store['flow']['columns']) => Store['flow']['columns']): void {
  const other = new Store(dir);
  other.setFlow({ ...other.flow, columns: change(other.flow.columns) }, { dirty: true });
}

test('Flow adds a column, saves the flow, says a refusal by the button and saves the rules', { skip, timeout: 90_000 }, async () => {
  await inTab(tempProject(), async (tab, store) => {
    await show(tab, 'Flow', 'flow_rules_save|');
    await type(tab, 'flow', 'flow_new_title|', 'QA');
    // Enter in the field presses Add column.
    await tab.run(`${at('flow', 'flow_new_title|')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await tab.wait(`${at('flow', 'flow_column_title|qa')} && ${valueIs('flow', 'flow_new_title|', '')}`, 10_000);

    await type(tab, 'flow', 'flow_column_rounds|spec', '9');
    await click(tab, at('flow', 'flow_save_button|'));
    await tab.wait(besides('flow', 'flow_save_button|', 'must be a whole number from 0 to 5'), 10_000);
    assert.equal(await tab.run(valueIs('flow', 'flow_column_rounds|spec', '9')), true, 'a refused save keeps the draft');

    // A refusal of a later row stands by the control of that row.
    await click(tab, at('flow', 'flow_column_remove|plan'));
    await tab.wait(besides('flow', 'flow_column_remove|plan', 'must be a whole number from 0 to 5'), 10_000);
    assert.ok(store.flow.columns.some((column) => column.id === 'plan'));

    await type(tab, 'flow', 'flow_column_rounds|spec', '1');
    await click(tab, at('flow', 'flow_save_button|'));
    await until(() => store.flow.columns.find((column) => column.id === 'spec')!.criticRounds === 1, { timeoutMs: 10_000 });

    await click(tab, at('flow', 'rules_restrict|review'));
    // The fourth target is Build.
    await tab.wait(at('flow', 'rules_targets|review:3'));
    await click(tab, at('flow', 'rules_targets|review:3'));
    await click(tab, at('flow', 'flow_rules_save|'));
    await until(() => store.flow.rules?.allowedMoves.review?.join() === 'build', { timeoutMs: 10_000 });
  });
});

test('a column action saves the pending column edits with it', { skip, timeout: 90_000 }, async () => {
  await inTab(tempProject(), async (tab, store) => {
    await show(tab, 'Flow', 'flow_save_button|');
    const limit = (id: string) => store.flow.columns.find((column) => column.id === id)!.wipLimit;
    await type(tab, 'flow', 'flow_column_limit|backlog', '4');
    await click(tab, at('flow', 'flow_column_down|plan'));
    await until(() => store.flow.columns[3]!.id === 'plan' && limit('backlog') === 4, { timeoutMs: 10_000 });
    await tab.wait(`!${disabled('flow', 'flow_column_up|plan')} && ${HOST('flow')}.querySelectorAll('[data-key^="flow_column_title|"]')[3].dataset.key === 'flow_column_title|plan'`, 10_000);
  });
});

test('a redraw with a number field or a checkbox focused keeps the focus', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  await inTab(dir, async (tab) => {
    await show(tab, 'Flow', 'flow_save_button|');
    const limit = at('flow', 'flow_column_limit|spec');
    const closes = at('flow', 'flow_column_closes|spec');
    const focused = 'document.activeElement.dataset.key';

    await tab.run(`${limit}.focus()`);
    changeColumns(dir, (columns) => columns.map((column) => (column.id === 'build' ? { ...column, title: 'Make' } : column)));
    await tab.wait(valueIs('flow', 'flow_column_title|build', 'Make'), 10_000);
    assert.equal(await tab.run(focused), 'flow_column_limit|spec');

    // Toggling draws the tab again; the mark is gone with the old node.
    await tab.run(`(() => { const box = ${closes}; box.dataset.old = '1'; box.focus(); box.click(); })()`);
    await tab.wait(`!${closes}.dataset.old`);
    assert.equal(await tab.run(focused), 'flow_column_closes|spec');
    // inTab checks that no script error was thrown.
  });
});

test('a save that does not reach the server keeps the draft and can be pressed again', { skip, timeout: 90_000 }, async () => {
  await inTab(tempProject(), async (tab, store) => {
    await show(tab, 'Flow', 'flow_save_button|');
    await type(tab, 'flow', 'flow_column_limit|spec', '2');
    // The next flow.save is lost on its way.
    await tab.run(`(() => { const real = window.fetch; window.fetch = (url, options) => {
      if (!String(options?.body).includes('"flow.save"')) return real(url, options);
      window.fetch = real;
      return Promise.reject(new TypeError('offline'));
    }; })()`);
    await click(tab, at('flow', 'flow_save_button|'));
    await tab.wait(besides('flow', 'flow_save_button|', 'The connection to the app was lost'), 10_000);
    assert.equal(await tab.run(valueIs('flow', 'flow_column_limit|spec', '2')), true);
    await click(tab, at('flow', 'flow_save_button|'));
    await until(() => store.flow.columns.find((column) => column.id === 'spec')!.wipLimit === 2, { timeoutMs: 10_000 });
  });
});

test('Checks and Flow rules changed back to the saved values are no drafts', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  await inTab(dir, async (tab) => {
    await show(tab, 'Flow', 'flow_rules_save|');
    const saved = await tab.run(`${at('flow', 'flow_checks_commands|')}.value`);
    await type(tab, 'flow', 'flow_checks_commands|', 'npm test');
    await type(tab, 'flow', 'flow_checks_commands|', saved);
    const criteria = at('flow', 'rules_criteria|done');
    for (const checked of [true, false]) {
      await tab.run(`(() => { const box = ${criteria}; box.dataset.old = '1'; box.click(); })()`);
      await tab.wait(`!${criteria}.dataset.old && ${criteria}.checked === ${checked}`);
    }
    const other = new Store(dir);
    other.setFlow(
      { ...other.flow, checks: { install: [], commands: [['npm', 'run', 'lint']], timeoutSeconds: 30 }, rules: { allowedMoves: {}, requiredConditions: { done: ['all_criteria_checked'] } } },
      { dirty: true },
    );
    await tab.wait(`${valueIs('flow', 'flow_checks_commands|', 'npm run lint')} && ${criteria}.checked`, 10_000);
    assert.equal(await tab.run(has('flow', CHANGED)), false);
  });
});

test('columns changed from the command line are noted, with Keep mine and Use theirs',{ skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  await inTab(dir, async (tab, store) => {
    await show(tab, 'Flow', 'flow_save_button|');
    await type(tab, 'flow', 'flow_column_limit|spec', '2');
    new Store(dir).log('builder', 'something else');
    changeColumns(dir, (columns) => columns.map((column) => (column.id === 'build' ? { ...column, title: 'Make' } : column)));
    await tab.wait(has('flow', CHANGED), 10_000);
    assert.equal(await tab.run(valueIs('flow', 'flow_column_title|build', 'Make')), true);
    assert.equal(await tab.run(valueIs('flow', 'flow_column_limit|spec', '2')), true);
    for (const key of ['flow_save_button|', 'flow_add_button|', 'flow_column_remove|plan', 'flow_column_up|plan', 'flow_column_down|plan']) {
      assert.equal(await tab.run(disabled('flow', key)), true, key);
    }
    await click(tab, at('flow', 'draft_keep|flow:columns'));
    await tab.wait(`!${has('flow', CHANGED)}`);
    await click(tab, at('flow', 'flow_save_button|'));
    await until(() => store.flow.columns.find((column) => column.id === 'spec')!.wipLimit === 2, { timeoutMs: 10_000 });
    assert.equal(store.flow.columns.find((column) => column.id === 'build')!.title, 'Make');

    await type(tab, 'flow', 'flow_column_limit|review', '5');
    changeColumns(dir, (columns) => columns.filter((column) => column.id !== 'review'));
    await tab.wait(`${has('flow', DELETED)} && ${has('flow', CHANGED)}`, 10_000);
    await click(tab, at('flow', 'draft_theirs|flow:columns'));
    await tab.wait(`!${has('flow', DELETED)} && !${has('flow', CHANGED)} && !${at('flow', 'flow_column_limit|review')}`);
  });
});

test('an agent is created after the refusal of a critic with a writing tool, and a later row says its refusal', { skip, timeout: 90_000 }, async () => {
  await inTab(tempProject(), async (tab, store) => {
    await show(tab, 'Agents', 'agents_save|');
    await type(tab, 'agents', 'agents_name|', 'zz-critic');
    await type(tab, 'agents', 'agents_instructions|', 'Criticize.');
    await click(tab, at('agents', 'agents_critic|'));
    await tab.wait(`${at('agents', 'agents_critic|')}.checked`);
    await click(tab, button('agents', 'Change files on a branch'));
    await click(tab, at('agents', 'agents_save|'));
    await tab.wait(besides('agents', 'agents_save|', 'A critic only reads'), 10_000);
    assert.equal(await tab.run(valueIs('agents', 'agents_name|', 'zz-critic')), true);
    await click(tab, button('agents', 'Change files on a branch'));
    await click(tab, button('agents', 'Read the repository'));
    await click(tab, at('agents', 'agents_save|'));
    await until(() => store.getAgent('zz-critic')?.role === 'critic', { timeoutMs: 10_000 });
    await tab.wait(`${at('agents', 'agents_delete|zz-critic')} && ${valueIs('agents', 'agents_name|', '')}`, 10_000);

    store.setFlow({ ...store.flow, columns: store.flow.columns.map((column) => (column.id === 'spec' ? { ...column, critics: ['zz-critic'] } : column)) }, { dirty: true });
    await click(tab, at('agents', 'agents_delete|zz-critic'));
    await tab.wait(besides('agents', 'agents_delete|zz-critic', 'is a critic of'), 10_000);
    assert.ok(store.getAgent('zz-critic'));
  });
});

test('an agent changed or deleted outside keeps what was typed until Keep mine or Use theirs', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  const outside = (name: string, instructions: string) => {
    const other = new Store(dir);
    other.saveAgent({ ...other.getAgent(name)!, instructions });
  };
  await inTab(dir, async (tab, store) => {
    await show(tab, 'Agents', 'agents_edit|planner');
    const edit = async (name: string, instructions: string) => {
      await click(tab, at('agents', `agents_edit|${name}`));
      await tab.wait(valueIs('agents', 'agents_name|', name));
      await type(tab, 'agents', 'agents_instructions|', instructions);
    };

    await edit('planner', 'Mine.');
    outside('spec-writer', 'Unrelated.');
    outside('planner', 'Theirs.');
    await tab.wait(has('agents', CHANGED), 10_000);
    assert.equal(await tab.run(valueIs('agents', 'agents_instructions|', 'Mine.')), true);
    assert.equal(await tab.run(disabled('agents', 'agents_save|planner')), true);
    await click(tab, at('agents', 'draft_keep|agent:planner'));
    await tab.wait(`!${disabled('agents', 'agents_save|planner')}`);
    await click(tab, at('agents', 'agents_save|planner'));
    await until(() => store.getAgent('planner')!.instructions === 'Mine.', { timeoutMs: 10_000 });
    await tab.wait(valueIs('agents', 'agents_name|', ''), 10_000);

    await edit('spec-writer', 'Mine too.');
    outside('spec-writer', 'Theirs.');
    await tab.wait(has('agents', CHANGED), 10_000);
    await click(tab, at('agents', 'draft_theirs|agent:spec-writer'));
    await tab.wait(valueIs('agents', 'agents_instructions|', 'Theirs.'));

    await type(tab, 'agents', 'agents_instructions|', 'Kept.');
    new Store(dir).deleteAgent('spec-writer');
    await tab.wait(has('agents', DELETED), 10_000);
    assert.equal(await tab.run(valueIs('agents', 'agents_instructions|', 'Kept.')), true);
    await click(tab, at('agents', 'draft_keep|agent:spec-writer'));
    await tab.wait(`!${has('agents', DELETED)}`);
    await click(tab, at('agents', 'agents_save|spec-writer'));
    await until(() => store.getAgent('spec-writer')?.instructions === 'Kept.', { timeoutMs: 10_000 });
  });
});

test('Create refuses a taken name without a conflict note, and creates once the name is free', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  await inTab(dir, async (tab, store) => {
    await show(tab, 'Agents', 'agents_save|');
    const before = store.getAgent('planner')!.instructions;
    await type(tab, 'agents', 'agents_name|', 'planner');
    await type(tab, 'agents', 'agents_instructions|', 'Another planner.');
    await click(tab, at('agents', 'agents_save|'));
    await tab.wait(besides('agents', 'agents_save|', 'An agent with this name already exists.'), 10_000);
    assert.equal(store.getAgent('planner')!.instructions, before);
    assert.equal(await tab.run(has('agents', CHANGED)), false);
    new Store(dir).deleteAgent('planner');
    await tab.wait(`!${at('agents', 'agents_delete|planner')}`, 10_000);
    await click(tab, at('agents', 'agents_save|'));
    await until(() => store.getAgent('planner')?.instructions === 'Another planner.', { timeoutMs: 10_000 });
  });
});

test('an agent saved under another name is a copy, and a taken name is refused', { skip, timeout: 90_000 }, async () => {
  await inTab(tempProject(), async (tab, store) => {
    await show(tab, 'Agents', 'agents_edit|planner');
    const planner = store.getAgent('planner')!.instructions;
    const writer = store.getAgent('spec-writer')!.instructions;
    await click(tab, at('agents', 'agents_edit|planner'));
    await tab.wait(valueIs('agents', 'agents_name|', 'planner'));
    await type(tab, 'agents', 'agents_instructions|', 'A copy.');
    await type(tab, 'agents', 'agents_name|', 'spec-writer');
    await click(tab, at('agents', 'agents_save|planner'));
    await tab.wait(besides('agents', 'agents_save|planner', 'An agent with this name already exists.'), 10_000);
    assert.equal(store.getAgent('spec-writer')!.instructions, writer);
    await type(tab, 'agents', 'agents_name|', 'planner-two');
    await click(tab, at('agents', 'agents_save|planner'));
    await until(() => store.getAgent('planner-two')?.instructions === 'A copy.', { timeoutMs: 10_000 });
    assert.equal(store.getAgent('planner')!.instructions, planner);
    await tab.wait(`${at('agents', 'agents_delete|planner-two')} && ${valueIs('agents', 'agents_name|', '')}`, 10_000);
  });
});

test('a hidden text is read-only with its note and cannot be saved', { skip, timeout: 90_000 }, async () => {
  process.env.AGENT_MUT_DRAFT_TOKEN = 'draft-secret-value';
  try {
    const dir = tempProject();
    const other = new Store(dir);
    other.saveAgent({ ...other.getAgent('planner')!, instructions: 'Use draft-secret-value.' });
    await inTab(dir, async (tab) => {
      await show(tab, 'Agents', 'agents_edit|planner');
      await click(tab, at('agents', 'agents_edit|planner'));
      await tab.wait(has('agents', HIDDEN));
      assert.equal(await tab.run(`${at('agents', 'agents_instructions|')}.readOnly`), true);
      assert.equal(await tab.run(disabled('agents', 'agents_save|planner')), true);
    });
  } finally {
    delete process.env.AGENT_MUT_DRAFT_TOKEN;
  }
});

test('the controls of Flow and Agents have their accessibility names', { skip, timeout: 90_000 }, async () => {
  await inTab(tempProject(), async (tab) => {
    const groups = (name: string) => `[...new Set([...${HOST(name)}.querySelectorAll('.choices[role=group]')].map((node) => node.getAttribute('aria-label')))]`;
    const labels = (name: string) => `[...new Set([...${HOST(name)}.querySelectorAll('.field-label')].map((node) => node.textContent))]`;
    await show(tab, 'Flow', 'flow_rules_save|');
    assert.deepEqual(await tab.run(groups('flow')), ['Agent', 'Critics (need an agent)', 'Allowed targets']);
    for (const label of ['Column', 'Critic rounds', 'Limit', 'New column', 'Time limit per command (seconds)']) assert.ok((await tab.run(labels('flow'))).includes(label), label);
    await show(tab, 'Agents', 'agents_save|');
    assert.deepEqual(await tab.run(groups('agents')), ['Harness', 'Tools (shared with the agent; none by default)']);
    for (const label of ['Name', 'What it does', 'Instructions']) assert.ok((await tab.run(labels('agents'))).includes(label), label);
  });
});

for (const width of [800, 1200]) {
  test(`the drafts of Flow and Agents survive a change from outside and a restart (${width} px)`, { skip, timeout: 90_000 }, async () => {
    const dir = tempProject();
    let server = await serve(dir);
    await withBrowser([() => server.stop()], async (browser) => {
      const tab = await open(browser, server.url, width);
      await show(tab, 'Flow', 'flow_rules_save|');
      await type(tab, 'flow', 'flow_column_limit|spec', '2');
      await type(tab, 'flow', 'flow_new_title|', 'QA');
      await type(tab, 'flow', 'flow_checks_commands|', 'npm test');
      await click(tab, at('flow', 'rules_criteria|done'));
      await show(tab, 'Agents', 'agents_edit|planner');
      await click(tab, at('agents', 'agents_edit|planner'));
      await tab.wait(valueIs('agents', 'agents_name|', 'planner'));
      await type(tab, 'agents', 'agents_instructions|', 'Half a thought.');

      new Store(dir).createSpec({ title: 'From outside' });
      await markApp(tab);
      await server.stop();
      server = await serve(dir, server.port);
      await drawnAgain(tab);
      await tab.run('window.marker = 1');
      await tab.navigate(server.url);
      await tab.wait(`window.marker === undefined && ${SELECTED} === 'Agents' && ${valueIs('agents', 'agents_instructions|', 'Half a thought.')}`, 10_000);
      assert.equal(await tab.run(valueIs('agents', 'agents_name|', 'planner')), true);
      await show(tab, 'Flow', 'flow_rules_save|');
      await tab.wait(valueIs('flow', 'flow_column_limit|spec', '2'));
      assert.equal(await tab.run(valueIs('flow', 'flow_new_title|', 'QA')), true);
      assert.equal(await tab.run(valueIs('flow', 'flow_checks_commands|', 'npm test')), true);
      assert.equal(await tab.run(`${at('flow', 'rules_criteria|done')}.checked`), true);
      assert.equal(await tab.run(has('flow', CHANGED)), false);
      assert.deepEqual(tab.errors, []);
    });
  });
}
