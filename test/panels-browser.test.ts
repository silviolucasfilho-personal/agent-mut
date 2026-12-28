import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { traceRepo } from '../src/agents/step-trace.ts';
import { LANGFUSE_SEARCH_FIRST } from '../src/agents/views/data.ts';
import { missingItem } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import { LANGFUSE_OFF } from '../src/langfuse-commands.ts';
import { SEARCH_FIRST, runGone } from '../web/panel-views.js';
import { CHAT, closeChat, drawnAgain, markApp, open, openChat, serve, skip, sleep, withBrowser } from './browser.ts';
import type { Tab } from './browser.ts';
import { FakeLangfuseReader, FakeLlm, RecordingLangfuse, tempProject } from './helpers.ts';

// The panels of the panel host (web/panels.js): Settings, Health, Langfuse, the trace tree and the run report.

const KINDS = ['settings', 'health', 'langfuse', 'run_report', 'trace_tree'];
const panel = (kind: string): string => `document.querySelector('[data-surface-type="${kind}"]')`;
const count = (kind: string): string => `document.querySelectorAll('[data-surface-type="${kind}"]').length`;
const has = (kind: string, text: string): string => `${panel(kind)}?.textContent.includes(${JSON.stringify(text)})`;
const control = (kind: string, key: string): string => `${panel(kind)}.querySelector('[data-key="${key}"]')`;
/** Waits until `selector` is on the page and can be pressed (the Board draws once it has read), and presses it once. */
const click = (tab: Tab, selector: string): Promise<unknown> =>
  tab.wait(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node || node.disabled) return false; node.click(); return true; })()`, 10_000);
const press = (tab: Tab, key: string): Promise<unknown> => click(tab, `[data-key="${key}"]`);
const escape = (tab: Tab): Promise<unknown> => tab.run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
const focused = `document.activeElement?.dataset.key`;
/** Types into a field as a person does: the field has the focus. */
const type = (tab: Tab, kind: string, key: string, value: string): Promise<unknown> =>
  tab.run(`(() => { const field = ${control(kind, key)}; field.focus(); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input')); })()`);

const RUN = { id: 'r1', status: 'finished' as const, startedAt: '2026-01-15T12:00:00.000Z', limits: { maxSpecs: 5, maxRounds: 3, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 0, seconds: 0 } };

/** A project with a run and a spec with an issue, and what gives its app Langfuse with one trace of that issue. */
function traced() {
  const dir = tempProject();
  const store = new Store(dir);
  store.saveRun(RUN);
  const spec = store.createSpec({ title: 'Traced' });
  store.saveSpec({ ...spec, issue: 7 });
  const reader = new FakeLangfuseReader();
  const more = { langfuse: new RecordingLangfuse(), reader };
  const serveTraced = async (port = 0) => {
    const server = await serve(dir, port, undefined, more);
    reader.rows.length = 0;
    reader.rows.push({ id: 'o1', traceId: 't1', name: 'builder', type: 'agent', startTime: '2026-01-01T10:00:00.000Z', sessionId: `${traceRepo(server.app.runtime.context)}#7`, metadata: { step: 'builder', issue: '7', outcome: 'done' } });
    return server;
  };
  return { dir, spec, serve: serveTraced };
}

test('the copies of the server sentences are the server ones', () => {
  assert.equal(runGone('r9'), missingItem({ outcome: 'nothing' }, 'run', 'r9').text);
  assert.equal(SEARCH_FIRST, LANGFUSE_SEARCH_FIRST);
});

test('the header opens Settings, Health and Langfuse once each, in one window, and Escape returns the focus', { skip, timeout: 90_000 }, async () => {
  const server = await serve(tempProject());
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    for (const [kind, button, text] of [
      ['settings', 'settings_button|', 'Provider'],
      ['health', 'health_button|', 'checked at'],
      ['langfuse', 'langfuse_button|', LANGFUSE_OFF],
    ] as const) {
      await press(tab, button);
      await tab.wait(has(kind, text), 30_000);
      await sleep(300);
      assert.equal(await tab.run(count(kind)), 1);
      assert.equal(await other.run(count(kind)), 0);
      assert.equal(await tab.run(`${panel(kind)}.contains(document.activeElement)`), true, `${kind}: focus inside`);
      // Tab goes round inside the panel.
      for (let i = 0; i < 12; i++) await tab.run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))`);
      assert.equal(await tab.run(`${panel(kind)}.contains(document.activeElement)`), true, `${kind}: Tab stays inside`);
      await escape(tab);
      assert.equal(await tab.run(count(kind)), 0);
      assert.equal(await tab.run(focused), button);
    }
    assert.deepEqual([...tab.errors, ...other.errors], []);
  });
});

test('Settings keeps a draft, says when it was changed outside, saves, and shows a refusal by its button', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    await press(tab, 'settings_button|');
    await tab.wait(has('settings', 'Now: '));
    await type(tab, 'settings', 'settings_model|', 'my-model');
    new Store(dir).setAssistant({ harness: 'claude', model: 'theirs' });
    await tab.wait(has('settings', 'Changed outside this window.'), 10_000);
    assert.equal(await tab.run(`${control('settings', 'settings_model|')}.value`), 'my-model');
    assert.equal(await tab.run(focused), 'settings_model|');
    assert.equal(await tab.run(`${control('settings', 'settings_save|')}.disabled`), true);

    await markApp(tab);
    await server.stop();
    server = await serve(dir, server.port);
    await drawnAgain(tab);
    await tab.wait(`${control('settings', 'settings_model|')}?.value === 'my-model'`, 10_000);
    assert.equal(new Store(dir).assistantSetting().model, 'theirs');

    await press(tab, 'draft_keep|settings');
    await tab.wait(`${control('settings', 'settings_save|')}.disabled === false`);
    await tab.run(`(() => { window.real = window.fetch; window.fetch = (url, options) => String(options?.body).includes('"settings.save"') ? Promise.resolve(new Response('{"failure":"Not saved."}', { status: 200 })) : window.real(url, options); })()`);
    await press(tab, 'settings_save|');
    await tab.wait(`${control('settings', 'settings_save|')}.nextElementSibling?.textContent.includes('Not saved.')`);
    assert.equal(new Store(dir).assistantSetting().model, 'theirs');

    // A reload forgets the send that was never answered.
    await tab.run('window.marker = 1');
    await tab.navigate(server.url);
    await tab.wait(`window.marker === undefined && ${control('settings', 'settings_model|')}?.value === 'my-model'`, 10_000);
    await press(tab, 'settings_save|');
    await tab.wait(`!${panel('settings')}`, 10_000);
    assert.equal(new Store(dir).assistantSetting().model, 'my-model');
    assert.deepEqual(tab.errors, []);
  });
});

test('a hidden model cannot be saved and stays as it is stored', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  process.env.AGENT_MUT_PANEL_TOKEN = 'verysecretvalue';
  try {
    new Store(dir).setAssistant({ harness: 'claude', model: 'verysecretvalue' });
    const server = await serve(dir);
    await withBrowser([server.stop], async (browser) => {
      const tab = await open(browser, server.url);
      await press(tab, 'settings_button|');
      await tab.wait(has('settings', 'Part of this text is hidden'));
      assert.equal(await tab.run(`${control('settings', 'settings_save|')}.disabled`), true);
      assert.equal(await tab.run(`${control('settings', 'settings_model|')}.readOnly`), true);
      assert.equal(new Store(dir).assistantSetting().model, 'verysecretvalue');
    });
  } finally {
    delete process.env.AGENT_MUT_PANEL_TOKEN;
  }
});

test('a report of a run that is gone closes its panel and says so once', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  new Store(dir).saveRun(RUN);
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    const said = `[...document.querySelectorAll('.failure-note span')].filter((node) => node.textContent === ${JSON.stringify(runGone('r1'))}).length`;
    await press(tab, 'run_report_button|');
    await tab.wait(has('run_report', 'Run report'));
    assert.equal(await tab.run(count('run_report')), 1);
    rmSync(join(dir, '.agent-mut', 'runs', 'r1.json'));
    await tab.wait(`!${panel('run_report')}`, 10_000);
    await tab.wait(`${said} === 1`);

    // Gone while the app was down. The note of the first time goes, so that the next one is told apart from it.
    await click(tab, '.failure-note .failure-close');
    await tab.wait(`${said} === 0`);
    new Store(dir).saveRun(RUN);
    await markApp(tab);
    await server.stop();
    server = await serve(dir, server.port);
    await drawnAgain(tab);
    await press(tab, 'run_report_button|');
    await tab.wait(has('run_report', 'Run report'), 10_000);
    await server.stop();
    rmSync(join(dir, '.agent-mut', 'runs', 'r1.json'));
    server = await serve(dir, server.port);
    await tab.wait(`!${panel('run_report')}`, 10_000);
    await tab.wait(`${said} === 1`);
    assert.deepEqual(tab.errors, []);
  });
});

test('the trace tree opens from the spec panel, over it, and closing it leaves the spec panel', { skip, timeout: 60_000 }, async () => {
  const made = traced();
  const server = await made.serve();
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await click(tab, `.board-host [data-card="${made.spec.id}"]`);
    const button = `${panel('spec_editor')}?.querySelector('[data-key^="trace_tree_button|"]')`;
    await tab.wait(button, 10_000);
    const key = await tab.run(`${button}.dataset.key`);
    await tab.run(`${button}.click()`);
    await tab.wait(`${panel('trace_tree')}?.querySelector('[role=treeitem]')`, 10_000);
    assert.equal(await tab.run(count('trace_tree')), 1);

    // It stays on top through a reload, when the renderer draws the spec panel again.
    await tab.run('window.marker = 1');
    await tab.navigate(server.url);
    await tab.wait(`window.marker === undefined && ${panel('spec_editor')} && ${panel('trace_tree')}?.querySelector('[role=treeitem]')`, 10_000);
    await sleep(500);
    assert.equal(await tab.run(`[...document.body.children].filter((node) => node.classList.contains('modal-backdrop')).at(-1).dataset.surfaceId`), 'trace_tree');
    await escape(tab);
    assert.equal(await tab.run(count('trace_tree')), 0);
    assert.equal(await tab.run(count('spec_editor')), 1);
    assert.equal(await tab.run(focused), key);
    assert.deepEqual(tab.errors, []);
  });
});

test('a panel opens over the docked chat, and Escape closes only the panel', { skip, timeout: 60_000 }, async () => {
  const server = await serve(tempProject());
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openChat(tab, 'kept');
    await press(tab, 'settings_button|');
    await tab.wait(has('settings', 'Provider'));
    await escape(tab);
    assert.equal(await tab.run(count('settings')), 0);
    assert.equal(await tab.run(`!!${CHAT}`), true);
    await closeChat(tab);
  });
});

test('the settings that the assistant opens show in the window that asked only', { skip, timeout: 60_000 }, async () => {
  const llm = new FakeLlm([{ reply: 'Here are the settings.', operations: [{ op: 'openSettings' }] }, { reply: 'A second answer.' }]);
  const server = await serve(tempProject(), 0, llm);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    const ask = async (from: Tab, text: string) => {
      await from.run(`(() => { const field = document.querySelector('[data-key="ask_prompt|"]'); field.value = ${JSON.stringify(text)}; field.dispatchEvent(new Event('input')); })()`);
      await press(from, 'ask_button|');
    };
    await ask(tab, 'Change the model.');
    await tab.wait(has('settings', 'Provider'), 10_000);
    assert.equal(await tab.run(count('settings')), 1);
    // The other window has the answer to its own question, which the stream sends after the first view.
    await ask(other, 'And then?');
    await other.wait(`${CHAT}?.textContent.includes('A second answer.')`, 10_000);
    assert.equal(await other.run(count('settings')), 0);
    assert.equal(await tab.run(count('settings')), 1);
    await escape(tab);
    assert.equal(await tab.run(focused), 'ask_button|');
  });
});

for (const width of [800, 1200]) {
  test(`after a restart each open panel is there and can be closed (${width} px)`, { skip, timeout: 90_000 }, async () => {
    const made = traced();
    let server = await made.serve();
    await withBrowser([() => server.stop()], async (browser) => {
      const tab = await open(browser, server.url, width);
      // Pressed by script: the panel on top covers the buttons.
      await press(tab, 'run_report_button|');
      await tab.wait(has('run_report', 'Run report'));
      for (const button of ['settings_button|', 'health_button|', 'langfuse_button|']) await press(tab, button);
      await tab.wait(has('langfuse', 'Traces'));
      await tab.run(`${control('langfuse', 'langfuse_search|')}.click()`);
      await tab.wait(`${control('langfuse', 'langfuse_trace_tree|t1')}`, 10_000);
      await tab.run(`${control('langfuse', 'langfuse_trace_tree|t1')}.click()`);
      await tab.wait(`${panel('trace_tree')}?.querySelector('[role=treeitem]')`, 10_000);

      await markApp(tab);
      await server.stop();
      server = await made.serve(server.port);
      await drawnAgain(tab);
      await tab.wait(`${panel('trace_tree')}?.querySelector('[role=treeitem]')`, 10_000);
      for (const kind of KINDS) assert.equal(await tab.run(count(kind)), 1, kind);
      for (const kind of ['trace_tree', 'langfuse', 'health', 'settings', 'run_report']) {
        await tab.run(`${panel(kind)}.querySelector('.panel-close').click()`);
        assert.equal(await tab.run(count(kind)), 0, kind);
      }
      assert.deepEqual(tab.errors, []);
    });
  });
}
