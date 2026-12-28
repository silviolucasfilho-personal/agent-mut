// Stored examples of what `agent-mut render` prints today (test/render-examples/), so that the later rewrite of the
// Markdown view can be checked. The fixture is built with a fixed clock and rendered with no server running.
// `UPDATE_RENDER_EXAMPLES=1` writes the examples from the current renderer; never run it to make a failure pass.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mock, test } from 'node:test';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import * as commands from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm, tempProject } from './helpers.ts';

const EXAMPLES = fileURLToPath(new URL('./render-examples/', import.meta.url));
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

/** Dropped in part 5: the lines of the removed features (exact lines), and the examples of removed tabs (whole). */
const DROPPED_LINES = ['[Customize]'];
const DROPPED_EXAMPLES = ['tab-screens'];

process.env.TZ = 'UTC';
mock.timers.enable({ apis: ['Date'], now: NOW });

/** A workspace with cards in the different states, a spec that waits for a person, a file and a saved screen. */
function fixture(): { dir: string; plain: string; waiting: string } {
  const dir = tempProject();
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'docs', 'notes.md'), '# Notes\n\nOne line about the project.\n\n- [ ] an open item\n');
  const store = new Store(dir);
  const plain = store.createSpec({ title: 'Login', body: '## Problem\n\nNobody can sign in.\n\n## Acceptance criteria\n\n- [ ] A person signs in.', issue: 1 });
  const waiting = store.createSpec({ title: 'Export', body: 'Export the data.', column: 'plan' });
  store.createSpec({ title: 'Logout', column: 'build' });
  const done = store.createSpec({ title: 'Setup', column: 'done' });
  const old = store.createSpec({ title: 'Old idea' });
  store.saveSpec({ ...store.getSpec(done.id)!, completedAt: new Date().toISOString() });
  store.saveSpec({ ...store.getSpec(plain.id)!, url: 'https://github.com/owner/project/issues/1', dirty: false, dependencies: [done.id] });
  store.archiveSpec(old.id);
  store.setHumanNeeded(waiting.id, 'The format is not decided.', {
    askedBy: 'planner',
    askedAt: new Date().toISOString(),
    questions: [
      { id: 'q1', text: 'Which columns go out?', kind: 'text' },
      { id: 'q2', text: 'Which format?', kind: 'one', options: ['CSV', 'JSON'] },
    ],
  });
  store.log('planner', 'asked for a person');
  new ViewStore(viewsDir(store.dir)).save({
    name: 'All titles',
    source: 'chat',
    components: [
      { id: 'root', component: 'Column', children: ['heading'] },
      { id: 'heading', component: 'Text', text: 'Titles' },
    ],
  });
  return { dir, plain: plain.id, waiting: waiting.id };
}

const app = (store: Store) => createApp({ store, llm: new FakeLlm(), github: undefined, langfuse: noopLangfuse });

/** The tabs the command accepts: those of the app surface it renders. */
function tabTitles(dir: string): string[] {
  const view = surfacesOf(app(new Store(dir)).surfaces.snapshot()).find((one) => one.surfaceId === APP_SURFACE)!;
  const tabs = view.components.find((component) => component.component === 'Tabs')!.tabs as Array<{ title: string }>;
  return tabs.map((tab) => tab.title);
}

/** What `agent-mut render` prints, with the temporary project directory written as `<project>`. */
async function render(dir: string, values: Record<string, string>): Promise<string> {
  // Port 1 has no server, so the files are read.
  const ctx = { values, positionals: ['render'], port: 1, store: new Store(dir), github: undefined, langfuse: noopLangfuse, langfuseReader: undefined, newLlm: () => new FakeLlm() } as unknown as CommandContext;
  let printed = '';
  const write = process.stdout.write;
  // Only strings are the command's: the test runner reports through the same stream in bytes.
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string') return Reflect.apply(write, process.stdout, [chunk, ...rest]) as boolean;
    printed += chunk;
    return true;
  }) as typeof process.stdout.write;
  try {
    assert.equal(await commands.render(ctx), 0, printed);
  } finally {
    process.stdout.write = write;
  }
  return printed.replaceAll(realpathSync(dir), '<project>').replaceAll(dir, '<project>');
}

/** An example without what part 5 drops. */
const kept = (name: string, text: string): string =>
  DROPPED_EXAMPLES.includes(name)
    ? ''
    : text
        .split('\n')
        .filter((line) => !DROPPED_LINES.includes(line))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n');

const built = fixture();
const examples: Array<[string, Record<string, string>]> = [
  ...tabTitles(built.dir).map((tab): [string, Record<string, string>] => [`tab-${tab.toLowerCase()}`, { tab }]),
  ['spec', { spec: built.plain }],
  ['spec-waiting', { spec: built.waiting }],
  ['file', { file: 'docs/notes.md' }],
];

for (const [name, values] of examples) {
  test(`render matches the stored example ${name}`, async () => {
    const fresh = await render(built.dir, values);
    const file = join(EXAMPLES, `${name}.md`);
    if (process.env.UPDATE_RENDER_EXAMPLES === '1') {
      mkdirSync(EXAMPLES, { recursive: true });
      writeFileSync(file, fresh);
    }
    assert.ok(existsSync(file), `test/render-examples/${name}.md is not stored yet. The renderer printed, as JSON:\n${JSON.stringify(fresh)}`);
    assert.equal(kept(name, fresh), kept(name, readFileSync(file, 'utf8')));
  });
}
