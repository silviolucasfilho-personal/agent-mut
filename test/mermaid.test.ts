import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { ClaudeCli } from '../src/agents/llm.ts';
import { Store } from '../src/core/store.ts';
import { createApp } from '../src/server.ts';
import { buildMermaidNode, createMermaidEngine, mermaidTheme, stripRemoteElements } from '../web/mermaid.js';
import type { MermaidLibrary, MermaidResult } from '../web/mermaid.js';
import { anyProgram, tempProject } from './helpers.ts';

/** A stand-in for the mermaid library: it records its calls and answers with a small SVG. */
function fakeLibrary(render: (source: string) => Promise<string> | string = (source) => `<svg data-source="x">${source.length}</svg>`) {
  const calls: string[] = [];
  const configs: Record<string, unknown>[] = [];
  const library: MermaidLibrary = {
    initialize: (config) => {
      configs.push(config);
      calls.push('initialize');
    },
    render: async (id, source) => {
      calls.push(`render:${id}`);
      return { svg: await render(source) };
    },
  };
  return { library, calls, configs };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function engineFor(library: MermaidLibrary, extra: { maxEntries?: number } = {}) {
  let changes = 0;
  const cleaned: string[] = [];
  const engine = createMermaidEngine({ load: async () => library, cleanup: (id) => cleaned.push(id), onChange: () => changes++, ...extra });
  return { engine, cleaned, changes: () => changes };
}

for (const [name, source] of [
  ['flowchart', 'flowchart TD\n  A --> B'],
  ['sequence diagram', 'sequenceDiagram\n  Alice->>Bob: Hi'],
  ['class diagram', 'classDiagram\n  Animal <|-- Duck'],
] as const) {
  test(`a ${name} is rendered to an SVG`, async () => {
    const { library } = fakeLibrary((text) => `<svg>${text}</svg>`);
    const { engine, changes } = engineFor(library);
    assert.deepEqual(engine.get(source, 'light'), { state: 'loading' });
    await settle();
    assert.deepEqual(engine.get(source, 'light'), { state: 'ready', svg: `<svg>${source}</svg>` });
    assert.equal(changes(), 1);
  });
}

test('mermaid runs in strict mode and is cleaned up after each render', async () => {
  const { library, configs } = fakeLibrary();
  const { engine, cleaned } = engineFor(library);
  engine.get('flowchart TD\n  A --> B', 'light');
  await settle();
  assert.equal(configs[0].securityLevel, 'strict');
  assert.equal(configs[0].startOnLoad, false);
  assert.equal(cleaned.length, 1);
});

test('a bound source that changes is rendered again', async () => {
  const { library, calls } = fakeLibrary((text) => `<svg>${text}</svg>`);
  const { engine } = engineFor(library);
  engine.get('flowchart TD\n  A --> B', 'light');
  await settle();
  assert.equal(engine.get('flowchart TD\n  A --> B', 'light').state, 'ready');
  assert.equal(engine.get('flowchart TD\n  A --> C', 'light').state, 'loading');
  await settle();
  assert.deepEqual(engine.get('flowchart TD\n  A --> C', 'light'), { state: 'ready', svg: '<svg>flowchart TD\n  A --> C</svg>' });
  assert.equal(calls.filter((call) => call.startsWith('render')).length, 2);
});

test('a slow render of an old source does not replace the newer one', async () => {
  const { library } = fakeLibrary(async (text) => {
    if (text === 'old') await new Promise((resolve) => setTimeout(resolve, 20));
    return `<svg>${text}</svg>`;
  });
  const { engine } = engineFor(library);
  engine.get('old', 'light');
  engine.get('new', 'light');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(engine.get('new', 'light'), { state: 'ready', svg: '<svg>new</svg>' });
});

test('the placeholder state lasts until the render finishes, and the same source is rendered once', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { library, calls } = fakeLibrary(async (text) => {
    await gate;
    return `<svg>${text}</svg>`;
  });
  const { engine } = engineFor(library);
  assert.equal(engine.get('x', 'light').state, 'loading');
  assert.equal(engine.get('x', 'light').state, 'loading');
  release();
  await settle();
  assert.equal(engine.get('x', 'light').state, 'ready');
  assert.equal(calls.filter((call) => call.startsWith('render')).length, 1);
});

