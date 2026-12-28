import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { traceRepo } from '../src/agents/step-trace.ts';
import { Bus } from '../src/bus/bus.ts';
import { missingItem } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import { syncAll } from '../src/github/sync.ts';
import { HIDDEN } from '../web/drafts.js';
import { specGone } from '../web/spec-panel.js';
import { drawnAgain, markApp, open, select, serve, skip, withBrowser } from './browser.ts';
import type { Tab } from './browser.ts';
import { FakeGitHub, FakeLangfuseReader, FakeLlm, RecordingLangfuse, tempProject, until } from './helpers.ts';

// The spec panel of the panel host (web/spec-panel.js). Some tests give a window the panel as one that it keeps open,
// which the host shows after a reload; the others open it from the app's own controls.

const panel = (kind: string): string => `document.querySelector('[data-surface-type="${kind}"]')`;
const control = (kind: string, key: string): string => `${panel(kind)}?.querySelector('[data-key="${key}"]')`;
const has = (kind: string, text: string): string => `${panel(kind)}?.textContent.includes(${JSON.stringify(text)})`;
/** True once the control is there, enabled, and in the same place over two frames: what is drawn can be pressed. */
const still = (kind: string, key: string): string => `(async () => {
  const place = () => {
    const node = ${control(kind, key)};
    if (!node || node.disabled) return '';
    node.scrollIntoView({ block: 'nearest' });
    const box = node.getBoundingClientRect();
    return box.width ? box.x + ',' + box.y : '';
  };
  const before = place();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return before !== '' && place() === before;
})()`;
const press = async (tab: Tab, kind: string, key: string): Promise<void> => {
  await tab.wait(still(kind, key), 10_000);
  await tab.clickAt(control(kind, key));
};
/** Notes in `window.reads` how many traces each later read of the spec area holds. */
const watchReads = (tab: Tab): Promise<unknown> =>
  tab.run(`(() => { window.reads = []; const real = window.fetch; window.fetch = async (url, options) => { const response = await real(url, options); if (String(url).startsWith('/api/areas/spec') && response.status === 200) response.clone().json().then((body) => window.reads.push(body.issueTraces?.rows.length ?? 0)); return response; }; })()`);
const said = (id: string): string => `[...document.querySelectorAll('.failure-note span')].filter((node) => node.textContent === ${JSON.stringify(specGone(id))}).length`;
/** What the failure next to the control says; empty without one. */
const beside = (kind: string, key: string): string => `(${control(kind, key)}?.nextElementSibling?.matches('.failure-note') ? ${control(kind, key)}.nextElementSibling.textContent : '')`;
const notes = `document.querySelectorAll('.failure-note').length`;
const keyDown = (tab: Tab, key: string): Promise<unknown> => tab.run(`(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', bubbles: true, cancelable: true }))`);
/** The next action of the page is answered with an error, and never reaches the app. */
const refuseNextRequest = (tab: Tab): Promise<unknown> =>
  tab.run(`(() => { const real = window.fetch; window.fetch = (url, options) => { if (!String(url).includes('/a2ui/message')) return real(url, options); window.fetch = real; return Promise.resolve(new Response('{}', { status: 500 })); }; })()`);

/** Gives the window the spec `id` as an open panel, and waits for the control `first` of it. */
async function openPanel(tab: Tab, url: string, id: string, first = 'spec_title|'): Promise<void> {
  // The window keeps a view from here on.
  await select(tab, 'Flow');
  await select(tab, 'Board');
  // Written as the page goes: until then it saves its own view over this one, at any redraw or scroll of the Board.
  await tab.run(`(() => {
    window.addEventListener('pagehide', () => {
      const key = Object.keys(sessionStorage).find((name) => name.startsWith('agent-mut.view:'));
      const held = JSON.parse(sessionStorage.getItem(key));
      held.parts = { ...held.parts, panels: { list: [{ kind: 'spec', id: ${JSON.stringify(id)} }] } };
      sessionStorage.setItem(key, JSON.stringify(held));
    });
    window.marker = 1;
  })()`);
  await tab.navigate(url);
  await tab.wait(`window.marker === undefined && ${control('spec', first)}`, 10_000);
}

const specFile = (dir: string, id: string): string => join(dir, '.agent-mut', 'specs', `${id}.md`);
const value = (tab: Tab, key: string): Promise<string> => tab.run(`${control('spec', key)}.value`);

/** Types into a control of the spec panel as a person does: the field has the focus. */
async function type(tab: Tab, key: string, text: string): Promise<void> {
  await tab.wait(still('spec', key), 10_000);
  await tab.run(`(() => { const field = ${control('spec', key)}; field.focus(); field.value = ${JSON.stringify(text)}; field.dispatchEvent(new Event('input')); })()`);
}
/** Opens the spec `id` by a click on its card. */
async function openCard(tab: Tab, id: string): Promise<void> {
  const card = `document.querySelector('.board-host [data-card="${id}"]')`;
  await tab.wait(card, 10_000);
  await tab.clickAt(card);
}
const focusedKey = `document.activeElement?.dataset.key`;
const comment = (body: string) => ({ id: 1, author: 'bea', agent: false, body, createdAt: '2026-01-15T12:00:00.000Z', updatedAt: '2026-01-15T12:00:00.000Z' });

