import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { CHAT, SELECTED, drawnAgain, markApp, open, openChat, select, serve, skip, withBrowser } from './browser.ts';
import type { Tab } from './browser.ts';
import { FakeLlm, tempProject, until } from './helpers.ts';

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
const STATUS_LINE = `document.querySelector('[data-place="app|status_text|"]').textContent`;
const CLAIMED = `${STATUS_LINE}.includes('Review it, then save the agent')`;
const UNSAVABLE = `${STATUS_LINE}.includes('The draft cannot be saved yet: part of its text is hidden.')`;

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

/** Keeps the next request of the action `name` in the page until `window.release()`. */
const hold = (tab: Tab, name: string): Promise<unknown> =>
  tab.run(`(() => { const real = window.fetch; window.release = undefined; window.fetch = (url, options) => {
    if (!String(options?.body).includes('"${name}"')) return real(url, options);
    window.fetch = real;
    return new Promise((resolve) => { window.release = resolve; }).then(() => real(url, options));
  }; })()`);

test('what is typed back to the old value while a save is on its way is kept', { skip, timeout: 90_000 }, async () => {
  await inTab(tempProject(), async (tab, store) => {
    /** The drafts hold `text`: the save is read back, and what it wrote is what the draft was typed against. */
    const drafted = (text: string) => `JSON.stringify(Object.values(sessionStorage)).includes(${JSON.stringify(JSON.stringify(text).slice(1, -1))})`;
    const limit = () => store.flow.columns.find((column) => column.id === 'spec')!.wipLimit;

    await show(tab, 'Flow', 'flow_save_button|');
    await type(tab, 'flow', 'flow_column_limit|spec', '2');
    await hold(tab, 'flow.save');
    await click(tab, at('flow', 'flow_save_button|'));
    await tab.wait('Boolean(window.release)');
    await type(tab, 'flow', 'flow_column_limit|spec', '');
    await tab.run('window.release()');
    await until(() => limit() === 2, { timeoutMs: 10_000 });
    await tab.wait(drafted('"wipLimit":2'), 10_000);
    assert.equal(await tab.run(valueIs('flow', 'flow_column_limit|spec', '')), true);
    assert.equal(await tab.run(has('flow', CHANGED)), false);
    await click(tab, at('flow', 'flow_save_button|'));
    await until(() => !limit(), { timeoutMs: 10_000 });

    const before = store.getAgent('planner')!.instructions;
    await show(tab, 'Agents', 'agents_edit|planner');
    await click(tab, at('agents', 'agents_edit|planner'));
    await tab.wait(valueIs('agents', 'agents_name|', 'planner'));
    await type(tab, 'agents', 'agents_instructions|', 'Saved first.');
    await hold(tab, 'agent.save');
    await click(tab, at('agents', 'agents_save|planner'));
    await tab.wait('Boolean(window.release)');
    await type(tab, 'agents', 'agents_instructions|', before);
    await tab.run('window.release()');
    await until(() => store.getAgent('planner')!.instructions === 'Saved first.', { timeoutMs: 10_000 });
    await tab.wait(drafted('"instructions":"Saved first."'), 10_000);
    assert.equal(await tab.run(valueIs('agents', 'agents_instructions|', before)), true);
    assert.equal(await tab.run(has('agents', CHANGED)), false);
    await click(tab, at('agents', 'agents_save|planner'));
    await until(() => store.getAgent('planner')!.instructions === before, { timeoutMs: 10_000 });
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

test('a drafted critic or rule target that is gone leaves the draft, and the save is not refused', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  const critic = (name: string) => new Store(dir).saveAgent({ name, description: '', instructions: 'Criticize.', tools: ['read'], role: 'critic', dirty: true });
  const unmark = (name: string) => {
    const other = new Store(dir);
    const { role: _role, ...agent } = other.getAgent(name)!;
    other.saveAgent(agent);
  };
  await inTab(dir, async (tab, store) => {
    /** The button `label` in the row of the control `key`, within the group of chips `group` when given. */
    const inRow = (key: string, label: string, group?: string) => {
      const within = group ? `.querySelector('[role="group"][aria-label="${group}"]')` : '';
      return `[...${at('flow', key)}.closest('.row')${within}.querySelectorAll('button')].find((node) => node.textContent === ${JSON.stringify(label)})`;
    };
    // Every agent is also an Agent option, so a chip is looked up in its own group.
    const chip = (name: string) => inRow('flow_column_title|spec', name, 'Critics (need an agent)');
    const agentChip = (name: string) => inRow('flow_column_title|spec', name, 'Agent');
    const pressed = (node: string) => `${node}?.getAttribute('aria-pressed') === 'true'`;
    const spec = () => store.flow.columns.find((column) => column.id === 'spec')!;
    const saveLimit = async (limit: number) => {
      await type(tab, 'flow', 'flow_column_limit|spec', String(limit));
      await click(tab, at('flow', 'flow_save_button|'));
      await until(() => spec().wipLimit === limit, { timeoutMs: 10_000 });
      // The save is read back: no columns draft is left.
      await tab.wait(`!JSON.stringify(sessionStorage).includes('flow:columns')`, 10_000);
    };
    /** Drafts a critic that stays and one that is then removed: the one that stays shows that the draft was sent. */
    const draftCritics = async (kept: string, gone: string) => {
      critic(kept);
      critic(gone);
      for (const name of [gone, kept]) {
        await tab.wait(chip(name), 10_000);
        await click(tab, chip(name));
        await tab.wait(pressed(chip(name)));
      }
    };

    await show(tab, 'Flow', 'flow_save_button|');
    // A drafted critic deleted by this window, on the Agents tab.
    await draftCritics('ka-critic', 'za-critic');
    await show(tab, 'Agents', 'agents_delete|za-critic');
    await click(tab, at('agents', 'agents_delete|za-critic'));
    await until(() => !store.getAgent('za-critic'), { timeoutMs: 10_000 });
    await show(tab, 'Flow', 'flow_save_button|');
    await tab.wait(`!${chip('za-critic')}`, 10_000);
    await saveLimit(2);
    assert.deepEqual(spec().critics, ['ka-critic']);

    // Deleted from outside.
    await draftCritics('kb-critic', 'zb-critic');
    new Store(dir).deleteAgent('zb-critic');
    await tab.wait(`!${chip('zb-critic')}`, 10_000);
    await saveLimit(3);
    assert.deepEqual(spec().critics, ['ka-critic', 'kb-critic']);

    // Unmarked as a critic from outside.
    await draftCritics('kc-critic', 'zc-critic');
    unmark('zc-critic');
    await tab.wait(`!${chip('zc-critic')}`, 10_000);
    await saveLimit(4);
    assert.deepEqual(spec().critics, ['ka-critic', 'kb-critic', 'kc-critic']);

    // Saved critics deleted or unmarked from outside are left out of what is sent.
    new Store(dir).deleteAgent('ka-critic');
    unmark('kb-critic');
    await tab.wait(`!${chip('ka-critic')} && !${chip('kb-critic')}`, 10_000);
    await saveLimit(5);
    assert.deepEqual(spec().critics, ['kc-critic']);

    // A drafted column agent that is deleted from outside.
    critic('yy-agent');
    await tab.wait(agentChip('yy-agent'), 10_000);
    await click(tab, agentChip('yy-agent'));
    await tab.wait(pressed(agentChip('yy-agent')));
    new Store(dir).deleteAgent('yy-agent');
    await tab.wait(`!${agentChip('yy-agent')}`, 10_000);
    await saveLimit(6);
    assert.equal(spec().agent, 'spec-writer');

    // A drafted rule target whose column is removed from outside.
    await click(tab, at('flow', 'rules_restrict|review'));
    for (const title of ['Plan', 'Build']) {
      await click(tab, inRow('rules_restrict|review', title));
      await tab.wait(pressed(inRow('rules_restrict|review', title)));
    }
    changeColumns(dir, (columns) => columns.filter((column) => column.id !== 'build'));
    await tab.wait(`!${at('flow', 'flow_column_title|build')}`, 10_000);
    await click(tab, at('flow', 'flow_rules_save|'));
    await until(() => store.flow.rules?.allowedMoves.review?.join() === 'plan', { timeoutMs: 10_000 });
  });
});

test('Enter and Space press the focused column arrow and Save flow, and the arrow keeps the focus', { skip, timeout: 90_000 }, async () => {
  await inTab(tempProject(), async (tab, store) => {
    await show(tab, 'Flow', 'flow_save_button|');
    const down = at('flow', 'flow_column_down|plan');
    const place = () => store.flow.columns.findIndex((column) => column.id === 'plan');
    const before = place();
    await tab.run(`${down}.focus()`);
    await tab.press('Enter');
    await until(() => place() === before + 1, { timeoutMs: 10_000 });
    // The new order on screen: the move is read back, and the next action is taken.
    await tab.wait(`${HOST('flow')}.querySelectorAll('[data-key^="flow_column_title|"]')[${before + 1}].dataset.key === 'flow_column_title|plan'`, 10_000);
    assert.equal(await tab.run('document.activeElement.dataset.key'), 'flow_column_down|plan');

    await type(tab, 'flow', 'flow_column_limit|spec', '4');
    await tab.run(`${at('flow', 'flow_save_button|')}.focus()`);
    await tab.press(' ');
    await until(() => store.flow.columns.find((column) => column.id === 'spec')!.wipLimit === 4, { timeoutMs: 10_000 });
  });
});

test("Draft with the model fills the form, and the chat's button opens its agent", { skip, timeout: 90_000 }, async () => {
  const llm = new FakeLlm([
    { reply: 'One change.', lookups: [], proposals: [], operations: [{ op: 'saveAgent', name: 'tester', description: 'Tests it', instructions: 'Return the spec.' }] },
    { name: 'Test Designer', description: 'Designs tests.', instructions: 'Add a ## Tests section.' },
    { name: 'other', description: 'Plans better.', instructions: 'Plan twice.' },
  ]);
  const server = await serve(tempProject(), 0, llm);
  const store = server.app.runtime.context.store;
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const inChat = (label: string) => `[...(${CHAT}?.querySelectorAll('button') ?? [])].find((node) => node.textContent === ${JSON.stringify(label)})`;

    await show(tab, 'Agents', 'agents_save|');
    await openChat(tab, 'add a tester agent');
    await click(tab, `document.querySelector('[data-key="chat_send|"]')`);
    await tab.wait(inChat('Apply'), 10_000);
    await click(tab, inChat('Apply'));
    await tab.wait(inChat('Open the agent tester'), 10_000);
    await click(tab, inChat('Open the agent tester'));
    await tab.wait(`${valueIs('agents', 'agents_name|', 'tester')} && ${valueIs('agents', 'agents_instructions|', 'Return the spec.')}`, 10_000);

    // The New agent form.
    await click(tab, at('agents', 'agents_new|'));
    await tab.wait(valueIs('agents', 'agents_name|', ''));
    await type(tab, 'agents', 'agents_description|', 'designs test cases');
    await click(tab, at('agents', 'agents_draft|'));
    await tab.wait(`${valueIs('agents', 'agents_name|', 'test-designer')} && ${valueIs('agents', 'agents_instructions|', 'Add a ## Tests section.')}`, 10_000);
    assert.equal(store.getAgent('test-designer'), undefined, 'a draft is not saved');

    // The editor of an agent keeps its name.
    await click(tab, at('agents', 'agents_edit|planner'));
    await tab.wait(valueIs('agents', 'agents_name|', 'planner'));
    await click(tab, at('agents', 'agents_draft|planner'));
    await tab.wait(valueIs('agents', 'agents_instructions|', 'Plan twice.'), 10_000);
    assert.equal(await tab.run(valueIs('agents', 'agents_name|', 'planner')), true);
    assert.notEqual(store.getAgent('planner')!.instructions, 'Plan twice.');
    assert.deepEqual(tab.errors, []);
  });
});

test('a draft of the model with hidden text is shown locked and cannot be saved', { skip, timeout: 90_000 }, async () => {
  const draft = { name: 'reader', description: 'Reads hosts.', instructions: 'Read /etc/hosts first.' };
  const llm = new FakeLlm([draft, draft]);
  const server = await serve(tempProject(), 0, llm);
  const store = server.app.runtime.context.store;
  const planner = store.getAgent('planner')!.instructions;
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const shown = valueIs('agents', 'agents_instructions|', 'Read [path] first.');
    const readOnly = `${at('agents', 'agents_instructions|')}.readOnly`;
    const kept = 'JSON.stringify(Object.values(sessionStorage))';
    await show(tab, 'Agents', 'agents_save|');

    await type(tab, 'agents', 'agents_description|', 'reads files');
    await click(tab, at('agents', 'agents_draft|'));
    await tab.wait(shown, 10_000);
    assert.equal(await tab.run(has('agents', HIDDEN)), true);
    assert.equal(await tab.run(readOnly), true);
    assert.equal(await tab.run(disabled('agents', 'agents_save|')), true);
    assert.equal(await tab.run(`${kept}.includes('[path]')`), false);
    // The status line says why, and does not ask to save.
    await tab.wait(UNSAVABLE, 10_000);
    assert.equal(await tab.run(CLAIMED), false);
    await click(tab, at('agents', 'agents_save|'));
    assert.equal(store.getAgent('reader'), undefined);
    // Discarding it brings back what was typed.
    await click(tab, at('agents', 'agents_new|'));
    await tab.wait(`${valueIs('agents', 'agents_description|', 'reads files')} && ${valueIs('agents', 'agents_instructions|', '')}`, 10_000);
    await tab.wait(`!${UNSAVABLE}`, 10_000);
    assert.equal(await tab.run(CLAIMED), false);

    // In the editor of an agent: what is saved stays, also after a Save.
    await click(tab, at('agents', 'agents_edit|planner'));
    await tab.wait(valueIs('agents', 'agents_name|', 'planner'));
    await click(tab, at('agents', 'agents_draft|planner'));
    await tab.wait(shown, 10_000);
    assert.equal(await tab.run(disabled('agents', 'agents_save|planner')), true);
    assert.equal(await tab.run(`${kept}.includes('[path]')`), false);
    await click(tab, at('agents', 'agents_edit|planner'));
    await tab.wait(`!${readOnly} && !${disabled('agents', 'agents_save|planner')}`, 10_000);
    await click(tab, at('agents', 'agents_save|planner'));
    await tab.wait(`document.body.textContent.includes('Saved the agent "planner"')`, 10_000);
    assert.equal(store.getAgent('planner')!.instructions, planner);
    assert.deepEqual(tab.errors, []);
  });
});

