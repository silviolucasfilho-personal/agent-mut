import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { writeCustomization } from './owner-files.ts';
import { READ_FAILED } from '../web/board-reads.js';
import { SELECTED, drawnAgain, markApp, open, select, serve, skip, withBrowser } from './browser.ts';
import type { Tab } from './browser.ts';
import { tempProject } from './helpers.ts';

// The tabs that mostly show data, each drawn by its own module of web/ from the JSON API.

const HOST = (name: string): string => `document.querySelector('.${name}-host')`;
const textOf = (name: string): string => `${HOST(name)}.textContent`;
const has = (name: string, text: string): string => `${textOf(name)}.includes(${JSON.stringify(text)})`;
const button = (name: string, label: string): string => `[...${HOST(name)}.querySelectorAll('button')].find((node) => node.textContent === ${JSON.stringify(label)})`;
/** The header has the texts of its read. */
const HEADER_DRAWN = `document.querySelector('.app-header')?.textContent.includes('local only')`;
const editorOpen = `document.querySelector('[data-surface-type="spec"]')`;
const type = (name: string, key: string, value: string): string =>
  `(() => { const field = ${HOST(name)}.querySelector('[data-key="${key}|"]'); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input')); })()`;
const enter = (name: string, key: string): string => `${HOST(name)}.querySelector('[data-key="${key}|"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`;

/** The accessibility names of the chip groups of a tab, and the label of one of its fields. */
const groups = (name: string): string => `[...${HOST(name)}.querySelectorAll('.choices[role=group]')].map((node) => node.getAttribute('aria-label'))`;
const labelOf = (name: string, key: string): string => `${HOST(name)}.querySelector('[data-key="${key}|"]').closest('label').querySelector('.field-label').textContent`;

/** Selects the tab `title` and waits until its own content holds `text`. */
async function show(tab: Tab, title: string, text: string): Promise<void> {
  await select(tab, title);
  await tab.wait(has(title.toLowerCase(), text), 10_000);
  assert.equal(await tab.run(`${HOST(title.toLowerCase())}.getAttribute('role')`), 'tabpanel');
  assert.equal(await tab.run(`${textOf(title.toLowerCase())}.includes('Customize')`), false);
}

const step = (spec: string, agent: string, outcome: 'done' | 'failed', ago = 0) => {
  const time = new Date(Date.now() - ago).toISOString();
  return { kind: 'step' as const, id: `${agent}-${outcome}-${ago}`, time, ended: time, seconds: 3, spec, title: 'Login', column: 'build', agent, harness: 'claude', attempt: 1, outcome, modelCalls: 1 };
};

test('Archived shows the archived specs, restores one and follows a change from outside', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const first = store.createSpec({ title: 'Old login' });
  const second = store.createSpec({ title: 'Old export' });
  store.archiveSpec(first.id);
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Archived', 'Old login');
    new Store(dir).archiveSpec(second.id);
    await tab.wait(has('archived', 'Old export'), 10_000);
    await tab.run(`${HOST('archived')}.querySelector('[data-key="archived_restore|${first.id}"]').click()`);
    await tab.wait(`!${has('archived', 'Old login')}`, 10_000);
    assert.equal(server.app.runtime.context.store.getSpec(first.id)?.archived === true, false);
    assert.deepEqual(tab.errors, []);
  });
});

test('Activity filters by the button and by Enter, and follows a change from outside', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  store.log('builder', 'built the thing');
  store.log('planner', 'planned the work');
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Activity', 'built the thing');
    await tab.run(type('activity', 'activity_filter', 'planned'));
    await tab.run(`${button('activity', 'Apply filter')}.click()`);
    await tab.wait(`!${has('activity', 'built the thing')}`);
    await tab.wait(has('activity', '1 of 1 line'));
    await tab.run(type('activity', 'activity_filter', 'built'));
    await tab.run(enter('activity', 'activity_filter'));
    await tab.wait(has('activity', 'built the thing'));
    new Store(dir).log('builder', 'built from outside');
    await tab.wait(has('activity', 'built from outside'), 10_000);
    assert.deepEqual(await tab.run(groups('activity')), ['Agent']);
    assert.equal(await tab.run(labelOf('activity', 'activity_filter')), 'Filter');
    assert.deepEqual(tab.errors, []);
  });
});