test('an invalid source gives a short error and a later source still renders', async () => {
  const { library } = fakeLibrary((text) => {
    if (text === 'bad') throw new Error('Parse error on line 1\nExpecting more');
    return `<svg>${text}</svg>`;
  });
  const { engine } = engineFor(library);
  engine.get('bad', 'light');
  engine.get('good', 'light');
  await settle();
  assert.deepEqual(engine.get('bad', 'light'), { state: 'error', error: 'Parse error on line 1' });
  assert.equal(engine.get('good', 'light').state, 'ready');
});

test('elements that load remote resources are removed from the SVG', async () => {
  const dirty = '<svg><g><img src="x" onerror="window.PWNED=2"><text>ok</text><iframe src="y"></iframe></g></svg>';
  const clean = stripRemoteElements(dirty);
  assert.ok(!/<img|<iframe/i.test(clean));
  assert.ok(clean.includes('<text>ok</text>'));
  const configs: Record<string, unknown>[] = [];
  const engine = createMermaidEngine({
    load: async () => ({
      initialize: (config) => void configs.push(config),
      render: async () => ({ svg: dirty }),
    }),
  });
  engine.get('A', 'light');
  await settle();
  const result = engine.get('A', 'light');
  assert.ok(result.state === 'ready' && !/<img/i.test(result.svg));
  assert.equal(configs[0].htmlLabels, false);
});

test('a library that cannot be loaded is an error, not a crash', async () => {
  const engine = createMermaidEngine({ load: async () => Promise.reject(new Error('offline')) });
  engine.get('x', 'light');
  await settle();
  assert.deepEqual(engine.get('x', 'light'), { state: 'error', error: 'offline' });
});

test('the theme follows dark mode, and each render starts with its own theme', async () => {
  const { library, calls, configs } = fakeLibrary(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return '<svg></svg>';
  });
  const { engine } = engineFor(library);
  engine.get('x', 'light');
  engine.get('x', 'dark');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(configs.map((config) => config.theme), ['default', 'dark']);
  // Serialised: initialize, render, initialize, render. Never two initialize calls in a row.
  assert.deepEqual(calls.map((call) => call.split(':')[0]), ['initialize', 'render', 'initialize', 'render']);
});

test('scripts and click callbacks in the source are only passed to mermaid, as text, in strict mode', async () => {
  const source = 'flowchart TD\n  A --> B\n  click A call alert(1)\n  B["<script>alert(1)</script>"]';
  const { library, configs } = fakeLibrary((text) => `<svg>${text.length}</svg>`);
  const { engine } = engineFor(library);
  engine.get(source, 'light');
  await settle();
  const result = engine.get(source, 'light');
  assert.equal(configs[0].securityLevel, 'strict');
  assert.deepEqual(result, { state: 'ready', svg: `<svg>${source.length}</svg>` });
});

test('the cache is bounded', async () => {
  const { library } = fakeLibrary();
  const { engine } = engineFor(library, { maxEntries: 3 });
  for (let index = 0; index < 8; index++) {
    engine.get(`s${index}`, 'light');
    await settle();
  }
  assert.equal(engine.size(), 3);
});

/** A minimal DOM: elements that record attributes, text, markup and children. */
class FakeNode {
  attrs: Record<string, string> = {};
  children: FakeNode[] = [];
  className = '';
  innerHTML = '';
  textContent = '';
  tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  append(...nodes: FakeNode[]) {
    this.children.push(...nodes);
  }
}
const fakeDocument = { createElement: (tag: string) => new FakeNode(tag) };
const build = (result: MermaidResult, source: string, label = 'Diagram') => buildMermaidNode(fakeDocument, result, { source, label }) as FakeNode;

test('the placeholder is shown while the diagram renders', () => {
  const node = build({ state: 'loading' }, 'flowchart TD\n  A --> B');
  assert.equal(node.className, 'mermaid mermaid-loading');
  assert.equal(node.textContent, 'Rendering diagram…');
  assert.equal(node.attrs.role, 'status');
});

test('a ready diagram is an image with the title as its label, or a default label', () => {
  const titled = build({ state: 'ready', svg: '<svg></svg>' }, 'x', 'Login flow');
  assert.equal(titled.attrs.role, 'img');
  assert.equal(titled.attrs['aria-label'], 'Login flow');
  assert.equal(titled.innerHTML, '<svg></svg>');
  assert.equal(build({ state: 'ready', svg: '<svg></svg>' }, 'x').attrs['aria-label'], 'Diagram');
});