test('a card and New spec open the panel of the host only, and the server knows which spec is open', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login' });
  const server = await serve(dir);
  const { dashboard } = server.app.runtime.context;
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openCard(tab, id);
    await tab.wait(`${control('spec', 'spec_title|')}?.value === 'Login'`, 10_000);
    await until(() => dashboard.editingSpec === id);
    assert.equal(await tab.run(`!!(${panel('spec_editor')} || ${panel('spec_answers')})`), false);
    await keyDown(tab, 'Escape');
    assert.equal(await tab.run(`!!${panel('spec')}`), false);
    await until(() => dashboard.editingSpec === undefined);
    assert.equal(await tab.run(focusedKey), `board_card|${id}`);

    await tab.run(`(() => { const field = document.querySelector('.board-host [data-input="title"]'); field.value = 'Logout'; field.dispatchEvent(new Event('input')); })()`);
    await tab.clickAt(`document.querySelector('.board-host [data-key="board_add_spec|"]')`);
    await tab.wait(`${control('spec', 'spec_title|')}?.value === 'Logout'`, 10_000);
    assert.equal(dashboard.editingSpec, new Store(dir).specs().find((spec) => spec.title === 'Logout')!.id);
    assert.equal(await tab.run(`!!${panel('spec_editor')}`), false);
    assert.deepEqual(tab.errors, []);
  });
});

test('Save stores the title, text, column and picked dependencies, and a checkbox keeps the focus over a redraw', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const other = store.createSpec({ title: 'Accounts' });
  const { id } = store.createSpec({ title: 'Login', body: 'v1' });
  // The last column has no agent, and without rules a card may be moved there at once.
  store.setFlow({ ...store.flow, rules: undefined }, { dirty: true });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openCard(tab, id);
    await type(tab, 'spec_title|', 'Sign in');
    await type(tab, 'spec_body|', 'v2');
    await press(tab, 'spec', `spec_column|${store.flow.columns.length - 1}`);
    await press(tab, 'spec', 'deps_toggle|');
    await tab.wait(control('spec', 'deps_show_done|'), 10_000);
    await tab.run(`${control('spec', 'deps_show_done|')}.focus()`);
    new Store(dir).saveComments(id, [comment('Added elsewhere.')]);
    await tab.wait(has('spec', 'Added elsewhere.'), 10_000);
    assert.equal(await tab.run(focusedKey), 'deps_show_done|');
    await press(tab, 'spec', `dep_add|${other.id}`);
    await tab.wait(control('spec', `dep_remove|${other.id}`), 10_000);
    assert.deepEqual(new Store(dir).getSpec(id)!.dependencies ?? [], []);

    await press(tab, 'spec', 'spec_save|');
    await until(() => new Store(dir).getSpec(id)!.title === 'Sign in');
    const after = new Store(dir).getSpec(id)!;
    assert.deepEqual([after.body.trim(), after.column, after.dependencies], ['v2', store.flow.columns.at(-1)!.id, [other.id]]);
    assert.deepEqual(tab.errors, []);
  });
});

test('a change from outside keeps what is typed, the focus and the caret, and overwrites nothing before Keep mine or Use theirs', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login', body: 'v1' });
  const outside = (body: string): void => {
    const store = new Store(dir);
    store.saveSpec({ ...store.getSpec(id)!, body, updatedAt: new Date().toISOString() });
  };
  const stored = (): string => new Store(dir).getSpec(id)!.body.trim();
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    await openCard(tab, id);
    await type(tab, 'spec_body|', 'mine');
    await tab.run(`${control('spec', 'spec_body|')}.setSelectionRange(2, 2)`);
    outside('theirs');
    await tab.wait(has('spec', 'Changed outside this window.'), 10_000);
    assert.deepEqual(await tab.run(`[${focusedKey}, document.activeElement.selectionStart, document.activeElement.value, ${control('spec', 'spec_save|')}.disabled]`), ['spec_body|', 2, 'mine', true]);
    assert.equal(stored(), 'theirs');

    await markApp(tab);
    await server.stop();
    server = await serve(dir, server.port);
    await drawnAgain(tab);
    await tab.wait(`${control('spec', 'spec_body|')}?.value === 'mine' && ${has('spec', 'Changed outside this window.')}`, 10_000);
    await press(tab, 'spec', `draft_keep|spec:${id}`);
    await press(tab, 'spec', 'spec_save|');
    await until(() => stored() === 'mine');

    await type(tab, 'spec_body|', 'mine again');
    outside('theirs again');
    await press(tab, 'spec', `draft_theirs|spec:${id}`);
    await tab.wait(`${control('spec', 'spec_body|')}?.value.trim() === 'theirs again'`, 10_000);
    assert.equal(stored(), 'theirs again');
    assert.deepEqual(tab.errors, []);
  });
});