/**
 * Answers the next read of the `agents` area in the page with `answer`, a JavaScript expression that may call `read()`;
 * the reads after it go to the server. Set right before "Draft with the model", that is the read of the draft.
 */
const nextAgentsRead = (tab: Tab, answer: string): Promise<unknown> =>
  tab.run(`(() => { const real = window.fetch; window.fetch = (url, options) => {
    if (!String(url).startsWith('/api/areas/agents')) return real(url, options);
    window.fetch = real;
    const read = () => real(url, options);
    return ${answer};
  }; })()`);

test('a hidden draft that is read after another editor was opened is still there on the next Edit of its agent', { skip, timeout: 90_000 }, async () => {
  const llm = new FakeLlm([{ name: 'reader', description: 'Reads hosts.', instructions: 'Read /etc/hosts first.' }]);
  const server = await serve(tempProject(), 0, llm);
  const writer = server.app.runtime.context.store.getAgent('spec-writer')!.instructions;
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const shown = valueIs('agents', 'agents_instructions|', 'Read [path] first.');
    await show(tab, 'Agents', 'agents_edit|planner');
    await click(tab, at('agents', 'agents_edit|planner'));
    await tab.wait(valueIs('agents', 'agents_name|', 'planner'));
    await nextAgentsRead(tab, 'new Promise((resolve) => { window.release = resolve; }).then(read)');
    await click(tab, at('agents', 'agents_draft|planner'));
    await tab.wait('!!window.release', 10_000);

    await click(tab, at('agents', 'agents_edit|spec-writer'));
    await tab.wait(valueIs('agents', 'agents_name|', 'spec-writer'));
    await tab.run('window.release()');
    await tab.wait(UNSAVABLE, 10_000);
    assert.equal(await tab.run(valueIs('agents', 'agents_instructions|', writer)), true);

    await click(tab, at('agents', 'agents_edit|planner'));
    await tab.wait(shown, 10_000);
    assert.equal(await tab.run(disabled('agents', 'agents_save|planner')), true);
    assert.equal(await tab.run(CLAIMED), false);
    assert.deepEqual(tab.errors, []);
  });
});