test("the window's scroll position of a tab survives a tab switch and a reload", { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  for (let i = 0; i < 80; i++) store.log('builder', `line ${i}`);
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Activity', 'line 79');
    // A header that is filled in after the scroll would move the window.
    await tab.wait(HEADER_DRAWN, 10_000);
    await tab.run('window.scrollTo(0, 300)');
    await tab.wait('window.scrollY === 300');
    await select(tab, 'Board');
    await tab.run('window.scrollTo(0, 0)');
    await select(tab, 'Activity');
    await tab.wait('window.scrollY === 300');
    await tab.run('window.marker = 1');
    await tab.navigate(server.url);
    await tab.wait(`window.marker === undefined && ${HOST('activity')}?.textContent.includes('line 79') && window.scrollY === 300`, 10_000);
    assert.deepEqual(tab.errors, []);
  });
});

/**
 * In a page that finds `test.hold` in its sessionStorage, the reads of that path wait until `releaseRead()`, which is
 * there once one is waiting. They are sent without the page's time limit, which would have run out meanwhile.
 */
const HOLD_READS = `(() => {
  const path = sessionStorage.getItem('test.hold');
  if (!path) return;
  const real = window.fetch;
  let release;
  const released = new Promise((resolve) => (release = resolve));
  window.fetch = (url, options) => {
    if (!String(url).startsWith(path)) return real(url, options);
    window.releaseRead = release;
    return released.then(() => real(url, { ...options, signal: undefined }));
  };
})();`;

// The tab's own read, and the header's, whose texts make the page above the tab taller.
for (const [read, drawnMeanwhile] of [
  ['activity', 'HEADER'],
  ['header', 'TAB'],
] as const) {
  test(`the window's scroll position is restored when the ${read} read is slow after a reload`, { skip, timeout: 60_000 }, async () => {
    const dir = tempProject();
    const store = new Store(dir);
    for (let i = 0; i < 80; i++) store.log('builder', `line ${i}`);
    const server = await serve(dir);
    await withBrowser(
      [server.stop],
      async (browser) => {
        const tab = await open(browser, server.url);
        await show(tab, 'Activity', 'line 79');
        await tab.wait(HEADER_DRAWN, 10_000);
        await tab.run('window.scrollTo(0, 300)');
        await tab.wait('window.scrollY === 300');
        await tab.run(`sessionStorage.setItem('test.hold', '/api/areas/${read}'); window.marker = 1`);
        await tab.navigate(server.url);
        const tabDrawn = `${HOST('activity')}?.textContent.includes('line 79')`;
        await tab.wait(`window.marker === undefined && window.releaseRead && ${drawnMeanwhile === 'HEADER' ? HEADER_DRAWN : tabDrawn}`, 10_000);
        assert.equal(await tab.run('window.scrollY'), 0);
        await tab.run('window.releaseRead()');
        await tab.wait(`${HEADER_DRAWN} && ${tabDrawn} && window.scrollY === 300`, 10_000);
        assert.deepEqual(tab.errors, []);
      },
      HOLD_READS,
    );
  });
}

/**
 * Opens Activity scrolled to 300, reloads with the reads of the area `read` held, checks what `body` does meanwhile.
 */
async function withHeldRead(read: 'activity' | 'header', body: (tab: Tab) => Promise<void>): Promise<void> {
  const dir = tempProject();
  const store = new Store(dir);
  for (let i = 0; i < 80; i++) store.log('builder', `line ${i}`);
  const server = await serve(dir);
  await withBrowser(
    [server.stop],
    async (browser) => {
      const tab = await open(browser, server.url);
      await show(tab, 'Activity', 'line 79');
      await tab.wait(HEADER_DRAWN, 10_000);
      await tab.run('window.scrollTo(0, 300)');
      await tab.wait('window.scrollY === 300');
      await tab.run(`sessionStorage.setItem('test.hold', '/api/areas/${read}'); window.marker = 1`);
      await tab.navigate(server.url);
      await tab.wait(`window.marker === undefined && window.releaseRead && ${read === 'header' ? ACTIVITY_DRAWN : HEADER_DRAWN}`, 10_000);
      await body(tab);
      assert.deepEqual(tab.errors, []);
    },
    HOLD_READS,
  );
}