test('a spec deleted while something is typed stays open until the person chooses', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const one = store.createSpec({ title: 'One' });
  const two = store.createSpec({ title: 'Two' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    for (const { id } of [one, two]) {
      await openCard(tab, id);
      await type(tab, 'spec_title|', 'Typed');
      rmSync(specFile(dir, id));
      await tab.wait(has('spec', 'Deleted outside this window.'), 10_000);
      assert.equal(await tab.run(`${control('spec', 'spec_title|')}.value`), 'Typed');
      // The first time the person takes the deletion, the second time they close the panel.
      if (id === one.id) {
        await press(tab, 'spec', `draft_theirs|spec:${id}`);
        await tab.wait(`${said(id)} === 1`, 10_000);
      } else await tab.clickAt(`${panel('spec')}.querySelector('.panel-close')`);
      await tab.wait(`!${panel('spec')}`, 10_000);
      assert.equal(new Store(dir).getSpec(id), undefined);
    }
    assert.deepEqual(tab.errors, []);
  });
});

test('after Keep mine, an archived spec is saved, and a deleted one says why Save is off', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const one = store.createSpec({ title: 'One' });
  const two = store.createSpec({ title: 'Two' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openCard(tab, one.id);
    await type(tab, 'spec_title|', 'Typed');
    new Store(dir).archiveSpec(one.id);
    await tab.wait(has('spec', 'Deleted outside this window.'), 10_000);
    await press(tab, 'spec', `draft_keep|spec:${one.id}`);
    await tab.wait(`!${has('spec', 'Deleted outside this window.')}`, 10_000);
    await press(tab, 'spec', 'spec_save|');
    await until(() => new Store(dir).getSpec(one.id)!.title === 'Typed');
    assert.equal(new Store(dir).getSpec(one.id)!.archived, true);
    await tab.clickAt(`${panel('spec')}.querySelector('.panel-close')`);

    await openCard(tab, two.id);
    await type(tab, 'spec_title|', 'Typed');
    rmSync(specFile(dir, two.id));
    await tab.wait(has('spec', 'Deleted outside this window.'), 10_000);
    await press(tab, 'spec', `draft_keep|spec:${two.id}`);
    await tab.wait(has('spec', specGone(two.id)), 10_000);
    assert.deepEqual(await tab.run(`[${control('spec', 'spec_save|')}.disabled, ${control('spec', 'spec_title|')}.value]`), [true, 'Typed']);
    assert.equal(new Store(dir).getSpec(two.id), undefined);
    assert.deepEqual(tab.errors, []);
  });
});

test('an open archive confirmation does not close the panel of a spec with something typed, when another process archives it', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const one = store.createSpec({ title: 'One' });
  const two = store.createSpec({ title: 'Two' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const archivedWhileAsked = async (id: string): Promise<void> => {
      await press(tab, 'spec', 'spec_archive|');
      await tab.wait(control('archive', 'archive_cancel|'), 10_000);
      new Store(dir).archiveSpec(id);
      await tab.wait(`!${panel('archive')}`, 10_000);
    };

    await openCard(tab, one.id);
    await archivedWhileAsked(one.id);
    await tab.wait(`!${panel('spec')}`, 10_000);
    await tab.wait(`${said(one.id)} === 1`);

    await openCard(tab, two.id);
    await type(tab, 'spec_title|', 'Typed');
    await archivedWhileAsked(two.id);
    await tab.wait(has('spec', 'Deleted outside this window.'), 10_000);
    assert.deepEqual(await tab.run(`[${control('spec', 'spec_title|')}.value, ${said(two.id)}]`), ['Typed', 0]);
    assert.deepEqual(tab.errors, []);
  });
});

test('a close that failed is sent again with its spec, and leaves the spec of another window open', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const one = store.createSpec({ title: 'One' });
  const two = store.createSpec({ title: 'Two' });
  const server = await serve(dir);
  const { dashboard } = server.app.runtime.context;
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    await openCard(tab, one.id);
    await until(() => dashboard.editingSpec === one.id);
    await tab.run(`(() => { const real = window.fetch; window.fetch = (url, options) => String(url).includes('/a2ui/message') && JSON.parse(options.body).action.name === 'surface.close' ? Promise.reject(new TypeError('offline')) : real(url, options); })()`);
    await keyDown(tab, 'Escape');
    await openCard(other, two.id);
    await until(() => dashboard.editingSpec === two.id);

    // The reload sends the close again; its record goes once the server has taken it.
    await tab.run('window.marker = 1');
    await tab.navigate(server.url);
    await tab.wait(`window.marker === undefined && !Object.keys(sessionStorage).some((key) => key.startsWith('agent-mut.closing:'))`, 10_000);
    assert.equal(dashboard.editingSpec, two.id);
  });
});

