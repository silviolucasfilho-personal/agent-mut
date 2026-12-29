import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { readRules } from '../src/core/flow.ts';
import { writeCustomization } from './owner-files.ts';
import { CHAT, SELECTED, closeChat, drawnAgain, markApp, open, openChat, select, serve, skip, sleep, withBrowser } from './browser.ts';
import type { Browser, Tab } from './browser.ts';
import { tempProject } from './helpers.ts';

// The Board of the web app, drawn by web/board.js from the JSON API.

const BOARD = `document.querySelector('.board-host')`;
const card = (id: string): string => `document.querySelector('.board-host [data-card="${id}"]')`;
const column = (id: string): string => `document.querySelector('.board-host [data-column="${id}"]')`;
const inColumn = (id: string, spec: string): string => `${column(id)}?.querySelector('[data-card="${spec}"]')`;
const chip = (mode: string): string => `document.querySelector('[data-key="board_done_filter|${mode}"]')`;
const PRESSED = `document.querySelector('.board-host .chip[aria-pressed=true]')?.dataset.key`;
const editorOpen = `document.querySelector('[data-surface-type="spec"]')`;

async function openBoard(browser: Browser, url: string, width = 1200): Promise<Tab> {
  const tab = await open(browser, url, width);
  await tab.wait(`${BOARD}?.querySelector('.kanban-column')`);
  return tab;
}

/** Drags the card `spec` onto the column `to`, as the events of a browser go. */
const drag = (tab: Tab, spec: string, to: string): Promise<unknown> =>
  tab.run(`(() => {
    const data = new DataTransfer();
    const card = ${card(spec)};
    const target = ${column(to)}.closest('.kanban-column');
    const fire = (node, type) => node.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
    fire(card, 'dragstart');
    fire(target, 'dragover');
    fire(target, 'drop');
    fire(card, 'dragend');
  })()`);

