import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import type { Component } from '../src/a2ui/protocol.ts';
import { APP_SURFACE, SAVE_SCREEN_BUTTON } from '../src/agents/dashboard.ts';
import { validateChanges } from '../src/core/customize.ts';
import { invalidScreen, translateReason } from '../src/core/failures.ts';
import { screenProblems } from '../src/core/screen-check.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { createApp } from '../src/server.ts';
import { DATA_TOO_LARGE, FRAME_CSP, MAX_BYTES, SOURCE_TOO_LARGE, buildFrameNode, frameDocument, frameRefusal, replaceKeepingFrames, reportedHeight } from '../web/html-frame.js';
import { NoModelLlm, anyProgram, settle, tempProject, workspace } from './helpers.ts';

// The free HTML page (`HtmlFrame`): its document, checks, text output and redraw. What the browser enforces is in
// `html-frame-browser.test.ts`.

const page = (props: Record<string, unknown> = {}): Component[] => [{ id: 'root', component: 'HtmlFrame', source: '<p>hi</p>', ...props } as Component];
/** The text of the data block of a document. */
const dataBlock = (document: string): string => /<script type="application\/json" id="agent-mut-data">(.*?)<\/script>/s.exec(document)![1]!;
/** Strings of 2-byte characters just under, at and over `limit` UTF-8 bytes. */
const around = (limit: number): [string, string, string] => [`${'é'.repeat(limit / 2 - 1)}x`, 'é'.repeat(limit / 2), `${'é'.repeat(limit / 2)}x`];

test('the document holds the policy, the data and the helper ahead of the source', () => {
  const source = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src *"><script>mine()</script>';
  const document = frameDocument(source, { n: 1 });
  assert.ok(document.startsWith(`<!doctype html>\n<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`));
  assert.equal(FRAME_CSP, "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'");
  const at = [FRAME_CSP, 'id="agent-mut-data"', 'agentMutHeight', source].map((part) => document.indexOf(part));
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  assert.ok(at.every((position) => position >= 0));
  assert.ok(document.endsWith(source));
});

test('connection hint links are removed from the source; other links and the rest of the page are kept', () => {
  const hints = [
    '<link rel="preconnect" href="https://a.example">',
    '<LINK HREF=https://b.example REL=DNS-Prefetch>',
    "<link\n  href='https://c.example'\n  rel='stylesheet PreConnect' />",
    '<link title="a > b" rel = "dns-prefetch preconnect" href="//d.example">',
    '<link/rel=preconnect/>',
  ];
  const kept = [
    '<link rel="stylesheet" href="data:text/css,">',
    '<link href="https://preconnect.example" rel=icon>',
    '<link data-rel="preconnect">',
    '<a rel="preconnect" href="#x">x</a>',
    '<!-- <link rel="preconnect"> -->',
    `<script>const s = '<link rel="preconnect">';</script>`,
    `<style>/* <link rel="dns-prefetch"> */</style>`,
    `<p title='<link rel="preconnect">'>it's "text"</p>`,
  ];
  const cleaned = (source: string): string => frameDocument(source, null).split(`${frameDocument('', null)}`)[1]!;
  assert.equal(cleaned(hints.join('text')), 'text'.repeat(hints.length - 1));
  assert.equal(cleaned(kept.join('\n')), kept.join('\n'));
  assert.equal(cleaned(kept.map((one, index) => `${hints[index % hints.length]}${one}`).join('')), kept.join(''));
});

test('data is escaped, so that it cannot end its script element', () => {
  const data = { text: '</script><script>alert(1)</script> & <!-- \u2028\u2029' };
  const block = dataBlock(frameDocument('', data));
  assert.doesNotMatch(block, /[<>&\u2028\u2029]/);
  assert.deepEqual(JSON.parse(block), data);
  assert.equal(dataBlock(frameDocument('', undefined)), 'null');
});