test('the button of a generated screen and of an applied proposal of the chat open the panel of the host only', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login' });
  const llm = new FakeLlm([{ reply: 'One spec proposed.', lookups: [], proposals: [], screenOnly: false, openScreen: '', operations: [{ op: 'createSpec', title: 'Export data' }] }]);
  const server = await serve(dir, 0, llm);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const opened = async (title: string): Promise<void> => {
      await tab.wait(`${control('spec', 'spec_title|')}?.value === ${JSON.stringify(title)}`, 10_000);
      assert.equal(await tab.run(`!!(${panel('spec_editor')} || ${panel('spec_answers')})`), false);
    };

    server.app.surfaces.create('gen_test', [
      { id: 'root', component: 'Column', children: ['go'] },
      { id: 'go_label', component: 'Text', text: 'Open Login' },
      { id: 'go', component: 'Button', child: 'go_label', action: { event: { name: 'spec.open', context: { id } } } },
    ]);
    await press(tab, 'gen_test', 'go|');
    await opened('Login');
    await keyDown(tab, 'Escape');
    await keyDown(tab, 'Escape');
    await tab.wait(`!${panel('spec')} && !${panel('gen_test')}`);

    const ask = `document.querySelector('#app .app-header [data-key="ask_prompt|"]')`;
    await tab.wait(ask);
    await tab.clickAt(ask);
    await tab.wait(`document.activeElement === ${ask}`);
    await tab.run(`(() => { const field = ${ask}; field.value = 'Add an export spec.'; field.dispatchEvent(new Event('input')); })()`);
    await tab.press('Enter');
    const pressInChat = (find: string): Promise<unknown> =>
      tab.wait(`(() => { const node = [...(${panel('chat')}?.querySelectorAll('button') ?? [])].find((one) => ${find}); if (!node || node.disabled) return false; node.click(); return true; })()`, 10_000);
    await pressInChat(`one.textContent === 'Apply'`);
    await pressInChat(`one.dataset.key?.startsWith('chat_proposal_added|')`);
    await opened('Export data');
    assert.deepEqual(tab.errors, []);
  });
});

test('two windows save each their own spec, and a refused or unaccepted Save can be pressed again', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const one = store.createSpec({ title: 'One' });
  const two = store.createSpec({ title: 'Two' });
  const titles = (): string[] => [one, two].map(({ id }) => new Store(dir).getSpec(id)!.title);
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    await openCard(tab, one.id);
    await openCard(other, two.id);

    await type(tab, 'spec_title|', '');
    await press(tab, 'spec', 'spec_save|');
    await tab.wait(`${beside('spec', 'spec_save|')}.includes('A spec needs a title')`, 10_000);
    assert.deepEqual(titles(), ['One', 'Two']);

    await type(tab, 'spec_title|', 'First');
    await refuseNextRequest(tab);
    await press(tab, 'spec', 'spec_save|');
    await tab.wait(`${beside('spec', 'spec_save|')} !== ''`, 10_000);
    assert.deepEqual(titles(), ['One', 'Two']);
    await press(tab, 'spec', 'spec_save|');
    await until(() => titles()[0] === 'First');

    await type(other, 'spec_title|', 'Second');
    await press(other, 'spec', 'spec_save|');
    await until(() => titles()[1] === 'Second');
    assert.deepEqual(titles(), ['First', 'Second']);
  });
});

test('a redacted text cannot be saved back, and the rest of the form can', { skip, timeout: 60_000 }, async () => {
  process.env.AGENT_MUT_PANEL_TOKEN = 'panel-secret-value';
  try {
    const dir = tempProject();
    const { id } = new Store(dir).createSpec({ title: 'Login', body: 'Use panel-secret-value.' });
    const server = await serve(dir);
    await withBrowser([server.stop], async (browser) => {
      const tab = await open(browser, server.url);
      await openCard(tab, id);
      await tab.wait(control('spec', 'spec_body|'), 10_000);
      assert.equal(await tab.run(`${control('spec', 'spec_body|')}.readOnly`), true);
      await type(tab, 'spec_title|', 'Sign in');
      await press(tab, 'spec', 'spec_save|');
      await until(() => new Store(dir).getSpec(id)!.title === 'Sign in');
      assert.equal(new Store(dir).getSpec(id)!.body.trim(), 'Use panel-secret-value.');
      assert.deepEqual(tab.errors, []);
    });
  } finally {
    delete process.env.AGENT_MUT_PANEL_TOKEN;
  }
});