test('a read of the draft that is refused with 409 draws the page again and shows no draft', { skip, timeout: 90_000 }, async () => {
  const draft = { name: 'designer', description: 'Designs.', instructions: 'Design.' };
  const server = await serve(tempProject(), 0, new FakeLlm([draft]));
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Agents', 'agents_save|');
    await type(tab, 'agents', 'agents_description|', 'designs');
    await markApp(tab);
    await nextAgentsRead(tab, `Promise.resolve(new Response('{}', { status: 409 }))`);
    await click(tab, at('agents', 'agents_draft|'));
    await drawnAgain(tab);
    await tab.wait(valueIs('agents', 'agents_description|', 'designs'), 10_000);
    assert.equal(await tab.run(valueIs('agents', 'agents_instructions|', '')), true);
    assert.equal(await tab.run(`document.body.textContent.includes('Something went wrong.')`), false);
    assert.equal(await tab.run(CLAIMED), false);
    assert.deepEqual(tab.errors, []);
  });
});

test('a draft of the model that cannot be read is said by the button and not by the status line', { skip, timeout: 90_000 }, async () => {
  const draft = { name: 'designer', description: 'Designs.', instructions: 'Design.' };
  const server = await serve(tempProject(), 0, new FakeLlm([draft, draft]));
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const claimed = `document.querySelector('[data-place="app|status_text|"]').textContent.includes('The draft is in the form')`;
    await show(tab, 'Agents', 'agents_save|');
    await type(tab, 'agents', 'agents_description|', 'designs');
    await tab.run(`(() => { const real = window.fetch; window.restore = () => { window.fetch = real; }; window.fetch = (url, options) =>
      String(url).startsWith('/api/areas/agents') ? Promise.resolve(new Response('{}', { status: 500 })) : real(url, options); })()`);
    await click(tab, at('agents', 'agents_draft|'));
    await tab.wait(besides('agents', 'agents_draft|', 'Something went wrong.'), 10_000);
    assert.equal(await tab.run(claimed), false);
    assert.equal(await tab.run(valueIs('agents', 'agents_instructions|', '')), true);

    await tab.run('window.restore()');
    await click(tab, at('agents', 'agents_draft|'));
    await tab.wait(`${valueIs('agents', 'agents_instructions|', 'Design.')} && ${claimed}`, 10_000);
    assert.deepEqual(tab.errors, []);
  });
});