test('the Board shows its content and actions, and a card opens its spec by click and by key', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const spec = store.createSpec({ title: 'Login' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await openBoard(browser, server.url);
    await tab.wait(card(spec.id));
    const labels = await tab.run(`[...${BOARD}.querySelectorAll('button')].map((node) => node.textContent)`);
    for (const label of ['Start run', 'Stop run', 'Report', 'Start iteration', 'Add spec']) assert.ok(labels.includes(label), label);
    assert.equal(labels.includes('Customize'), false);
    assert.deepEqual(await tab.run(`[...${BOARD}.querySelectorAll('.kanban-column')].map((node) => node.getAttribute('aria-label'))`), store.flow.columns.map((one) => (one.agent ? `${one.title} · ${one.agent}` : one.title)));
    assert.deepEqual(await tab.run(`[${card(spec.id)}.getAttribute('role'), ${card(spec.id)}.tabIndex, ${card(spec.id)}.draggable]`), ['button', 0, true]);
    assert.match(await tab.run(`${card(spec.id)}.textContent`), /Login.*local.*not shared/);
    assert.match(await tab.run(`${BOARD}.textContent`), /0 of 0/);

    await tab.run(`${card(spec.id)}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await tab.wait(editorOpen);
    await tab.run(`${editorOpen}.querySelector('.panel-close').click()`);
    await tab.wait(`!${editorOpen}`);
    await tab.run(`${card(spec.id)}.click()`);
    await tab.wait(editorOpen);
    await tab.run(`${editorOpen}.querySelector('.panel-close').click()`);

    await tab.run(`(() => { const field = ${BOARD}.querySelector('[data-input="title"]'); field.value = 'Logout'; field.dispatchEvent(new Event('input')); })()`);
    await tab.run(`${BOARD}.querySelector('[data-key="board_add_spec|"]').click()`);
    await tab.wait(`${BOARD}.textContent.includes('Logout')`);
    await tab.wait(`${BOARD}.querySelector('[data-input="title"]').value === ''`);
    assert.deepEqual(tab.errors, []);
  });
});

test('a drag moves a card, a refused one says why, and a change from the command line appears', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  store.setFlow({ ...store.flow, rules: readRules({ allowedMoves: { plan: [] } }, store.flow.columns) }, { dirty: true });
  const free = store.createSpec({ title: 'Free' });
  const held = store.createSpec({ title: 'Held', column: 'plan' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await openBoard(browser, server.url);
    await tab.wait(card(free.id));
    await drag(tab, free.id, 'review');
    await tab.wait(inColumn('review', free.id));

    await drag(tab, held.id, 'build');
    await tab.wait(`document.body.textContent.includes('Plan cannot move anywhere')`);
    assert.equal(await tab.run(`!!${inColumn('plan', held.id)}`), true);

    // Another process writes the files: the state stream tells of it, also in a window that has no stream of its own.
    const second = await openBoard(browser, server.url);
    new Store(dir).createSpec({ title: 'From outside' });
    await tab.wait(`${BOARD}.textContent.includes('From outside')`, 10_000);
    await second.wait(`${BOARD}.textContent.includes('From outside')`, 10_000);

    // A change made in the app, as an agent makes one.
    const inside = server.app.runtime.context.store;
    inside.setHumanNeeded(free.id, 'Unsure');
    await tab.wait(`${card(free.id)}.textContent.includes('human needed')`);
    inside.setHumanNeeded(free.id, undefined);
    await tab.wait(`!${card(free.id)}.textContent.includes('human needed')`);

    inside.setRunning(free.id, true);
    await tab.wait(`${card(free.id)}.textContent.includes('agent working')`);
    inside.setRunning(free.id, false);
    await tab.wait(`!${card(free.id)}.textContent.includes('agent working')`);

    await tab.wait(`${card(free.id)}.textContent.includes('not shared')`);
    inside.saveSpec({ ...inside.getSpec(free.id)!, dirty: false });
    await tab.wait(`!${card(free.id)}.textContent.includes('not shared')`);
    inside.saveSpec({ ...inside.getSpec(free.id)!, dirty: true });
    await tab.wait(`${card(free.id)}.textContent.includes('not shared')`);

    // A card that an agent moves.
    inside.saveSpec({ ...inside.getSpec(free.id)!, column: 'plan' });
    await tab.wait(inColumn('plan', free.id));

    inside.setFlow({ ...inside.flow, columns: inside.flow.columns.map((one) => (one.id === 'backlog' ? { ...one, agent: 'scribe', wipLimit: 7 } : one)) }, { dirty: true });
    const header = `${column('backlog')}.closest('.kanban-column').querySelector('.kanban-header').textContent`;
    await tab.wait(`/· scribe\\d+\\/7$/.test(${header})`);

    const run = { id: 'r1', status: 'running' as const, startedAt: new Date().toISOString(), limits: { maxSpecs: 5, maxRounds: 3, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 0, seconds: 0 } };
    inside.saveRun(run);
    await tab.wait(`${BOARD}.textContent.includes('Run r1 running')`);
    inside.saveRun({ ...run, status: 'finished', stopReason: 'nothing left to do' });
    await tab.wait(`${BOARD}.textContent.includes('Run r1 finished: nothing left to do')`);
    assert.deepEqual(tab.errors, []);
  });
});

test('a switched-off column is left out while empty, and stays marked while it holds a card', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const spec = store.createSpec({ title: 'Stranded', column: 'plan' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await openBoard(browser, server.url);
    await tab.wait(inColumn('plan', spec.id));
    const inside = server.app.runtime.context.store;
    /** Stored as a sync or `rebuild` may leave it: no action switches off a column that holds cards. */
    const setOff = (...off: string[]): void =>
      inside.setFlow({ ...inside.flow, columns: inside.flow.columns.map(({ active: _active, ...one }) => (off.includes(one.id) ? { ...one, active: false as const } : one)) }, { dirty: true });
    const section = (id: string): string => `${column(id)}?.closest('.kanban-column')`;
    const mark = (id: string): string => `${section(id)}?.querySelector('.kanban-off-mark')`;
    /** Whether the column takes a card that is dragged over it: it then cancels the event. */
    const takes = (id: string): Promise<unknown> =>
      tab.run(`(() => {
        const data = new DataTransfer();
        const fire = (node, type) => node.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
        fire(${card(spec.id)}, 'dragstart');
        const taken = !fire(${section(id)}, 'dragover');
        ${section(id)}.classList.remove('kanban-over');
        fire(${card(spec.id)}, 'dragend');
        return taken;
      })()`);

    // An empty one goes without a reload, and comes back when it is switched on.
    await tab.run('window.marker = 1');
    setOff('spec');
    await tab.wait(`!${column('spec')}`);
    setOff();
    await tab.wait(column('spec'));

    setOff('plan', 'spec');
    await tab.wait(`${mark('plan')}?.textContent === 'switched off' && !${column('spec')}`);
    assert.equal(await tab.run(`!!${inColumn('plan', spec.id)}`), true);
    assert.match(await tab.run(`${section('plan')}.getAttribute('aria-label')`), /· switched off$/);
    assert.equal(await tab.run(`!!${mark('backlog')}`), false);
    assert.equal(await takes('plan'), false);
    assert.equal(await takes('backlog'), true);

    await drag(tab, spec.id, 'backlog');
    await tab.wait(`${inColumn('backlog', spec.id)} && !${column('plan')}`);
    assert.equal(await tab.run('window.marker'), 1);
    assert.deepEqual(tab.errors, []);
  });
});

test('Space opens a card, the pull request link does not, and Enter in the New spec field adds the spec', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const spec = store.createSpec({ title: 'Login' });
  store.saveSpec({ ...spec, pullRequests: [{ number: 7, url: 'https://example.invalid/pull/7', open: true }] });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await openBoard(browser, server.url);
    const link = `${card(spec.id)}?.querySelector('a')`;
    await tab.wait(link);
    await tab.run(`(() => {
      const link = ${link};
      link.addEventListener('click', (event) => event.preventDefault());
      link.click();
      for (const key of ['Enter', ' ']) link.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    })()`);
    await sleep(500);
    assert.equal(await tab.run(`!!${editorOpen}`), false);
    await tab.run(`${card(spec.id)}.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))`);
    await tab.wait(editorOpen);
    await tab.run(`${editorOpen}.querySelector('.panel-close').click()`);

    await tab.run(`(() => {
      const field = ${BOARD}.querySelector('[data-input="title"]');
      field.value = 'Logout';
      field.dispatchEvent(new Event('input'));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await tab.wait(`[...${BOARD}.querySelectorAll('.kanban-card')].some((node) => node.textContent.includes('Logout'))`);
    await tab.wait(`${BOARD}.querySelector('[data-input="title"]').value === ''`);
    assert.deepEqual(tab.errors, []);
  });
});