test('source is literal text, height a number, and a binding is allowed for data only', () => {
  assert.deepEqual(validateComponents(page({ title: 'Report', height: 300, data: { '@path': '/specs' } })), []);
  assert.match(validateComponents(page({ source: { '@path': '/specs/0/body' } })).join(), /must be literal text/);
  assert.match(validateComponents(page({ source: { '@call': 'formatString', args: { value: 'x' } } })).join(), /must be literal text/);
  for (const height of ['300', 0, -1]) assert.match(validateComponents(page({ height })).join(), /height of a free HTML page/);
  assert.match(validateComponents([{ id: 'root', component: 'HtmlFrame' }]).join(), /requires `source`/);
  assert.match(validateComponents(page({ sandbox: 'allow-same-origin' })).join(), /has no property `sandbox`/);
});

test('source and data are limited to 200 KB of UTF-8, with the standard wording', () => {
  assert.equal(MAX_BYTES, 204_800);
  const [under, at, over] = around(MAX_BYTES);
  for (const source of [under, at]) assert.deepEqual(screenProblems(page({ source })), []);
  const tooLong = screenProblems(page({ source: over }));
  assert.equal(tooLong.length, 1);
  assert.equal(translateReason(tooLong[0]!).sentence, SOURCE_TOO_LARGE);
  // Two bytes of the JSON are its quotes.
  const [dataUnder, dataAt, dataOver] = around(MAX_BYTES).map((value) => value.replace('é', '')) as [string, string, string];
  for (const data of [dataUnder, dataAt]) assert.deepEqual(screenProblems(page({ data })), []);
  const tooMuch = screenProblems(page({ data: dataOver }));
  assert.equal(tooMuch.length, 1);
  assert.equal(translateReason(tooMuch[0]!).sentence, DATA_TOO_LARGE);
  for (const reason of [SOURCE_TOO_LARGE, DATA_TOO_LARGE]) assert.equal(frameRefusal(reason), invalidScreen({ outcome: 'nothing' }, { reason }).text);
});

test('the HTML and data of a frame do not count towards the size of a screen; the rest still does', () => {
  assert.deepEqual(screenProblems(page({ source: 'x'.repeat(100_000), data: 'y'.repeat(100_000) })), []);
  assert.deepEqual(screenProblems(page({ title: 'x'.repeat(60_000) })), ['too large']);
});

test('Customize adds a frame with the same checks', () => {
  const add = (source: string) => [{ op: 'add', parent: 'root', index: 0, components: [{ id: 'user_page', component: 'HtmlFrame', source }] }];
  assert.deepEqual(validateChanges(add('<p>hi</p>')), []);
  assert.match(validateChanges(add('x'.repeat(MAX_BYTES + 1))).join(), /larger than 200 KB/);
});

test('an oversized source is not stored', () => {
  const dir = viewsDir(join(tempProject(), '.agent-mut'));
  const views = new ViewStore(dir);
  assert.throws(() => views.save({ name: 'Big', source: 'ask', components: page({ source: 'x'.repeat(MAX_BYTES + 1) }) }), /larger than 200 KB/);
  assert.deepEqual(views.list(), []);
});

test('bound data over the limit is refused by Save and nothing is stored; a saved screen with it still opens', async () => {
  const { store, surfaces, dashboard, runtime } = workspace({ llm: new NoModelLlm() });
  const components = page({ data: { '@path': '/settings/model' } });
  const views = new ViewStore(viewsDir(store.dir));
  const id = dashboard.showGenerated(components);
  surfaces.setData(id, '/settings/model', 'x'.repeat(MAX_BYTES));
  let failure: string | undefined;
  await runtime.dispatch({ name: 'screens.save', context: { surfaceId: id, name: 'Big' }, surfaceId: id, sourceComponentId: SAVE_SCREEN_BUTTON }, (_applied, message) => {
    failure = message;
  });
  assert.equal(failure, frameRefusal(DATA_TOO_LARGE));
  assert.deepEqual(views.list(), []);
  // What the renderer shows in place of the frame is in `html-frame-browser.test.ts`.
  views.save({ name: 'Grown', source: 'ask', components });
  assert.equal(screenProblems(components, { settings: { model: 'x'.repeat(MAX_BYTES) } }).length, 0);
  assert.ok(surfaces.has(dashboard.openScreenNamed('Grown').surfaceId));
});

