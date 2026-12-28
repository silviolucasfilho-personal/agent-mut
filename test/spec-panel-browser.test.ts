import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { missingItem } from '../src/core/failures.ts';
import { Store } from '../src/core/store.ts';
import { specGone } from '../web/spec-panel.js';
import { open, select, serve, skip, withBrowser } from './browser.ts';
import type { Tab } from './browser.ts';
import { tempProject } from './helpers.ts';

// The spec panel of the panel host (web/spec-panel.js). No control of the app opens it yet, so a window is given it as
// one that it keeps open, which the host shows after a reload.

const panel = (kind: string): string => `document.querySelector('[data-surface-type="${kind}"]')`;
const control = (kind: string, key: string): string => `${panel(kind)}?.querySelector('[data-key="${key}"]')`;
const has = (kind: string, text: string): string => `${panel(kind)}?.textContent.includes(${JSON.stringify(text)})`;
const press = async (tab: Tab, kind: string, key: string): Promise<void> => {
  await tab.wait(`${control(kind, key)} && !${control(kind, key)}.disabled`, 10_000);
  await tab.clickAt(control(kind, key));
};
const said = (id: string): string => `[...document.querySelectorAll('.failure-note span')].filter((node) => node.textContent === ${JSON.stringify(specGone(id))}).length`;

async function openPanel(tab: Tab, url: string, id: string): Promise<void> {
  await select(tab, 'Flow');
  await select(tab, 'Board');
  await tab.run(`(() => {
    const key = Object.keys(sessionStorage).find((name) => name.startsWith('agent-mut.view:'));
    const held = JSON.parse(sessionStorage.getItem(key));
    held.parts = { ...held.parts, panels: { list: [{ kind: 'spec', id: ${JSON.stringify(id)} }] } };
    sessionStorage.setItem(key, JSON.stringify(held));
    window.marker = 1;
  })()`);
  await tab.navigate(url);
  await tab.wait(`window.marker === undefined && ${control('spec', 'spec_title|')}`, 10_000);
}

test('the copy of the server sentence is the server one', () => {
  assert.equal(specGone('s9'), missingItem({ outcome: 'nothing' }, 'spec', 's9').text);
});

test('the spec panel shows a spec, follows a change from outside and closes once when it is deleted', { skip, timeout: 60_000 }, async () => {
  const dir = tempProject();
  const { id } = new Store(dir).createSpec({ title: 'Login', body: 'A person signs in.' });
  const server = await serve(dir);
  await withBrowser([server.stop], async (browser) => {
    const tab = await open(browser, server.url);
    await openPanel(tab, server.url, id);
    assert.equal(await tab.run(`${control('spec', 'spec_title|')}.value`), 'Login');
    assert.equal(await tab.run(`${control('spec', 'spec_body|')}.value`), 'A person signs in.');
    assert.equal(await tab.run(has('spec', 'Discussion on GitHub')), true);

    const store = new Store(dir);
    store.saveSpec({ ...store.getSpec(id)!, title: 'Sign in', updatedAt: new Date().toISOString() });
    await tab.wait(`${control('spec', 'spec_title|')}?.value === 'Sign in'`, 10_000);

    rmSync(join(dir, '.agent-mut', 'specs', `${id}.md`));
    await tab.wait(`!${panel('spec')}`, 10_000);
    await tab.wait(`${said(id)} === 1`);
    assert.deepEqual(tab.errors, []);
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