test('Report, Stop run and the iteration buttons act from the Board, and a refusal shows next to its button', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await openBoard(browser, server.url);
    const press = (id: string): Promise<unknown> => tab.run(`${BOARD}.querySelector('[data-key="${id}|"]').click()`);
    const type = (name: string, value: string): Promise<unknown> =>
      tab.run(`(() => { const field = ${BOARD}.querySelector('[data-input="${name}"]'); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input')); })()`);
    const report = `document.querySelector('[data-surface-type="run_report"]')`;

    await press('run_report_button');
    await tab.wait(`${BOARD}.querySelector('[data-key="run_report_button|"]').nextElementSibling?.textContent.includes('No run yet.')`);
    server.app.runtime.context.store.saveRun({ id: 'r1', status: 'finished', startedAt: new Date().toISOString(), limits: { maxSpecs: 5, maxRounds: 3, maxParallelBuilds: 1 }, specs: [], steps: [], use: { agentRuns: 0, seconds: 0 } });
    await tab.wait(`${BOARD}.textContent.includes('Run r1 finished')`);
    await press('run_report_button');
    await tab.wait(`${report}?.textContent.includes('Run report')`);
    await tab.run(`${report}.querySelector('.panel-close').click()`);

    await press('run_stop_button');
    await tab.wait(`document.body.textContent.includes('No run is going.')`);

    await type('iteration', 'Fix the build');
    await press('iteration_start_button');
    await tab.wait(`${BOARD}.textContent.includes('Open iteration: "Fix the build"')`);
    await type('outcome', 'It passes.');
    await press('iteration_end_button');
    await tab.wait(`${BOARD}.querySelector('[data-input="iteration"]')?.value === ''`);
    assert.deepEqual(tab.errors, []);
  });
});