test('Customize adds a frame to a tab and to a saved screen, and stores nothing that is over a limit', async () => {
  const { surfaces, dashboard, runtime, act } = workspace({ llm: new NoModelLlm() });
  const entry = dashboard.views.save({ name: 'Notes', source: 'ask', components: [{ id: 'root', component: 'Column', children: ['note'] }, { id: 'note', component: 'Text', text: 'Old' }] });
  const saved = dashboard.openScreenNamed('Notes').surfaceId;
  const targets = [
    { screen: 'board', name: 'Board', parent: 'board_tab', surface: APP_SURFACE, stored: (): string => JSON.stringify(dashboard.views.customization('board').changes) },
    { screen: `saved-${entry.id}`, name: 'Notes', parent: 'root', surface: saved, stored: (): string => JSON.stringify(dashboard.views.get(entry.id)!.components) },
  ];
  const apply = async (context: Record<string, unknown>): Promise<unknown[]> => {
    let answer: unknown[] = [];
    await runtime.dispatch({ name: 'screens.apply', context: context as never }, (applied, failure) => (answer = [applied, failure]));
    return answer;
  };
  for (const { screen, name, parent, surface, stored } of targets) {
    const add = (props: Record<string, unknown>) => [{ op: 'add', parent, index: 0, components: [{ id: 'user_page', component: 'HtmlFrame', source: '<p>hi</p>', ...props }] }];
    const refusal = (reason: string): string => invalidScreen({ outcome: 'nothing' }, { name, reason }).text;
    const before = stored();
    const bound = { data: { '@path': '/probe' } };

    assert.deepEqual(await apply({ screen, changes: add({ source: 'x'.repeat(MAX_BYTES + 1) }) }), [false, refusal(SOURCE_TOO_LARGE)]);
    surfaces.setData(surface, '/probe', 'x'.repeat(MAX_BYTES));
    assert.deepEqual(await apply({ screen, changes: add(bound) }), [false, refusal(DATA_TOO_LARGE)]);
    assert.equal(stored(), before, screen);

    // Data that grows between the preview and Save.
    surfaces.setData(surface, '/probe', 'small');
    dashboard.showCustomizePreview(screen, add(bound), [], { direct: true });
    surfaces.setData(surface, '/probe', 'x'.repeat(MAX_BYTES));
    assert.deepEqual(await apply({ screen }), [false, refusal(DATA_TOO_LARGE)]);
    assert.equal(stored(), before, screen);
    await act('screens.discard');

    surfaces.setData(surface, '/probe', 'small');
    await act('screens.apply', { screen, changes: add(bound) });
    assert.match(stored(), /"component":"HtmlFrame"/, screen);
  }
});

test('a saved screen opens in a new session without the model, with the current data', async () => {
  const dir = tempProject();
  new ViewStore(viewsDir(join(dir, '.agent-mut'))).save({ name: 'Report', source: 'chat', components: page({ data: { '@path': '/specs' } }) });
  const llm = new NoModelLlm();
  const { store, surfaces, dashboard } = workspace({ llm, dir });
  store.createSpec({ title: 'Login' });
  const { surfaceId } = dashboard.openScreenNamed('Report');
  await settle();
  assert.equal((surfaces.data(surfaceId) as { specs: Array<{ title: string }> }).specs[0]!.title, 'Login');
  assert.equal(llm.calls, 0);
});

test('Markdown shows a frame as one line with its title and size, never its HTML', () => {
  const show = (props: Record<string, unknown>): string =>
    renderMarkdown(surfacesOf([{ version: '1.0', createSurface: { surfaceId: 's', catalogId: 'c', components: page(props), dataModel: {} } }])[0]!).markdown;
  assert.equal(show({ title: 'Report', source: '<h1>secret</h1>' }), '_Free HTML page_ "Report" (15 bytes of HTML)');
  assert.equal(show({ source: 'x'.repeat(2048) }), '_Free HTML page_ (2.0 KB of HTML)');
});

test('a reported height is a finite number within 100 to 800', () => {
  for (const message of [null, 'x', 300, {}, { agentMutHeight: '300' }, { agentMutHeight: NaN }, { agentMutHeight: Infinity }]) assert.equal(reportedHeight(message), undefined);
  assert.deepEqual([-5, 30, 300.2, 800, 99_999].map((agentMutHeight) => reportedHeight({ agentMutHeight })), [100, 100, 301, 800, 800]);
});