const ACTIVITY_DRAWN = `${HOST('activity')}?.textContent.includes('line 79')`;
/** The app has taken `y` as a position of a tab. */
const held = (y: number): string => `Object.values(sessionStorage).some((value) => value.includes('"y":${y}'))`;
/** Makes the page tall enough to be scrolled, whatever the tab on screen has drawn. */
const MAKE_TALL = `document.body.append(Object.assign(document.createElement('div'), { style: 'height: 3000px' }))`;

test("a person's scroll while the header read is slow is not undone when it answers", { skip, timeout: 60_000 }, async () => {
  await withHeldRead('header', async (tab) => {
    await tab.run('window.scrollTo(0, 500)');
    await tab.wait(held(500), 10_000);
    // The header grows above the tab, and the browser moves the window with it: what is on screen stays.
    const top = `${HOST('activity')}.getBoundingClientRect().top`;
    const before = await tab.run(top);
    await tab.run('window.releaseRead()');
    await tab.wait(`${HEADER_DRAWN} && Math.abs(${top} - ${before}) < 2`, 10_000);
  });
});

test("a person's scroll while the tab's read is slow is not undone when it answers", { skip, timeout: 60_000 }, async () => {
  await withHeldRead('activity', async (tab) => {
    await tab.run(`${MAKE_TALL}; window.scrollTo(0, 50)`);
    await tab.wait(held(50), 10_000);
    await tab.run('window.releaseRead()');
    await tab.wait(ACTIVITY_DRAWN, 10_000);
    assert.equal(await tab.run('window.scrollY'), 50);
  });
});

test("a tab switch while the tab's read is slow leaves the other tab where it is, and the position saved", { skip, timeout: 60_000 }, async () => {
  await withHeldRead('activity', async (tab) => {
    await tab.run(MAKE_TALL);
    await select(tab, 'Board');
    await tab.run('window.releaseRead()');
    // Drawn also while it is hidden.
    await tab.wait(ACTIVITY_DRAWN, 10_000);
    assert.equal(await tab.run('window.scrollY'), 0);
    await select(tab, 'Activity');
    await tab.wait('window.scrollY === 300', 10_000);
  });
});

test("the window's scroll position is kept when the page is reloaded before the scroll was told", { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  for (let i = 0; i < 80; i++) store.log('builder', `line ${i}`);
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Activity', 'line 79');
    await tab.wait(HEADER_DRAWN, 10_000);
    // The app hears of no scroll, as when the reload comes before the frame that would tell it.
    await tab.run(`window.addEventListener('scroll', (event) => event.stopImmediatePropagation(), true); window.scrollTo(0, 300); window.marker = 1`);
    await tab.navigate(server.url);
    await tab.wait(`window.marker === undefined && ${HEADER_DRAWN} && ${HOST('activity')}?.textContent.includes('line 79') && window.scrollY === 300`, 10_000);
    assert.deepEqual(tab.errors, []);
  });
});

test('Steps filters by a picker, opens a spec and follows a change from outside', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const spec = store.createSpec({ title: 'Login' });
  store.appendStep(step(spec.id, 'builder', 'done', 1000));
  store.appendStep(step(spec.id, 'planner', 'failed', 2000));
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Steps', '2 of 2 steps');
    assert.deepEqual(await tab.run(groups('steps')), ['Agent', 'Outcome', 'Run']);
    assert.equal(await tab.run(labelOf('steps', 'steps_spec')), 'Spec');
    await tab.run(`${button('steps', 'planner')}.click()`);
    await tab.wait(has('steps', '1 of 1 step'));
    new Store(dir).appendStep(step(spec.id, 'planner', 'done'));
    await tab.wait(has('steps', '2 of 2 steps'), 10_000);
    await tab.run(`${button('steps', 'Clear filters')}.click()`);
    await tab.wait(has('steps', '3 of 3 steps'));
    await tab.run(`${HOST('steps')}.querySelector('[data-key="steps_open|0"]').click()`);
    await tab.wait(editorOpen);
    assert.deepEqual(tab.errors, []);
  });
});