test('the answers of a waiting spec are sent, and a checked box keeps the focus over a redraw', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const { id } = store.createSpec({ title: 'Export' });
  const questions = [
    { id: 'q1', text: 'Which formats?', kind: 'many' as const, options: ['CSV', 'JSON'] },
    { id: 'q2', text: 'Anything else?', kind: 'text' as const },
  ];
  store.setHumanNeeded(id, 'Not decided.', { askedBy: 'planner', askedAt: '2026-01-15T12:00:00.000Z', questions });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openCard(tab, id);
    await press(tab, 'spec', 'answer_q1_pick|0');
    await tab.run(`${control('spec', 'answer_q1_pick|0')}.focus()`);
    await type(tab, 'answer_q2_text|', 'No.');
    await tab.run(`${control('spec', 'answer_q1_pick|0')}.focus()`);
    new Store(dir).appendStep({ kind: 'step', id: 'step-1', time: '2026-01-15T12:00:00.000Z', ended: '2026-01-15T12:00:00.000Z', seconds: 3, spec: id, title: 'Export', column: 'build', agent: 'builder', harness: 'claude', attempt: 1, outcome: 'failed', reason: 'checks failed', modelCalls: 2 });
    await tab.wait(has('spec', 'checks failed'), 10_000);
    assert.deepEqual(await tab.run(`[${focusedKey}, ${control('spec', 'answer_q1_pick|0')}.checked, ${control('spec', 'answer_q2_text|')}.value]`), ['answer_q1_pick|0', true, 'No.']);

    await press(tab, 'spec', 'answers_send|');
    await tab.wait(`!${panel('spec')}`, 10_000);
    const after = new Store(dir).getSpec(id)!;
    assert.equal(after.humanNeeded, undefined);
    assert.match(after.body, /A: CSV/);
    assert.match(after.body, /A: No\./);
    assert.deepEqual(tab.errors, []);
  });
});

test('the filter of the picker narrows the specs offered, and a removed dependency is saved', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const [accounts, billing, reports] = ['Accounts', 'Billing', 'Reports'].map((title) => store.createSpec({ title }).id) as [string, string, string];
  const { id } = store.createSpec({ title: 'Login' });
  store.saveSpec({ ...store.getSpec(id)!, dependencies: [accounts] });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openCard(tab, id);
    await press(tab, 'spec', 'deps_toggle|');
    await tab.wait(`${control('spec', `dep_add|${billing}`)} && ${control('spec', `dep_add|${reports}`)}`, 10_000);
    await type(tab, 'deps_filter|', 'Bill');
    await press(tab, 'spec', 'deps_apply|');
    await tab.wait(`${control('spec', `dep_add|${billing}`)} && !${control('spec', `dep_add|${reports}`)}`, 10_000);

    await press(tab, 'spec', `dep_remove|${accounts}`);
    await tab.wait(`!${control('spec', `dep_remove|${accounts}`)}`, 10_000);
    assert.deepEqual(new Store(dir).getSpec(id)!.dependencies, [accounts]);
    await press(tab, 'spec', 'spec_save|');
    await until(() => (new Store(dir).getSpec(id)!.dependencies ?? []).length === 0);
    assert.deepEqual(tab.errors, []);
  });
});

test('Keep mine and Take theirs of a conflict write the chosen side, and Take theirs waits while something is typed', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const github = new FakeGitHub();
  const ids = ['One', 'Two'].map((title) => store.createSpec({ title, body: 'v1' }).id) as [string, string];
  await syncAll(store, github);
  for (const id of ids) {
    const spec = store.getSpec(id)!;
    store.saveSpec({ ...spec, body: 'mine', dirty: true, updatedAt: new Date().toISOString() });
    await github.editIssue(spec.issue!, { body: 'theirs' });
  }
  await syncAll(store, github);
  const bodies = (id: string): string[] => {
    const spec = new Store(dir).getSpec(id)!;
    return [spec.body.trim(), github.issues.find((issue) => issue.number === spec.issue)!.body.trim()];
  };
  const [one, two] = ids;
  const server = await serve(dir, 0, undefined, { github });
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openCard(tab, one);
    await type(tab, 'spec_title|', 'Typed');
    await press(tab, 'spec', 'conflict_take|');
    await tab.wait(`${beside('spec', 'conflict_take|')}.includes('Save or discard your edits first')`, 10_000);
    assert.deepEqual(bodies(one), ['mine', 'theirs']);
    await type(tab, 'spec_title|', 'One');
    await press(tab, 'spec', 'conflict_take|');
    await tab.wait(`${control('spec', 'spec_body|')}?.value.trim() === 'theirs' && !${control('spec', 'conflict_take|')}`, 10_000);
    assert.deepEqual(bodies(one), ['theirs', 'theirs']);
    await keyDown(tab, 'Escape');

    await openCard(tab, two);
    await press(tab, 'spec', 'conflict_keep|');
    await tab.wait(`${control('spec', 'spec_title|')} && !${control('spec', 'conflict_keep|')}`, 10_000);
    assert.deepEqual(bodies(two), ['mine', 'mine']);
    assert.deepEqual(tab.errors, []);
  });
});