test('an error shows the message and the raw source as text, and a sibling still renders', () => {
  const source = 'flowchart TD\n  A --> <script>alert(1)</script>';
  const error = build({ state: 'error', error: 'Parse error on line 2' }, source);
  const [message, pre] = error.children;
  assert.equal(message.textContent, 'Could not draw the diagram: Parse error on line 2');
  assert.equal(pre.tag, 'pre');
  assert.equal(pre.children[0].tag, 'code');
  assert.equal(pre.children[0].textContent, source);
  // The source is never markup.
  assert.equal(error.innerHTML, '');
  assert.equal(pre.innerHTML, '');
  assert.equal(pre.children[0].innerHTML, '');
  assert.equal(build({ state: 'ready', svg: '<svg>ok</svg>' }, 'x').innerHTML, '<svg>ok</svg>');
});

test('the theme follows the host colour scheme', async () => {
  assert.equal(mermaidTheme(true), 'dark');
  assert.equal(mermaidTheme(false), 'light');
  const { library, configs } = fakeLibrary();
  const { engine } = engineFor(library);
  engine.get('x', mermaidTheme(true));
  await settle();
  assert.equal(configs[0].theme, 'dark');
});

test('the renderer uses the extracted builder and the colour scheme query', async () => {
  const renderer = await readFile(new URL('../web/renderer.js', import.meta.url), 'utf8');
  assert.match(renderer, /buildMermaidNode\(document, mermaidEngine\.get\(source, mermaidTheme\(darkQuery\.matches\)\), \{ source, label \}\)/);
  assert.match(renderer, /prefers-color-scheme: dark/);
});

const fixture = async () => readFile(new URL('./fixtures/mermaid-example.json', import.meta.url), 'utf8');

test('the example fixture renders through the engine into a diagram node', async () => {
  const components = JSON.parse(await fixture());
  const source = components[1].source as string;
  const { library } = fakeLibrary((text) => `<svg>${text.length}</svg>`);
  const { engine } = engineFor(library);
  engine.get(source, 'light');
  await settle();
  const node = build(engine.get(source, 'light'), source, components[1].title);
  assert.equal(node.innerHTML, `<svg>${source.length}</svg>`);
});

test('the server serves vendored files and refuses paths outside the library directory', async (t) => {
  const app = createApp({ store: new Store(tempProject()), llm: new ClaudeCli(), github: undefined, lookup: anyProgram });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.server.close());
  const address = app.server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  assert.equal((await fetch(`${base}/vendor/mermaid/..%2f..%2f..%2fpackage.json`)).status, 404);
  assert.equal((await fetch(`${base}/vendor/mermaid/../../package.json`)).status, 404);
  assert.equal((await fetch(`${base}/vendor/mermaid/missing.mjs`)).status, 404);
  const entry = new URL('../node_modules/mermaid/dist/mermaid.esm.min.mjs', import.meta.url);
  if (!existsSync(entry)) return t.skip('mermaid is not installed');
  const response = await fetch(`${base}/vendor/mermaid/mermaid.esm.min.mjs`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/javascript/);
  await response.body?.cancel();
});

test('the example fixture is a valid surface that uses Mermaid, and the README shows it', async () => {
  const text = await fixture();
  const components = JSON.parse(text);
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  assert.equal(components[1].component, 'Mermaid');
  assert.match(components[1].source, /^flowchart TD/);
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes(text.trim()), 'the README example matches the fixture');
});

test('mermaid is only loaded lazily: the one reference in the web files is a dynamic import', async () => {
  for (const file of ['renderer.js', 'mermaid.js']) {
    const code = await readFile(new URL(`../web/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(code, /^\s*import\s[^(]*from\s*['"][^'"]*vendor\/mermaid/m, `${file} has no static mermaid import`);
  }
  const renderer = await readFile(new URL('../web/renderer.js', import.meta.url), 'utf8');
  assert.equal(renderer.match(/import\(\s*['"]\/vendor\/mermaid\//g)?.length, 1);
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /mermaid\.esm/);
});