test('Enter in the Spec field of Steps applies the filter', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const first = store.createSpec({ title: 'Login' });
  const second = store.createSpec({ title: 'Export' });
  store.appendStep(step(first.id, 'builder', 'done', 1000));
  store.appendStep(step(second.id, 'builder', 'done', 2000));
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Steps', '2 of 2 steps');
    await tab.run(type('steps', 'steps_spec', second.id));
    await tab.run(enter('steps', 'steps_spec'));
    await tab.wait(has('steps', '1 of 1 step'));
    // Both steps of the fixture carry the title "Login": a row is told by its card id.
    assert.equal(await tab.run(has('steps', `${second.id} Login`)), true);
    assert.equal(await tab.run(has('steps', `${first.id} Login`)), false);
    await tab.run(type('steps', 'steps_spec', 'nonsense'));
    await tab.run(enter('steps', 'steps_spec'));
    await tab.wait(has('steps', 'Enter an issue number or a card id'));
    assert.deepEqual(tab.errors, []);
  });
});

test("a refused action's message stands next to the row whose button was pressed", { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  for (const title of ['One', 'Two', 'Three']) store.archiveSpec(store.createSpec({ title }).id);
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Archived', 'Three');
    // The restore is answered with a refusal and does not reach the app.
    await tab.run(`(() => { const real = window.fetch; window.fetch = (url, options) => String(options?.body).includes('"spec.restore"') ? Promise.resolve(new Response('{"failure":"Not restored."}', { status: 200 })) : real(url, options); })()`);
    const third = `${HOST('archived')}.querySelectorAll('[data-key^="archived_restore|"]')[2]`;
    await tab.run(`${third}.click()`);
    await tab.wait(`${third}.nextElementSibling?.textContent.includes('Not restored.')`);
    assert.equal(await tab.run(`document.querySelectorAll('.failure-note').length`), 1);
    assert.deepEqual(tab.errors, []);
  });
});

test('Insights picks a period, draws the chart, sets the Steps filter and follows a change from outside', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const spec = store.createSpec({ title: 'Login' });
  store.appendStep(step(spec.id, 'builder', 'done', 3 * 86_400_000));
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Insights', 'Steps: 1');
    assert.deepEqual(await tab.run(groups('insights')), ['Period']);
    await tab.wait(`${HOST('insights')}.querySelector('.mermaid[aria-label="Steps per day"] svg')`, 30_000);
    await tab.run(`${button('insights', '24 hours')}.click()`);
    await tab.wait(has('insights', 'No agent steps in this period.'));
    new Store(dir).appendStep(step(spec.id, 'planner', 'done'));
    await tab.wait(has('insights', 'Steps: 1'), 10_000);
    await tab.run(`${button('insights', 'Show steps')}.click()`);
    await tab.wait(`document.body.textContent.includes('Filter set: open the Steps tab.')`);
    await show(tab, 'Steps', '1 of 1 step');
    assert.deepEqual(tab.errors, []);
  });
});