test('the copy of the server sentence is the server one', () => {
  assert.equal(specGone('s9'), missingItem({ outcome: 'nothing' }, 'spec', 's9').text);
});

test('the spec panel shows a spec, follows changes from outside keeping the scroll, and closes once when it is deleted', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const other = store.createSpec({ title: 'Accounts' });
  const { id } = store.createSpec({ title: 'Login', body: 'A person signs in.' });
  store.saveSpec({ ...store.getSpec(id)!, dependencies: [other.id] });
  const at = '2026-01-15T12:00:00.000Z';
  const comment = (number: number, body: string) => ({ id: number, author: 'bea', agent: false, body, createdAt: at, updatedAt: at });
  store.saveComments(id, Array.from({ length: 12 }, (_, index) => comment(index + 1, `Remark ${index + 1}.`)));
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openPanel(tab, server.url, id);
    assert.equal(await value(tab, 'spec_title|'), 'Login');
    assert.equal(await value(tab, 'spec_body|'), 'A person signs in.');
    for (const text of ['Dependencies', 'Accounts', 'History', 'Discussion on GitHub', 'Remark 12.']) assert.equal(await tab.run(has('spec', text)), true, text);
    await tab.run(`${panel('spec')}.scrollTop = 150`);
    assert.equal(await tab.run(`${panel('spec')}.scrollTop`), 150);

    const outside = new Store(dir);
    outside.saveComments(id, [comment(13, 'Added elsewhere.')]);
    outside.appendStep({ kind: 'step', id: 'step-1', time: at, ended: at, seconds: 3, spec: id, title: 'Login', column: 'build', agent: 'builder', harness: 'claude', attempt: 1, outcome: 'failed', reason: 'checks failed', modelCalls: 2 });
    await tab.wait(`${has('spec', 'Added elsewhere.')} && ${has('spec', 'checks failed')}`, 10_000);
    assert.equal(await tab.run(`${panel('spec')}.scrollTop`), 150);
    outside.saveSpec({ ...outside.getSpec(id)!, title: 'Sign in', updatedAt: new Date().toISOString() });
    await tab.wait(`${control('spec', 'spec_title|')}?.value === 'Sign in'`, 10_000);

    // The link of a dependency shows that spec in the panel.
    await press(tab, 'spec', `dep_selected_open|${other.id}`);
    await tab.wait(`${control('spec', 'spec_title|')}?.value === 'Accounts'`, 10_000);

    rmSync(specFile(dir, other.id));
    await tab.wait(`!${panel('spec')}`, 10_000);
    await tab.wait(`${said(other.id)} === 1`);
    assert.deepEqual(tab.errors, []);
  });
});

test('after a restart the panel is there again, and one whose spec was deleted meanwhile closes with the message once', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login' });
  let server = await serve(dir);
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    await openPanel(tab, server.url, id);

    await markApp(tab);
    await server.stop();
    server = await serve(dir, server.port);
    await drawnAgain(tab);
    await tab.wait(`${control('spec', 'spec_title|')}?.value === 'Login'`, 10_000);

    await server.stop();
    rmSync(specFile(dir, id));
    server = await serve(dir, server.port);
    await tab.wait(`!${panel('spec')}`, 10_000);
    await tab.wait(`${said(id)} === 1`);
    assert.deepEqual(tab.errors, []);
  });
});

test('a spec that was archived before the panel opened is shown, and stays over a change and a reload', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const { id } = store.createSpec({ title: 'Old' });
  store.archiveSpec(id);
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openPanel(tab, server.url, id);
    // The server is told of an archived spec too.
    await until(() => server.app.runtime.context.dashboard.editingSpec === id);
    const outside = new Store(dir);
    outside.saveSpec({ ...outside.getSpec(id)!, title: 'Older', updatedAt: new Date().toISOString() });
    await tab.wait(`${control('spec', 'spec_title|')}?.value === 'Older'`, 10_000);
    await tab.run(`window.marker = 1`);
    await tab.navigate(server.url);
    await tab.wait(`window.marker === undefined && ${control('spec', 'spec_title|')}?.value === 'Older'`, 10_000);
    assert.equal(await tab.run(said(id)), 0);
    assert.deepEqual(tab.errors, []);
  });
});

test('a redacted text is shown as redacted, with the note', { skip, timeout: 60_000 }, async () => {
  process.env.AGENT_MUT_PANEL_TOKEN = 'panel-secret-value';
  try {
    const dir = tempProject();
    const { id } = new Store(dir).createSpec({ title: 'Login', body: 'Use panel-secret-value.' });
    const server = await serve(dir);
    await withBrowser([server.stop], async (browser) => {
      const tab = await open(browser, server.url);
      await openPanel(tab, server.url, id);
      assert.equal(await value(tab, 'spec_body|'), 'Use [redacted].');
      assert.equal(await tab.run(has('spec', HIDDEN)), true);
      assert.equal(await tab.run(has('spec', 'panel-secret-value')), false);
      assert.equal(new Store(dir).getSpec(id)!.body, 'Use panel-secret-value.');
      assert.deepEqual(tab.errors, []);
    });
  } finally {
    delete process.env.AGENT_MUT_PANEL_TOKEN;
  }
});

