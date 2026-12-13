import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { createMermaidEngine } from '../web/mermaid.js';
import type { MermaidLibrary } from '../web/mermaid.js';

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

test('the renderer draws a diagram with a label, a placeholder, a text-only error and the dark theme', async () => {
  const renderer = await readFile(new URL('../web/renderer.js', import.meta.url), 'utf8');
  assert.match(renderer, /role: 'img', 'aria-label': label/);
  assert.match(renderer, /textOf\(resolve\(component\.title, scope, surface\)\) \|\| 'Diagram'/);
  assert.match(renderer, /Rendering diagram/);
  assert.match(renderer, /code\.textContent = source/);
  assert.match(renderer, /prefers-color-scheme: dark/);
});

test('the README example is a valid surface that uses Mermaid', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const block = /```json\n(\[\n  \{ "id": "root", "component": "Card", "child": "diagram" \}[\s\S]*?)```/.exec(readme);
  assert.ok(block, 'the Mermaid example is in the README');
  const components = JSON.parse(block[1]);
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  assert.equal(components[1].component, 'Mermaid');
  assert.match(components[1].source, /^flowchart TD/);
});
