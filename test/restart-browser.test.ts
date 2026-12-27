import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHAT, FIELD, SELECTED, closeChat, drawnAgain, markApp, open, openChat, select, serve, skip, sleep, withBrowser } from './browser.ts';
import { tempProject, until } from './helpers.ts';

// A page that stays open while the app is restarted. This file and test/browser.ts use nothing that the fix added, so
// that both can be copied to an earlier version, where "Close panel" leaves the panel on the page.

// The narrow window, where the chat is a modal over the tabs, comes first.
for (const width of [800, 1200]) {
  test(`after a restart an open page works again without a reload (${width} px)`, { skip, timeout: 60_000 }, async () => {
    const dir = tempProject();
    let server = await serve(dir);
    await withBrowser([() => server.stop()], async (browser) => {
      const tab = await open(browser, server.url, width);
      await select(tab, 'Flow');
      await openChat(tab, 'half a thought');
      await tab.run('window.marker = 1');
      await markApp(tab);

      await server.stop();
      server = await serve(dir, server.port);
      // The stream is tried again after a second. Nothing here fails the test: "Close panel" is the first that can.
      await drawnAgain(tab).catch(() => {});
      await tab.wait(FIELD).catch(() => {});
      await sleep(2000);
      const selected = await tab.run(SELECTED);
      const draft = await tab.run(`${FIELD}?.value`);
      const openOnServer = server.app.surfaces.has('chat');

      await closeChat(tab);
      await tab.wait(`!${CHAT}`);

      assert.equal(openOnServer, true, 'the chat was open on the new server');
      await until(() => !server.app.surfaces.has('chat'));
      assert.equal(selected, 'Flow');
      assert.equal(draft, 'half a thought');
      for (const title of ['Board', 'Agents', 'Flow']) await select(tab, title);
      assert.equal(await tab.run('window.marker'), 1, 'not reloaded');
      assert.deepEqual(tab.errors, []);
    });
  });
}