test('two windows keep their own tab and Done filter, and a reload keeps them', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const first = await openBoard(browser, server.url);
    const second = await openBoard(browser, server.url);
    await first.run(`${chip('all')}.click()`);
    await select(first, 'Flow');
    assert.equal(await second.run(SELECTED), 'Board');
    assert.equal(await second.run(PRESSED), 'board_done_filter|default');
    await first.run('window.marker = 1');
    await first.navigate(server.url);
    await first.wait(`window.marker === undefined && ${SELECTED} === 'Flow'`);
    await select(first, 'Board');
    await first.wait(`${PRESSED} === 'board_done_filter|all'`);
    assert.equal(await second.run(PRESSED), 'board_done_filter|default');
  });
});

test('the shell element stays the same node when another tab, a panel and the chat are drawn', { skip, timeout: 60_000 }, async () => {
  for (const width of [800, 1200]) {
    const server = await serve(tempProject());
    await withBrowser([server.stop], async (browser) => {
      const tab = await openBoard(browser, server.url, width);
      await tab.run(`window.slot = document.querySelector('.shell-slot')`);
      const same = `document.querySelector('.shell-slot') === window.slot && !!${BOARD}.querySelector('.kanban-column')`;
      await select(tab, 'Flow');
      assert.equal(await tab.run(`${BOARD}.hidden`), true);
      await select(tab, 'Board');
      await openChat(tab, 'x');
      await closeChat(tab);
      await tab.run(`document.querySelector('[data-key="settings_button|"]').click()`);
      await tab.wait(`document.querySelector('[data-surface-type="settings"]')`);
      assert.equal(await tab.run(same), true);
      assert.deepEqual(tab.errors, []);
    });
  }
});

test('a saved Board customization has no effect on the web app and stays as it was', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  writeCustomization(join(dir, '.agent-mut'), 'board', [{ op: 'hide', target: 'iteration_row' }]);
  const file = join(dir, '.agent-mut', 'views', 'custom', 'board.json');
  const before = readFileSync(file, 'utf8');
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await openBoard(browser, server.url);
    const text = await tab.run(`document.querySelector('#app').textContent`);
    assert.match(text, /Start iteration/);
    assert.doesNotMatch(text, /Customized|Customize/);
    assert.equal(readFileSync(file, 'utf8'), before);
  });
});

for (const width of [800, 1200]) {
  test(`scroll, filter and tab survive a change from outside and a restart with the Board open (${width} px)`, { skip, timeout: 60_000 }, async () => {
    const dir = tempProject();
    const store = new Store(dir);
    for (let i = 0; i < 30; i++) store.createSpec({ title: `Spec ${i}` });
    let server = await serve(dir);
    await withBrowser([() => server.stop()], async (browser) => {
      const tab = await openBoard(browser, server.url, width);
      await tab.wait(card('s30'));
      await openChat(tab, 'half a thought');
      await tab.run(`${chip('all')}.click()`);
      await tab.run(`${column('backlog')}.scrollTop = 150`);
      // Sideways only where the Board is wider than the window for sure: a clamped position is not kept.
      const sideways = width === 800 ? 120 : 0;
      await tab.run(`${BOARD}.querySelector('.board-row').scrollLeft = ${sideways}`);
      await sleep(200);
      const where = `[${column('backlog')}.scrollTop, ${BOARD}.querySelector('.board-row').scrollLeft, ${PRESSED}]`;
      const expected = [150, sideways, 'board_done_filter|all'];

      new Store(dir).createSpec({ title: 'From outside' });
      await tab.wait(`${BOARD}.textContent.includes('From outside')`, 10_000);
      assert.deepEqual(await tab.run(where), expected);

      await markApp(tab);
      await server.stop();
      server = await serve(dir, server.port);
      await drawnAgain(tab);
      await sleep(2000);
      assert.equal(await tab.run(SELECTED), 'Board');
      await closeChat(tab);
      await tab.wait(`!${CHAT}`);
      assert.deepEqual(await tab.run(where), expected);

      // The stream of the new start: a later change still appears.
      new Store(dir).createSpec({ title: 'After the restart' });
      await tab.wait(`${BOARD}.textContent.includes('After the restart')`, 10_000);

      // Also from another tab, with a reload there.
      await select(tab, 'Flow');
      await tab.run('window.marker = 1');
      await tab.navigate(server.url);
      await tab.wait(`window.marker === undefined && ${SELECTED} === 'Flow'`);
      await select(tab, 'Board');
      await tab.wait(card('s30'));
      await sleep(200);
      assert.deepEqual(await tab.run(where), expected);
    });
  });
}