test('the controls of Flow and Agents have their accessibility names',{ skip, timeout: 90_000 }, async () => {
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

test('Flow and Agents mark what is switched off, also without a reload, and their saves keep the switches', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  const first = new Store(dir);
  first.saveAgent({ name: 'zz-critic', description: '', instructions: 'Criticize.', tools: ['read'], role: 'critic', dirty: true });
  first.setFlow({ ...first.flow, columns: first.flow.columns.map((column) => (column.id === 'spec' ? { ...column, critics: ['zz-critic'] } : column)) }, { dirty: true });

  /** Switches the agent as another process would. */
  const switchAgent = (name: string, on: boolean): void => {
    const other = new Store(dir);
    const { active: _active, ...agent } = other.getAgent(name)!;
    other.saveAgent(on ? agent : { ...agent, active: false });
  };
  const switchColumn = (id: string, on: boolean): void =>
    changeColumns(dir, (columns) => columns.map(({ active, ...column }) => (column.id !== id ? { ...column, ...(active === false ? { active } : {}) } : on ? column : { ...column, active: false as const })));

  await inTab(dir, async (tab) => {
    /** Whether the row of the control `key` has the mark. */
    const marked = (name: string, key: string): string => `[...${at(name, key)}.closest('.row').querySelectorAll('.badge')].some((node) => node.textContent === 'switched off')`;
    /** The chip `label` of the group `group` in the row of the column Spec. */
    const chip = (group: string, label: string): string =>
      `[...${at('flow', 'flow_column_title|spec')}.closest('.row').querySelector('[role="group"][aria-label="${group}"]').querySelectorAll('button')].find((node) => node.textContent === ${JSON.stringify(label)})`;
    const pressed = (node: string): string => `${node}?.getAttribute('aria-pressed') === 'true'`;
    const stored = () => {
      const now = new Store(dir);
      return {
        column: now.flow.columns.find((column) => column.id === 'plan')!.active,
        agents: ['spec-writer', 'zz-critic'].map((name) => now.getAgent(name)!.active),
      };
    };
    const off = { column: false, agents: [false, false] };

    await show(tab, 'Flow', 'flow_save_button|');
    assert.equal(await tab.run(marked('flow', 'flow_column_title|plan')), false);
    await tab.run('window.marker = 1');
    switchColumn('plan', false);
    switchAgent('spec-writer', false);
    switchAgent('zz-critic', false);
    await tab.wait(
      `${marked('flow', 'flow_column_title|plan')} && ${pressed(chip('Agent', 'spec-writer (switched off)'))} && ${pressed(chip('Critics (need an agent)', 'zz-critic (switched off)'))}`,
      10_000,
    );
    assert.equal(await tab.run(marked('flow', 'flow_column_title|spec')), false);

    await type(tab, 'flow', 'flow_column_limit|plan', '2');
    await click(tab, at('flow', 'flow_save_button|'));
    await until(() => new Store(dir).flow.columns.find((column) => column.id === 'plan')!.wipLimit === 2, { timeoutMs: 10_000 });
    assert.deepEqual(stored(), off);
    assert.equal(new Store(dir).flow.columns.find((column) => column.id === 'spec')!.agent, 'spec-writer');
    assert.deepEqual(new Store(dir).flow.columns.find((column) => column.id === 'spec')!.critics, ['zz-critic']);

    await show(tab, 'Agents', 'agents_edit|spec-writer');
    await tab.wait(`${marked('agents', 'agents_edit|spec-writer')} && ${marked('agents', 'agents_edit|zz-critic')}`, 10_000);
    assert.equal(await tab.run(marked('agents', 'agents_edit|planner')), false);
    await click(tab, at('agents', 'agents_edit|spec-writer'));
    await tab.wait(valueIs('agents', 'agents_name|', 'spec-writer'));
    await type(tab, 'agents', 'agents_instructions|', 'Saved while off.');
    await click(tab, at('agents', 'agents_save|spec-writer'));
    await until(() => new Store(dir).getAgent('spec-writer')!.instructions === 'Saved while off.', { timeoutMs: 10_000 });
    assert.deepEqual(stored(), off);

    // The marks go when the switches are on again.
    switchAgent('spec-writer', true);
    await tab.wait(`!${marked('agents', 'agents_edit|spec-writer')}`, 10_000);
    await show(tab, 'Flow', 'flow_save_button|');
    switchColumn('plan', true);
    await tab.wait(`!${marked('flow', 'flow_column_title|plan')} && ${pressed(chip('Agent', 'spec-writer'))}`, 10_000);
    assert.equal(await tab.run('window.marker'), 1);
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
