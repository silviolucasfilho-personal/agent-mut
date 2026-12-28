// Stored examples of what `agent-mut render` prints (test/render-examples/), against what the command prints now. The
// fixture is built with a fixed clock and rendered with no server running. `UPDATE_RENDER_EXAMPLES=1` writes the
// examples from the current renderer; never run it to make a failure pass.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import * as commands from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { Store } from '../src/core/store.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { TABS } from '../src/markdown/interface.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm } from './helpers.ts';
import { EXAMPLES, NOW, kept, renderFixture } from './render-fixture.ts';

process.env.TZ = 'UTC';
mock.timers.enable({ apis: ['Date'], now: NOW });

const app = (store: Store) => createApp({ store, llm: new FakeLlm(), github: undefined, langfuse: noopLangfuse });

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

const built = renderFixture();
const examples: Array<[string, Record<string, string>]> = [
  ...TABS.map((tab): [string, Record<string, string>] => [`tab-${tab.toLowerCase()}`, { tab: tab.toLowerCase() }]),
  ['spec', { spec: built.plain }],
  ['spec-waiting', { spec: built.waiting }],
  ['file', { file: 'docs/notes.md' }],
];

// As a command does before it renders: the app adds what a new project lacks.
app(new Store(built.dir));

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