test('the panel opens and closes in one window only, and the confirmation returns the focus and keeps Tab inside', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    await openPanel(tab, server.url, id);
    assert.equal(await other.run(`!!${panel('spec')}`), false);
    await openPanel(other, server.url, id);

    await press(tab, 'spec', 'spec_archive|');
    await tab.wait(control('archive', 'archive_cancel|'), 10_000);
    assert.equal(await other.run(`!!${panel('archive')}`), false);
    for (let i = 0; i < 6; i++) await keyDown(tab, 'Tab');
    assert.equal(await tab.run(`${panel('archive')}.contains(document.activeElement)`), true);
    // Escape closes the topmost only.
    await keyDown(tab, 'Escape');
    assert.deepEqual(await tab.run(`[!!${panel('archive')}, !!${panel('spec')}, document.activeElement?.dataset.key]`), [false, true, 'spec_archive|']);
    await press(tab, 'spec', 'spec_archive|');
    await press(tab, 'archive', 'archive_cancel|');
    await tab.wait(`!${panel('archive')}`);
    await keyDown(tab, 'Escape');
    assert.equal(await tab.run(`!!${panel('spec')}`), false);
    assert.equal(await other.run(`!!${panel('spec')}`), true);
    assert.equal(new Store(dir).getSpec(id)!.archived === true, false);
    assert.deepEqual([...tab.errors, ...other.errors], []);
  });
});

test('Archive asks first, and archives the spec that the window shows', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const one = store.createSpec({ title: 'One' });
  const two = store.createSpec({ title: 'Two' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    await openPanel(tab, server.url, one.id);
    await openPanel(other, server.url, two.id);

    await press(tab, 'spec', 'spec_archive|');
    await tab.wait(has('archive', '"One" leaves the board'), 10_000);
    assert.equal(new Store(dir).getSpec(one.id)!.archived === true, false);
    await press(tab, 'archive', 'archive_confirm_button|');
    await tab.wait(`!${panel('archive')} && !${panel('spec')}`, 10_000);
    const after = new Store(dir);
    assert.deepEqual([after.getSpec(one.id)!.archived === true, after.getSpec(two.id)!.archived === true], [true, false]);
    assert.equal(await tab.run(said(one.id)), 0);
    assert.equal(await other.run(`${control('spec', 'spec_title|')}.value`), 'Two');
    assert.deepEqual([...tab.errors, ...other.errors], []);
  });
});

test('a request that is not accepted says so beside its button, which can be pressed again', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openPanel(tab, server.url, id);
    await press(tab, 'spec', 'spec_archive|');
    await tab.wait(panel('archive'), 10_000);

    await refuseNextRequest(tab);
    await press(tab, 'archive', 'archive_confirm_button|');
    await tab.wait(`${beside('archive', 'archive_confirm_button|')} !== ''`, 10_000);
    assert.equal(new Store(dir).getSpec(id)!.archived === true, false);

    await press(tab, 'archive', 'archive_confirm_button|');
    await tab.wait(`!${panel('archive')} && !${panel('spec')}`, 10_000);
    assert.equal(new Store(dir).getSpec(id)!.archived, true);
  });
});

test('Run of two windows acts on the spec of each, and a refusal stands beside the button that was pressed', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const one = store.createSpec({ title: 'One', body: 'v1' });
  const two = store.createSpec({ title: 'Two', body: 'v1' });
  store.saveSpec({ ...store.getSpec(one.id)!, column: 'spec' });
  store.saveSpec({ ...store.getSpec(two.id)!, column: 'done' });
  const llm = new FakeLlm();
  llm.json = async () => ({ body: 'v2', comment: 'done' });
  const server = await serve(dir, 0, llm);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    await openPanel(tab, server.url, one.id);
    await openPanel(other, server.url, two.id);

    await press(other, 'spec', 'spec_run|');
    await other.wait(`${beside('spec', 'spec_run|')}.includes('"Done" has no agent')`, 10_000);
    assert.equal(new Store(dir).getSpec(two.id)!.body, 'v1');

    await press(tab, 'spec', 'spec_run|');
    await tab.wait(`${control('spec', 'spec_body|')}?.value === 'v2'`, 20_000);
    const after = new Store(dir);
    assert.deepEqual([after.getSpec(one.id)!.body, after.getSpec(two.id)!.body], ['v2', 'v1']);
    assert.equal(await tab.run(notes), 0);
    assert.deepEqual([...tab.errors, ...other.errors], []);
  });
});

