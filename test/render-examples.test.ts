// Stored examples of what `agent-mut render` prints (test/render-examples/), against the Markdown written from state
// (src/markdown/). The fixture is built with a fixed clock and rendered with no server running. The Screens tab is
// still printed by the command. `UPDATE_RENDER_EXAMPLES=1` writes the examples from the current renderer; never run it
// to make a failure pass.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { answerState, fileState, filesState, specState } from '../src/agents/views/state.ts';
import * as commands from '../src/cli/commands.ts';
import type { CommandContext } from '../src/cli/commands.ts';
import { specHistory } from '../src/core/specHistory.ts';
import { DEFAULT_STEPS_FILTER, STEPS_PAGE, buildStepsView } from '../src/core/stepsView.ts';
import { Store } from '../src/core/store.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { TABS, interfaceMarkdown, interfaceState } from '../src/markdown/interface.ts';
import type { FilesState } from '../src/markdown/interface.ts';
import { answerMarkdown, historyTableMarkdown, specMarkdown } from '../src/markdown/spec.ts';
import { stepsTableMarkdown } from '../src/markdown/tabs.ts';
import { paragraphs } from '../src/markdown/text.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm } from './helpers.ts';
import { EXAMPLES, NOW, kept, renderFixture } from './render-fixture.ts';

process.env.TZ = 'UTC';
mock.timers.enable({ apis: ['Date'], now: NOW });

const app = (store: Store) => createApp({ store, llm: new FakeLlm(), github: undefined, langfuse: noopLangfuse });

/** What the writer gives for the options of `render`, with the line that names the source. */
function written(dir: string, values: Record<string, string>): string {
  const store = new Store(dir);
  const printed = (markdown: string, source: string): string => `${markdown}\n\n_${source}_\n`;
  if (values.spec !== undefined) {
    const spec = store.getSpec(values.spec)!;
    const panel = spec.humanNeeded === undefined ? specMarkdown({ ...specState(store, spec), history: undefined }) : answerMarkdown(answerState(store, spec));
    return printed(paragraphs(panel, historyTableMarkdown(specHistory(store.steps(), spec.id))), `spec ${spec.id}, read from .agent-mut`);
  }
  const tab = values.file !== undefined ? 'files' : values.tab!;
  if (tab === 'steps') return printed(stepsTableMarkdown(buildStepsView(store.steps(), DEFAULT_STEPS_FILTER, STEPS_PAGE)), 'read from .agent-mut, with no filters');
  let files: FilesState | undefined;
  let source = 'read from .agent-mut (the workspace is not running)';
  if (values.file !== undefined) [files, source] = [fileState(store, values.file), 'the file, read from the project'];
  else if (tab === 'files') [files, source] = [filesState(store), 'the files of the project'];
  const state = interfaceState(store, { info: 'local only (no GitHub repository) · model: fake', ...(files ? { files } : {}) }, Date.now());
  const { markdown, tabFound } = interfaceMarkdown(state, { tab });
  assert.ok(tabFound, tab);
  return printed(markdown, source);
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
    const fresh = name === 'tab-screens' ? await render(built.dir, values) : written(built.dir, values).replaceAll(realpathSync(built.dir), '<project>').replaceAll(built.dir, '<project>');
    const file = join(EXAMPLES, `${name}.md`);
    if (process.env.UPDATE_RENDER_EXAMPLES === '1') {
      mkdirSync(EXAMPLES, { recursive: true });
      writeFileSync(file, fresh);
    }
    assert.ok(existsSync(file), `test/render-examples/${name}.md is not stored yet. The renderer printed, as JSON:\n${JSON.stringify(fresh)}`);
    assert.equal(kept(name, fresh), kept(name, readFileSync(file, 'utf8')));
  });
}