/** Just enough of the DOM for the frame nodes and their redraw. */
class FakeNode {
  readonly tagName: string;
  childNodes: FakeNode[] = [];
  parent: FakeNode | undefined;
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  constructor(tagName: string) {
    this.tagName = tagName;
  }
  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.insertBefore(node, null);
  }
  insertBefore(node: FakeNode, before: FakeNode | null): void {
    node.remove();
    node.parent = this;
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
  }
  remove(): void {
    if (!this.parent) return;
    this.parent.childNodes.splice(this.parent.childNodes.indexOf(this), 1);
    this.parent = undefined;
    this.removed++;
  }
  /** How often the node left a parent: an iframe that does loads again. */
  removed = 0;
  replaceChildren(...nodes: FakeNode[]): void {
    for (const child of [...this.childNodes]) child.remove();
    this.append(...nodes);
  }
  contains(node: FakeNode): boolean {
    return node === this || this.childNodes.some((child) => child.contains(node));
  }
  private all(): FakeNode[] {
    return this.childNodes.flatMap((child) => [child, ...child.all()]);
  }
  querySelectorAll(): FakeNode[] {
    return this.all().filter((node) => node.dataset.frameKey !== undefined);
  }
  querySelector(tag: string): FakeNode | undefined {
    return this.all().find((node) => node.tagName === tag);
  }
  getAttributeNames(): string[] {
    return [...this.attributes.keys()];
  }
  getAttribute(name: string): string | undefined {
    return this.attributes.get(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
}
const fakeDocument = { createElement: (tag: string) => new FakeNode(tag) };
const node = (tag: string, ...children: FakeNode[]): FakeNode => {
  const made = new FakeNode(tag);
  made.append(...children);
  return made;
};

test('the frame has the label, the name and only allow-scripts', () => {
  const figure = buildFrameNode(fakeDocument, { key: 'root|', source: '<p></p>' }) as FakeNode;
  const [label, frame] = figure.childNodes as [FakeNode & { textContent: string }, FakeNode & { title: string }];
  assert.equal(label.textContent, 'Free HTML page');
  assert.equal(frame.title, 'Free HTML page');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame.style.height, '100px');
  assert.equal((buildFrameNode(fakeDocument, { key: 'k', source: '', height: 5000 }) as FakeNode).childNodes[1]!.style.height, '800px');
});

test('a redraw leaves an unchanged frame in the document and replaces one whose data changed', () => {
  const figure = (data: unknown): FakeNode => buildFrameNode(fakeDocument, { key: 'page|', source: '<p></p>', data }) as FakeNode;
  const first = figure(1);
  const body = node('body', node('div', node('p'), first));
  const column = body.childNodes[0]!;
  const heading = node('h1');
  const redrawn = figure(1);
  redrawn.setAttribute('aria-label', 'Changed');
  replaceKeepingFrames(body, node('div', heading, redrawn, node('p')));
  assert.equal(first.getAttribute('aria-label'), 'Changed');
  assert.equal(body.childNodes[0], column);
  assert.deepEqual(column.childNodes.slice(0, 2), [heading, first]);
  assert.equal(column.childNodes.length, 3);
  assert.equal(first.removed, 0);

  first.childNodes[1]!.style.height = '420px';
  replaceKeepingFrames(body, node('div', figure(2)));
  const next = body.querySelectorAll()[0]!;
  assert.notEqual(next, first);
  assert.equal(next.childNodes[1]!.style.height, '420px');
});

test('the web app lets no frame load an address', async () => {
  const app = createApp({ store: new Store(tempProject()), llm: new NoModelLlm(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  try {
    for (const path of ['/', '/index.html', '/renderer.js', '/html-frame.js', '/a2ui/snapshot']) {
      // Annotated: the assertions below make the type circular inside the loop (TS7022).
      const response: Response = await fetch(`http://127.0.0.1:${address.port}${path}`);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('content-security-policy'), "frame-src 'none'", path);
      assert.equal(response.headers.get('x-dns-prefetch-control'), 'off', path);
      await response.arrayBuffer();
    }
  } finally {
    app.server.closeAllConnections();
    app.server.close();
  }
});