test('a waiting spec shows its questions; each window clears the mark of its own spec', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const asked = { askedBy: 'planner', askedAt: '2026-01-15T12:00:00.000Z', questions: [{ id: 'q1', text: 'Which format?', kind: 'one' as const, options: ['CSV', 'JSON'] }] };
  const [one, two, three] = ['One', 'Two', 'Three'].map((title) => {
    const { id } = store.createSpec({ title });
    store.setHumanNeeded(id, 'Not decided.', asked);
    return id;
  }) as [string, string, string];
  const marked = (): boolean[] => {
    const now = new Store(dir);
    return [one, two, three].map((id) => now.getSpec(id)!.humanNeeded !== undefined);
  };
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    const other = await open(browser, server.url);
    await openPanel(tab, server.url, one, 'answers_clear|');
    await openPanel(other, server.url, two, 'answers_clear|');
    for (const text of ['Answer needed', 'Asked by planner on 2026-01-15', 'Why: Not decided.', '1. Which format?', 'CSV', 'JSON']) assert.equal(await tab.run(has('spec', text)), true, text);

    await press(tab, 'spec', 'answers_open_spec|');
    await press(tab, 'spec', 'spec_clear|');
    await tab.wait(`!${has('spec', 'Human needed:')}`, 10_000);
    assert.deepEqual(marked(), [false, true, true]);
    assert.equal(await tab.run(`!!${control('spec', 'spec_title|')}`), true);

    // The answer form goes once the mark is gone.
    await press(other, 'spec', 'answers_clear|');
    await other.wait(`!${panel('spec')}`, 10_000);
    assert.deepEqual(marked(), [false, false, true]);
    assert.deepEqual([...tab.errors, ...other.errors], []);
  });
});

test('Release claim is offered for a claim of this app, and releases it', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const { id } = store.createSpec({ title: 'Login', body: 'v1' });
  const github = new FakeGitHub();
  await syncAll(store, github);
  const issue = store.getSpec(id)!.issue!;
  const bus = new Bus({ github, dir: join(dir, '.agent-mut'), id: 'p-web', harness: 'test', host: 'host' });
  await bus.claim(issue);
  const server = await serve(dir, 0, undefined, { github, bus });
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openPanel(tab, server.url, id);
    await press(tab, 'spec', 'spec_release|');
    await tab.wait(`${panel('spec')} && !${control('spec', 'spec_release|')}`, 10_000);
    assert.equal(bus.claimedHere(issue), false);
    assert.equal(await tab.run(notes), 0);
    assert.deepEqual(tab.errors, []);
  });
});

test('the traces of an issue are read when the panel opens and again after a restart, and a tree opens from them', { skip, timeout: 90_000 }, async () => {
  const dir = tempProject();
  const store = new Store(dir);
  const { id } = store.createSpec({ title: 'Traced' });
  store.saveSpec({ ...store.getSpec(id)!, issue: 7 });
  const reader = new FakeLangfuseReader();
  const more = { langfuse: new RecordingLangfuse(), reader };
  const serveTraced = async (port = 0) => {
    const server = await serve(dir, port, undefined, more);
    reader.rows.length = 0;
    reader.rows.push({ id: 'o1', traceId: 't1', name: 'builder', type: 'agent', startTime: '2026-01-01T10:00:00.000Z', sessionId: `${traceRepo(server.app.runtime.context)}#7`, metadata: { step: 'builder', issue: '7', outcome: 'done' } });
    return server;
  };
  let server = await serveTraced();
  await withBrowser([() => server.stop()], async (browser) => {
    const tab = await open(browser, server.url);
    await openPanel(tab, server.url, id);
    await tab.wait(control('spec', 'trace_tree_button|t1'), 10_000);
    assert.equal(await tab.run(has('spec', '1 step, newest first')), true);
    await watchReads(tab);
    for (const key of ['traces_refresh|', 'traces_show_costs|']) {
      await tab.run('window.reads = []');
      await press(tab, 'spec', key);
      await tab.wait('window.reads.at(-1) === 1', 10_000);
    }

    await markApp(tab);
    await tab.run('window.reads = []');
    await server.stop();
    server = await serveTraced(server.port);
    await drawnAgain(tab);
    // The new start holds no traces, so the panel asks for them again, and then shows them.
    await tab.wait('window.reads.includes(0) && window.reads.at(-1) === 1', 10_000);
    await press(tab, 'spec', 'trace_tree_button|t1');
    await tab.wait(`${panel('trace_tree')}?.querySelector('[role=treeitem]')`, 10_000);
    await keyDown(tab, 'Escape');
    assert.deepEqual(await tab.run(`[!!${panel('trace_tree')}, document.activeElement?.dataset.key]`), [false, 'trace_tree_button|t1']);
    assert.deepEqual(tab.errors, []);
  });
});