test('Dependencies draws the graph, opens a spec by key and follows a change from outside', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const first = store.createSpec({ title: 'Alpha' });
  const second = store.createSpec({ title: 'Beta' });
  store.saveSpec({ ...second, dependencies: [first.id] });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Dependencies', 'Alpha');
    const graph = `${HOST('dependencies')}.querySelector('svg.dep-graph')`;
    assert.equal(await tab.run(`${graph}.getAttribute('aria-label')`), 'Dependencies between specs');
    assert.equal(await tab.run(`${graph}.querySelectorAll('line.dep-edge').length`), 1);
    new Store(dir).createSpec({ title: 'Gamma' });
    await tab.wait(has('dependencies', 'Gamma'), 10_000);
    const node = `${graph}.querySelector('[data-key="dependencies_graph|${first.id}"]')`;
    assert.deepEqual(await tab.run(`[${node}.getAttribute('role'), ${node}.getAttribute('tabindex')]`), ['button', '0']);
    await tab.run(`${node}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await tab.wait(editorOpen);
    assert.deepEqual(tab.errors, []);
  });
});

test('Files opens a file rendered, follows its content from outside and shows the list when it is gone', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  mkdirSync(join(dir, 'docs'));
  const file = join(dir, 'docs', 'notes.md');
  writeFileSync(file, '# Notes\n\nFirst text.\n');
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Files', 'docs/notes.md');
    await tab.run(`${button('files', 'docs/notes.md')}.click()`);
    await tab.wait(`${HOST('files')}.querySelector('.md-document h1')?.textContent === 'Notes'`);
    writeFileSync(file, '# Notes\n\nChanged from outside, and longer.\n');
    await tab.wait(has('files', 'Changed from outside'), 10_000);
    await tab.run('window.marker = 1');
    await tab.navigate(server.url);
    await tab.wait(`window.marker === undefined && ${HOST('files')}?.querySelector('.md-document')`, 10_000);
    rmSync(file);
    await tab.wait(`!${HOST('files')}.querySelector('.md-document') && !${has('files', 'Back to the files')}`, 30_000);
    assert.deepEqual(tab.errors, []);
  });
});

test('a failed read of a tab shows the standard message in its place', { skip, timeout: 60_000 }, async () => {
  const server = await serve(tempProject());
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await tab.wait(`${HOST('board')}.querySelector('.kanban-column')`);
    await tab.run(`(() => { const real = window.fetch; window.fetch = (url, options) => String(url).includes('/api/areas/') ? Promise.resolve(new Response('{}', { status: 500 })) : real(url, options); })()`);
    for (const title of ['Dependencies', 'Archived', 'Activity', 'Steps', 'Insights', 'Files']) {
      await select(tab, title);
      await tab.wait(`${HOST(title.toLowerCase())}.querySelector('[role=alert]')?.textContent === ${JSON.stringify(READ_FAILED)}`);
    }
  });
});

test('a saved customization of these tabs has no effect in the web app and stays as it was', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  new Store(dir).log('builder', 'built the thing');
  writeCustomization(join(dir, '.agent-mut'), 'activity', [{ op: 'hide', target: 'activity_count' }]);
  const file = join(dir, '.agent-mut', 'views', 'custom', 'activity.json');
  const before = readFileSync(file, 'utf8');
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await show(tab, 'Activity', 'built the thing');
    assert.match(await tab.run(textOf('activity')), /\d+ of \d+ lines?/);
    assert.doesNotMatch(await tab.run(textOf('activity')), /Customized/);
    assert.equal(readFileSync(file, 'utf8'), before);
  });
});

for (const width of [800, 1200]) {
  test(`the Activity tab and its filter survive a restart (${width} px)`, { skip, timeout: 60_000 }, async () => {
    const dir = tempProject();
    const store = new Store(dir);
    store.log('builder', 'built the thing');
    store.log('planner', 'planned the work');
    let server = await serve(dir);
    await withBrowser([() => server.stop()], async (browser) => {
      const tab = await open(browser, server.url, width);
      await show(tab, 'Activity', 'built the thing');
      await tab.run(type('activity', 'activity_filter', 'planned'));
      await tab.run(`${button('activity', 'Apply filter')}.click()`);
      await tab.wait(`!${has('activity', 'built the thing')}`);

      await markApp(tab);
      await server.stop();
      server = await serve(dir, server.port);
      await drawnAgain(tab);
      new Store(dir).log('planner', 'planned after the restart');
      await tab.wait(has('activity', 'planned after the restart'), 10_000);
      assert.equal(await tab.run(SELECTED), 'Activity');
      assert.equal(await tab.run(`${HOST('activity')}.querySelector('[data-key="activity_filter|"]').value`), 'planned');
      assert.equal(await tab.run(has('activity', 'built the thing')), false);
    });
  });
}
