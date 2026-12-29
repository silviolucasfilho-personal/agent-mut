import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { NoModelLlm, anyProgram, tempProject } from './helpers.ts';

test('the web app lets no frame load an address', async () => {
  const app = createApp({ store: new Store(tempProject()), llm: new NoModelLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  try {
    for (const [path, status] of [['/', 200], ['/index.html', 200], ['/renderer.js', 200], ['/a2ui/snapshot', 200], ['/html-frame.js', 404]] as const) {
      // Annotated: the assertions below make the type circular inside the loop (TS7022).
      const response: Response = await fetch(`http://127.0.0.1:${address.port}${path}`);
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get('content-security-policy'), "frame-src 'none'", path);
      await response.arrayBuffer();
    }
  } finally {
    app.server.closeAllConnections();
    app.server.close();
  }
});

test('there is no component that draws a frame', () => {
  assert.deepEqual(validateComponents([{ id: 'root', component: 'HtmlFrame', source: '<p>hi</p>' }]), ['"root": unknown component "HtmlFrame"']);
});
